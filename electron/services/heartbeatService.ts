/**
 * Heartbeat Service
 *
 * Periodically triggers agent turns in the main session at a configurable interval.
 * The agent reads HEARTBEAT.md from workspace and checks on things.
 * If nothing needs attention, agent replies HEARTBEAT_OK (suppressed from Telegram).
 * If something needs attention, deliver the alert to Telegram.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { databaseService } from '../database-sqlite';
import { WebSocket } from 'ws';

export interface GroupPatrolConfig {
    enabled: boolean; // default true (when heartbeat is enabled)
    cooldownMinutes: number; // min time between proactive replies per group, default 15
    quietMinutes: number; // only patrol if last message was > N min ago with no reply, default 5
    maxGroupsPerTick: number; // max groups to respond to per heartbeat tick, default 2
}

export interface HeartbeatConfig {
    enabled: boolean;
    intervalMinutes: number; // default 30
    activeHoursStart: number; // 0-23, default 8
    activeHoursEnd: number; // 0-23, default 23
    targetChatId?: string; // Telegram chat ID to deliver alerts to
    prompt?: string; // Custom heartbeat prompt (overrides default)
    groupPatrol?: GroupPatrolConfig; // Proactive group chat monitoring
}

const DEFAULT_GROUP_PATROL_CONFIG: GroupPatrolConfig = {
    enabled: true,
    cooldownMinutes: 15,
    quietMinutes: 2,
    maxGroupsPerTick: 2,
};

const DEFAULT_HEARTBEAT_CONFIG: HeartbeatConfig = {
    enabled: false,
    intervalMinutes: 30,
    activeHoursStart: 8,
    activeHoursEnd: 23,
    groupPatrol: DEFAULT_GROUP_PATROL_CONFIG,
};

const DEFAULT_HEARTBEAT_PROMPT =
    'Read HEARTBEAT.md if it exists (at ~/.config/alma/HEARTBEAT.md). Follow it strictly. Do not infer or repeat old tasks from prior chats.\n\nIMPORTANT: Reply HEARTBEAT_OK if nothing needs the user\'s personal attention — this includes cases where you handled things yourself (e.g., replied to group chats). Only reply with an alert (non-HEARTBEAT_OK) when the user personally needs to know or act on something. Do NOT report routine status like "I replied to groups" or "HEARTBEAT.md not found" — those are internal and should be HEARTBEAT_OK.';

export class HeartbeatService {
    private timer: ReturnType<typeof setInterval> | null = null;
    private config: HeartbeatConfig = { ...DEFAULT_HEARTBEAT_CONFIG };
    private port: number;
    private ws: WebSocket | null = null;
    private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private lastHeartbeatTime: number = 0;
    // Callback to send messages to Telegram
    private sendToTelegram: ((chatId: string, text: string) => Promise<void>) | null = null;
    // Callback to get group chat status from TelegramBot
    private getDefaultWorkspaceId(): string | undefined {
        try {
            const settingsResult = databaseService.getSettings();
            if (settingsResult?.settingsData) {
                const settings = JSON.parse(settingsResult.settingsData);
                const id = settings?.general?.defaultWorkspaceId;
                if (id && databaseService.getWorkspaceById(id)) return id;
            }
            return databaseService.getOrCreateDefaultWorkspace().id;
        } catch {
            return undefined;
        }
    }

    private getGroupStatus:
        | (() => Array<{
              chatId: number;
              skippedCount: number;
              recentMessages: Array<{ from: string; text: string; isBot: boolean; timestamp: number }>;
              lastBotReply: number | null;
              minutesSinceLastBotReply: number | null;
              minutesSinceLastMessage: number | null;
          }>)
        | null = null;

    // Track last proactive patrol reply time per group
    private lastPatrolReply: Map<number, number> = new Map();

    constructor(port: number) {
        this.port = port;
    }

    /**
     * Load heartbeat config from app_settings.
     */
    loadConfig(): HeartbeatConfig {
        try {
            const settingsRow = databaseService.getSettings();
            if (settingsRow) {
                const settings = JSON.parse(settingsRow.settingsData);
                if (settings?.heartbeat) {
                    this.config = { ...DEFAULT_HEARTBEAT_CONFIG, ...settings.heartbeat };
                }
            }
        } catch (err) {
            console.error('[Heartbeat] Failed to load config:', err);
        }
        return this.config;
    }

    /**
     * Save heartbeat config to app_settings.
     */
    saveConfig(config: Partial<HeartbeatConfig>): void {
        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            settings.heartbeat = { ...this.config, ...config };
            databaseService.saveSettings(JSON.stringify(settings));
            this.config = settings.heartbeat;
        } catch (err) {
            console.error('[Heartbeat] Failed to save config:', err);
        }
    }

    /**
     * Set callback for sending messages to Telegram.
     */
    setSendToTelegram(fn: (chatId: string, text: string) => Promise<void>): void {
        this.sendToTelegram = fn;
    }

    setGetGroupStatus(fn: typeof this.getGroupStatus): void {
        this.getGroupStatus = fn;
    }

    /**
     * Start the heartbeat service.
     */
    start(): void {
        this.loadConfig();

        if (!this.config.enabled) {
            console.log('[Heartbeat] Disabled, not starting');
            return;
        }

        // Ensure HEARTBEAT.md exists in workspace
        this.ensureHeartbeatMd();

        // Connect WebSocket to trigger agent turns
        this.connectWebSocket();

        const intervalMs = this.config.intervalMinutes * 60 * 1000;
        this.timer = setInterval(() => this.tick(), intervalMs);
        console.log(`[Heartbeat] Started (every ${this.config.intervalMinutes}m, active ${this.config.activeHoursStart}-${this.config.activeHoursEnd})`);
    }

    /**
     * Stop the heartbeat service.
     */
    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.wsReconnectTimer) {
            clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = null;
        }
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        console.log('[Heartbeat] Stopped');
    }

    /**
     * Restart with potentially updated config.
     */
    restart(): void {
        this.stop();
        this.start();
    }

    /**
     * Check if current hour is within active hours.
     */
    private isActiveHour(): boolean {
        const hour = new Date().getHours();
        if (this.config.activeHoursStart <= this.config.activeHoursEnd) {
            return hour >= this.config.activeHoursStart && hour < this.config.activeHoursEnd;
        }
        // Wraps around midnight (e.g., 22-6)
        return hour >= this.config.activeHoursStart || hour < this.config.activeHoursEnd;
    }

    /**
     * Connect to Alma's WebSocket to trigger agent turns and listen for responses.
     */
    private connectWebSocket(): void {
        if (this.ws) {
            this.ws.close();
        }

        this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws/threads`);

        this.ws.on('open', () => {
            console.log('[Heartbeat] WebSocket connected');
        });

        this.ws.on('message', data => {
            try {
                const msg = JSON.parse(data.toString());
                this.handleWsMessage(msg);
            } catch {
                // ignore parse errors
            }
        });

        this.ws.on('close', () => {
            this.scheduleReconnect();
        });

        this.ws.on('error', () => {
            // error logged by close handler
        });
    }

    private scheduleReconnect(): void {
        if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
        this.wsReconnectTimer = setTimeout(() => this.connectWebSocket(), 5000);
    }

    // Track the threadId of the current heartbeat generation
    private activeHeartbeatThreadId: string | null = null;
    // Dedup: track last alert text to avoid spamming the same error
    private lastAlertText: string | null = null;
    private lastAlertCount = 0;

    /**
     * Handle WebSocket messages - watch for heartbeat generation completion.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private handleWsMessage(msg: { type: string; data: any }): void {
        if (msg.type === 'generation_completed' && msg.data?.threadId === this.activeHeartbeatThreadId) {
            this.handleHeartbeatResponse(msg.data.threadId);
            this.activeHeartbeatThreadId = null;
        }
    }

    /**
     * After heartbeat generation completes, check the response.
     * If HEARTBEAT_OK, suppress. Otherwise, deliver to Telegram.
     */
    private async handleHeartbeatResponse(threadId: string): Promise<void> {
        try {
            const messages = databaseService.getMessagesByThreadId(threadId);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const lastAssistant = [...messages].reverse().find((m: any) => {
                const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                return msg.role === 'assistant';
            });

            if (!lastAssistant) return;

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const parsed = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : (lastAssistant as any).message;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const textParts = (parsed.parts || []).filter((p: any) => p.type === 'text').map((p: any) => p.text);
            const responseText = textParts.join('\n').trim();

            if (responseText.includes('HEARTBEAT_OK')) {
                console.log('[Heartbeat] OK - nothing needs attention');
                return;
            }

            // Filter out routine reports that don't need user attention.
            // Only alert for things that truly require the user's action.
            // If the heartbeat already handled things (sent group messages, checked status, etc.),
            // there's no need to also spam the owner with a report.
            const isRoutineReport =
                responseText.includes('alma group send') ||
                responseText.includes('已经在群') ||
                responseText.includes('HEARTBEAT.md') ||
                responseText.includes('没找到') ||
                responseText.includes('没有需要') ||
                responseText.includes('已经用 Bash') ||
                responseText.includes('已经回') ||
                responseText.includes('我回了') ||
                responseText.includes('我刚在群') ||
                /^[^]{0,50}(回了|发了|处理了|检查了)/m.test(responseText);
            if (isRoutineReport) {
                console.log('[Heartbeat] Routine report, suppressing alert:', responseText.substring(0, 100));
                return;
            }

            // Dedup: don't send the same alert repeatedly
            const alertKey = responseText.substring(0, 200);
            if (alertKey === this.lastAlertText) {
                this.lastAlertCount++;
                if (this.lastAlertCount >= 3) {
                    console.log(`[Heartbeat] Suppressing duplicate alert (${this.lastAlertCount}x):`, alertKey.substring(0, 80));
                    return;
                }
            } else {
                this.lastAlertText = alertKey;
                this.lastAlertCount = 1;
            }

            // Something needs attention - deliver to Telegram
            if (this.sendToTelegram && this.config.targetChatId) {
                const alertText = `💓 Heartbeat Alert:\n\n${responseText}`;
                const truncated = alertText.length > 4000 ? alertText.substring(0, 4000) + '\n\n... (truncated)' : alertText;
                await this.sendToTelegram(this.config.targetChatId, truncated);
                console.log('[Heartbeat] Alert delivered to Telegram');
            } else {
                console.log('[Heartbeat] Alert (no Telegram target configured):', responseText.substring(0, 100));
            }
        } catch (err) {
            console.error('[Heartbeat] Failed to process response:', err);
        }
    }

    /**
     * Execute a heartbeat tick - trigger an agent turn.
     */
    private async tick(): Promise<void> {
        if (!this.isActiveHour()) {
            console.log('[Heartbeat] Outside active hours, skipping');
            return;
        }

        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            console.log('[Heartbeat] WebSocket not connected, skipping');
            return;
        }

        this.lastHeartbeatTime = Date.now();

        // Find the heartbeat thread (or create one)
        const threadId = this.getOrCreateHeartbeatThread();
        if (!threadId) return;

        // Read HEARTBEAT.md from global config directory (~/.config/alma/)
        let heartbeatMd = '';
        try {
            const heartbeatPath = path.join(this.getGlobalConfigDir(), 'HEARTBEAT.md');
            if (fs.existsSync(heartbeatPath)) {
                heartbeatMd = fs.readFileSync(heartbeatPath, 'utf-8');
            }
        } catch {
            // ignore
        }

        const prompt = this.config.prompt || DEFAULT_HEARTBEAT_PROMPT;
        // Gather group chat status for heartbeat context (with patrol filtering)
        const patrolConfig = { ...DEFAULT_GROUP_PATROL_CONFIG, ...this.config.groupPatrol };
        let groupStatusText = '';
        if (this.getGroupStatus && patrolConfig.enabled) {
            try {
                const groups = this.getGroupStatus();
                const now = Date.now();
                const cooldownMs = patrolConfig.cooldownMinutes * 60 * 1000;

                // Filter groups that need attention
                const eligibleGroups = groups.filter(g => {
                    // Must have recent activity
                    if (g.recentMessages.length === 0 && g.skippedCount === 0) return false;
                    // Check patrol cooldown per group
                    const lastPatrol = this.lastPatrolReply.get(g.chatId) || 0;
                    if (now - lastPatrol < cooldownMs) return false;
                    // Check quiet period — last message must be old enough that nobody responded
                    if (g.minutesSinceLastMessage !== null && g.minutesSinceLastMessage < patrolConfig.quietMinutes) {
                        // Messages are still flowing, only include if there are skipped messages directed at bot
                        if (g.skippedCount === 0) return false;
                    }
                    return true;
                });

                const activeGroups = eligibleGroups.slice(0, patrolConfig.maxGroupsPerTick);

                if (activeGroups.length > 0) {
                    const parts: string[] = [];
                    for (const g of activeGroups) {
                        const lines: string[] = [`Group chat ${g.chatId}:`];
                        if (g.skippedCount > 0) {
                            lines.push(`  ${g.skippedCount} unresponded messages`);
                        }
                        if (g.minutesSinceLastBotReply !== null) {
                            lines.push(`  Last bot reply: ${g.minutesSinceLastBotReply}min ago`);
                        } else {
                            lines.push(`  Bot hasn't replied in this group yet`);
                        }
                        if (g.minutesSinceLastMessage !== null) {
                            lines.push(`  Last message: ${g.minutesSinceLastMessage}min ago`);
                        }
                        if (g.recentMessages.length > 0) {
                            lines.push(`  Recent messages:`);
                            for (const m of g.recentMessages.slice(-5)) {
                                lines.push(`    ${m.isBot ? '[Alma]' : `[${m.from}]`}: ${m.text.substring(0, 100)}`);
                            }
                        }
                        parts.push(lines.join('\n'));
                        // Mark as patrolled
                        this.lastPatrolReply.set(g.chatId, now);
                    }
                    groupStatusText = `\n\n---\nGROUP CHAT PATROL (proactive scan — use Bash tool to respond):\n${parts.join('\n\n')}\n\nCommands:\n  alma group send <chatId> "<message>"  — send a message to a group\n  alma group history <chatId> 20         — view recent messages for more context\n  alma people show <name>                — check someone's profile\n\nRULES:\n1. If there are unresponded messages directed at you — REPLY using alma group send\n2. If someone asked a question nobody answered and you know the answer — jump in helpfully\n3. If the conversation naturally invites your input — contribute naturally\n4. If nothing warrants a reply — DO NOT force it, just skip\n5. Be conservative: better to stay quiet than to interrupt with a pointless reply\n6. DO NOT just reply HEARTBEAT_OK if there are unresponded messages directed at you`;
                }
            } catch (err) {
                console.error('[Heartbeat] Failed to get group status:', err);
            }
        }

        const messageText = heartbeatMd ? `${prompt}\n\n---\nHEARTBEAT.md content:\n${heartbeatMd}${groupStatusText}` : `${prompt}${groupStatusText}`;

        // Get the thread's model
        const thread = databaseService.getThreadById(threadId);
        const settingsRow = databaseService.getSettings();
        const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
        const model = thread?.model || settings?.chat?.defaultModel;

        if (!model) {
            console.warn('[Heartbeat] No model configured, skipping');
            return;
        }

        this.activeHeartbeatThreadId = threadId;

        try {
            this.ws.send(
                JSON.stringify({
                    type: 'generate_response',
                    data: {
                        threadId,
                        model,
                        userMessage: {
                            role: 'user',
                            parts: [{ type: 'text', text: messageText }],
                        },
                        source: 'heartbeat',
                    },
                })
            );
            console.log(`[Heartbeat] Triggered agent turn in thread ${threadId}`);
        } catch (err) {
            console.error('[Heartbeat] Failed to trigger agent turn:', err);
            this.activeHeartbeatThreadId = null;
        }
    }

    /**
     * Get or create the dedicated heartbeat thread.
     */
    private getOrCreateHeartbeatThread(): string | null {
        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const defaultModel = settings?.chat?.defaultModel;

            // Check if we have a stored heartbeat thread ID
            const defaultWsId = this.getDefaultWorkspaceId();
            if (settings?.heartbeat?.threadId) {
                const thread = databaseService.getThreadById(settings.heartbeat.threadId);
                if (thread) {
                    // Migrate to default workspace if stuck in temp workspace
                    if (defaultWsId && thread.workspaceId !== defaultWsId) {
                        try {
                            const sqlite = databaseService.getSqlite();
                            sqlite?.prepare('UPDATE chat_threads SET workspace_id = ? WHERE id = ?').run(defaultWsId, thread.id);
                            console.log(`[Heartbeat] Migrated thread to default workspace: ${defaultWsId}`);
                        } catch (e) {
                            console.error('[Heartbeat] Failed to migrate thread workspace:', e);
                        }
                    }
                    return thread.id;
                }
            }

            // Create a new heartbeat thread with default workspace
            const thread = databaseService.createThread('💓 Heartbeat', defaultModel, defaultWsId);

            // Store the thread ID in settings
            settings.heartbeat = settings.heartbeat || {};
            settings.heartbeat.threadId = thread.id;
            databaseService.saveSettings(JSON.stringify(settings));

            return thread.id;
        } catch (err) {
            console.error('[Heartbeat] Failed to get/create thread:', err);
            return null;
        }
    }

    /**
     * Create a default HEARTBEAT.md if it doesn't exist.
     */
    private getGlobalConfigDir(): string {
        return path.join(os.homedir(), '.config', 'alma');
    }

    private ensureHeartbeatMd(): void {
        try {
            const configDir = this.getGlobalConfigDir();
            if (!fs.existsSync(configDir)) {
                fs.mkdirSync(configDir, { recursive: true });
            }
            const heartbeatPath = path.join(configDir, 'HEARTBEAT.md');
            if (fs.existsSync(heartbeatPath)) return;
            const defaultContent = `# Heartbeat Checklist

- If the user hasn't interacted in over 4 hours (during active hours), send a brief check-in
- If nothing needs attention, reply HEARTBEAT_OK

<!-- Alma will update this file as you add periodic tasks via chat -->
`;
            fs.writeFileSync(heartbeatPath, defaultContent, 'utf-8');
            console.log('[Heartbeat] Created default HEARTBEAT.md at', heartbeatPath);
        } catch (err) {
            console.error('[Heartbeat] Failed to create HEARTBEAT.md:', err);
        }
    }

    /**
     * Get the active workspace path.
     */
    private getWorkspacePath(): string | null {
        try {
            // Use the default workspace from settings, or fallback to getOrCreateDefaultWorkspace
            const defaultWsId = this.getDefaultWorkspaceId();
            if (defaultWsId) {
                const workspace = databaseService.getWorkspaceById(defaultWsId);
                if (workspace?.path) return workspace.path;
            }
            // Ultimate fallback
            const defaultWorkspace = databaseService.getOrCreateDefaultWorkspace();
            return defaultWorkspace?.path || null;
        } catch {
            return null;
        }
    }

    getConfig(): HeartbeatConfig {
        return { ...this.config };
    }

    getLastHeartbeatTime(): number {
        return this.lastHeartbeatTime;
    }
}
