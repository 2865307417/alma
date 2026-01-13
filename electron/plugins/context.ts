import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { z } from 'zod';
import type { Disposable, PluginInfo, PluginPermission } from './types';
import { pluginHooks, type HookName, type HookHandler } from './hooks';
import { themeManager, type PluginTheme, type PluginThemeColors, type PluginThemeInfo } from './themeManager';
import { statusBarManager } from './statusBarManager';
import { providerRegistry } from './providerRegistry';

// ============================================================================
// Global Command Registry
// ============================================================================

// Command metadata interface
export interface CommandMetadata {
    id: string;
    pluginId: string;
    title?: string;
    description?: string;
    handler: (...args: unknown[]) => Promise<unknown> | unknown;
}

// Global registry for all plugin commands
const globalCommandRegistry = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();

// Global registry for command metadata
const globalCommandMetadata = new Map<string, CommandMetadata>();

// ============================================================================
// Global Plugin Tool Registry
// ============================================================================

// Registered plugin tool with metadata
export interface RegisteredPluginTool {
    id: string;
    pluginId: string;
    description: string;
    parameters: z.ZodType;
    execute: (params: unknown, context: ToolContext) => Promise<unknown>;
}

// Global registry for all plugin tools
const globalPluginToolRegistry = new Map<string, RegisteredPluginTool>();

/**
 * Get all registered plugin tools
 */
export function getAllPluginTools(): RegisteredPluginTool[] {
    return Array.from(globalPluginToolRegistry.values());
}

/**
 * Get a plugin tool by ID
 */
export function getPluginTool(toolId: string): RegisteredPluginTool | undefined {
    return globalPluginToolRegistry.get(toolId);
}

/**
 * Check if a plugin tool is registered
 */
export function hasPluginTool(toolId: string): boolean {
    return globalPluginToolRegistry.has(toolId);
}

/**
 * Get all registered commands with their metadata
 */
export function getAllCommands(): CommandMetadata[] {
    return Array.from(globalCommandMetadata.values());
}

/**
 * Get command metadata by ID
 */
export function getCommandMetadata(commandId: string): CommandMetadata | undefined {
    return globalCommandMetadata.get(commandId);
}

/**
 * Execute a command by its full ID (e.g., "toolMonitor.showStats")
 */
export async function executeCommand<T = unknown>(commandId: string, ...args: unknown[]): Promise<T> {
    const handler = globalCommandRegistry.get(commandId);
    if (!handler) {
        throw new Error(`Command not found: ${commandId}`);
    }
    return (await handler(...args)) as T;
}

/**
 * Check if a command is registered
 */
export function hasCommand(commandId: string): boolean {
    return globalCommandRegistry.has(commandId);
}

// ============================================================================
// Plugin Input Box System (IPC-based in-app modal)
// ============================================================================

// Pending input box requests map: requestId -> resolve function
const pendingInputBoxRequests = new Map<string, (value: string | undefined) => void>();

// Register IPC handler for input box responses (only once)
let inputBoxHandlerRegistered = false;

function ensureInputBoxHandler() {
    if (inputBoxHandlerRegistered) return;
    inputBoxHandlerRegistered = true;

    ipcMain.handle('plugin-input-box-respond', (_, requestId: string, value: string | null) => {
        const resolve = pendingInputBoxRequests.get(requestId);
        if (resolve) {
            pendingInputBoxRequests.delete(requestId);
            resolve(value === null ? undefined : value);
        }
    });
}

// ============================================================================
// Plugin Quick Pick System (IPC-based in-app modal)
// ============================================================================

// Pending quick pick requests map: requestId -> resolve function
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pendingQuickPickRequests = new Map<string, (value: any | undefined) => void>();

// Register IPC handler for quick pick responses (only once)
let quickPickHandlerRegistered = false;

function ensureQuickPickHandler() {
    if (quickPickHandlerRegistered) return;
    quickPickHandlerRegistered = true;

    ipcMain.handle('plugin-quick-pick-respond', (_, requestId: string, value: unknown) => {
        console.log(`[QuickPick] Received response for ${requestId}:`, value);
        const resolve = pendingQuickPickRequests.get(requestId);
        if (resolve) {
            pendingQuickPickRequests.delete(requestId);
            resolve(value === null ? undefined : value);
            console.log(`[QuickPick] Resolved with:`, value === null ? undefined : value);
        } else {
            console.log(`[QuickPick] No pending request found for ${requestId}`);
        }
    });
}

// ============================================================================
// Plugin Confirm Dialog System (IPC-based in-app modal)
// ============================================================================

// Pending confirm dialog requests map: requestId -> resolve function
const pendingConfirmDialogRequests = new Map<string, (value: boolean) => void>();

// Register IPC handler for confirm dialog responses (only once)
let confirmDialogHandlerRegistered = false;

function ensureConfirmDialogHandler() {
    if (confirmDialogHandlerRegistered) return;
    confirmDialogHandlerRegistered = true;

    ipcMain.handle('plugin-confirm-dialog-respond', (_, requestId: string, confirmed: boolean) => {
        const resolve = pendingConfirmDialogRequests.get(requestId);
        if (resolve) {
            pendingConfirmDialogRequests.delete(requestId);
            resolve(confirmed);
        }
    });
}

// Register plugin commands IPC handlers (called once on module load)
let pluginCommandsHandlerRegistered = false;

function ensurePluginCommandsHandler() {
    if (pluginCommandsHandlerRegistered) return;
    pluginCommandsHandlerRegistered = true;

    // IPC handler to get all plugin commands
    ipcMain.handle('plugin-get-commands', () => {
        return getAllCommands().map(cmd => ({
            id: cmd.id,
            pluginId: cmd.pluginId,
            title: cmd.title,
            description: cmd.description,
        }));
    });

    // IPC handler to execute a plugin command
    ipcMain.handle('plugin-execute-command', async (_, commandId: string, ...args: unknown[]) => {
        return executeCommand(commandId, ...args);
    });
}

// Register handlers immediately when module is loaded
ensurePluginCommandsHandler();

// ============================================================================
// Logger Interface
// ============================================================================

export interface Logger {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
    debug(message: string, ...args: unknown[]): void;
}

// ============================================================================
// Storage Interface
// ============================================================================

export interface Storage {
    get<T>(key: string): Promise<T | undefined>;
    get<T>(key: string, defaultValue: T): Promise<T>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;
    clear(): Promise<void>;
}

export interface SecretStorage {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
}

// ============================================================================
// Event Types
// ============================================================================

export type EventCallback<T> = (data: T) => void;

export interface Event<T> {
    (listener: EventCallback<T>): Disposable;
}

// ============================================================================
// UI Types
// ============================================================================

export interface NotificationOptions {
    type?: 'info' | 'success' | 'warning' | 'error';
    duration?: number;
    action?: {
        label: string;
        callback: () => void;
    };
}

export interface QuickPickItem<T = string> {
    label: string;
    description?: string;
    detail?: string;
    value: T;
}

export interface QuickPickOptions {
    title?: string;
    placeholder?: string;
    canSelectMany?: boolean;
}

export interface InputBoxOptions {
    title?: string;
    prompt?: string;
    placeholder?: string;
    value?: string;
    password?: boolean;
    validateInput?: (value: string) => string | undefined;
}

export interface ConfirmOptions {
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    type?: 'info' | 'warning' | 'danger';
}

export interface ProgressOptions {
    title: string;
    cancellable?: boolean;
}

export interface ProgressReport {
    increment?: number;
    message?: string;
}

export type ProgressTask<T> = (progress: { report: (value: ProgressReport) => void }, token: { isCancellationRequested: boolean }) => Promise<T>;

export interface StatusBarItem extends Disposable {
    text: string;
    tooltip?: string;
    command?: string;
    show(): void;
    hide(): void;
}

export interface StatusBarItemOptions {
    id: string;
    alignment: 'left' | 'right';
    priority?: number;
}

export interface Theme {
    id: string;
    name: string;
    type: 'dark' | 'light';
}

export interface ThemeRegistrationOptions {
    name: string;
    displayName: string;
    type: 'dark' | 'light';
    colors: PluginThemeColors;
    description?: string;
}

export { PluginThemeColors, PluginThemeInfo };

// ============================================================================
// Tool Types
// ============================================================================

export interface ToolDefinition<TParams extends z.ZodType = z.ZodType> {
    description: string;
    parameters: TParams;
    execute: (params: z.infer<TParams>, context: ToolContext) => Promise<unknown>;
}

export interface ToolContext {
    threadId: string;
    messageId: string;
    abortSignal?: AbortSignal;
}

// ============================================================================
// Chat Types
// ============================================================================

export interface Message {
    id: string;
    threadId: string;
    role: 'user' | 'assistant' | 'system';
    content: unknown; // Can be string or UIMessage with parts
    createdAt: string;
}

export interface Thread {
    id: string;
    title?: string;
    model?: string;
    createdAt: string;
    updatedAt: string;
}

export interface StreamOptions {
    model: string;
    messages: Message[];
    temperature?: number;
    maxTokens?: number;
}

export interface ResponseChunk {
    type: 'text' | 'tool-call' | 'done';
    content?: string;
    toolCallId?: string;
    toolName?: string;
}

// ============================================================================
// Provider Types
// ============================================================================

export interface Provider {
    id: string;
    name: string;
    type: string;
    enabled: boolean;
}

export interface ProviderModelInfo {
    id: string;
    name: string;
    description?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    capabilities?: {
        vision?: boolean;
        functionCalling?: boolean;
        streaming?: boolean;
        reasoning?: boolean;
        imageOutput?: boolean;
    };
    /** Provider-specific options (e.g., reasoning effort level) */
    providerOptions?: Record<string, unknown>;
}

export interface ProviderChatRequest {
    model: string;
    messages: Array<{
        role: 'user' | 'assistant' | 'system';
        content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    }>;
    stream?: boolean;
    tools?: Array<{
        type: 'function';
        function: {
            name: string;
            description?: string;
            parameters?: Record<string, unknown>;
        };
    }>;
    temperature?: number;
    maxTokens?: number;
    /** Provider-specific options */
    providerOptions?: Record<string, unknown>;
}

export interface ProviderChatResponse {
    content: string;
    usage?: {
        inputTokens: number;
        outputTokens: number;
    };
    finishReason?: 'stop' | 'length' | 'tool_calls' | 'content_filter';
}

export interface ProviderAuthResult {
    success: boolean;
    error?: string;
}

/** Account information for multi-account providers */
export interface ProviderAccountInfo {
    /** Unique identifier for this account */
    id: string;
    /** Account email address */
    email?: string;
    /** Display label for the account */
    label?: string;
    /** Whether this account is currently rate limited */
    isRateLimited?: boolean;
    /** Timestamp when rate limit expires (ms since epoch) */
    rateLimitResetAt?: number;
}

export interface ProviderDefinition {
    /** Unique identifier for this provider */
    id: string;
    /** Display name */
    name: string;
    /** Icon URL or data URI */
    icon?: string;
    /** Description of the provider */
    description?: string;

    // =========================================================================
    // Authentication
    // =========================================================================

    /** Authentication type required by this provider */
    authType: 'none' | 'api-key' | 'oauth';

    /**
     * SDK type to use for this provider.
     * - 'openai': OpenAI SDK (default, uses /responses endpoint)
     * - 'google': Google Generative AI SDK (Gemini format)
     * - 'anthropic': Anthropic SDK
     *
     * This determines which AI SDK is used to create the language model.
     * Plugin's custom fetch wrapper will receive requests in the corresponding format.
     */
    sdkType?: 'openai' | 'google' | 'anthropic';

    /** Check if the provider is currently authenticated */
    isAuthenticated(): Promise<boolean>;

    /**
     * Start the authentication flow.
     * For OAuth: Opens browser, shows input dialog for code, etc.
     * For API key: Shows input dialog for API key.
     */
    authenticate?(): Promise<ProviderAuthResult>;

    /** Clear authentication credentials */
    logout?(): Promise<void>;

    // =========================================================================
    // Multi-Account Support (Optional)
    // =========================================================================

    /** Whether this provider supports multiple accounts */
    supportsMultiAccount?: boolean;

    /**
     * Get list of connected accounts.
     * Only available when supportsMultiAccount is true.
     */
    getAccounts?(): Promise<ProviderAccountInfo[]>;

    /**
     * Remove a specific account by ID.
     * Only available when supportsMultiAccount is true.
     */
    removeAccount?(accountId: string): Promise<void>;

    /**
     * Refresh quota information for all accounts.
     * Only available when supportsMultiAccount is true.
     */
    refreshQuotas?(): Promise<void>;

    // =========================================================================
    // Lifecycle
    // =========================================================================

    /**
     * Called when the provider is registered.
     * Use this to initialize token stores, load cached credentials, etc.
     */
    initialize?(context: ProviderInitContext): Promise<void>;

    /**
     * Called when the provider is unregistered.
     * Use this to clean up resources.
     */
    dispose?(): Promise<void>;

    // =========================================================================
    // Models
    // =========================================================================

    /** Get available models from this provider (may return cached data) */
    getModels(): Promise<ProviderModelInfo[]>;

    /**
     * Fetch fresh models from the provider's backend API.
     * Called when user clicks the "Fetch" button.
     * If not implemented, falls back to getModels().
     */
    fetchModels?(): Promise<ProviderModelInfo[]>;

    // =========================================================================
    // SDK Configuration (like opencode's loader pattern)
    // =========================================================================

    /**
     * Get SDK configuration for this provider.
     * Returns configuration that will be passed to AI SDK's createOpenAI/createAnthropic etc.
     *
     * The custom `fetch` function can intercept requests to:
     * - Add OAuth headers
     * - Transform request/response format
     * - Handle token refresh
     *
     * @example
     * ```typescript
     * async getSDKConfig() {
     *     const accessToken = await this.tokenStore.getValidAccessToken();
     *     return {
     *         apiKey: 'dummy-key',
     *         baseURL: 'https://chatgpt.com/backend-api/codex',
     *         fetch: async (url, init) => {
     *             // Transform request, add headers, etc.
     *             const headers = new Headers(init?.headers);
     *             headers.set('Authorization', `Bearer ${accessToken}`);
     *             return fetch(url, { ...init, headers });
     *         }
     *     };
     * }
     * ```
     */
    getSDKConfig(): Promise<ProviderSDKConfig>;
}

/** SDK configuration returned by plugin providers */
export interface ProviderSDKConfig {
    /** API key (can be a dummy value for OAuth providers) */
    apiKey: string;
    /** Base URL for the API */
    baseURL: string;
    /** Custom fetch function for request interception */
    fetch?: typeof globalThis.fetch;
    /** Additional headers to include in requests */
    headers?: Record<string, string>;
    /**
     * Whether to use OpenAI's Responses API instead of Chat Completions API.
     * Only applies when sdkType is 'openai'.
     * Set to true for providers that require the /responses endpoint (e.g., Codex).
     * @default false
     */
    useResponsesAPI?: boolean;
}

/** Context passed to provider's initialize method */
export interface ProviderInitContext {
    /** Secret storage for tokens and credentials */
    secrets: SecretStorage;
    /** Logger for this provider */
    logger: Logger;
    /** Storage for non-sensitive data */
    storage: Storage;
}

/** Registered provider with metadata */
export interface RegisteredProvider {
    /** The provider definition */
    definition: ProviderDefinition;
    /** ID of the plugin that registered this provider */
    pluginId: string;
    /** When the provider was registered */
    registeredAt: Date;
}

// ============================================================================
// Settings Types
// ============================================================================

export interface SettingsChangeEvent {
    key: string;
    oldValue: unknown;
    newValue: unknown;
}

// ============================================================================
// File Types
// ============================================================================

export interface FileStat {
    type: 'file' | 'directory' | 'symlink';
    size: number;
    mtime: number;
    ctime: number;
}

export type FileType = 'file' | 'directory' | 'symlink' | 'unknown';

export interface WorkspaceFolder {
    id: string;
    path: string;
    name: string;
}

export interface FileSystemWatcher extends Disposable {
    onDidCreate: Event<string>;
    onDidChange: Event<string>;
    onDidDelete: Event<string>;
}

// ============================================================================
// Terminal Types
// ============================================================================

export interface Terminal extends Disposable {
    name: string;
    show(): void;
    hide(): void;
    sendText(text: string): void;
    onDidClose: Event<void>;
}

export interface TerminalOptions {
    name?: string;
    cwd?: string;
    env?: Record<string, string>;
}

// ============================================================================
// Auth Types
// ============================================================================

export interface AuthSession {
    id: string;
    accessToken: string;
    scopes: string[];
    account: {
        id: string;
        label: string;
    };
}

// ============================================================================
// Plugin Context Interface
// ============================================================================

export interface PluginContext {
    // Plugin info
    readonly id: string;
    readonly extensionPath: string;
    readonly storagePath: string;
    readonly globalStoragePath: string;

    // Logging
    readonly logger: Logger;

    // Storage APIs
    readonly storage: {
        local: Storage;
        workspace: Storage;
        secrets: SecretStorage;
    };

    // Tool registration
    readonly tools: {
        register<TParams extends z.ZodType>(id: string, definition: ToolDefinition<TParams>): Disposable;
        unregister(id: string): void;
    };

    // Command registration
    readonly commands: {
        register(
            id: string,
            handlerOrOptions:
                | ((...args: unknown[]) => Promise<unknown> | unknown)
                | {
                      handler: (...args: unknown[]) => Promise<unknown> | unknown;
                      title?: string;
                      description?: string;
                  }
        ): Disposable;
        execute<T>(id: string, ...args: unknown[]): Promise<T>;
    };

    // Event system (hooks)
    readonly events: {
        on<T extends HookName>(hookName: T, handler: HookHandler<T>, options?: { priority?: number }): Disposable;
        once<T extends HookName>(hookName: T, handler: HookHandler<T>): Disposable;
    };

    // UI APIs
    readonly ui: {
        showNotification(message: string, options?: NotificationOptions): void;
        showError(message: string): void;
        showWarning(message: string): void;
        showQuickPick<T>(items: QuickPickItem<T>[], options?: QuickPickOptions): Promise<T | undefined>;
        showInputBox(options?: InputBoxOptions): Promise<string | undefined>;
        showConfirmDialog(message: string, options?: ConfirmOptions): Promise<boolean>;
        withProgress<T>(options: ProgressOptions, task: ProgressTask<T>): Promise<T>;
        createStatusBarItem(options: StatusBarItemOptions): StatusBarItem;
        openExternal(url: string): Promise<boolean>;
        /**
         * Start an OAuth flow with a local callback server.
         * Opens the browser to authUrl and waits for the callback on the specified port.
         * Returns the authorization code from the callback URL.
         */
        startOAuthFlow(options: {
            authUrl: string;
            callbackPort: number;
            callbackPath?: string; // defaults to '/auth/callback'
            timeout?: number; // defaults to 300000 (5 minutes)
        }): Promise<{ code: string; state?: string } | null>;
        readonly theme: {
            current: Theme;
            onChange: Event<Theme>;
            register(options: ThemeRegistrationOptions): Disposable;
            list(): PluginThemeInfo[];
            getDarkThemes(): PluginThemeInfo[];
            getLightThemes(): PluginThemeInfo[];
        };
    };

    // Chat APIs
    readonly chat: {
        listThreads(): Promise<Thread[]>;
        getThread(id: string): Promise<Thread | undefined>;
        getActiveThread(): Promise<Thread | undefined>;
        createThread(options?: { title?: string; model?: string }): Promise<Thread>;
        getMessages(threadId: string): Promise<Message[]>;
    };

    // Provider APIs
    readonly providers: {
        list(): Promise<Provider[]>;
        get(id: string): Promise<Provider | undefined>;
        register(provider: ProviderDefinition): Disposable;
    };

    // Workspace APIs
    readonly workspace: {
        readonly rootPath: string | undefined;
        readonly workspaceFolders: WorkspaceFolder[];
        readFile(filePath: string): Promise<Uint8Array>;
        writeFile(filePath: string, content: Uint8Array): Promise<void>;
        stat(filePath: string): Promise<FileStat>;
        readDirectory(dirPath: string): Promise<[string, FileType][]>;
        createFileSystemWatcher(pattern: string): FileSystemWatcher;
    };

    // Settings APIs
    readonly settings: {
        get<T>(key: string): T | undefined;
        get<T>(key: string, defaultValue: T): T;
        update(key: string, value: unknown): Promise<void>;
        onDidChange: Event<SettingsChangeEvent>;
    };

    // i18n
    readonly i18n: {
        t(key: string, params?: Record<string, unknown>): string;
        locale: string;
        onDidChangeLocale: Event<string>;
    };
}

// ============================================================================
// Plugin Context Implementation
// ============================================================================

interface PluginContextOptions {
    plugin: PluginInfo;
    checkPermission: (permission: PluginPermission) => boolean;
    requestPermission?: (permission: PluginPermission) => Promise<boolean>;
    getSettings: () => Record<string, unknown>;
    saveSettings: (settings: Record<string, unknown>) => Promise<void>;
    // Callbacks for integration with main app
    showNotification?: (message: string, options?: NotificationOptions) => void;
    listThreads?: () => Promise<Thread[]>;
    getThread?: (id: string) => Promise<Thread | undefined>;
    getMessages?: (threadId: string) => Promise<Message[]>;
    createThread?: (options?: { title?: string; model?: string }) => Promise<Thread>;
    getProviders?: () => Promise<Provider[]>;
}

export function createPluginContext(options: PluginContextOptions): PluginContext {
    const { plugin, checkPermission, getSettings, saveSettings } = options;

    const pluginStoragePath = path.join(app.getPath('userData'), 'plugin-storage', plugin.id);
    const globalStoragePath = path.join(app.getPath('userData'), 'plugin-global-storage', plugin.id);

    // Ensure storage directories exist
    fs.mkdirSync(pluginStoragePath, { recursive: true });
    fs.mkdirSync(globalStoragePath, { recursive: true });

    // Create logger
    const logger: Logger = {
        info: (message, ...args) => console.log(`[Plugin:${plugin.id}]`, message, ...args),
        warn: (message, ...args) => console.warn(`[Plugin:${plugin.id}]`, message, ...args),
        error: (message, ...args) => console.error(`[Plugin:${plugin.id}]`, message, ...args),
        debug: (message, ...args) => console.debug(`[Plugin:${plugin.id}]`, message, ...args),
    };

    // Create file-based storage
    const createFileStorage = (basePath: string): Storage => {
        const dataFile = path.join(basePath, 'storage.json');
        let cache: Record<string, unknown> = {};

        // Load existing data
        if (fs.existsSync(dataFile)) {
            try {
                cache = JSON.parse(fs.readFileSync(dataFile, 'utf-8'));
            } catch {
                cache = {};
            }
        }

        const save = () => {
            fs.writeFileSync(dataFile, JSON.stringify(cache, null, 2));
        };

        return {
            async get<T>(key: string, defaultValue?: T): Promise<T | undefined> {
                const value = cache[key];
                return (value !== undefined ? value : defaultValue) as T;
            },
            async set(key: string, value: unknown): Promise<void> {
                cache[key] = value;
                save();
            },
            async delete(key: string): Promise<void> {
                delete cache[key];
                save();
            },
            async keys(): Promise<string[]> {
                return Object.keys(cache);
            },
            async clear(): Promise<void> {
                cache = {};
                save();
            },
        };
    };

    // Create secret storage (using Electron's safeStorage would be ideal)
    const createSecretStorage = (basePath: string): SecretStorage => {
        const secretsFile = path.join(basePath, 'secrets.json');
        let secrets: Record<string, string> = {};

        if (fs.existsSync(secretsFile)) {
            try {
                secrets = JSON.parse(fs.readFileSync(secretsFile, 'utf-8'));
            } catch {
                secrets = {};
            }
        }

        const save = () => {
            fs.writeFileSync(secretsFile, JSON.stringify(secrets, null, 2));
        };

        return {
            async get(key: string): Promise<string | undefined> {
                return secrets[key];
            },
            async set(key: string, value: string): Promise<void> {
                secrets[key] = value;
                save();
            },
            async delete(key: string): Promise<void> {
                delete secrets[key];
                save();
            },
        };
    };

    // Tool registry
    const registeredTools = new Map<string, ToolDefinition>();

    // Command registry
    const registeredCommands = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();

    // Event listeners for cleanup
    const eventListeners: Disposable[] = [];

    // Theme change listeners
    const themeChangeListeners: EventCallback<Theme>[] = [];

    // Settings change listeners
    const settingsChangeListeners: EventCallback<SettingsChangeEvent>[] = [];

    // Locale change listeners
    const localeChangeListeners: EventCallback<string>[] = [];

    const context: PluginContext = {
        id: plugin.id,
        extensionPath: plugin.sourcePath,
        storagePath: pluginStoragePath,
        globalStoragePath,

        logger,

        storage: {
            local: createFileStorage(pluginStoragePath),
            workspace: createFileStorage(path.join(pluginStoragePath, 'workspace')),
            secrets: createSecretStorage(pluginStoragePath),
        },

        tools: {
            register<TParams extends z.ZodType>(id: string, definition: ToolDefinition<TParams>): Disposable {
                if (!checkPermission('tools:register')) {
                    throw new Error(`Plugin ${plugin.id} does not have permission to register tools`);
                }

                const fullId = `${plugin.id}.${id}`;

                // Register to local registry (for backward compatibility)
                registeredTools.set(fullId, definition as unknown as ToolDefinition);

                // Register to global registry (for AI model integration)
                globalPluginToolRegistry.set(fullId, {
                    id: fullId,
                    pluginId: plugin.id,
                    description: definition.description,
                    parameters: definition.parameters,
                    execute: definition.execute as (params: unknown, context: ToolContext) => Promise<unknown>,
                });

                logger.info(`Registered tool: ${fullId}`);

                return {
                    dispose: () => {
                        registeredTools.delete(fullId);
                        globalPluginToolRegistry.delete(fullId);
                        logger.info(`Unregistered tool: ${fullId}`);
                    },
                };
            },
            unregister(id: string): void {
                const fullId = `${plugin.id}.${id}`;
                registeredTools.delete(fullId);
                globalPluginToolRegistry.delete(fullId);
            },
        },

        commands: {
            register(
                id: string,
                handlerOrOptions:
                    | ((...args: unknown[]) => Promise<unknown> | unknown)
                    | {
                          handler: (...args: unknown[]) => Promise<unknown> | unknown;
                          title?: string;
                          description?: string;
                      }
            ): Disposable {
                const fullId = `${plugin.id}.${id}`;

                // Support both simple handler and options object
                const isOptions = typeof handlerOrOptions === 'object' && 'handler' in handlerOrOptions;
                const handler = isOptions ? handlerOrOptions.handler : handlerOrOptions;
                const title = isOptions ? handlerOrOptions.title : undefined;
                const description = isOptions ? handlerOrOptions.description : undefined;

                registeredCommands.set(fullId, handler);
                globalCommandRegistry.set(fullId, handler);
                globalCommandMetadata.set(fullId, {
                    id: fullId,
                    pluginId: plugin.id,
                    title,
                    description,
                    handler,
                });
                logger.info(`Registered command: ${fullId}${title ? ` (${title})` : ''}`);

                return {
                    dispose: () => {
                        registeredCommands.delete(fullId);
                        globalCommandRegistry.delete(fullId);
                        globalCommandMetadata.delete(fullId);
                        logger.info(`Unregistered command: ${fullId}`);
                    },
                };
            },
            async execute<T>(id: string, ...args: unknown[]): Promise<T> {
                // Try to find handler in order:
                // 1. Direct lookup with provided id
                // 2. Lookup with plugin prefix (plugin.id + id)
                // 3. Global registry with provided id
                // 4. Global registry with plugin prefix
                const fullId = `${plugin.id}.${id}`;
                const handler =
                    registeredCommands.get(id) || registeredCommands.get(fullId) || globalCommandRegistry.get(id) || globalCommandRegistry.get(fullId);
                if (!handler) {
                    throw new Error(`Command not found: ${id}`);
                }
                return (await handler(...args)) as T;
            },
        },

        events: {
            on<T extends HookName>(hookName: T, handler: HookHandler<T>, opts?: { priority?: number }): Disposable {
                const disposable = pluginHooks.register(plugin.id, hookName, handler, opts);
                eventListeners.push(disposable);
                return disposable;
            },
            once<T extends HookName>(hookName: T, handler: HookHandler<T>): Disposable {
                const wrapper: HookHandler<T> = async (input, output) => {
                    disposable.dispose();
                    return handler(input, output);
                };
                const disposable = pluginHooks.register(plugin.id, hookName, wrapper);
                eventListeners.push(disposable);
                return disposable;
            },
        },

        ui: {
            showNotification(message: string, notificationOptions?: NotificationOptions): void {
                if (!checkPermission('notifications')) {
                    logger.warn('Missing notification permission');
                    return;
                }
                // Send notification to all windows via IPC
                const allWindows = BrowserWindow.getAllWindows();
                const request = {
                    message,
                    type: notificationOptions?.type || 'info',
                    duration: notificationOptions?.duration,
                };
                for (const window of allWindows) {
                    if (!window.isDestroyed()) {
                        window.webContents.send('plugin-notification-show', request);
                    }
                }
            },
            showError(message: string): void {
                this.showNotification(message, { type: 'error' });
            },
            showWarning(message: string): void {
                this.showNotification(message, { type: 'warning' });
            },
            async showQuickPick<T>(items: QuickPickItem<T>[], quickPickOptions?: QuickPickOptions): Promise<T | undefined> {
                logger.info('showQuickPick called with options:', quickPickOptions);

                // Ensure IPC handler is registered
                ensureQuickPickHandler();

                return new Promise(resolve => {
                    const requestId = `quick-pick-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                    logger.info(`showQuickPick requestId: ${requestId}`);

                    // Store resolve function
                    pendingQuickPickRequests.set(requestId, resolve);

                    // Send request to all windows
                    const allWindows = BrowserWindow.getAllWindows();
                    logger.info(`showQuickPick sending to ${allWindows.length} windows`);

                    const request = {
                        requestId,
                        items: items.map(item => ({
                            label: item.label,
                            description: item.description,
                            detail: item.detail,
                            value: item.value,
                        })),
                        title: quickPickOptions?.title,
                        placeholder: quickPickOptions?.placeholder,
                        canSelectMany: quickPickOptions?.canSelectMany,
                    };

                    if (allWindows.length > 0) {
                        for (const window of allWindows) {
                            if (!window.isDestroyed()) {
                                logger.info(`Sending plugin-quick-pick-show to window ${window.id}`);
                                window.webContents.send('plugin-quick-pick-show', request);
                            }
                        }
                    } else {
                        logger.warn('No windows available for showQuickPick');
                        pendingQuickPickRequests.delete(requestId);
                        resolve(undefined);
                    }
                });
            },
            async showInputBox(inputBoxOptions?: InputBoxOptions): Promise<string | undefined> {
                logger.info('showInputBox called with options:', inputBoxOptions);

                // Ensure IPC handler is registered
                ensureInputBoxHandler();

                return new Promise(resolve => {
                    const requestId = `input-box-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                    logger.info(`showInputBox requestId: ${requestId}`);

                    // Store resolve function
                    pendingInputBoxRequests.set(requestId, resolve);

                    // Send request to all windows - one of them (likely settings window) will show the modal
                    const allWindows = BrowserWindow.getAllWindows();
                    logger.info(`showInputBox sending to ${allWindows.length} windows`);

                    const request = {
                        requestId,
                        title: inputBoxOptions?.title,
                        prompt: inputBoxOptions?.prompt,
                        placeholder: inputBoxOptions?.placeholder,
                        value: inputBoxOptions?.value,
                        password: inputBoxOptions?.password,
                    };

                    if (allWindows.length > 0) {
                        // Send to all windows - the focused one or the one with the settings page will show it
                        for (const window of allWindows) {
                            if (!window.isDestroyed()) {
                                logger.info(`Sending plugin-input-box-show to window ${window.id}`);
                                window.webContents.send('plugin-input-box-show', request);
                            }
                        }
                    } else {
                        // No window available, resolve with undefined
                        logger.warn('No windows available for showInputBox');
                        pendingInputBoxRequests.delete(requestId);
                        resolve(undefined);
                    }
                });
            },
            async showConfirmDialog(message: string, confirmOptions?: ConfirmOptions): Promise<boolean> {
                logger.info('showConfirmDialog called with message:', message);

                // Ensure IPC handler is registered
                ensureConfirmDialogHandler();

                return new Promise(resolve => {
                    const requestId = `confirm-dialog-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                    logger.info(`showConfirmDialog requestId: ${requestId}`);

                    // Store resolve function
                    pendingConfirmDialogRequests.set(requestId, resolve);

                    // Send request to all windows
                    const allWindows = BrowserWindow.getAllWindows();
                    logger.info(`showConfirmDialog sending to ${allWindows.length} windows`);

                    const request = {
                        requestId,
                        message,
                        title: confirmOptions?.title,
                        confirmLabel: confirmOptions?.confirmLabel,
                        cancelLabel: confirmOptions?.cancelLabel,
                        type: confirmOptions?.type,
                    };

                    if (allWindows.length > 0) {
                        for (const window of allWindows) {
                            if (!window.isDestroyed()) {
                                logger.info(`Sending plugin-confirm-dialog-show to window ${window.id}`);
                                window.webContents.send('plugin-confirm-dialog-show', request);
                            }
                        }
                    } else {
                        logger.warn('No windows available for showConfirmDialog');
                        pendingConfirmDialogRequests.delete(requestId);
                        resolve(false);
                    }
                });
            },
            async withProgress<T>(progressOptions: ProgressOptions, task: ProgressTask<T>): Promise<T> {
                logger.info(`Progress: ${progressOptions.title}`);
                const progress = {
                    report: (value: ProgressReport) => {
                        logger.info(`Progress update: ${value.message || ''} ${value.increment || ''}%`);
                    },
                };
                const token = { isCancellationRequested: false };
                return task(progress, token);
            },
            createStatusBarItem(statusBarOptions: StatusBarItemOptions): StatusBarItem {
                return statusBarManager.createItem(plugin.id, statusBarOptions);
            },
            async openExternal(url: string): Promise<boolean> {
                logger.info(`openExternal called with URL: ${url}`);
                try {
                    await shell.openExternal(url);
                    logger.info('openExternal succeeded');
                    return true;
                } catch (error) {
                    logger.error('Failed to open external URL:', error);
                    return false;
                }
            },
            async startOAuthFlow(oauthOptions: {
                authUrl: string;
                callbackPort: number;
                callbackPath?: string;
                timeout?: number;
            }): Promise<{ code: string; state?: string } | null> {
                const { authUrl, callbackPort, callbackPath = '/auth/callback', timeout = 300000 } = oauthOptions;
                logger.info(`Starting OAuth flow on port ${callbackPort}`);

                return new Promise(resolve => {
                    let server: http.Server | null = null;
                    let timeoutId: NodeJS.Timeout | null = null;
                    let isResolved = false;
                    const sockets = new Set<import('net').Socket>();

                    const cleanup = () => {
                        if (timeoutId) {
                            clearTimeout(timeoutId);
                            timeoutId = null;
                        }
                        if (server) {
                            const serverToClose = server;
                            server = null;
                            // Destroy all active connections first
                            for (const socket of sockets) {
                                socket.destroy();
                            }
                            sockets.clear();
                            // Close the server (async but we don't need to wait)
                            serverToClose.close();
                        }
                    };

                    const safeResolve = (value: { code: string; state?: string } | null) => {
                        if (!isResolved) {
                            isResolved = true;
                            cleanup();
                            resolve(value);
                        }
                    };

                    // Set timeout
                    timeoutId = setTimeout(() => {
                        logger.warn('OAuth flow timed out');
                        safeResolve(null);
                    }, timeout);

                    // Create HTTP server for callback
                    server = http.createServer((req, res) => {
                        const url = new URL(req.url || '/', `http://localhost:${callbackPort}`);

                        // Only handle the callback path
                        if (url.pathname !== callbackPath) {
                            res.writeHead(404);
                            res.end('Not Found');
                            return;
                        }

                        const code = url.searchParams.get('code');
                        const state = url.searchParams.get('state');
                        const error = url.searchParams.get('error');

                        if (error) {
                            logger.error(`OAuth error: ${error}`);
                            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                            res.end(`
                                <!DOCTYPE html>
                                <html>
                                <head><title>Authorization Failed</title></head>
                                <body style="font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #1a1a1a; color: #fff;">
                                    <div style="text-align: center;">
                                        <h1 style="color: #ef4444;">Authorization Failed</h1>
                                        <p>Error: ${error}</p>
                                        <p>You can close this window.</p>
                                    </div>
                                </body>
                                </html>
                            `);
                            safeResolve(null);
                            return;
                        }

                        if (!code) {
                            res.writeHead(400);
                            res.end('Missing authorization code');
                            return;
                        }

                        logger.info('OAuth callback received with code');

                        // Send success page
                        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                        res.end(`
                            <!DOCTYPE html>
                            <html>
                            <head><title>Authorization Successful</title></head>
                            <body style="font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #1a1a1a; color: #fff;">
                                <div style="text-align: center;">
                                    <h1 style="color: #22c55e;">✓ Authorization Successful</h1>
                                    <p>You can close this window and return to Alma.</p>
                                </div>
                            </body>
                            </html>
                        `);

                        safeResolve({ code, state: state || undefined });
                    });

                    server.on('error', err => {
                        logger.error('OAuth server error:', err);
                        safeResolve(null);
                    });

                    // Track all connections so we can destroy them on cleanup
                    server.on('connection', socket => {
                        sockets.add(socket);
                        socket.on('close', () => {
                            sockets.delete(socket);
                        });
                    });

                    server.listen(callbackPort, '127.0.0.1', () => {
                        logger.info(`OAuth callback server listening on port ${callbackPort}`);

                        // Open browser to auth URL
                        shell.openExternal(authUrl).catch(err => {
                            logger.error('Failed to open browser:', err);
                            safeResolve(null);
                        });
                    });
                });
            },
            theme: {
                current: { id: 'default', name: 'Default', type: 'dark' },
                onChange: (listener: EventCallback<Theme>): Disposable => {
                    themeChangeListeners.push(listener);
                    return {
                        dispose: () => {
                            const idx = themeChangeListeners.indexOf(listener);
                            if (idx !== -1) themeChangeListeners.splice(idx, 1);
                        },
                    };
                },
                register(themeOptions: ThemeRegistrationOptions): Disposable {
                    const themeId = `${plugin.id}:${themeOptions.name}`;
                    const fullTheme: PluginTheme = {
                        id: themeId,
                        pluginId: plugin.id,
                        name: themeOptions.name,
                        displayName: themeOptions.displayName,
                        type: themeOptions.type,
                        colors: themeOptions.colors,
                        description: themeOptions.description,
                        author: typeof plugin.author === 'string' ? plugin.author : plugin.author.name,
                    };
                    themeManager.registerTheme(fullTheme);
                    logger.info(`Registered theme: ${themeOptions.displayName}`);

                    return {
                        dispose: () => {
                            themeManager.unregisterTheme(themeId);
                            logger.info(`Unregistered theme: ${themeOptions.displayName}`);
                        },
                    };
                },
                list(): PluginThemeInfo[] {
                    return themeManager.getThemeInfoList();
                },
                getDarkThemes(): PluginThemeInfo[] {
                    return themeManager.getDarkThemes();
                },
                getLightThemes(): PluginThemeInfo[] {
                    return themeManager.getLightThemes();
                },
            },
        },

        chat: {
            async listThreads(): Promise<Thread[]> {
                if (!checkPermission('chat:read')) {
                    throw new Error('Missing chat:read permission');
                }
                return (await options.listThreads?.()) || [];
            },
            async getThread(id: string): Promise<Thread | undefined> {
                if (!checkPermission('chat:read')) {
                    throw new Error('Missing chat:read permission');
                }
                return options.getThread?.(id);
            },
            async getActiveThread(): Promise<Thread | undefined> {
                // TODO: Implement
                return undefined;
            },
            async createThread(threadOptions?: { title?: string; model?: string }): Promise<Thread> {
                if (!checkPermission('chat:write')) {
                    throw new Error('Missing chat:write permission');
                }
                const thread = await options.createThread?.(threadOptions);
                if (!thread) {
                    throw new Error('Failed to create thread');
                }
                return thread;
            },
            async getMessages(threadId: string): Promise<Message[]> {
                if (!checkPermission('chat:read')) {
                    throw new Error('Missing chat:read permission');
                }
                return (await options.getMessages?.(threadId)) || [];
            },
        },

        providers: {
            async list(): Promise<Provider[]> {
                return (await options.getProviders?.()) || [];
            },
            async get(id: string): Promise<Provider | undefined> {
                const providers = await this.list();
                return providers.find(p => p.id === id);
            },
            register(provider: ProviderDefinition): Disposable {
                if (!checkPermission('providers:manage')) {
                    throw new Error('Missing providers:manage permission');
                }

                // Create init context for the provider
                const providerStoragePath = path.join(pluginStoragePath, 'providers', provider.id);
                fs.mkdirSync(providerStoragePath, { recursive: true });

                const initContext: ProviderInitContext = {
                    secrets: createSecretStorage(providerStoragePath),
                    logger: {
                        info: (message, ...args) => console.log(`[Provider:${provider.id}]`, message, ...args),
                        warn: (message, ...args) => console.warn(`[Provider:${provider.id}]`, message, ...args),
                        error: (message, ...args) => console.error(`[Provider:${provider.id}]`, message, ...args),
                        debug: (message, ...args) => console.debug(`[Provider:${provider.id}]`, message, ...args),
                    },
                    storage: createFileStorage(providerStoragePath),
                };

                // Register asynchronously but return synchronous Disposable
                let disposeFunc: (() => Promise<void>) | null = null;

                // Start registration (async)
                providerRegistry
                    .register(plugin.id, provider, initContext)
                    .then(disposable => {
                        disposeFunc = disposable.dispose as () => Promise<void>;
                        logger.info(`Provider '${provider.name}' registered successfully`);
                    })
                    .catch(error => {
                        logger.error(`Failed to register provider '${provider.name}':`, error);
                    });

                return {
                    dispose: () => {
                        if (disposeFunc) {
                            disposeFunc().catch(error => {
                                logger.error(`Error disposing provider '${provider.id}':`, error);
                            });
                        } else {
                            // If registration hasn't completed yet, unregister by ID
                            const providerId = `plugin:${plugin.id}:${provider.id}`;
                            providerRegistry.unregister(providerId).catch(error => {
                                logger.error(`Error unregistering provider '${provider.id}':`, error);
                            });
                        }
                    },
                };
            },
        },

        workspace: {
            rootPath: undefined,
            workspaceFolders: [],
            async readFile(filePath: string): Promise<Uint8Array> {
                if (!checkPermission('filesystem:read')) {
                    throw new Error('Missing filesystem:read permission');
                }
                return fs.promises.readFile(filePath);
            },
            async writeFile(filePath: string, content: Uint8Array): Promise<void> {
                if (!checkPermission('filesystem:write')) {
                    throw new Error('Missing filesystem:write permission');
                }
                await fs.promises.writeFile(filePath, content);
            },
            async stat(filePath: string): Promise<FileStat> {
                if (!checkPermission('filesystem:read')) {
                    throw new Error('Missing filesystem:read permission');
                }
                const stats = await fs.promises.stat(filePath);
                return {
                    type: stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'file',
                    size: stats.size,
                    mtime: stats.mtimeMs,
                    ctime: stats.ctimeMs,
                };
            },
            async readDirectory(dirPath: string): Promise<[string, FileType][]> {
                if (!checkPermission('filesystem:read')) {
                    throw new Error('Missing filesystem:read permission');
                }
                const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
                return entries.map(entry => [entry.name, entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file']);
            },
            createFileSystemWatcher(pattern: string): FileSystemWatcher {
                void pattern;
                // TODO: Implement file watcher
                const listeners = {
                    create: [] as EventCallback<string>[],
                    change: [] as EventCallback<string>[],
                    delete: [] as EventCallback<string>[],
                };
                return {
                    onDidCreate: (listener: EventCallback<string>) => {
                        listeners.create.push(listener);
                        return {
                            dispose: () => {
                                const idx = listeners.create.indexOf(listener);
                                if (idx !== -1) listeners.create.splice(idx, 1);
                            },
                        };
                    },
                    onDidChange: (listener: EventCallback<string>) => {
                        listeners.change.push(listener);
                        return {
                            dispose: () => {
                                const idx = listeners.change.indexOf(listener);
                                if (idx !== -1) listeners.change.splice(idx, 1);
                            },
                        };
                    },
                    onDidDelete: (listener: EventCallback<string>) => {
                        listeners.delete.push(listener);
                        return {
                            dispose: () => {
                                const idx = listeners.delete.indexOf(listener);
                                if (idx !== -1) listeners.delete.splice(idx, 1);
                            },
                        };
                    },
                    dispose: () => {
                        listeners.create = [];
                        listeners.change = [];
                        listeners.delete = [];
                    },
                };
            },
        },

        settings: {
            get<T>(key: string, defaultValue?: T): T | undefined {
                // Plugin's own settings don't require permission
                // settings:read permission is only for accessing app-wide settings
                const settings = getSettings();
                const value = settings[key];
                return (value !== undefined ? value : defaultValue) as T;
            },
            async update(key: string, value: unknown): Promise<void> {
                if (!checkPermission('settings:write')) {
                    throw new Error('Missing settings:write permission');
                }
                const settings = getSettings();
                const oldValue = settings[key];
                settings[key] = value;
                await saveSettings(settings);
                // Notify listeners
                settingsChangeListeners.forEach(listener => {
                    listener({ key, oldValue, newValue: value });
                });
            },
            onDidChange: (listener: EventCallback<SettingsChangeEvent>): Disposable => {
                settingsChangeListeners.push(listener);
                return {
                    dispose: () => {
                        const idx = settingsChangeListeners.indexOf(listener);
                        if (idx !== -1) settingsChangeListeners.splice(idx, 1);
                    },
                };
            },
        },

        i18n: {
            t(key: string, params?: Record<string, unknown>): string {
                void params;
                // TODO: Implement i18n
                return key;
            },
            locale: 'en',
            onDidChangeLocale: (listener: EventCallback<string>): Disposable => {
                localeChangeListeners.push(listener);
                return {
                    dispose: () => {
                        const idx = localeChangeListeners.indexOf(listener);
                        if (idx !== -1) localeChangeListeners.splice(idx, 1);
                    },
                };
            },
        },
    };

    return context;
}
