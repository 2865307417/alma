/**
 * ACP Session Manager
 *
 * Manages per-conversation ACP (Agent Communication Protocol) sessions.
 * Each chat thread gets its own persistent session that is cleaned up when the thread is deleted.
 */

import { createACPProvider } from '@mcpc-tech/acp-ai-provider';
import type { MCPServer } from './database-schema';
import { isMCPStdioConfig } from './database-schema';

// Type for the ACP provider instance returned by createACPProvider
type ACPProviderInstance = ReturnType<typeof createACPProvider>;

/**
 * ACP Available Command structure (from ACP protocol)
 * @see https://agentclientprotocol.com/protocol/slash-commands
 */
export interface ACPAvailableCommand {
    name: string;
    description: string;
    input?: {
        hint: string;
    } | null;
}

/**
 * Type for session update notifications from ACP protocol
 */
interface ACPSessionUpdateNotification {
    update: {
        sessionUpdate: string;
        availableCommands?: ACPAvailableCommand[];
        [key: string]: unknown;
    };
}

export interface ACPSessionConfig {
    command: string;
    args: string[];
    cwd: string;
    mcpServers: MCPServer[];
    authMethodId?: string; // Authentication method ID (e.g., 'chatgpt', 'codex-api-key', 'openai-api-key')
    apiProviderEnv?: {
        // Environment variables for external API provider
        // For Claude Code ACP (Anthropic-compatible):
        ANTHROPIC_BASE_URL?: string;
        ANTHROPIC_AUTH_TOKEN?: string;
        // Note: Do NOT set ANTHROPIC_API_KEY when using ANTHROPIC_AUTH_TOKEN - causes auth conflict
        // Model mapping for Claude Code (when using third-party providers like Moonshot)
        ANTHROPIC_MODEL?: string;
        ANTHROPIC_DEFAULT_OPUS_MODEL?: string;
        ANTHROPIC_DEFAULT_SONNET_MODEL?: string;
        ANTHROPIC_DEFAULT_HAIKU_MODEL?: string;
        CLAUDE_CODE_SUBAGENT_MODEL?: string;
        // For Codex ACP (OpenAI-compatible):
        OPENAI_BASE_URL?: string;
        OPENAI_API_KEY?: string;
    };
    // For Codex ACP: the linked provider ID and target model selected by user
    linkedProviderId?: string;
    targetModelId?: string;
}

interface ACPSession {
    provider: ACPProviderInstance;
    threadId: string;
    providerId: string;
    createdAt: Date;
    config: ACPSessionConfig;
    availableCommands: ACPAvailableCommand[];
    handlerSetUp: boolean;
}

/**
 * MCP server configuration types for ACP provider
 */
type ACPMcpStdioServer = {
    type: 'stdio';
    name: string;
    command: string;
    args: string[];
    env?: Record<string, string>;
};

type ACPMcpSseServer = {
    type: 'sse';
    name: string;
    url: string;
    headers?: Array<{ name: string; value: string }>;
};

type ACPMcpServer = ACPMcpStdioServer | ACPMcpSseServer;

/**
 * Convert MCP server database records to the format expected by ACP provider
 */
function convertMcpServersToACPFormat(mcpServers: MCPServer[]): ACPMcpServer[] {
    return mcpServers
        .filter(server => server.enabled)
        .map(server => {
            if (isMCPStdioConfig(server.config)) {
                const stdioConfig = server.config as { command: string; args?: string[]; env?: Record<string, string> };
                return {
                    type: 'stdio' as const,
                    name: server.name,
                    command: stdioConfig.command,
                    args: stdioConfig.args || [],
                    env: stdioConfig.env || {},
                };
            } else {
                const remoteConfig = server.config as { url: string };
                return {
                    type: 'sse' as const,
                    name: server.name,
                    url: remoteConfig.url,
                    headers: [],
                };
            }
        });
}

class ACPSessionManager {
    private sessions: Map<string, ACPSession> = new Map();
    private commandUpdateListeners: Map<string, Set<(commands: ACPAvailableCommand[]) => void>> = new Map();
    // Map from linkedProviderId to targetModelId (for Codex ACP Responses API proxy)
    private linkedProviderModelMap: Map<string, string> = new Map();

    /**
     * Generate a unique session key from threadId and providerId
     */
    private getSessionKey(threadId: string, providerId: string): string {
        return `${threadId}:${providerId}`;
    }

    /**
     * Set up session update handler to capture available commands
     * Must be called AFTER initSession() has been called on the provider
     * Uses internal ACP provider client API
     *
     * Note: The ACP provider's doStream() sets a new handler on every message,
     * so we wrap the setSessionUpdateHandler method to intercept all notifications.
     */
    setupSessionUpdateHandler(threadId: string, providerId: string): boolean {
        const sessionKey = this.getSessionKey(threadId, providerId);
        const session = this.sessions.get(sessionKey);

        if (!session) {
            console.log(`[ACP] Cannot set up handler - session not found for ${sessionKey}`);
            return false;
        }

        // Check if handler is already set up
        if (session.handlerSetUp) {
            return true;
        }

        // Access internal client through the language model instance
        // The ACP provider stores the client internally but doesn't expose it publicly
        try {
            // Get the language model (should already be created after initSession)
            const languageModel = session.provider.languageModel();

            // Access the internal client (this is accessing internal implementation)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const internalModel = languageModel as any;
            const client = internalModel.client;

            if (client && typeof client.setSessionUpdateHandler === 'function') {
                // Wrap the setSessionUpdateHandler method to intercept all notifications
                // This is necessary because doStream() sets a new handler on every message
                const originalSetHandler = client.setSessionUpdateHandler.bind(client);
                const commandUpdateListeners = this.commandUpdateListeners;

                client.setSessionUpdateHandler = (handler: (notification: ACPSessionUpdateNotification) => void) => {
                    // Wrap the handler to also capture available_commands_update
                    const wrappedHandler = (notification: ACPSessionUpdateNotification) => {
                        // Log all session updates for debugging
                        console.log(`[ACP] Session update for ${sessionKey}:`, notification.update?.sessionUpdate);

                        // Handle available_commands_update before passing to original handler
                        if (notification.update?.sessionUpdate === 'available_commands_update') {
                            const commands = notification.update.availableCommands || [];
                            console.log(
                                `[ACP] Received available commands update for ${sessionKey}:`,
                                commands.map(c => c.name)
                            );

                            // Update the session's available commands
                            session.availableCommands = commands;

                            // Notify listeners
                            const listeners = commandUpdateListeners.get(sessionKey);
                            if (listeners) {
                                for (const listener of listeners) {
                                    listener(commands);
                                }
                            }
                        }

                        // Call the original handler
                        if (handler) {
                            handler(notification);
                        }
                    };

                    // Call the original setSessionUpdateHandler with our wrapped handler
                    originalSetHandler(wrappedHandler);
                };

                session.handlerSetUp = true;
                console.log(`[ACP] Set up session update handler wrapper for ${sessionKey}`);

                // Immediately set our own handler to be ready for notifications
                // This triggers the wrapper and ensures we capture future notifications
                client.setSessionUpdateHandler((notification: ACPSessionUpdateNotification) => {
                    // The wrapper will handle this - this is just to register our interest
                    console.log(`[ACP] Received notification in initial handler:`, notification.update?.sessionUpdate);
                });

                return true;
            } else {
                console.log(`[ACP] Could not set up session update handler - client not available yet for ${sessionKey}`);
                return false;
            }
        } catch (error) {
            console.error(`[ACP] Error setting up session update handler:`, error);
            return false;
        }
    }

    /**
     * Get an existing session or create a new one for a thread
     * If the cwd or apiProviderEnv has changed, recreate the session
     */
    async getOrCreateSession(threadId: string, providerId: string, config: ACPSessionConfig): Promise<ACPProviderInstance> {
        const sessionKey = this.getSessionKey(threadId, providerId);
        const existingSession = this.sessions.get(sessionKey);

        if (existingSession) {
            // Check if cwd has changed - if so, we need to recreate the session
            const cwdChanged = existingSession.config.cwd !== config.cwd;
            // Check if apiProviderEnv has changed (e.g., user selected a different API provider)
            const oldEnv = existingSession.config.apiProviderEnv;
            const newEnv = config.apiProviderEnv;
            const envChanged = JSON.stringify(oldEnv || {}) !== JSON.stringify(newEnv || {});

            if (cwdChanged || envChanged) {
                if (cwdChanged) {
                    console.log(`[ACP] CWD changed from ${existingSession.config.cwd} to ${config.cwd}, recreating session`);
                }
                if (envChanged) {
                    console.log(`[ACP] API provider env changed, recreating session`);
                    console.log(`[ACP] Old env: ${JSON.stringify(oldEnv || {})}`);
                    console.log(`[ACP] New env: ${JSON.stringify(newEnv || {})}`);
                }
                // Clean up existing session
                try {
                    existingSession.provider.cleanup();
                } catch (error) {
                    console.error(`[ACP] Error cleaning up old session:`, error);
                }
                this.sessions.delete(sessionKey);
                // Remove any command update listeners
                this.commandUpdateListeners.delete(sessionKey);
            } else {
                console.log(`[ACP] Reusing existing session for thread ${threadId}, provider ${providerId}`);
                return existingSession.provider;
            }
        }

        console.log(`[ACP] Creating new session for thread ${threadId}, provider ${providerId}`);
        console.log(`[ACP] Command: ${config.command}, Args: ${JSON.stringify(config.args)}`);
        console.log(`[ACP] CWD: ${config.cwd}`);
        console.log(`[ACP] MCP Servers: ${config.mcpServers.length}`);
        console.log(`[ACP] Auth Method ID: ${config.authMethodId || 'none'}`);
        console.log(`[ACP] API Provider Env: ${config.apiProviderEnv ? 'configured' : 'none'}`);

        const mcpServersConfig = convertMcpServersToACPFormat(config.mcpServers);

        const providerOptions: Parameters<typeof createACPProvider>[0] = {
            command: config.command,
            args: config.args,
            session: {
                cwd: config.cwd,
                // Use type assertion as the runtime format matches the documented API
                // but TypeScript types may differ slightly
                mcpServers: mcpServersConfig as Parameters<typeof createACPProvider>[0]['session']['mcpServers'],
            },
            persistSession: true,
        };

        // Add authMethodId if provided
        if (config.authMethodId) {
            (providerOptions as unknown as Record<string, unknown>).authMethodId = config.authMethodId;
        }

        // Add environment variables for external API provider if provided
        if (config.apiProviderEnv) {
            const env: Record<string, string> = {};
            // Anthropic-compatible API env vars (for Claude Code ACP)
            if (config.apiProviderEnv.ANTHROPIC_BASE_URL) {
                env.ANTHROPIC_BASE_URL = config.apiProviderEnv.ANTHROPIC_BASE_URL;
            }
            if (config.apiProviderEnv.ANTHROPIC_AUTH_TOKEN) {
                env.ANTHROPIC_AUTH_TOKEN = config.apiProviderEnv.ANTHROPIC_AUTH_TOKEN;
            }
            // Note: Do NOT set ANTHROPIC_API_KEY when using ANTHROPIC_AUTH_TOKEN - causes auth conflict
            // Model mapping env vars (for third-party providers like Moonshot)
            if (config.apiProviderEnv.ANTHROPIC_MODEL) {
                env.ANTHROPIC_MODEL = config.apiProviderEnv.ANTHROPIC_MODEL;
            }
            if (config.apiProviderEnv.ANTHROPIC_DEFAULT_OPUS_MODEL) {
                env.ANTHROPIC_DEFAULT_OPUS_MODEL = config.apiProviderEnv.ANTHROPIC_DEFAULT_OPUS_MODEL;
            }
            if (config.apiProviderEnv.ANTHROPIC_DEFAULT_SONNET_MODEL) {
                env.ANTHROPIC_DEFAULT_SONNET_MODEL = config.apiProviderEnv.ANTHROPIC_DEFAULT_SONNET_MODEL;
            }
            if (config.apiProviderEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL) {
                env.ANTHROPIC_DEFAULT_HAIKU_MODEL = config.apiProviderEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
            }
            if (config.apiProviderEnv.CLAUDE_CODE_SUBAGENT_MODEL) {
                env.CLAUDE_CODE_SUBAGENT_MODEL = config.apiProviderEnv.CLAUDE_CODE_SUBAGENT_MODEL;
            }
            // OpenAI-compatible API env vars (for Codex ACP)
            if (config.apiProviderEnv.OPENAI_BASE_URL) {
                env.OPENAI_BASE_URL = config.apiProviderEnv.OPENAI_BASE_URL;
            }
            if (config.apiProviderEnv.OPENAI_API_KEY) {
                env.OPENAI_API_KEY = config.apiProviderEnv.OPENAI_API_KEY;
            }
            if (Object.keys(env).length > 0) {
                (providerOptions as unknown as Record<string, unknown>).env = env;
                console.log(`[ACP] Setting environment variables: ${Object.keys(env).join(', ')}`);
            }
        }

        const provider = createACPProvider(providerOptions);

        const session: ACPSession = {
            provider,
            threadId,
            providerId,
            createdAt: new Date(),
            config,
            availableCommands: [],
            handlerSetUp: false,
        };

        this.sessions.set(sessionKey, session);

        // Store linkedProviderId -> targetModelId mapping for Codex ACP Responses API proxy
        if (config.linkedProviderId && config.targetModelId) {
            this.linkedProviderModelMap.set(config.linkedProviderId, config.targetModelId);
            console.log(`[ACP] Stored model mapping: ${config.linkedProviderId} -> ${config.targetModelId}`);
        }

        // Note: setupSessionUpdateHandler() must be called AFTER initSession() is called
        // from server.ts, as the internal client is only available after connection

        return provider;
    }

    /**
     * Clean up a specific session by threadId
     * Called when a chat thread is deleted
     */
    async cleanupSession(threadId: string): Promise<void> {
        const keysToDelete: string[] = [];

        for (const [key, session] of this.sessions.entries()) {
            if (session.threadId === threadId) {
                console.log(`[ACP] Cleaning up session for thread ${threadId}, provider ${session.providerId}`);
                try {
                    session.provider.cleanup();
                } catch (error) {
                    console.error(`[ACP] Error cleaning up session:`, error);
                }
                keysToDelete.push(key);
            }
        }

        for (const key of keysToDelete) {
            this.sessions.delete(key);
        }
    }

    /**
     * Clean up a specific session by threadId and providerId
     */
    async cleanupSessionForProvider(threadId: string, providerId: string): Promise<void> {
        const sessionKey = this.getSessionKey(threadId, providerId);
        const session = this.sessions.get(sessionKey);

        if (session) {
            console.log(`[ACP] Cleaning up session for thread ${threadId}, provider ${providerId}`);
            try {
                session.provider.cleanup();
            } catch (error) {
                console.error(`[ACP] Error cleaning up session:`, error);
            }
            this.sessions.delete(sessionKey);
            // Also remove command update listeners
            this.commandUpdateListeners.delete(sessionKey);
        }
    }

    /**
     * Clean up all sessions for a thread EXCEPT the specified provider
     * Called when switching providers within the same thread to free resources
     */
    async cleanupOtherProvidersForThread(threadId: string, keepProviderId: string): Promise<void> {
        const keysToDelete: string[] = [];

        for (const [key, session] of this.sessions.entries()) {
            if (session.threadId === threadId && session.providerId !== keepProviderId) {
                console.log(`[ACP] Cleaning up unused session for thread ${threadId}, provider ${session.providerId} (keeping ${keepProviderId})`);
                try {
                    session.provider.cleanup();
                } catch (error) {
                    console.error(`[ACP] Error cleaning up session:`, error);
                }
                keysToDelete.push(key);
            }
        }

        for (const key of keysToDelete) {
            this.sessions.delete(key);
            this.commandUpdateListeners.delete(key);
        }

        if (keysToDelete.length > 0) {
            console.log(`[ACP] Cleaned up ${keysToDelete.length} unused session(s) for thread ${threadId}`);
        }
    }

    /**
     * Clean up all sessions
     * Called when the application is shutting down
     */
    async cleanupAllSessions(): Promise<void> {
        console.log(`[ACP] Cleaning up all ${this.sessions.size} sessions`);

        for (const [key, session] of this.sessions.entries()) {
            try {
                session.provider.cleanup();
            } catch (error) {
                console.error(`[ACP] Error cleaning up session ${key}:`, error);
            }
        }

        this.sessions.clear();
    }

    /**
     * Get session info for debugging
     */
    getSessionInfo(): Array<{ threadId: string; providerId: string; createdAt: Date }> {
        return Array.from(this.sessions.values()).map(session => ({
            threadId: session.threadId,
            providerId: session.providerId,
            createdAt: session.createdAt,
        }));
    }

    /**
     * Check if a session exists for a thread
     */
    hasSession(threadId: string, providerId: string): boolean {
        return this.sessions.has(this.getSessionKey(threadId, providerId));
    }

    /**
     * Get available commands for a session
     */
    getAvailableCommands(threadId: string, providerId: string): ACPAvailableCommand[] {
        const sessionKey = this.getSessionKey(threadId, providerId);
        const session = this.sessions.get(sessionKey);
        return session?.availableCommands || [];
    }

    /**
     * Subscribe to command updates for a session
     * Returns an unsubscribe function
     */
    subscribeToCommandUpdates(threadId: string, providerId: string, callback: (commands: ACPAvailableCommand[]) => void): () => void {
        const sessionKey = this.getSessionKey(threadId, providerId);

        if (!this.commandUpdateListeners.has(sessionKey)) {
            this.commandUpdateListeners.set(sessionKey, new Set());
        }

        const listeners = this.commandUpdateListeners.get(sessionKey)!;
        listeners.add(callback);

        // Return unsubscribe function
        return () => {
            listeners.delete(callback);
            if (listeners.size === 0) {
                this.commandUpdateListeners.delete(sessionKey);
            }
        };
    }

    /**
     * Get session for accessing provider instance
     */
    getSession(threadId: string, providerId: string): ACPSession | undefined {
        const sessionKey = this.getSessionKey(threadId, providerId);
        return this.sessions.get(sessionKey);
    }

    /**
     * Get the target model ID for a linked provider (used by Codex ACP Responses API proxy)
     * Returns the model selected by the user in the chat UI
     */
    getTargetModelForLinkedProvider(linkedProviderId: string): string | undefined {
        return this.linkedProviderModelMap.get(linkedProviderId);
    }
}

// Export singleton instance
export const acpSessionManager = new ACPSessionManager();
