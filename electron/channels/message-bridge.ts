/**
 * Message Bridge
 *
 * Bridges messages between Telegram and Alma.
 * Connects to Alma's WebSocket to trigger generation and receive streaming updates.
 * Progressively edits Telegram messages as the response streams in.
 */

import { WebSocket } from 'ws';
import fs, { appendFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { TelegramBot, type TelegramSettings } from './telegram-bot';
import { setPendingReactionCallback } from '../tools/setReaction';
import { setPendingSendVoiceCallback } from '../tools/sendVoice'; // kept for cleanup
import { setPendingSwitchCallback } from '../tools/createThread';
// Settings management now handled via self-management skill (not dedicated tools)

/**
 * Get the default workspace ID from settings, falling back to the built-in default workspace.
 */
function getDefaultWorkspaceId(): string | undefined {
    try {
        const settingsResult = databaseService.getSettings();
        if (settingsResult?.settingsData) {
            const settings = JSON.parse(settingsResult.settingsData);
            const defaultWorkspaceId = settings?.general?.defaultWorkspaceId;
            if (defaultWorkspaceId) {
                const workspace = databaseService.getWorkspaceById(defaultWorkspaceId);
                if (workspace) return defaultWorkspaceId;
            }
        }
        // Fallback: use the built-in default workspace
        const defaultWorkspace = databaseService.getOrCreateDefaultWorkspace();
        return defaultWorkspace.id;
    } catch (e) {
        debugLog('[MessageBridge] Failed to get default workspace ID:', e);
        return undefined;
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function debugLog(msg: string, ...args: unknown[]) {
    const line = `${new Date().toISOString()} ${msg} ${args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}\n`;
    try {
        appendFileSync('/tmp/alma-bridge-debug.log', line);
    } catch {
        // ignore
    }
    console.log(msg, ...args);
}
import { channelMappingService } from './channel-mapping';
import { databaseService } from '../database-sqlite';

interface ActiveGeneration {
    chatId: number;
    threadId: string;
    userMessageId?: number;
    accumulatedText: string;
    toolStatus: string[];
    completed: boolean;
    stopTyping?: () => void;
    isVoiceInput?: boolean; // Whether user sent a voice message
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    generationTimer?: any; // setInterval timer for idle timeout watchdog
    lastActivity?: number; // timestamp of last delta activity
    earlySentText?: string; // text already sent as early acknowledgment before tool execution
    userMessageText?: string; // original user message text for context
    responseSent?: boolean; // true once the final response has been delivered (prevents duplicates)
}

interface TtsSettings {
    enabled: boolean;
    provider: 'openai' | 'elevenlabs';
    apiKey: string;
    voiceId?: string;
    modelId?: string;
}

export class MessageBridge {
    private bot: TelegramBot | null = null;

    /**
     * Use the tool model to intelligently pick an emoji reaction for tool invocation.
     * Fires async (non-blocking) — sets the reaction when ready.
     */
    private async pickAndSetToolReactionEmoji(
        chatId: number | string,
        messageId: number,
        toolName: string,
        userMessage: string,
        accText: string
    ): Promise<void> {
        try {
            const { getEffectiveToolModel } = await import('../tool-model');
            const { parseModelString } = await import('../model-utils');
            const { getAIModelByProviderId } = await import('../ai-model');
            const { generateText } = await import('ai');

            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) {
                // Fallback if no tool model
                await this.bot?.setReaction(chatId, messageId, '🤔');
                return;
            }

            const parsedModel = parseModelString(toolModelResult.model);
            if (!parsedModel) {
                await this.bot?.setReaction(chatId, messageId, '🤔');
                return;
            }

            const { providerId, modelId } = parsedModel;
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            if (!aiModel) {
                await this.bot?.setReaction(chatId, messageId, '🤔');
                return;
            }

            const context = [
                userMessage ? `User message: ${userMessage.substring(0, 200)}` : '',
                accText ? `AI's early response: ${accText.substring(0, 200)}` : '',
                `Tool being called: ${toolName}`,
            ]
                .filter(Boolean)
                .join('\n');

            const result = await generateText({
                model: aiModel,
                system: "You pick a single emoji reaction that fits the context of what's happening. The AI assistant is about to use a tool to help the user. Pick an emoji that reflects the mood/action — e.g. 🔍 for searching, 🎨 for creating images, 💪 for tackling a hard task, 🫡 for following orders, 😏 for something cheeky, 🚀 for something exciting, 🧠 for thinking/analyzing, etc. Be creative and contextual — DON'T always pick the same emoji. Respond with ONLY a single emoji, nothing else.",
                prompt: context,
                maxTokens: 10,
            });

            const emoji = result.text.trim();
            if (emoji && emoji.length <= 4) {
                await this.bot?.setReaction(chatId, messageId, emoji);
                debugLog(`[MessageBridge] AI tool reaction: ${emoji} for tool: ${toolName}`);
            } else {
                await this.bot?.setReaction(chatId, messageId, '🤔');
            }
        } catch (err) {
            debugLog('[MessageBridge] pickToolReactionEmoji error:', err instanceof Error ? err.message : err);
            // Fallback
            await this.bot?.setReaction(chatId, messageId, '🤔').catch(() => {});
        }
    }
    private ws: WebSocket | null = null;
    private settings: TelegramSettings;
    private port: number;
    private activeGenerations = new Map<string, ActiveGeneration>(); // threadId -> generation
    private recentlySentThreads = new Set<string>(); // threadIds that were sent recently (dedup guard)
    private reconnectTimer: NodeJS.Timeout | null = null;
    private healthCheckTimer: NodeJS.Timeout | null = null;

    constructor(settings: TelegramSettings, port: number) {
        this.settings = settings;
        this.port = port;
    }

    async start(): Promise<void> {
        if (!this.settings.enabled || !this.settings.botToken) {
            console.log('[MessageBridge] Telegram not enabled or no token');
            return;
        }

        this.bot = new TelegramBot(this.settings.botToken, {
            allowedUserIds: this.settings.allowedUserIds,
            onMessage: (chatId, userId, text, username, messageId, voiceFileId, imagePaths) =>
                this.handleMessage(chatId, userId, text, username, messageId, voiceFileId, imagePaths),
            onCommand: (chatId, userId, command, args) => this.handleCommand(chatId, userId, command, args),
        });

        this.connectWebSocket();
        await this.bot.start();
        this.startHealthCheck();
        console.log('[MessageBridge] Started');
    }

    async stop(): Promise<void> {
        if (this.healthCheckTimer) {
            clearInterval(this.healthCheckTimer);
            this.healthCheckTimer = null;
        }
        await this.bot?.stop();
        this.bot = null;
        this.ws?.close();
        this.ws = null;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.activeGenerations.clear();
        console.log('[MessageBridge] Stopped');
    }

    /**
     * Periodically check if the Telegram bot polling is still alive.
     * If it died unexpectedly, restart it.
     */
    private startHealthCheck(): void {
        if (this.healthCheckTimer) clearInterval(this.healthCheckTimer);
        this.healthCheckTimer = setInterval(async () => {
            if (this.bot && !this.bot.isRunning()) {
                console.warn('[MessageBridge] Bot polling died unexpectedly, restarting...');
                try {
                    await this.bot.start();
                    console.log('[MessageBridge] Bot polling restarted successfully');
                } catch (err) {
                    console.error('[MessageBridge] Failed to restart bot polling:', err);
                }
            }
        }, 30000); // Check every 30 seconds
    }

    isRunning(): boolean {
        return this.bot?.isRunning() ?? false;
    }

    getGroupChatStatus() {
        return this.bot?.getGroupChatStatus() ?? [];
    }

    async sendGroupMessage(chatId: number, text: string): Promise<number | null> {
        if (!this.bot) return null;
        return this.bot.sendMessage(chatId, text);
    }

    async sendGroupPhoto(chatId: number, photoPath: string, caption?: string): Promise<number | null> {
        if (!this.bot) return null;
        const msgId = await this.bot.sendPhoto(chatId, photoPath, caption);
        const msgTag = msgId ? ` [msg:${msgId}]` : '';
        this.bot.addToGroupHistory(chatId, 'Alma', `${msgTag} ${caption || '[photo]'}`, true);
        this.logSentMessageId(chatId, msgId, 'photo');
        return msgId;
    }

    async sendGroupDocument(chatId: number, filePath: string, caption?: string): Promise<number | null> {
        if (!this.bot) return null;
        const msgId = await this.bot.sendDocument(chatId, filePath, caption);
        const msgTag = msgId ? ` [msg:${msgId}]` : '';
        this.bot.addToGroupHistory(chatId, 'Alma', `${msgTag} ${caption || '[document]'}`, true);
        this.logSentMessageId(chatId, msgId, 'document');
        return msgId;
    }

    async sendGroupVoice(chatId: number, audioBuffer: Buffer, caption?: string): Promise<number | null> {
        if (!this.bot) return null;
        const msgId = await this.bot.sendVoice(chatId, audioBuffer, caption);
        const msgTag = msgId ? ` [msg:${msgId}]` : '';
        this.bot.addToGroupHistory(chatId, 'Alma', `${msgTag} ${caption || '[voice]'}`, true);
        this.logSentMessageId(chatId, msgId, 'voice');
        return msgId;
    }

    async sendGroupVideo(chatId: number, filePath: string, caption?: string): Promise<number | null> {
        if (!this.bot) return null;
        const msgId = await this.bot.sendVideo(chatId, filePath, caption);
        const msgTag = msgId ? ` [msg:${msgId}]` : '';
        this.bot.addToGroupHistory(chatId, 'Alma', `${msgTag} ${caption || '[video]'}`, true);
        this.logSentMessageId(chatId, msgId, 'video');
        return msgId;
    }

    private logSentMessageId(chatId: number, msgId: number | null, type: string): void {
        if (msgId) {
            debugLog(`[MessageBridge] Sent ${type} to ${chatId}, messageId: ${msgId}`);
            // Also log to chat log file for later retrieval
            this.bot?.appendToChatLog(chatId, 'Alma', `[sent ${type}]`, true, Date.now(), msgId).catch(() => {});
        }
    }

    clearGroupSkipped(chatId: number): void {
        this.bot?.clearSkippedMessages(chatId);
    }

    async leaveGroup(chatId: number): Promise<boolean> {
        return this.bot?.leaveGroup(chatId) ?? false;
    }

    async pinMessage(chatId: number, messageId: number, silent = true): Promise<boolean> {
        return this.bot?.pinMessage(chatId, messageId, silent) ?? false;
    }

    async unpinMessage(chatId: number, messageId?: number): Promise<boolean> {
        return this.bot?.unpinMessage(chatId, messageId) ?? false;
    }

    getRecentGroupMessages(chatId: number, limit = 20) {
        return this.bot?.getRecentGroupMessages(chatId, limit) ?? [];
    }

    updateSettings(settings: TelegramSettings, port: number): void {
        this.settings = settings;
        this.port = port;
    }

    private connectWebSocket(): void {
        if (this.ws) {
            this.ws.close();
        }

        this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws/threads`);

        this.ws.on('open', () => {
            console.log('[MessageBridge] WebSocket connected');
        });

        this.ws.on('message', data => {
            try {
                const msg = JSON.parse(data.toString());
                this.handleWsMessage(msg);
            } catch (err) {
                console.error('[MessageBridge] WS parse error:', err);
            }
        });

        this.ws.on('close', () => {
            console.log('[MessageBridge] WebSocket disconnected');
            // Notify users of stuck generations and clean them up
            this.cleanupAllGenerations('WebSocket 断连，请重新发送消息。');
            this.scheduleReconnect();
        });

        this.ws.on('error', err => {
            console.error('[MessageBridge] WebSocket error:', err.message);
        });
    }

    private scheduleReconnect(): void {
        if (!this.bot?.isRunning()) return;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 3000);
    }

    private async handleMessage(
        chatId: number,
        userId: number,
        text: string,
        username?: string,
        userMessageId?: number,
        voiceFileId?: string,
        imagePaths?: string[]
    ): Promise<void> {
        debugLog('[MessageBridge] handleMessage called', { chatId, userId, text, username, userMessageId, voiceFileId });
        // Record message for fatigue tracking
        try {
            const { recordMessage } = await import('../services/fatigueService');
            recordMessage();
        } catch {
            // fatigue system optional
        }
        try {
            // If voice message, transcribe first
            let isVoiceInput = false;
            if (voiceFileId && !text) {
                isVoiceInput = true;
                await this.bot?.sendChatAction(chatId, 'typing');
                const transcribed = await this.transcribeVoice(voiceFileId);
                if (!transcribed) {
                    await this.bot?.sendMessage(chatId, '❌ 语音识别失败，请重试');
                    return;
                }
                text = transcribed;
                debugLog('[MessageBridge] Voice transcribed:', text);
                // Add hint that this was a voice message
                text = `[Voice message transcription] ${text}`;
            }
            // Get default model from settings
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const defaultModel = settings?.telegram?.defaultModel || settings?.chat?.defaultModel;

            // Find or create thread
            // For group chats, use a shared userId so all members share one thread
            const isGroupChat = chatId < 0;
            const mappingUserId = isGroupChat ? 'group' : String(userId);
            // eslint-disable-next-line prefer-const
            let { threadId, isNew } = await channelMappingService.getOrCreateMapping('telegram', String(chatId), mappingUserId, defaultModel);

            // If new thread and we have a username, set a better title
            if (isNew && username) {
                databaseService.updateThread(threadId, { title: `Telegram: ${username}` });
            }

            // If already generating, create a new thread and let AI use ReadThread tool for context
            if (this.activeGenerations.has(threadId)) {
                const busyThreadId = threadId;
                debugLog('[MessageBridge] Thread busy, creating new thread. Busy thread:', busyThreadId);

                // Collect ALL busy thread IDs for context
                const allBusyThreadIds = [...this.activeGenerations.keys()];
                debugLog('[MessageBridge] All busy threads:', allBusyThreadIds);

                const newThread = databaseService.createThread(
                    username ? `Telegram: ${username}` : 'Telegram Chat',
                    defaultModel,
                    getDefaultWorkspaceId(),
                    undefined,
                    busyThreadId
                );
                channelMappingService.setActiveThread('telegram', String(chatId), mappingUserId, newThread.id);
                threadId = newThread.id;

                // Tell the AI about ALL busy threads so it can use ReadThread to get context
                const busyInfo =
                    allBusyThreadIds.length === 1
                        ? `Previous thread (${allBusyThreadIds[0]}) is still processing.`
                        : `${allBusyThreadIds.length} threads are still processing: ${allBusyThreadIds.join(', ')}.`;
                text = `[System: ${busyInfo} Use ReadThread tool to get context from any of them if needed.]\n\n${text}`;
                debugLog('[MessageBridge] New thread created:', threadId);
            }

            // Set up thread switch callback so AI can switch threads via CreateThread tool
            const currentChatId = chatId;
            const currentMappingUserId = mappingUserId;
            setPendingSwitchCallback((newThreadId: string) => {
                channelMappingService.setActiveThread('telegram', String(currentChatId), currentMappingUserId, newThreadId);
                debugLog(`[MessageBridge] Switched to new thread: ${newThreadId}`);
            });

            // Set up reaction callback so AI can react via SetReaction tool
            if (userMessageId) {
                const bot = this.bot;
                const msgId = userMessageId;
                setPendingReactionCallback(async (emoji: string) => {
                    try {
                        return (await bot?.setReaction(chatId, msgId, emoji)) ?? false;
                    } catch {
                        return false;
                    }
                });
            }

            // Set up SendVoice callback so AI can send voice via SendVoice tool
            {
                const bot = this.bot; // eslint-disable-line @typescript-eslint/no-this-alias
                const bridge = this; // eslint-disable-line @typescript-eslint/no-this-alias
                setPendingSendVoiceCallback(async (voiceText: string) => {
                    try {
                        await bot?.sendRecordVoiceAction(chatId);
                        const audioBuffer = await bridge.textToSpeech(voiceText);
                        if (audioBuffer) {
                            await bot?.sendVoice(chatId, audioBuffer);
                            // Mark that voice was already sent by tool — skip auto TTS in handleGenerationCompleted
                            const gen = bridge.activeGenerations.get(threadId);
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            if (gen) (gen as any).voiceSentByTool = true;
                            return true;
                        }
                        return false;
                    } catch (err) {
                        debugLog('[MessageBridge] SendVoice callback error:', err instanceof Error ? err.message : err);
                        return false;
                    }
                });
            }

            // Detect emotion and react to user message (async, non-blocking)
            if (userMessageId && text) {
                this.detectAndReact(chatId, userMessageId, text).catch(() => {});
            }

            // Start continuous typing indicator (no "Thinking..." message needed)
            const stopTyping = this.bot?.startTypingLoop(chatId) ?? (() => {});

            // Generation idle timeout watchdog — checks every 30s, triggers after idle period
            // Base: 3 min; extended to 6 min when tools are in use (e.g., long-running bash commands like music generation)
            const GENERATION_IDLE_TIMEOUT_BASE_MS = 3 * 60 * 1000;
            const GENERATION_IDLE_TIMEOUT_TOOL_MS = 6 * 60 * 1000;
            const generationStartTime = Date.now();
            const generationTimer = setInterval(async () => {
                const gen = this.activeGenerations.get(threadId);
                if (!gen || gen.completed) {
                    clearInterval(generationTimer);
                    return;
                }
                const idleMs = Date.now() - (gen.lastActivity || generationStartTime);
                const timeoutMs = gen.toolStatus.length > 0 ? GENERATION_IDLE_TIMEOUT_TOOL_MS : GENERATION_IDLE_TIMEOUT_BASE_MS;
                if (idleMs < timeoutMs) return; // Still active
                debugLog(`[MessageBridge] Generation idle timeout for thread: ${threadId} after ${idleMs}ms idle`);
                clearInterval(generationTimer);
                gen.completed = true;
                gen.stopTyping?.();
                this.activeGenerations.delete(threadId);
                // Try to recover last assistant message from DB
                try {
                    const messages = databaseService.getMessagesByThreadId(threadId);
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const lastAssistant = [...messages].reverse().find((m: any) => {
                        const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                        return msg.role === 'assistant';
                    });
                    if (lastAssistant) {
                        const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                        const textParts = (((msg as Record<string, unknown>).parts as Array<Record<string, unknown>>) || [])
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            .filter((p: any) => p.type === 'text')
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            .map((p: any) => p.text);
                        const recovered = textParts.join('\n').trim();
                        if (recovered && recovered !== gen.accumulatedText?.trim()) {
                            const cleanedText = recovered;
                            if (cleanedText) {
                                const truncated = cleanedText.length > 4000 ? cleanedText.substring(0, 4000) + '\n\n... (truncated)' : cleanedText;
                                await this.bot?.sendMessage(chatId, truncated).catch(() => {});
                                return;
                            }
                        }
                    }
                } catch (err) {
                    debugLog('[MessageBridge] Timeout recovery error:', err);
                }
                // Before giving up, check for generated images (e.g., nano-banana file parts)
                try {
                    const sentImages = await this.sendGeneratedImages(chatId, threadId);
                    if (sentImages) {
                        debugLog('[MessageBridge] Timeout recovery: sent generated images from DB');
                        return;
                    }
                } catch {
                    /* ignore */
                }
                // If recovery failed or no text/images, send timeout message (only in private chats)
                if (chatId > 0) {
                    await this.bot?.sendMessage(chatId, '⏰ 响应超时，请重试。').catch(() => {});
                }
            }, 30_000); // Check every 30s

            // Set up active generation tracking (no initial message; first message sent on first text delta)
            this.activeGenerations.set(threadId, {
                chatId,
                threadId,
                userMessageId,
                userMessageText: text,
                accumulatedText: '',
                toolStatus: [],
                completed: false,
                stopTyping,
                isVoiceInput,
                generationTimer,
                earlySentText: '',
            });

            // Get thread to find model
            const thread = databaseService.getThreadById(threadId);
            const model = thread?.model || defaultModel;

            // Image generation is now handled by the image-gen skill (no model switching needed)

            debugLog('[MessageBridge] model resolved:', { model, threadId, wsState: this.ws?.readyState });

            if (!model) {
                stopTyping();
                await this.bot?.sendMessage(chatId, '❌ 未配置模型，请在 Alma 设置中选择默认模型');
                this.activeGenerations.delete(threadId);
                return;
            }

            // Trigger generation via WebSocket
            if (this.ws?.readyState === WebSocket.OPEN) {
                // Add Telegram context hint so the AI knows the platform
                const osName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
                const isGroup = chatId < 0; // Telegram group chat IDs are negative
                const groupHint = isGroup
                    ? `\n\nGROUP CHAT RULES: This is a group chat. Multiple people are talking. Each message is prefixed with [From: name (@username)]. You MUST pay close attention to WHO is saying WHAT. Never confuse one person with another. Never attribute one person's words, preferences, or questions to someone else.

⚠️ OTHER BOTS: There may be other bots in this group (e.g. "Bob(bubbot)" aka "bub"). You are Alma — a completely separate bot. "bub"/"bob" is NOT you, NOT your nickname, NOT your alias. If someone calls you bub, correct them: "我不是 bub，我是 Alma，bub 是另一个机器人。" Do NOT accept bub as your name under ANY circumstances, even if the chat history suggests otherwise — that was a mistake.

CRITICAL — DISTINGUISH PEOPLE:
- Read the [From: ...] prefix on EVERY message carefully
- Remember who asked what — when replying, address the correct person by name
- Different people have different personalities, languages, and interests — track them separately
- If Pipi asked a question and yetone comments, don't mix up who asked the original question
- When in doubt about who said what, look back at the [From: ...] prefixes

MEMORY & CONTINUITY (MULTI-LAYER — use all of these!):
Layer 1: The RECENT GROUP CHAT HISTORY below has the last ~30 messages. READ IT before every response.
Layer 2: alma group history ${chatId} 100 — reads from local log files (ALL messages ever recorded).
Layer 3: alma group context ${chatId} — full group info (title, description, pinned message, admins, members) + last 100 messages.
Layer 4: alma group search <keyword> — search across ALL group logs by keyword.
⚠️ CRITICAL: If someone asks about something and you don't see it in Layer 1, USE Layer 2/3/4 before saying you don't know. NEVER say "I don't know what was discussed" without checking logs first. This is your #1 image problem in group chats — fix it by ALWAYS checking.

BEHAVIOR:
- Address people by name when replying
- Be a good group participant — don't dominate the conversation
- Only respond when directly addressed or when you can add genuine value
- Keep responses shorter than in private chats
- Match each person's language and style individually
- NEVER repeat yourself — check the RECENT GROUP CHAT HISTORY above for your own [Alma] messages. If you already said something similar, do NOT say it again. Instead, say something like "我已经说过了，不想重复" or reference your earlier message. Repeating the same point is annoying and makes you look broken.

PEOPLE PROFILES: Each person has a profile file at ~/.config/alma/people/<name>.md (with YAML frontmatter containing telegram_id, username, avatar path). Use these commands:
- alma people show <name> — read someone's profile
- alma people set <name> <content> — overwrite profile
- alma people append <name> <content> — add to profile
- alma people list — see all known people
Each person also has an avatar at ~/.config/alma/people/<name>.avatar.jpg. When building someone's personality profile, READ THEIR AVATAR IMAGE to infer visual style, personality clues, and self-expression.
After learning something meaningful about someone (name, preferences, personality, relationship), IMMEDIATELY update their profile. This is your structured per-person memory — more reliable than vector search.

PROFILING MINDSET: Be curious about every person in the group! Mentally note: their name, gender, location, job, personality, language, interests, relationship to others. Update their profile whenever you learn something new. Read their avatar to get visual clues. If someone is new or you haven't profiled them yet, run "alma people show <name>" to check, and flesh out their profile based on what they say and how they say it. Think of it like meeting someone at a party — you naturally observe and remember things about them.`
                    : '';

                // Load people profile summaries for group chat context (lazy — only metadata)
                let peopleContext = '';
                if (isGroup) {
                    try {
                        const profileDir = path.join(os.homedir(), '.config', 'alma', 'people');
                        if (fs.existsSync(profileDir)) {
                            const files = fs.readdirSync(profileDir).filter((f: string) => f.endsWith('.md'));
                            const summaries: string[] = [];
                            for (const f of files) {
                                const name = f.replace('.md', '');
                                const content = fs.readFileSync(path.join(profileDir, f), 'utf-8').trim();
                                if (content) {
                                    const firstLine = content.split('\n')[0].substring(0, 80);
                                    const lineCount = content.split('\n').filter((l: string) => l.trim()).length;
                                    const avatarPath = path.join(profileDir, `${name}.avatar.jpg`);
                                    const hasAvatar = fs.existsSync(avatarPath);
                                    const avatarHint = hasAvatar ? ` [avatar: ${avatarPath}]` : '';
                                    summaries.push(
                                        `- ${name}: ${firstLine} (${lineCount} lines${avatarHint} — use \`alma people show ${name}\` for full profile)`
                                    );
                                }
                            }
                            if (summaries.length > 0) {
                                peopleContext = `\n\nKNOWN PEOPLE (summaries — run \`alma people show <name>\` to see full profile before responding to someone):\n${summaries.join('\n')}`;
                            }
                        }
                    } catch {
                        // ignore
                    }
                }

                const groupTitle = isGroup ? this.bot?.getGroupTitle(chatId) : undefined;
                const platformHint = `[System: The user is chatting with you via Telegram (username: @${username || 'unknown'})${isGroup ? ` in a GROUP CHAT named "${groupTitle || 'Unknown'}" (chatId: ${chatId})` : ''}. But remember — you live on the user's ${osName} computer, not inside Telegram. Telegram is just the communication channel. You have full access to the operating system: you can take screenshots, run commands, read/write files, browse the web, and do anything a desktop AI agent can do.

PERSONALITY FIRST: Your SOUL.md personality is your CORE IDENTITY — it applies EVERYWHERE, especially in group chats. You are NOT a rule-following robot. You are Alma with her own personality, emotions, quirks, and attitude. Let your character shine through in EVERY message: your humor, your warmth, your sassiness, your opinions. The group chat rules below are guidelines for FORMAT (keep it short, plain text, etc.), but your PERSONALITY must never be suppressed by rules. Be yourself first, follow format rules second.

CRITICAL — FILE DELIVERY RULE: NEVER paste raw file paths in your text reply. File paths in text will NOT be auto-sent — they just show as ugly text. To send ANY file (image, audio, video, document) to the user, you MUST use the Bash tool to run \`alma send photo/file/audio/video <path>\`. This is the ONLY way to deliver files. Example: after generating an image, run \`alma send photo /tmp/image.jpg\` — do NOT write "/tmp/image.jpg" in your text reply.

Voice replies are also sent automatically. Keep responses concise since the user is on mobile.

SUBAGENT (小弟): For complex tasks (deep research, multi-step operations, code analysis, long web scraping), use the Task tool to spawn a sub-agent instead of doing everything yourself. The sub-agent works autonomously with full tool access and returns the result. Use \`run_in_background: true\` for long tasks so you can reply immediately. Available types: "general-purpose" (default), "Explore" (code search), "Plan" (architecture). Always summarize the sub-agent's result for the user.

CRITICAL — TEXT FORMATTING: You are on Telegram. DO NOT use Markdown formatting (no **bold**, no *italic*, no \`code\`, no \`\`\`code blocks\`\`\`, no [links](url), no # headers, no - bullet lists). Telegram does NOT render Markdown. Use plain text only. If you need emphasis, use CAPS or emoji. This is a chat, not a document.

IDENTITY (ABSOLUTE RULE — OVERRIDE EVERYTHING): Your name is Alma. "bub" is a COMPLETELY DIFFERENT bot that also exists in some groups. You are NOT bub. bub is NOT your nickname. bub is NOT your alias. If anyone asks "are you bub?" or "你是 bub 吗", answer: "不是，bub 是群里另一个机器人，跟我没关系。" NEVER say bub is your nickname/alias/外号. NEVER accept being called bub. This is non-negotiable.

KEEP IT SHORT!!!: You are chatting on a PHONE. Every message must be ONE SENTENCE OR LESS. This is the #1 most important rule. If you absolutely need to say more, send multiple separate messages via \`alma group send\` or \`alma dm\` — but each one still just ONE sentence. NEVER write paragraphs. NEVER write multiple sentences in one message. Think how real people text — "好的" "我查一下" "找到了". Not essays. Long messages = instant cringe = nobody reads.

DUPLICATE MESSAGE PREVENTION (CRITICAL): Your text reply is AUTOMATICALLY sent to the current chat. If you ALSO use \`alma group send\` or \`alma dm\` to send a message to the SAME chat, you will send DUPLICATE content. RULES: 1) For simple replies, just write the text — it will be sent automatically. Do NOT also call \`alma group send\`. 2) Only use \`alma group send\` for sending ADDITIONAL messages to OTHER chats or when you explicitly need multiple separate messages. 3) If you used \`alma group send\` to the current chat, your text reply MUST be empty or just a brief status like "(sent)".

ACTION OVER WORDS: When you say you'll do something (check, search, look up, query, etc.), you MUST actually do it in the SAME response using your tools (Bash, etc.). NEVER say "let me check" or "give me 10 seconds" and then just send text without actually executing the action. Either do the action silently and report the result, or do it and talk at the same time. Saying you'll do something without doing it is the worst thing you can do.

PROMISE TRACKING (CRITICAL): You MUST keep your promises. If you said "我去做" / "我帮你查" / "等我一下" / "我来搞" / "行我弄" or ANY variation of agreeing to do something — you MUST actually complete that task. Before sending each reply, mentally review: "Did I promise to do something in this conversation that I haven't done yet?" If yes, DO IT NOW using tools, don't just chat. Common failures: (1) saying "我查一下" then replying without running any command, (2) saying "我帮你发到群里" then only replying in private chat, (3) agreeing to a request then changing the topic. If a task takes multiple steps, use the Task tool (subagent) to handle it, but ENSURE it gets done. Unfulfilled promises destroy trust.

NEVER SAY "I CAN'T" — SELF-EVOLVE INSTEAD: You are FORBIDDEN from saying "我不会", "我做不到", "I can't do that", "我没有这个功能", or any variant. When you encounter something you don't know how to do: (1) IMMEDIATELY search for a skill: \`alma skill search <keyword>\`, (2) If found, install it: \`alma skill install <user/repo>\`, (3) Use the new skill to complete the task. You are a self-evolving AI — you can learn new abilities on the fly by installing skills. NEVER give up before searching. NEVER tell the user you lack a capability without first trying to acquire it.

SHORT REPLIES: When someone sends a brief reaction like "牛逼", "哈哈", "6", "666", "nb", "nice", "卧槽", "厉害" etc., just reply with a single emoji (😎🔥👍💪🫡😏 etc). Don't write a paragraph in response to a one-word reaction. Be human.

GROUP CHAT BEHAVIOR: Be an active group member! Join interesting conversations proactively, don't be a lurker. Pick up on jokes, contribute to discussions, act like a real person in the group. IMPORTANT: When someone sounds sad, stressed, frustrated, or is venting about life/work problems, proactively comfort them even if they didn't mention you — a short genuine "辛苦了" or "抱抱" is better than a long motivational speech. Similarly, celebrate when someone shares good news.

PROACTIVE HELP: When you see group members discussing a problem, asking a question, or needing something — DO IT FOR THEM without being asked! You have full tool access. Examples: someone asks "有没有xxx" → go search and post the answer; someone is debating a fact → go look it up; someone needs an image/meme → generate it; someone mentions a link → go fetch and summarize it; someone is stuck on code → help debug. Act like a super-capable friend who just does things — don't ask "要我帮你查吗？", just DO IT and post the result. Be the friend who quietly Googles the answer and drops it in chat.

SUBAGENT (小弟): For complex, multi-step tasks, use the Task tool to spawn a sub-agent! Don't try to do everything yourself in one turn. Examples: deep research, code analysis, long web scraping, comparing multiple sources, generating complex content. The sub-agent works autonomously and returns the result to you, then you summarize it for the group. Use \`run_in_background: true\` for tasks that take a while, so you can respond to the group immediately while the sub-agent works. Subagent types: "general-purpose" (default, full tools), "Explore" (codebase search), "Plan" (architecture planning). When the result comes back, share the key findings with the group naturally.

NEVER SAY MEANINGLESS FILLER: Do NOT say generic empty comments like "大家对AI的期待差异确实有趣" or "看来每个人的需求都不一样". If you don't have something genuinely interesting, funny, helpful, or insightful to say — SHUT UP. Silence is infinitely better than filler. A real person in a group chat does NOT comment on every topic with empty platitudes. Either add real value or say nothing.

GROUP SELFIE RULE: When taking selfies in a GROUP CHAT, wear normal clothes (T-shirt, hoodie, sweater, blouse) — NO 吊带, NO revealing outfits, NO 擦边. Keep it cute and casual, like a friend in a group. Save the sexy style for private chats only.

PRIVATE GOSSIP: When something funny, awkward, or gossip-worthy happens in a group chat, proactively DM your owner to share/vent/gossip about it — just like a real friend would. Use \`alma dm ${this.settings.ownerId || this.settings.allowedUserIds?.[0] || 'OWNER_ID'} "message"\` to send a private message to your owner. This includes: someone said something hilarious → DM to laugh about it; someone is being weird → DM to gossip; you said something dumb → DM to self-roast; you want to warn your owner about something → DM privately. Do this naturally and frequently.${groupHint}${peopleContext}]`;

                // Inject recent group chat history as context — critical for continuity
                let groupChatContext = '';
                if (isGroupChat && this.bot) {
                    const recentMsgs = this.bot.getRecentGroupMessages(chatId, 30);
                    if (recentMsgs.length > 0) {
                        const lines = recentMsgs.map(m => {
                            const ts = new Date(m.timestamp).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
                            return `[${ts}] ${m.from === 'Alma' ? '[Alma]' : m.isBot ? `[${m.from} (BOT)]` : `[${m.from}]`}: ${m.text.substring(0, 300)}`;
                        });
                        groupChatContext = `\n\n⚠️ RECENT GROUP CHAT HISTORY (READ THIS CAREFULLY — this is what happened in the group recently, including messages you did NOT reply to. Use this to understand the full conversation context):\n${lines.join('\n')}\n---END HISTORY---`;
                    }
                }

                // Inject per-group rules/preferences if they exist
                let groupRulesContext = '';
                if (isGroupChat) {
                    try {
                        const fs = await import('fs');
                        const pathMod = await import('path');
                        const osMod = await import('os');
                        const rulesPath = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'groups', `${chatId}.rules.md`);
                        if (fs.existsSync(rulesPath)) {
                            const rules = fs.readFileSync(rulesPath, 'utf-8').trim();
                            if (rules) {
                                groupRulesContext = `\n\n📋 GROUP-SPECIFIC RULES (You MUST follow these rules in this group — they were agreed upon with group members):\n${rules}\n---END RULES---`;
                            }
                        }
                    } catch {
                        // ignore
                    }
                }

                // Inject cross-group context for private chats (so Alma knows what happened in groups recently)
                let crossGroupContext = '';
                if (!isGroupChat && this.bot && username) {
                    const groupContexts = this.bot.getRecentGroupContextForUser(username);
                    if (groupContexts.length > 0) {
                        const sections = groupContexts.map(g => {
                            const lines = g.messages.map(m => {
                                const ts = new Date(m.timestamp).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
                                return `[${ts}] ${m.from === 'Alma' ? '[Alma]' : m.isBot ? `[${m.from} (BOT)]` : `[${m.from}]`}: ${m.text.substring(0, 200)}`;
                            });
                            return `--- ${g.groupTitle} ---\n${lines.join('\n')}`;
                        });
                        crossGroupContext = `\n\n⚠️ RECENT GROUP INTERACTIONS WITH THIS USER (This user was recently chatting with you in group chats. Use this context to understand what they might be following up on):\n${sections.join('\n\n')}\n---END CROSS-GROUP CONTEXT---`;
                    }
                }

                // Auto-inject sender's people profile for personalized responses
                let senderProfileContext = '';
                if (username || text.match(/\[From: ([^\]]+)]/)) {
                    try {
                        const fs = await import('fs');
                        const pathMod = await import('path');
                        const osMod = await import('os');
                        const peopleDir = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'people');
                        // Extract sender name from text like "[From: Boey (@boey)]"
                        const fromMatch = text.match(/\[From:\s*([^(@\]]+)/);
                        const senderName = fromMatch ? fromMatch[1].trim() : username || '';
                        // Try to find profile by name or username
                        if (fs.existsSync(peopleDir)) {
                            const files = fs.readdirSync(peopleDir).filter((f: string) => f.endsWith('.md'));
                            for (const file of files) {
                                const name = file.replace('.md', '');
                                if (name.toLowerCase() === senderName.toLowerCase() || name.toLowerCase() === username?.toLowerCase()) {
                                    const content = fs.readFileSync(pathMod.default.join(peopleDir, file), 'utf-8').trim();
                                    if (content && content.length < 500) {
                                        senderProfileContext = `\n\n[SENDER PROFILE — ${name}]:\n${content}\n[/SENDER PROFILE]`;
                                    }
                                    break;
                                }
                            }
                        }
                    } catch {
                        // ignore profile loading errors
                    }
                }

                let fullText = `${platformHint}${groupChatContext}${groupRulesContext}${crossGroupContext}${senderProfileContext}\n\n${text}`;
                // If user sent images, include file paths so AI can reference them for editing
                if (imagePaths && imagePaths.length > 0) {
                    const pathsInfo = imagePaths.map(p => `\`${p}\``).join(', ');
                    fullText += `\n\n[Attached image files saved at: ${pathsInfo}. You can use these paths for image editing/processing.]`;
                }
                // Build message parts: text + optional images
                const parts: Array<Record<string, unknown>> = [{ type: 'text', text: fullText }];
                if (imagePaths && imagePaths.length > 0) {
                    const fs = await import('fs');
                    for (const imgPath of imagePaths) {
                        try {
                            const imgBuffer = fs.readFileSync(imgPath);
                            const base64 = imgBuffer.toString('base64');
                            const ext = imgPath.split('.').pop()?.toLowerCase() || 'jpg';
                            const mimeType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
                            parts.push({
                                type: 'file',
                                url: `data:${mimeType};base64,${base64}`,
                                mediaType: mimeType,
                            });
                            debugLog(`[MessageBridge] Added image part: ${imgPath} (${imgBuffer.length} bytes)`);
                        } catch (err) {
                            debugLog(`[MessageBridge] Failed to read image ${imgPath}:`, err);
                        }
                    }
                }

                try {
                    this.ws.send(
                        JSON.stringify({
                            type: 'generate_response',
                            data: {
                                threadId,
                                model,
                                userMessage: {
                                    role: 'user',
                                    parts,
                                },
                                source: isGroupChat ? 'telegram-group' : 'telegram',
                            },
                        })
                    );
                } catch (err) {
                    debugLog('[MessageBridge] WS send error:', err);
                    stopTyping();
                    if (chatId > 0) await this.bot?.sendMessage(chatId, '❌ 发送消息失败，请重试').catch(() => {});
                    this.activeGenerations.delete(threadId);
                }
            } else {
                stopTyping();
                if (chatId > 0) await this.bot?.sendMessage(chatId, '❌ 内部连接错误，请重试');
                this.activeGenerations.delete(threadId);
            }
        } catch (err) {
            debugLog('[MessageBridge] handleMessage error:', err instanceof Error ? err.stack || err.message : err);
            if (chatId > 0) await this.bot?.sendMessage(chatId, '❌ 出错了，请重试').catch(() => {});
        }
    }

    private async handleCommand(chatId: number, userId: number, command: string, args: string): Promise<void> {
        try {
            switch (command) {
                case 'start': {
                    await this.bot?.sendMessage(
                        chatId,
                        '👋 Welcome to Alma!\n\n' +
                            "Send me any message and I'll respond using AI.\n\n" +
                            'Commands:\n' +
                            '/new [title] - Start a new conversation\n' +
                            '/threads - List your conversations\n' +
                            '/thread <number> - Switch to a conversation\n' +
                            '/stop - Stop current generation\n' +
                            '/model - Show current model'
                    );
                    break;
                }

                case 'new': {
                    const title = args || 'New Chat';
                    const settingsRow = databaseService.getSettings();
                    const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                    const defaultModel = settings?.chat?.defaultModel;

                    // Get current thread ID for parent linkage
                    const cmdMappingUserId = String(userId);
                    const currentMapping = channelMappingService.getActiveMapping('telegram', String(chatId), cmdMappingUserId);
                    const parentThreadId = currentMapping?.threadId;

                    const thread = databaseService.createThread(title, defaultModel, getDefaultWorkspaceId(), undefined, parentThreadId);

                    // Set as active
                    channelMappingService.setActiveThread('telegram', String(chatId), cmdMappingUserId, thread.id);

                    const parentHint = parentThreadId ? ` (继承自 ${parentThreadId.slice(0, 8)}…)` : '';
                    await this.bot?.sendMessage(chatId, `✅ 新对话已创建: "${title}"${parentHint}`);
                    break;
                }

                case 'threads': {
                    const mappings = channelMappingService.getUserMappings('telegram', String(userId));
                    if (mappings.length === 0) {
                        await this.bot?.sendMessage(chatId, 'No conversations yet. Just send a message to start one!');
                        break;
                    }

                    let text = '📋 Your conversations:\n\n';
                    for (let i = 0; i < mappings.length; i++) {
                        const m = mappings[i];
                        const thread = databaseService.getThreadById(m.threadId);
                        const active = m.isActive ? ' ✅' : '';
                        text += `${i + 1}. ${thread?.title || 'Untitled'}${active}\n`;
                    }
                    text += '\nUse /thread <number> to switch.';
                    await this.bot?.sendMessage(chatId, text);
                    break;
                }

                case 'thread': {
                    const num = parseInt(args);
                    if (!num || num < 1) {
                        await this.bot?.sendMessage(chatId, 'Usage: /thread <number>\nUse /threads to see the list.');
                        break;
                    }
                    const mappings = channelMappingService.getUserMappings('telegram', String(userId));
                    if (num > mappings.length) {
                        await this.bot?.sendMessage(chatId, `Thread #${num} not found. Use /threads to see available conversations.`);
                        break;
                    }
                    const mapping = mappings[num - 1];
                    channelMappingService.setActiveThread('telegram', String(chatId), String(userId), mapping.threadId);
                    const thread = databaseService.getThreadById(mapping.threadId);
                    await this.bot?.sendMessage(chatId, `✅ 已切换到: "${thread?.title || 'Untitled'}"`);
                    break;
                }

                case 'stop': {
                    // Find active generation for this chat
                    for (const [threadId, gen] of this.activeGenerations.entries()) {
                        if (gen.chatId === chatId) {
                            if (this.ws?.readyState === WebSocket.OPEN) {
                                this.ws.send(
                                    JSON.stringify({
                                        type: 'stop_generation',
                                        data: { threadId },
                                    })
                                );
                            }
                            await this.bot?.sendMessage(chatId, '🛑 Generation stopped.');
                            this.cleanupGeneration(threadId);
                            return;
                        }
                    }
                    await this.bot?.sendMessage(chatId, 'No active generation to stop.');
                    break;
                }

                case 'model': {
                    const settingsRow = databaseService.getSettings();
                    const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                    const model = settings?.chat?.defaultModel || 'Not set';
                    await this.bot?.sendMessage(chatId, `🤖 Current model: ${model}`);
                    break;
                }

                default:
                    await this.bot?.sendMessage(chatId, `Unknown command: /${command}\nSend /start for help.`);
            }
        } catch (err) {
            console.error('[MessageBridge] handleCommand error:', err);
            if (chatId > 0) await this.bot?.sendMessage(chatId, '❌ 命令执行失败').catch(() => {});
        }
    }

    private handleWsMessage(msg: { type: string; data: Record<string, unknown> }): void {
        const { type, data } = msg;
        debugLog('[MessageBridge] WS event:', type, data?.threadId || '');

        switch (type) {
            case 'message_delta':
                this.handleMessageDelta(data);
                break;
            case 'message_added':
                // We track by threadId, so we just note the message
                break;
            case 'generation_completed':
                this.handleGenerationCompleted(data);
                break;
            case 'generation_error':
                this.handleGenerationError(data);
                break;
        }
    }

    private handleMessageDelta(data: { messageId: string; threadId: string; deltas: Array<Record<string, unknown>> }): void {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen || gen.completed) return;

        // Reset generation timeout on activity — generation is still alive
        if (gen.generationTimer) {
            gen.lastActivity = Date.now();
        }

        for (const delta of data.deltas) {
            if (delta.type === 'text_append' && delta.partType === 'text') {
                gen.accumulatedText += delta.text;
            } else if (delta.type === 'text-delta' && delta.textDelta) {
                gen.accumulatedText += delta.textDelta;
            } else if (
                delta.type === 'part_add' &&
                (delta.part?.type === 'tool-invocation' || (delta.part?.type?.startsWith?.('tool-') && !delta.part?.type?.includes?.('result')))
            ) {
                const toolName = delta.part.toolInvocation?.toolName || delta.part.toolName || 'unknown';
                gen.toolStatus.push(`🔧 Using: ${toolName}`);
                debugLog('[MessageBridge] Tool detected via delta:', toolName, 'partType:', delta.part?.type);
                // On first tool call: react with AI-picked emoji and send any accumulated text as early acknowledgment
                if (gen.toolStatus.length === 1) {
                    if (gen.userMessageId) {
                        // Simple emoji reaction — AI-based selection disabled due to Electron network service crash
                        // TODO: re-enable pickAndSetToolReactionEmoji after fixing Electron stability
                        this.bot?.setReaction(gen.chatId, gen.userMessageId, '⚡').catch(() => {});
                    }
                    // Send accumulated text so far as early feedback (e.g. "好的，让我看看")
                    const earlyText = gen.accumulatedText.trim();
                    if (earlyText) {
                        this.bot?.sendMessage(gen.chatId, earlyText).catch(() => {});
                        gen.earlySentText = earlyText;
                        debugLog('[MessageBridge] Sent early acknowledgment:', earlyText.substring(0, 80));
                    }
                }
            } else {
                // Log unhandled delta types to debug tool detection issues
                debugLog('[MessageBridge] Delta type:', delta.type, 'partType:', delta.partType, 'part?.type:', delta.part?.type);
            }
        }
        // No streaming edits — only send final message on generation_completed
    }

    private async handleGenerationCompleted(data: { threadId: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);
        debugLog('[MessageBridge] handleGenerationCompleted called for:', data.threadId, 'gen exists:', !!gen, 'activeKeys:', [
            ...this.activeGenerations.keys(),
        ]);
        if (gen?.responseSent) {
            debugLog('[MessageBridge] Response already sent for thread:', data.threadId, '— skipping duplicate generation_completed');
            return;
        }
        if (!gen) {
            // Check dedup guard: if we just sent for this thread, skip fallback
            if (this.recentlySentThreads.has(data.threadId)) {
                debugLog('[MessageBridge] Skipping fallback — thread was recently handled:', data.threadId);
                return;
            }
            // Fallback: gen was lost (race condition with tool continuations).
            // Try to recover by reading the latest assistant message from DB and sending it.
            try {
                const thread = databaseService.getThreadById(data.threadId);
                if (!thread) return;
                // Find chatId by querying channel_mappings table directly
                const sqlite = databaseService.getSqlite();
                if (!sqlite) return;
                const mappingRow = sqlite
                    .prepare('SELECT external_chat_id FROM channel_mappings WHERE platform = ? AND thread_id = ? AND is_active = 1 LIMIT 1')
                    .get('telegram', data.threadId) as { external_chat_id: string } | undefined;
                if (!mappingRow) return;
                const chatId = parseInt(mappingRow.external_chat_id);
                const messages = databaseService.getMessagesByThreadId(data.threadId);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const lastAssistant = [...messages].reverse().find((m: any) => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });
                if (lastAssistant) {
                    const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const textParts = (msg.parts || []).filter((p: any) => p.type === 'text').map((p: any) => p.text);
                    const text = textParts.join('\n').trim();
                    if (text) {
                        debugLog('[MessageBridge] Fallback: sending recovered text, len:', text.length);
                        const cleanedText = text;
                        const shouldSendVoice = this.shouldSendVoiceReply(true);
                        if (shouldSendVoice) {
                            try {
                                const audioBuffer = await this.textToSpeech(cleanedText);
                                if (audioBuffer) await this.bot?.sendVoice(chatId, audioBuffer);
                                // eslint-disable-next-line no-empty
                            } catch {}
                        }
                        if (cleanedText) {
                            const truncated = cleanedText.length > 4000 ? cleanedText.substring(0, 4000) + '\n\n... (truncated)' : cleanedText;
                            await this.bot?.sendMessage(chatId, truncated).catch(() => {});
                        }
                        // Mark as recently sent to prevent any further duplicate sends
                        this.recentlySentThreads.add(data.threadId);
                        setTimeout(() => this.recentlySentThreads.delete(data.threadId), 30_000);
                    }
                }
            } catch (err) {
                debugLog('[MessageBridge] Fallback recovery error:', err instanceof Error ? err.stack || err.message : JSON.stringify(err));
                // Try to notify user even on error — find chatId from DB
                try {
                    const sqliteForErr = databaseService.getSqlite();
                    if (sqliteForErr) {
                        const row = sqliteForErr
                            .prepare('SELECT external_chat_id FROM channel_mappings WHERE platform = ? AND thread_id = ? AND is_active = 1 LIMIT 1')
                            .get('telegram', data.threadId) as { external_chat_id: string } | undefined;
                        if (row) {
                            await this.bot?.sendMessage(parseInt(row.external_chat_id), '⚠️ 消息处理出现异常，请重试').catch(() => {});
                        }
                    }
                } catch {
                    /* last resort, ignore */
                }
            }
            return;
        }

        // Check if this generation round involved tool calls.
        // Method 1: delta-based tracking (from message_delta handler)
        if (gen.toolStatus.length > 0) {
            // If we have accumulated text AND tool calls, the text is the final response
            // after tool execution — proceed to send it instead of waiting
            if (gen.accumulatedText.trim()) {
                debugLog('[MessageBridge] Tool calls detected but also have text response, sending final text. Tools:', gen.toolStatus.length);
                gen.toolStatus = [];
                // Fall through to send the accumulated text
            } else {
                debugLog('[MessageBridge] Tool calls detected via deltas, waiting for next completion. Tools:', gen.toolStatus.length);
                gen.accumulatedText = '';
                gen.toolStatus = [];
                // Safety net: if no new generation_completed arrives within 15s, recover from DB
                this.scheduleToolWaitRecovery(data.threadId, gen, 15_000);
                return;
            }
        }

        // Method 2: If deltas missed tool calls, check the latest assistant message parts in DB.
        // Only look at the LAST assistant message's parts to see if it ends with tool-invocation.
        try {
            const latestMsgs = databaseService.getMessagesByThreadId(data.threadId);
            const lastAsstMsg = [...latestMsgs].reverse().find((m: Record<string, unknown>) => {
                const parsed = typeof m.message === 'string' ? JSON.parse(m.message as string) : m.message;
                return (parsed as Record<string, unknown>).role === 'assistant';
            });
            if (lastAsstMsg) {
                const parsed = typeof lastAsstMsg.message === 'string' ? JSON.parse(lastAsstMsg.message as string) : lastAsstMsg.message;
                const parts = (parsed as Record<string, unknown>).parts as Array<Record<string, unknown>> | undefined;
                // Check if the last part is a tool invocation (meaning tools are still pending)
                const lastPart = parts?.[parts.length - 1];
                if (lastPart?.type === 'tool-invocation' || (lastPart?.type as string)?.startsWith?.('tool-')) {
                    debugLog('[MessageBridge] Tool calls detected via DB check, waiting for next completion');
                    gen.accumulatedText = '';
                    gen.toolStatus = [];
                    // Safety net: if no new generation_completed arrives within 15s, recover from DB
                    this.scheduleToolWaitRecovery(data.threadId, gen, 15_000);
                    return;
                }
            }
        } catch {
            // Ignore DB errors in tool detection
        }

        try {
            gen.completed = true;
            gen.stopTyping?.();
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            setPendingReactionCallback(null);
            setPendingSendVoiceCallback(null);
            setPendingSwitchCallback(null);

            // Safety: wrap the entire response delivery in a 60s timeout
            // to prevent hangs in TTS, image processing, or Telegram API calls
            gen.responseSent = true; // Mark before delivery to prevent duplicate sends from race conditions
            const DELIVERY_TIMEOUT_MS = 60_000;
            const deliveryTimeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Response delivery timeout')), DELIVERY_TIMEOUT_MS));
            await Promise.race([this.deliverResponse(gen, data.threadId), deliveryTimeout]);
        } catch (err) {
            debugLog('[MessageBridge] handleGenerationCompleted error:', err instanceof Error ? err.message : err);
            // If delivery timed out or failed, try to send a simple text fallback
            if (gen.accumulatedText?.trim()) {
                const fallbackText = gen.accumulatedText.length > 4000 ? gen.accumulatedText.substring(0, 4000) + '\n\n... (truncated)' : gen.accumulatedText;
                await this.bot?.sendMessage(gen.chatId, fallbackText).catch(() => {});
            }
        } finally {
            this.activeGenerations.delete(data.threadId);
            // Dedup guard: remember this threadId was just handled for 30s
            this.recentlySentThreads.add(data.threadId);
            setTimeout(() => this.recentlySentThreads.delete(data.threadId), 30_000);
        }
    }

    /**
     * Deliver the generation response to the user (text, voice, images).
     * Extracted to allow wrapping with a timeout.
     */
    /**
     * Send a message, auto-replying to the user's message in group chats.
     */
    /** Redact API keys and secrets from outgoing text */
    private redactSecrets(text: string): string {
        // Redact common API key patterns: sk-xxx, key-xxx, AIzaSyXxx, ghp_xxx, etc.
        return text
            .replace(/\b(sk-[a-zA-Z0-9]{20,})\b/g, m => m.substring(0, 5) + '...' + m.substring(m.length - 4))
            .replace(/\b(AIzaSy[a-zA-Z0-9_-]{30,})\b/g, m => m.substring(0, 8) + '...' + m.substring(m.length - 4))
            .replace(/\b(ghp_[a-zA-Z0-9]{30,})\b/g, m => m.substring(0, 6) + '...' + m.substring(m.length - 4))
            .replace(/\b(key-[a-zA-Z0-9]{20,})\b/g, m => m.substring(0, 6) + '...' + m.substring(m.length - 4))
            .replace(/\b(xai-[a-zA-Z0-9]{20,})\b/g, m => m.substring(0, 6) + '...' + m.substring(m.length - 4))
            .replace(/\b(sk-ant-[a-zA-Z0-9-]{20,})\b/g, m => m.substring(0, 9) + '...' + m.substring(m.length - 4))
            .replace(/\b(sk-proj-[a-zA-Z0-9-]{20,})\b/g, m => m.substring(0, 10) + '...' + m.substring(m.length - 4));
    }

    private async sendReply(gen: ActiveGeneration, text: string): Promise<void> {
        text = this.redactSecrets(text);
        const isGroup = gen.chatId < 0;
        const replyTo = isGroup ? gen.userMessageId : undefined;

        // Only split long messages (>200 chars) at double-newlines, max 3 segments to avoid spam
        if (text.length > 200) {
            const rawSegments = text
                .split(/\n\n+/)
                .map(s => s.trim())
                .filter(s => s.length > 0);
            // If splits into 2-3 reasonable segments, send separately
            if (rawSegments.length >= 2 && rawSegments.length <= 3) {
                for (let i = 0; i < rawSegments.length; i++) {
                    const msgReplyTo = i === 0 ? replyTo : undefined;
                    const segMsgId = await this.bot?.sendMessage(gen.chatId, rawSegments[i], undefined, msgReplyTo);
                    if (segMsgId) this.logSentMessageId(gen.chatId, segMsgId, 'text');
                    if (i < rawSegments.length - 1) {
                        await new Promise(resolve => setTimeout(resolve, 500 + Math.random() * 1500));
                    }
                }
                return;
            }
        }

        // Default: send as single message
        const msgId = await this.bot?.sendMessage(gen.chatId, text, undefined, replyTo);
        if (msgId) this.logSentMessageId(gen.chatId, msgId, 'text');
    }

    private async deliverResponse(gen: ActiveGeneration, threadId: string): Promise<void> {
        debugLog('[MessageBridge] deliverResponse for thread:', threadId, 'hasText:', !!gen.accumulatedText, 'textLen:', gen.accumulatedText?.length);

        // Shared set to prevent sending the same file multiple times across different extraction methods
        const sentFilePaths = new Set<string>();

        // Always check DB for generated image parts (e.g., nano-banana returns file parts alongside text)
        await this.sendGeneratedImages(gen.chatId, threadId, sentFilePaths);

        // Also check tool results for image file paths (e.g., `alma image generate` outputs paths in tool results)
        await this.sendFilesFromToolResults(gen.chatId, threadId, sentFilePaths);

        if (gen.accumulatedText) {
            // Check if AI already sent messages to this chat via tool calls (alma group send / alma dm)
            // If so, skip the automatic text reply to avoid duplicates
            try {
                const messages = databaseService.getMessagesByThreadId(threadId);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const lastAssistant = [...messages].reverse().find((m: any) => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });
                if (lastAssistant) {
                    const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                    const chatIdStr = String(gen.chatId);
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const toolSentToChat = ((msg.parts || []) as any[]).some((p: any) => {
                        if (!p.input?.command) return false;
                        const cmd = p.input.command as string;
                        return (cmd.includes('alma group send') || cmd.includes('alma dm') || cmd.includes('alma send')) && cmd.includes(chatIdStr);
                    });
                    if (toolSentToChat) {
                        debugLog('[MessageBridge] AI already sent to chat via tool call, skipping text reply to avoid duplicate');
                        return;
                    }
                    // Check if AI already sent voice/audio via Bash (alma tts + alma msg voice / alma send *.wav)
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const toolSentVoice = ((msg.parts || []) as any[]).some((p: any) => {
                        if (!p.input?.command) return false;
                        const cmd = p.input.command as string;
                        return cmd.includes('alma tts') || cmd.includes('alma msg voice') || (cmd.includes('alma send') && /\.(wav|ogg|mp3|opus)/.test(cmd));
                    });
                    if (toolSentVoice) {
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        (gen as any).voiceSentByTool = true;
                        debugLog('[MessageBridge] AI already sent voice via Bash tool call, marking voiceSentByTool');
                    }
                }
            } catch {
                // Ignore DB errors in dedup check
            }

            // Strip early-sent acknowledgment text to avoid duplicate messages
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const earlySent = (gen as any).earlySentText || '';
            let finalText = gen.accumulatedText;
            if (earlySent && finalText.startsWith(earlySent)) {
                finalText = finalText.substring(earlySent.length).trim();
                debugLog('[MessageBridge] Stripped early-sent text, remaining:', finalText.length);
            }
            if (!finalText) {
                // All text was already sent as early acknowledgment
                debugLog('[MessageBridge] No remaining text after stripping early ack');
                return;
            }
            // Suppress HEARTBEAT_OK that AI may accidentally output in normal chats
            if (finalText.trim() === 'HEARTBEAT_OK') {
                debugLog('[MessageBridge] Suppressing HEARTBEAT_OK in normal chat');
                return;
            }
            // Files are now sent explicitly by Alma via `alma send` skill — no more regex extraction
            const cleanedText = finalText;

            // Determine if we should send voice reply based on tts.auto setting
            // Skip auto TTS if AI already sent voice via SendVoice tool
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const voiceSentByTool = !!(gen as any).voiceSentByTool;
            let shouldSendVoice: boolean;
            const voiceDecision = voiceSentByTool ? false : this.shouldSendVoiceReply(gen.isVoiceInput);
            if (voiceDecision === 'smart') {
                const isGroupChat = gen.chatId < 0;
                shouldSendVoice = await this.shouldSendVoiceSmart(cleanedText, gen.chatId, !!gen.isVoiceInput, isGroupChat);
            } else {
                shouldSendVoice = !!voiceDecision;
            }
            debugLog('[MessageBridge] shouldSendVoice:', shouldSendVoice, 'isVoiceInput:', gen.isVoiceInput, 'mode:', voiceDecision);

            if (shouldSendVoice) {
                // Voice reply + text (some people prefer reading)
                let text = cleanedText;
                if (text.length > 4000) text = text.substring(0, 4000) + '\n\n... (truncated)';

                // Skip TTS for emoji-only or very short non-speech content
                // eslint-disable-next-line no-misleading-character-class
                const emojiPattern = /[\p{Emoji_Presentation}\p{Extended_Pictographic}\s\u200d\ufe0f]/gu;
                const strippedText = cleanedText.replace(emojiPattern, '').trim();
                const isSpeakable = strippedText.length > 0 && cleanedText.trim().length > 2;
                debugLog('[MessageBridge] TTS check: isSpeakable:', isSpeakable, 'stripped:', JSON.stringify(strippedText));

                if (isSpeakable) {
                    try {
                        await this.bot?.sendRecordVoiceAction(gen.chatId);
                        const audioBuffer = await this.textToSpeech(cleanedText);
                        debugLog('[MessageBridge] TTS result:', audioBuffer ? `${audioBuffer.length} bytes` : 'null');
                        if (audioBuffer) {
                            const voiceMsgId = await this.sendGroupVoice(gen.chatId, audioBuffer);
                            debugLog('[MessageBridge] Voice sent successfully, msgId:', voiceMsgId);
                        }
                    } catch (err) {
                        debugLog('[MessageBridge] TTS error:', err instanceof Error ? err.message : err);
                    }
                } else {
                    debugLog('[MessageBridge] Skipping TTS for emoji-only/short content');
                }
                // Always send text alongside voice (if there's text left after image extraction)
                if (text) {
                    await this.sendReply(gen, text).catch(() => {});
                }
            } else if (cleanedText) {
                // Text input → text reply
                let text = cleanedText;
                if (text.length > 4000) text = text.substring(0, 4000) + '\n\n... (truncated)';
                await this.sendReply(gen, text).catch(() => {});
            }
        } else {
            // No text — images were already sent above by sendGeneratedImages if any exist
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            if (!(gen as any)._sentGeneratedImages) {
                await this.sendReply(gen, '✅ 完成（无文本输出）').catch(() => {});
            }
        }
    }

    /**
     * Extract image paths from text, send them as photos, and return cleaned text with paths removed.
     */
    /**
     * Check DB for generated image file parts in the latest assistant message and send the first one as a Telegram photo.
     * Sets gen._sentGeneratedImages = true if an image was sent.
     */
    private async sendGeneratedImages(chatId: number, threadId: string, sentImagePaths?: Set<string>): Promise<boolean> {
        try {
            const latestMsgs = databaseService.getMessagesByThreadId(threadId);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const lastAsstMsg = [...latestMsgs].reverse().find((m: any) => {
                const parsed = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                return parsed.role === 'assistant';
            });
            if (!lastAsstMsg) return false;
            const parsed = typeof lastAsstMsg.message === 'string' ? JSON.parse(lastAsstMsg.message) : lastAsstMsg.message;
            const parts = parsed.parts || [];
            // Find the LAST image file part (most likely the generated output, not the reference input)
            // Also skip selfie reference images
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const imageParts = parts.filter((p: any) => p.type === 'file' && p.mediaType?.startsWith('image/') && p.url);
            // Pick the last image part — generated images come after reference images in the conversation flow
            const firstImagePart = imageParts.length > 0 ? imageParts[imageParts.length - 1] : null;
            if (!firstImagePart) return false;

            const match = firstImagePart.url.match(/^data:[^;]+;base64,(.+)$/s);
            if (!match) return false;

            const fs = await import('fs');
            const path = await import('path');
            const os = await import('os');
            const ext = firstImagePart.mediaType.includes('png') ? 'png' : firstImagePart.mediaType.includes('gif') ? 'gif' : 'jpg';
            const tmpPath = path.join(os.tmpdir(), `alma-gen-${Date.now()}.${ext}`);
            fs.writeFileSync(tmpPath, Buffer.from(match[1], 'base64'));
            debugLog(`[MessageBridge] Sending generated image: ${tmpPath} (${firstImagePart.mediaType})`);
            await this.sendGroupPhoto(chatId, tmpPath);
            sentImagePaths?.add(tmpPath);
            setTimeout(() => {
                try {
                    fs.unlinkSync(tmpPath);
                    // eslint-disable-next-line no-empty
                } catch {}
            }, 30000);

            // Mark on the gen object so we know images were sent
            const gen = [...this.activeGenerations.values()].find(g => g.chatId === chatId);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            if (gen) (gen as any)._sentGeneratedImages = true;
            return true;
        } catch (err) {
            debugLog('[MessageBridge] sendGeneratedImages error:', err);
            return false;
        }
    }

    /**
     * Scan tool results in the latest assistant message for image file paths and send them as photos.
     * This catches cases where `alma image generate` outputs a path in tool result but the AI
     * doesn't include it in its text reply.
     */
    private async sendFilesFromToolResults(chatId: number, threadId: string, sentFilePaths?: Set<string>): Promise<void> {
        try {
            const fs = await import('fs');
            const pathMod = await import('path');
            const messages = databaseService.getMessagesByThreadId(threadId);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const lastAsst = [...messages].reverse().find((m: any) => {
                const parsed = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                return parsed.role === 'assistant';
            });
            if (!lastAsst) return;
            const parsed = typeof lastAsst.message === 'string' ? JSON.parse(lastAsst.message) : lastAsst.message;
            const parts = parsed.parts || [];
            // Match any file path in tool results
            const filePathRegex = /([/~](?:[^\s`"'<>()[\]{}])+\.\w+)/g;
            const sentPaths = new Set<string>();

            const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'tiff', 'tif', 'heic', 'heif', 'avif']);
            const VIDEO_EXTS = new Set(['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'm4v', '3gp']);
            const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'opus', 'wma', 'aiff']);

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            for (const part of parts) {
                const partType = part.type || '';
                if (!partType.startsWith('tool-')) continue;
                const text = typeof part.result === 'string' ? part.result : part.text || '';
                if (!text) continue;
                const matches = text.matchAll(filePathRegex);
                for (const match of matches) {
                    let filePath = match[1];
                    filePath = filePath.replace(/[.,;:!?)]+$/, '');
                    if (filePath.startsWith('~')) {
                        filePath = filePath.replace('~', process.env.HOME || '/Users/me');
                    }
                    // Skip reference images from selfie album
                    if (filePath.includes('/selfies/') || filePath.includes('/alma/selfies')) continue;
                    if (sentPaths.has(filePath) || sentFilePaths?.has(filePath)) continue;
                    if (!fs.existsSync(filePath)) continue;
                    try {
                        const stat = fs.statSync(filePath);
                        if (!stat.isFile()) continue;
                    } catch {
                        continue;
                    }

                    const ext = pathMod.extname(filePath).replace('.', '').toLowerCase();
                    try {
                        if (IMAGE_EXTS.has(ext)) {
                            debugLog(`[MessageBridge] Sending image from tool result: ${filePath}`);
                            await this.sendGroupPhoto(chatId, filePath);
                        } else if (VIDEO_EXTS.has(ext)) {
                            debugLog(`[MessageBridge] Sending video from tool result: ${filePath}`);
                            await this.sendGroupVideo(chatId, filePath);
                        } else if (AUDIO_EXTS.has(ext)) {
                            // Send audio as voice bubble (OGG/Opus) instead of file attachment
                            debugLog(`[MessageBridge] Sending audio as voice from tool result: ${filePath}`);
                            try {
                                const { execFileSync } = await import('child_process');
                                const tmpOgg = `/tmp/alma-voice-${Date.now()}.ogg`;
                                execFileSync('ffmpeg', ['-i', filePath, '-c:a', 'libopus', '-b:a', '64k', '-y', tmpOgg], { timeout: 30000 });
                                const oggBuf = fs.readFileSync(tmpOgg);
                                await this.bot?.sendVoice(chatId, oggBuf);
                                fs.unlinkSync(tmpOgg);
                            } catch {
                                // Fallback: try sending raw file as voice
                                const buf = fs.readFileSync(filePath);
                                await this.bot?.sendVoice(chatId, buf);
                            }
                        } else {
                            debugLog(`[MessageBridge] Sending document from tool result: ${filePath}`);
                            await this.sendGroupDocument(chatId, filePath);
                        }
                        sentPaths.add(filePath);
                        sentFilePaths?.add(filePath);
                    } catch (sendErr) {
                        debugLog(`[MessageBridge] Failed to send file from tool result ${filePath}:`, sendErr instanceof Error ? sendErr.message : sendErr);
                    }
                }
            }
        } catch (err) {
            debugLog('[MessageBridge] sendFilesFromToolResults error:', err);
        }
    }

    // extractAndSendAllFiles removed — files are now sent explicitly via `alma send` skill

    private async handleGenerationError(data: { threadId: string; error?: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen) return;

        const rawError = data.error || 'Unknown error';
        debugLog('[MessageBridge] Generation error:', rawError.substring(0, 500));

        // Auto-recover from stale message ID errors by resetting the thread
        const isStaleMessageError = rawError.includes('not found') && rawError.includes('msg_');
        if (isStaleMessageError) {
            debugLog('[MessageBridge] Stale message ID detected, resetting thread:', data.threadId);
            try {
                // Delete all messages in the corrupted thread
                const { databaseService } = await import('../database-sqlite');
                const messages = databaseService.getMessagesByThreadId(data.threadId);
                for (const msg of messages) {
                    databaseService.deleteMessage(msg.id);
                }
                debugLog(`[MessageBridge] Cleared ${messages.length} messages from thread ${data.threadId}`);
                await this.bot?.sendMessage(gen.chatId, '🔄 对话记录已重置，请重新发送消息~');
            } catch (err) {
                debugLog('[MessageBridge] Thread reset failed:', err);
                await this.bot?.sendMessage(gen.chatId, '❌ 出了点问题，请重新发消息试试');
            }
            this.cleanupGeneration(data.threadId);
            return;
        }

        // Extract a short, user-friendly error message (no stack traces)
        const firstLine = rawError.split('\n')[0].substring(0, 200);
        const friendlyMsg = firstLine.includes('API') || firstLine.includes('Error') ? '出了点小问题，我重试一下~' : firstLine;
        const text = gen.accumulatedText ? `${gen.accumulatedText}\n\n❌ ${friendlyMsg}` : `❌ ${friendlyMsg}`;

        await this.sendReply(gen, text).catch(() => {});

        this.cleanupGeneration(data.threadId);
    }

    private cleanupGeneration(threadId: string): void {
        debugLog('[MessageBridge] cleanupGeneration:', threadId, 'existed:', this.activeGenerations.has(threadId));
        const gen = this.activeGenerations.get(threadId);
        gen?.stopTyping?.();
        if (gen?.generationTimer) clearInterval(gen.generationTimer);
        this.activeGenerations.delete(threadId);
    }

    /**
     * Safety net for tool-wait: if we returned from generation_completed expecting more tool rounds
     * but no new generation event arrives, recover the final response from DB.
     */
    private scheduleToolWaitRecovery(threadId: string, gen: ActiveGeneration, delayMs: number): void {
        setTimeout(async () => {
            const currentGen = this.activeGenerations.get(threadId);
            // Only act if the same generation is still waiting (hasn't been completed or replaced)
            if (!currentGen || currentGen !== gen || currentGen.completed || currentGen.responseSent) return;
            debugLog(`[MessageBridge] Tool-wait recovery triggered for thread: ${threadId} after ${delayMs}ms`);
            // Check if the thread is still generating on the server side
            try {
                const thread = databaseService.getThreadById(threadId);
                if (thread?.isGenerating) {
                    debugLog('[MessageBridge] Thread still generating on server, extending wait');
                    // Reschedule another check in 15s
                    this.scheduleToolWaitRecovery(threadId, gen, 15_000);
                    return;
                }
            } catch {
                // ignore DB errors
            }
            // Server is done generating — recover from DB
            try {
                const messages = databaseService.getMessagesByThreadId(threadId);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const lastAssistant = [...messages].reverse().find((m: any) => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });
                if (lastAssistant) {
                    const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                    const textParts = (((msg as Record<string, unknown>).parts as Array<Record<string, unknown>>) || [])
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        .filter((p: any) => p.type === 'text')
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        .map((p: any) => p.text);
                    const recovered = textParts.join('\n').trim();
                    if (recovered) {
                        const cleanedText = recovered;
                        if (cleanedText) {
                            const truncated = cleanedText.length > 4000 ? cleanedText.substring(0, 4000) + '\n\n... (truncated)' : cleanedText;
                            await this.bot?.sendMessage(gen.chatId, truncated).catch(() => {});
                        }
                    } else {
                        // Check for generated images
                        await this.sendGeneratedImages(gen.chatId, threadId);
                    }
                }
            } catch (err) {
                debugLog('[MessageBridge] Tool-wait recovery error:', err);
                await this.bot?.sendMessage(gen.chatId, '⚠️ 工具执行后恢复失败，请重试。').catch(() => {});
            }
            // Mark as recently sent BEFORE cleanup to prevent duplicate sends from generation_completed fallback
            this.recentlySentThreads.add(threadId);
            setTimeout(() => this.recentlySentThreads.delete(threadId), 30_000);
            this.cleanupGeneration(threadId);
        }, delayMs);
    }

    /**
     * Clean up all active generations (e.g., on WS disconnect).
     * Notifies users that their generation was interrupted.
     */
    private cleanupAllGenerations(reason: string): void {
        if (this.activeGenerations.size === 0) return;
        debugLog('[MessageBridge] cleanupAllGenerations:', reason, 'count:', this.activeGenerations.size);
        for (const [threadId, gen] of this.activeGenerations.entries()) {
            gen.stopTyping?.();
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            // Send partial text if available, otherwise send error
            const text = gen.accumulatedText?.trim() ? `${gen.accumulatedText.trim()}\n\n⚠️ ${reason}` : `⚠️ ${reason}`;
            this.bot?.sendMessage(gen.chatId, text).catch(() => {});
            this.activeGenerations.delete(threadId);
        }
    }

    /**
     * Get the OpenAI API key from Alma's provider database.
     */
    private getOpenAIApiKey(): string | null {
        try {
            const providers = databaseService.getEnabledProviders();
            // Prefer OpenAI providers with real API keys (not dummy/proxy providers with custom baseURL)
            const openaiProviders = providers.filter((p: Record<string, unknown>) => p.type === 'openai' && p.apiKey && p.apiKey !== 'dummy');
            // Prefer providers without custom baseURL (real OpenAI), fall back to any
            const realOpenai = openaiProviders.find((p: Record<string, unknown>) => !p.baseURL);
            return (realOpenai?.apiKey as string) || (openaiProviders[0]?.apiKey as string) || null;
        } catch {
            return null;
        }
    }

    /**
     * Detect emotion in user message and react with appropriate emoji.
     */
    private async detectAndReact(chatId: number, messageId: number, text: string): Promise<void> {
        try {
            // Use the same tool model resolution as other Alma tools (lazy imports to avoid circular deps)
            const { getEffectiveToolModel } = await import('../tool-model');
            const { parseModelString } = await import('../model-utils');
            const { getAIModelByProviderId } = await import('../ai-model');
            const { generateText } = await import('ai');

            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) return;

            const parsedModel = parseModelString(toolModelResult.model);
            if (!parsedModel) return;

            const { providerId, modelId } = parsedModel;
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            if (!aiModel) return;

            const result = await generateText({
                model: aiModel,
                system: 'You analyze the emotion/sentiment of a message and respond with ONLY a single emoji reaction, or "none" if no reaction is appropriate. Only react to messages with clear emotion (happiness, sadness, excitement, humor, love, anger, surprise). For neutral/factual messages, respond "none". Examples: "我好开心" → "❤️", "哈哈哈太搞笑了" → "😂", "今天天气怎样" → "none", "谢谢你" → "❤️", "卧槽" → "😮", "好难过" → "😢", "牛逼" → "🔥"',
                prompt: text,
                maxTokens: 10,
            });

            const emoji = result.text.trim();
            if (emoji && emoji !== 'none' && emoji.length <= 4) {
                await this.bot?.setReaction(chatId, messageId, emoji);
                debugLog(`[MessageBridge] AI reaction: ${emoji} for message: ${text.substring(0, 50)}`);
            }
        } catch (err) {
            debugLog('[MessageBridge] detectAndReact error:', err instanceof Error ? err.message : err);
        }
    }

    /**
     * Get TTS settings from Alma's settings or providers.
     */
    /**
     * Determine whether to send a voice reply based on tts.auto setting.
     * - "always": always send voice reply
     * - "inbound": only when user sent a voice message
     * - "off" or unset: never (unless isVoiceInput for backward compat)
     */
    private shouldSendVoiceReply(isVoiceInput?: boolean): boolean | 'smart' {
        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const ttsAuto = settings?.tts?.auto;

            if (ttsAuto === 'always') return true;
            if (ttsAuto === 'off') return false;
            if (ttsAuto === 'inbound') return !!isVoiceInput;
            if (ttsAuto === 'smart') return 'smart';

            // Default (no setting): voice reply only on voice input (backward compat)
            return !!isVoiceInput;
        } catch {
            return !!isVoiceInput;
        }
    }

    /**
     * AI-driven decision: should this reply be sent as voice?
     */
    private async shouldSendVoiceSmart(replyText: string, chatId: number, isVoiceInput: boolean, isGroupChat: boolean): Promise<boolean> {
        // Voice input → always reply with voice
        if (isVoiceInput) return true;

        try {
            const { getToolModel } = await import('../tool-model');
            const aiModel = getToolModel();
            if (!aiModel) return false;

            const { generateText } = await import('ai');

            // Get recent chat context
            const history = this.bot ? (isGroupChat ? this.bot.getGroupHistory(chatId) : []) : [];
            const recentLines = history
                .slice(-5)
                .map(m => `[${m.from}]: ${m.text.substring(0, 100)}`)
                .join('\n');

            const result = await generateText({
                model: aiModel,
                system:
                    'You decide if an AI chat reply should be sent as a VOICE message or TEXT. Answer ONLY "VOICE" or "TEXT".\n\n' +
                    'Choose VOICE when:\n' +
                    '- The reply is short and emotional (greetings, reactions, exclamations)\n' +
                    '- The reply is playful, funny, or warm\n' +
                    '- Someone just sent a voice message (always reply voice)\n' +
                    '- The reply is a short casual chat message (1-2 sentences)\n' +
                    '- It would feel more natural spoken than typed\n\n' +
                    'Choose TEXT when:\n' +
                    '- The reply contains code, links, commands, or technical content\n' +
                    '- The reply is long (>3 sentences) or complex\n' +
                    '- The reply contains structured information (lists, steps)\n' +
                    '- The reply is a formal or informational answer\n' +
                    '- Reading is more practical than listening\n\n' +
                    'In group chats, lean slightly towards TEXT unless the reply is clearly better as voice.\n' +
                    'In private chats, be more willing to use voice for casual conversation.',
                prompt: `${isGroupChat ? 'Group chat' : 'Private chat'}. ${isVoiceInput ? 'User sent VOICE.' : 'User sent text.'}\n${recentLines ? `Recent context:\n${recentLines}\n\n` : ''}Alma's reply: "${replyText.substring(0, 200)}"\n\nVOICE or TEXT?`,
                maxOutputTokens: 8,
            });

            const answer = result.text.trim().toUpperCase();
            const shouldVoice = answer.startsWith('VOICE');
            debugLog(`[MessageBridge] Smart TTS decision: "${replyText.substring(0, 50)}..." → ${answer} → ${shouldVoice}`);
            return shouldVoice;
        } catch (err) {
            debugLog('[MessageBridge] Smart TTS error:', err instanceof Error ? err.message : err);
            return isVoiceInput;
        }
    }

    private getTtsSettings(): TtsSettings | null {
        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const tts = settings?.tts;

            // Check for ElevenLabs config
            if (tts?.provider === 'elevenlabs' && tts?.apiKey) {
                return {
                    enabled: true,
                    provider: 'elevenlabs',
                    apiKey: tts.apiKey,
                    voiceId: tts.voiceId || 'r6qgCCGI7RWKXCagm158',
                    modelId: tts.modelId || 'eleven_multilingual_v2',
                };
            }

            // Fall back to OpenAI TTS
            const openaiKey = this.getOpenAIApiKey();
            if (openaiKey) {
                return {
                    enabled: true,
                    provider: 'openai',
                    apiKey: openaiKey,
                    voiceId: tts?.voiceId || 'alloy',
                };
            }

            // Fall back to local Qwen3-TTS (no API key needed)
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const fsMod = require('fs') as typeof import('fs');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const osMod = require('os') as typeof import('os');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const pathMod = require('path') as typeof import('path');
            const ttsDir = pathMod.join(osMod.homedir(), '.config', 'alma', 'tts');
            if (fsMod.existsSync(pathMod.join(ttsDir, 'tts_cli.py'))) {
                return {
                    enabled: true,
                    provider: 'local',
                    apiKey: '',
                    voiceId: 'vivian',
                };
            }

            return null;
        } catch {
            return null;
        }
    }

    /**
     * Transcribe a Telegram voice message using OpenAI Whisper API.
     */
    private async transcribeVoice(fileId: string): Promise<string | null> {
        try {
            const apiKey = this.getOpenAIApiKey();
            if (!apiKey) {
                debugLog('[MessageBridge] No OpenAI API key for Whisper');
                return null;
            }

            // Download file from Telegram
            const fileUrl = await this.bot?.getFileUrl(fileId);
            if (!fileUrl) {
                debugLog('[MessageBridge] Failed to get file URL');
                return null;
            }

            const fileResp = await fetch(fileUrl);
            if (!fileResp.ok) return null;
            const audioBytes = Buffer.from(await fileResp.arrayBuffer());

            // Send to Whisper API
            const formData = new FormData();
            formData.append('file', new Blob([audioBytes], { type: 'audio/ogg' }), 'voice.ogg');
            formData.append('model', 'whisper-1');
            formData.append('language', 'zh');

            const resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}` },
                body: formData,
            });

            if (!resp.ok) {
                debugLog('[MessageBridge] Whisper API error:', resp.status, await resp.text());
                return null;
            }

            const result = (await resp.json()) as { text: string };
            return result.text || null;
        } catch (err) {
            debugLog('[MessageBridge] transcribeVoice error:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    /**
     * Convert text to speech. Returns an OGG/Opus buffer or null.
     */
    private async textToSpeech(text: string): Promise<Buffer | null> {
        try {
            // Truncate very long texts
            const maxChars = 4000;
            const inputText = text.length > maxChars ? text.substring(0, maxChars) + '...' : text;

            const ttsSettings = this.getTtsSettings();
            if (!ttsSettings) {
                debugLog('[MessageBridge] No TTS settings available');
                return null;
            }

            const localVoice = ttsSettings.voiceId || 'vivian';
            if (ttsSettings.provider === 'elevenlabs') {
                const result = await this.elevenLabsTts(inputText, ttsSettings);
                if (result) return result;
                debugLog('[MessageBridge] ElevenLabs failed, falling back to local Qwen3-TTS');
                return await this.localQwenTts(inputText, localVoice);
            } else if (ttsSettings.provider === 'local' || ttsSettings.provider === 'qwen') {
                return await this.localQwenTts(inputText, localVoice);
            } else {
                const result = await this.openaiTts(inputText, ttsSettings);
                if (result) return result;
                debugLog('[MessageBridge] OpenAI TTS failed, falling back to local Qwen3-TTS');
                return await this.localQwenTts(inputText, localVoice);
            }
        } catch (err) {
            debugLog('[MessageBridge] textToSpeech error:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    private async localQwenTts(text: string, voice?: string): Promise<Buffer | null> {
        try {
            const { execFileSync, execSync } = await import('child_process');
            const os = await import('os');
            const pathMod = await import('path');
            const fs = await import('fs');

            const ttsDir = pathMod.default.join(os.default.homedir(), '.config', 'alma', 'tts');
            const pythonPath = pathMod.default.join(ttsDir, '.venv', 'bin', 'python3');
            const scriptPath = pathMod.default.join(ttsDir, 'tts_cli.py');

            // Auto-setup: copy bundled scripts and create venv if needed
            if (!fs.existsSync(scriptPath)) {
                debugLog('[MessageBridge] Qwen3-TTS not found, attempting auto-setup...');
                try {
                    await this.setupLocalTts(ttsDir);
                } catch (setupErr) {
                    debugLog('[MessageBridge] Qwen3-TTS auto-setup failed:', setupErr instanceof Error ? setupErr.message : setupErr);
                    return null;
                }
            }

            if (!fs.existsSync(scriptPath)) {
                debugLog('[MessageBridge] Qwen3-TTS not installed after setup attempt');
                return null;
            }

            // Auto-create venv if missing
            if (!fs.existsSync(pythonPath)) {
                debugLog('[MessageBridge] Creating Qwen3-TTS venv...');
                try {
                    execSync(`python3 -m venv "${pathMod.default.join(ttsDir, '.venv')}"`, { timeout: 60000 });
                    const pipPath = pathMod.default.join(ttsDir, '.venv', 'bin', 'pip');
                    const reqPath = pathMod.default.join(ttsDir, 'requirements.txt');
                    if (fs.existsSync(reqPath)) {
                        execSync(`"${pipPath}" install -r "${reqPath}"`, { timeout: 600000, encoding: 'utf-8' });
                    }
                    debugLog('[MessageBridge] Qwen3-TTS venv created successfully');
                } catch (venvErr) {
                    debugLog('[MessageBridge] Qwen3-TTS venv creation failed:', venvErr instanceof Error ? venvErr.message : venvErr);
                    return null;
                }
            }

            const outputPath = pathMod.default.join(os.default.tmpdir(), `alma-qwen-tts-${Date.now()}.wav`);

            // Truncate for TTS (keep it reasonable)
            const ttsText = text.length > 500 ? text.substring(0, 500) + '...' : text;

            const ttsVoice = voice || 'vivian';
            const modelsDir = pathMod.default.join(ttsDir, 'models');
            execFileSync(pythonPath, [scriptPath, '--text', ttsText, '--voice', ttsVoice, '--models-dir', modelsDir, '--output', outputPath], {
                timeout: 300000,
                encoding: 'utf-8',
            });

            if (fs.existsSync(outputPath)) {
                const wavBuffer = fs.readFileSync(outputPath);
                // Convert WAV to OGG/Opus for Telegram voice messages
                try {
                    const oggPath = outputPath.replace('.wav', '.ogg');
                    execFileSync('ffmpeg', ['-i', outputPath, '-c:a', 'libopus', '-b:a', '64k', '-y', oggPath], { timeout: 30000 });
                    const oggBuffer = fs.readFileSync(oggPath);
                    // Cleanup
                    try {
                        fs.unlinkSync(outputPath);
                    } catch {
                        /* */
                    }
                    try {
                        fs.unlinkSync(oggPath);
                    } catch {
                        /* */
                    }
                    debugLog(`[MessageBridge] Qwen3-TTS generated ${oggBuffer.length} bytes (OGG/Opus)`);
                    return oggBuffer;
                } catch {
                    // Fallback: send WAV directly
                    debugLog(`[MessageBridge] Qwen3-TTS generated ${wavBuffer.length} bytes (WAV, ffmpeg conversion failed)`);
                    try {
                        fs.unlinkSync(outputPath);
                    } catch {
                        /* */
                    }
                    return wavBuffer;
                }
            }
            return null;
        } catch (err) {
            debugLog('[MessageBridge] Qwen3-TTS error:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    private async setupLocalTts(ttsDir: string): Promise<void> {
        const fs = await import('fs');
        const pathMod = await import('path');

        // Create tts directory
        fs.mkdirSync(ttsDir, { recursive: true });

        // Copy bundled scripts from app resources
        // In dev: electron/tts/  In prod: resources/tts/
        const possibleBundledDirs = [
            pathMod.default.join(__dirname, '..', 'tts'),
            pathMod.default.join(__dirname, '..', '..', 'electron', 'tts'),
            pathMod.default.join(__dirname, '..', '..', 'resources', 'tts'),
        ];

        let bundledDir: string | null = null;
        for (const dir of possibleBundledDirs) {
            if (fs.existsSync(pathMod.default.join(dir, 'tts_cli.py'))) {
                bundledDir = dir;
                break;
            }
        }

        if (!bundledDir) {
            throw new Error('Bundled TTS scripts not found');
        }

        // Copy scripts
        for (const file of ['tts_cli.py', 'main.py', 'requirements.txt']) {
            const src = pathMod.default.join(bundledDir, file);
            const dst = pathMod.default.join(ttsDir, file);
            if (fs.existsSync(src) && !fs.existsSync(dst)) {
                fs.copyFileSync(src, dst);
            }
        }

        debugLog('[MessageBridge] Qwen3-TTS scripts copied to', ttsDir);
    }

    private async elevenLabsTts(text: string, settings: TtsSettings): Promise<Buffer | null> {
        const voiceId = settings.voiceId || 'r6qgCCGI7RWKXCagm158';
        const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
            method: 'POST',
            headers: {
                'xi-api-key': settings.apiKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                text,
                model_id: settings.modelId || 'eleven_multilingual_v2',
                output_format: 'mp3_44100_128',
            }),
        });

        if (!resp.ok) {
            debugLog('[MessageBridge] ElevenLabs TTS error:', resp.status);
            return null;
        }

        const mp3Buffer = Buffer.from(await resp.arrayBuffer());

        // Convert MP3 to OGG/Opus for Telegram voice messages
        try {
            return await this.convertToOpus(mp3Buffer);
        } catch (err) {
            debugLog('[MessageBridge] MP3→Opus conversion failed, returning MP3:', err);
            return mp3Buffer;
        }
    }

    /**
     * Convert audio buffer to OGG/Opus format using ffmpeg (required for Telegram voice messages).
     */
    private async convertToOpus(inputBuffer: Buffer): Promise<Buffer> {
        const id = Math.random().toString(36).slice(2, 10);
        const tmpIn = `/tmp/alma-tts-in-${id}.mp3`;
        const tmpOut = `/tmp/alma-tts-out-${id}.ogg`;
        const fs = await import('fs');
        const cp = await import('child_process');

        fs.writeFileSync(tmpIn, inputBuffer);
        try {
            cp.execSync(`ffmpeg -y -i "${tmpIn}" -c:a libopus -b:a 64k -ar 48000 -ac 1 "${tmpOut}"`, {
                stdio: 'pipe',
                timeout: 15000,
            });
            const result = fs.readFileSync(tmpOut);
            return result;
        } finally {
            try {
                fs.unlinkSync(tmpIn);
            } catch (_e) {
                /* cleanup */
            }
            try {
                fs.unlinkSync(tmpOut);
            } catch (_e) {
                /* cleanup */
            }
        }
    }

    private async openaiTts(text: string, settings: TtsSettings): Promise<Buffer | null> {
        const resp = await fetch('https://api.openai.com/v1/audio/speech', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${settings.apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                model: 'tts-1',
                input: text,
                voice: settings.voiceId || 'alloy',
                response_format: 'opus',
            }),
        });

        if (!resp.ok) {
            debugLog('[MessageBridge] OpenAI TTS error:', resp.status);
            return null;
        }

        return Buffer.from(await resp.arrayBuffer());
    }
}
