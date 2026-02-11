/**
 * Message Bridge
 *
 * Bridges messages between Telegram and Alma.
 * Connects to Alma's WebSocket to trigger generation and receive streaming updates.
 * Progressively edits Telegram messages as the response streams in.
 */

import { WebSocket } from 'ws';
import { appendFileSync } from 'fs';
import { TelegramBot, type TelegramSettings } from './telegram-bot';
import { setPendingReactionCallback } from '../tools/setReaction';
import { setPendingSendVoiceCallback } from '../tools/sendVoice'; // kept for cleanup
import { setPendingSwitchCallback } from '../tools/createThread';
// Settings management now handled via self-management skill (not dedicated tools)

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
    private ws: WebSocket | null = null;
    private settings: TelegramSettings;
    private port: number;
    private activeGenerations = new Map<string, ActiveGeneration>(); // threadId -> generation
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
            // eslint-disable-next-line prefer-const
            let { threadId, isNew } = await channelMappingService.getOrCreateMapping('telegram', String(chatId), String(userId), defaultModel);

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

                const newThread = databaseService.createThread(username ? `Telegram: ${username}` : 'Telegram Chat', defaultModel);
                channelMappingService.setActiveThread('telegram', String(chatId), String(userId), newThread.id);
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
            const currentUserId = userId;
            setPendingSwitchCallback((newThreadId: string) => {
                channelMappingService.setActiveThread('telegram', String(currentChatId), String(currentUserId), newThreadId);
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

            // Generation idle timeout watchdog — checks every 30s, triggers after 3 min idle
            const GENERATION_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
            const generationStartTime = Date.now();
            const generationTimer = setInterval(async () => {
                const gen = this.activeGenerations.get(threadId);
                if (!gen || gen.completed) {
                    clearInterval(generationTimer);
                    return;
                }
                const idleMs = Date.now() - (gen.lastActivity || generationStartTime);
                if (idleMs < GENERATION_IDLE_TIMEOUT_MS) return; // Still active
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
                            const cleanedText = await this.extractAndSendImages(chatId, recovered);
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
                // If recovery failed or no text/images, send timeout message
                await this.bot?.sendMessage(chatId, '⏰ 响应超时，请重试。').catch(() => {});
            }, 30_000); // Check every 30s

            // Set up active generation tracking (no initial message; first message sent on first text delta)
            this.activeGenerations.set(threadId, {
                chatId,
                threadId,
                userMessageId,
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
            let model = thread?.model || defaultModel;

            // Use tool model to detect if user wants image generation/editing
            // If so, switch to an image-capable model (e.g., nano-banana)
            let isImageGenMode = false;
            try {
                const needsImageModel = await this.detectImageIntent(text, imagePaths);
                if (needsImageModel) {
                    const { supportsImageOutput } = await import('../model-capabilities');
                    const currentModelId = model?.split(':')[1] || model || '';
                    const currentSupportsImageOutput = await supportsImageOutput(currentModelId, 'google');
                    if (!currentSupportsImageOutput) {
                        const imageModel = await this.findImageCapableModel();
                        if (imageModel) {
                            debugLog(`[MessageBridge] Intent: image gen/edit → switching to ${imageModel} (was: ${model})`);
                            model = imageModel;
                            isImageGenMode = true;
                        }
                    } else {
                        isImageGenMode = true;
                    }
                }
            } catch (err) {
                debugLog('[MessageBridge] Image intent detection failed:', err);
            }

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
                    ? `\n\nGROUP CHAT RULES: This is a group chat. Multiple people are talking. Each message is prefixed with [From: name (@username)]. Address people by name. Be a good group participant — don't dominate the conversation. Only respond when directly addressed or when you can add genuine value. Keep responses shorter than in private chats.

PERSONALIZATION: Each person has their own conversation thread and memory. You remember past interactions with each person separately. Over time, you learn their personality, preferences, communication style, and interests. Use this knowledge to give personalized responses:
- If someone always jokes around, match their humor
- If someone is technical, use precise language
- If someone prefers Chinese/English, adapt your language
- Reference past conversations naturally ("上次你说的那个项目怎么样了？")

After meaningful conversations, proactively store key facts about the person using the memory skill (alma memory add "User @xxx prefers..., works on..., personality is..."). This builds a richer profile over time.`
                    : '';
                const platformHint = `[System: The user is chatting with you via Telegram (username: @${username || 'unknown'})${isGroup ? ' in a GROUP CHAT' : ''}. But remember — you live on the user's ${osName} computer, not inside Telegram. Telegram is just the communication channel. You have full access to the operating system: you can take screenshots, run commands, read/write files, browse the web, and do anything a desktop AI agent can do.

IMPORTANT — Image delivery to Telegram: Any absolute image file path (e.g. /tmp/screenshot.jpg) that appears in your text reply will be AUTOMATICALLY extracted and sent as a Telegram photo BEFORE your text message. This is already implemented and working. You DO have the ability to send images to Telegram. Just include the file path in your response text and it will be delivered as a photo. Do NOT tell the user you cannot send images — you CAN and it works.

Voice replies are also sent automatically. Keep responses concise since the user is on mobile.${groupHint}]`;
                let fullText = `${platformHint}\n\n${text}`;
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
                                source: 'telegram',
                                // Disable tools for image generation models — they should generate images directly
                                ...(isImageGenMode ? { noTools: true, ephemeralModel: true } : {}),
                            },
                        })
                    );
                } catch (err) {
                    debugLog('[MessageBridge] WS send error:', err);
                    stopTyping();
                    await this.bot?.sendMessage(chatId, '❌ 发送消息失败，请重试').catch(() => {});
                    this.activeGenerations.delete(threadId);
                }
            } else {
                stopTyping();
                await this.bot?.sendMessage(chatId, '❌ 内部连接错误，请重试');
                this.activeGenerations.delete(threadId);
            }
        } catch (err) {
            debugLog('[MessageBridge] handleMessage error:', err instanceof Error ? err.stack || err.message : err);
            await this.bot?.sendMessage(chatId, '❌ 出错了，请重试').catch(() => {});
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

                    const thread = databaseService.createThread(title, defaultModel);

                    // Set as active
                    channelMappingService.setActiveThread('telegram', String(chatId), String(userId), thread.id);

                    await this.bot?.sendMessage(chatId, `✅ 新对话已创建: "${title}"`);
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
            await this.bot?.sendMessage(chatId, '❌ 命令执行失败').catch(() => {});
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
                // On first tool call: react with 🤔 and send any accumulated text as early acknowledgment
                if (gen.toolStatus.length === 1) {
                    if (gen.userMessageId) {
                        this.bot?.setReaction(gen.chatId, gen.userMessageId, '🤔').catch(() => {});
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
        if (!gen) {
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
                        const cleanedText = await this.extractAndSendImages(chatId, text);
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
        }
    }

    /**
     * Deliver the generation response to the user (text, voice, images).
     * Extracted to allow wrapping with a timeout.
     */
    private async deliverResponse(gen: ActiveGeneration, threadId: string): Promise<void> {
        debugLog('[MessageBridge] deliverResponse for thread:', threadId, 'hasText:', !!gen.accumulatedText, 'textLen:', gen.accumulatedText?.length);

        // Always check DB for generated image parts (e.g., nano-banana returns file parts alongside text)
        await this.sendGeneratedImages(gen.chatId, threadId);

        if (gen.accumulatedText) {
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
            // Extract and send any image files mentioned in the response, remove paths from text
            const cleanedText = await this.extractAndSendImages(gen.chatId, finalText);

            // Determine if we should send voice reply based on tts.auto setting
            // Skip auto TTS if AI already sent voice via SendVoice tool
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const shouldSendVoice = !(gen as any).voiceSentByTool && this.shouldSendVoiceReply(gen.isVoiceInput);
            debugLog('[MessageBridge] shouldSendVoice:', shouldSendVoice, 'isVoiceInput:', gen.isVoiceInput);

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
                            await this.bot?.sendVoice(gen.chatId, audioBuffer);
                            debugLog('[MessageBridge] Voice sent successfully');
                        }
                    } catch (err) {
                        debugLog('[MessageBridge] TTS error:', err instanceof Error ? err.message : err);
                    }
                } else {
                    debugLog('[MessageBridge] Skipping TTS for emoji-only/short content');
                }
                // Always send text alongside voice (if there's text left after image extraction)
                if (text) {
                    await this.bot?.sendMessage(gen.chatId, text).catch(() => {});
                }
            } else if (cleanedText) {
                // Text input → text reply
                let text = cleanedText;
                if (text.length > 4000) text = text.substring(0, 4000) + '\n\n... (truncated)';
                await this.bot?.sendMessage(gen.chatId, text).catch(() => {});
            }
        } else {
            // No text — images were already sent above by sendGeneratedImages if any exist
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            if (!(gen as any)._sentGeneratedImages) {
                await this.bot?.sendMessage(gen.chatId, '✅ 完成（无文本输出）').catch(() => {});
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
    private async sendGeneratedImages(chatId: number, threadId: string): Promise<boolean> {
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
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const firstImagePart = parts.find((p: any) => p.type === 'file' && p.mediaType?.startsWith('image/') && p.url);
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
            await this.bot?.sendPhoto(chatId, tmpPath);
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

    private async extractAndSendImages(chatId: number, text: string): Promise<string> {
        try {
            const fs = await import('fs');
            // Match file paths that look like images (absolute paths ending in image extensions)
            const imagePathRegex = /[`]?([/~][^\s`"'<>]+\.(?:jpg|jpeg|png|gif|webp|bmp))[`]?/gi;
            const matches = [...text.matchAll(imagePathRegex)];
            const sent = new Set<string>();
            const sentFullMatches: string[] = [];
            // Collect all matched paths first
            const paths: { filePath: string; fullMatch: string }[] = [];
            for (const match of matches) {
                let filePath = match[1];
                if (filePath.startsWith('~')) {
                    filePath = filePath.replace('~', process.env.HOME || '/Users/me');
                }
                if (!sent.has(filePath) && fs.existsSync(filePath)) {
                    paths.push({ filePath, fullMatch: match[0] });
                    sent.add(filePath);
                }
            }
            // Filter out thumbnails if the original exists (e.g. skip foo-thumb.jpg if foo.jpg exists)
            const allPaths = paths.map(p => p.filePath);
            const filtered = paths.filter(p => {
                const thumbMatch = p.filePath.match(/(.+)-thumb(\.\w+)$/);
                if (thumbMatch) {
                    const original = thumbMatch[1] + thumbMatch[2];
                    return !allPaths.includes(original);
                }
                return true;
            });
            let cleanedText = text;
            for (const { filePath, fullMatch } of filtered) {
                debugLog(`[MessageBridge] Sending image: ${filePath}`);
                await this.bot?.sendPhoto(chatId, filePath);
                sentFullMatches.push(fullMatch);
            }
            // Remove sent image paths from text
            for (const fm of sentFullMatches) {
                cleanedText = cleanedText.replace(fm, '');
            }
            // Clean up empty lines left behind
            cleanedText = cleanedText.replace(/\n{3,}/g, '\n\n').trim();
            return cleanedText;
        } catch (err) {
            debugLog('[MessageBridge] extractAndSendImages error:', err instanceof Error ? err.message : err);
            return text;
        }
    }

    private async handleGenerationError(data: { threadId: string; error?: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen) return;

        const errorMsg = data.error || 'Unknown error';
        const text = gen.accumulatedText ? `${gen.accumulatedText}\n\n❌ 错误: ${errorMsg}` : `❌ 错误: ${errorMsg}`;

        await this.bot?.sendMessage(gen.chatId, text).catch(() => {});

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
            if (!currentGen || currentGen !== gen || currentGen.completed) return;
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
                        const cleanedText = await this.extractAndSendImages(gen.chatId, recovered);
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
    /**
     * Use tool model to detect if user's request involves image generation or editing.
     */
    private async detectImageIntent(text: string, imagePaths?: string[]): Promise<boolean> {
        try {
            const { getEffectiveToolModel } = await import('../tool-model');
            const { parseModelString } = await import('../model-utils');
            const { getAIModelByProviderId } = await import('../ai-model');
            const { generateText } = await import('ai');

            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) return !!(imagePaths && imagePaths.length > 0); // fallback

            const parsedModel = parseModelString(toolModelResult.model);
            if (!parsedModel) return !!(imagePaths && imagePaths.length > 0);

            const { providerId, modelId } = parsedModel;
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            if (!aiModel) return !!(imagePaths && imagePaths.length > 0);

            const hasImages = imagePaths && imagePaths.length > 0;
            const prompt = hasImages
                ? `User sent image(s) with text: "${text}"\nIs the user asking to generate, edit, modify, or transform an image? Answer YES or NO only.`
                : `User text: "${text}"\nIs the user asking to generate, create, draw, or make an image/picture/photo/selfie? This includes requests like "发自拍", "拍张照", "让我看看你", "send a selfie", "show me what you look like". Answer YES or NO only.`;

            const result = await generateText({
                model: aiModel,
                system: 'You determine whether a user request involves image generation or image editing. Answer ONLY "YES" or "NO". Examples: "画一只猫" → YES, "帮我把背景换成蓝色" → YES, "generate a logo" → YES, "今天天气怎样" → NO, "你好" → NO, "帮我写代码" → NO, "这张图片是什么" → NO, "给这张照片加个帽子" → YES, "把图片变成卡通风格" → YES, "发自拍" → YES, "给我看看你" → YES, "拍张照" → YES, "send me a selfie" → YES',
                prompt,
                maxTokens: 5,
            });

            const answer = result.text.trim().toUpperCase();
            debugLog(`[MessageBridge] Image intent detection: "${text.substring(0, 50)}" → ${answer} (hasImages: ${hasImages})`);
            return answer.startsWith('YES');
        } catch (err) {
            debugLog('[MessageBridge] detectImageIntent error:', err instanceof Error ? err.message : err);
            // Fallback: if images attached, assume image editing
            return !!(imagePaths && imagePaths.length > 0);
        }
    }

    /**
     * Find a model that supports image output (e.g., nano-banana).
     */
    private async findImageCapableModel(): Promise<string | null> {
        try {
            const { supportsImageOutput } = await import('../model-capabilities');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const providers = databaseService.getAllProviders().filter((p: any) => p.enabled);
            for (const provider of providers) {
                if (provider.type !== 'google') continue;
                const models = typeof provider.models === 'string' ? JSON.parse(provider.models) : provider.models || [];
                for (const m of models) {
                    const mId = typeof m === 'string' ? m : m.id;
                    if (await supportsImageOutput(mId, 'google')) {
                        return `${provider.id}:${mId}`;
                    }
                }
            }
        } catch (err) {
            debugLog('[MessageBridge] findImageCapableModel error:', err);
        }
        return null;
    }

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
    private shouldSendVoiceReply(isVoiceInput?: boolean): boolean {
        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const ttsAuto = settings?.tts?.auto;

            if (ttsAuto === 'always') return true;
            if (ttsAuto === 'off') return false;
            if (ttsAuto === 'inbound') return !!isVoiceInput;

            // Default (no setting): voice reply only on voice input (backward compat)
            return !!isVoiceInput;
        } catch {
            return !!isVoiceInput;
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

            if (ttsSettings.provider === 'elevenlabs') {
                const result = await this.elevenLabsTts(inputText, ttsSettings);
                if (result) return result;
                // Fallback to OpenAI TTS if ElevenLabs fails
                debugLog('[MessageBridge] ElevenLabs failed, falling back to OpenAI TTS');
                const openaiKey = this.getOpenAIApiKey();
                if (openaiKey) {
                    return await this.openaiTts(inputText, { enabled: true, provider: 'openai', apiKey: openaiKey, voiceId: 'alloy' });
                }
                return null;
            } else {
                return await this.openaiTts(inputText, ttsSettings);
            }
        } catch (err) {
            debugLog('[MessageBridge] textToSpeech error:', err instanceof Error ? err.message : err);
            return null;
        }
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
