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
            onMessage: (chatId, userId, text, username, messageId, voiceFileId) => this.handleMessage(chatId, userId, text, username, messageId, voiceFileId),
            onCommand: (chatId, userId, command, args) => this.handleCommand(chatId, userId, command, args),
        });

        this.connectWebSocket();
        await this.bot.start();
        console.log('[MessageBridge] Started');
    }

    async stop(): Promise<void> {
        await this.bot?.stop();
        this.bot = null;
        this.ws?.close();
        this.ws = null;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.activeGenerations.clear();
        console.log('[MessageBridge] Stopped');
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

    private async handleMessage(chatId: number, userId: number, text: string, username?: string, userMessageId?: number, voiceFileId?: string): Promise<void> {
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

                const newThread = databaseService.createThread(username ? `Telegram: ${username}` : 'Telegram Chat', defaultModel);
                channelMappingService.setActiveThread('telegram', String(chatId), String(userId), newThread.id);
                threadId = newThread.id;

                // Tell the AI about the busy thread so it can use ReadThread to get context
                text = `[System: Previous thread (${busyThreadId}) is still processing. Use ReadThread tool to get context if needed.]\n\n${text}`;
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
            });

            // Get thread to find model
            const thread = databaseService.getThreadById(threadId);
            const model = thread?.model || defaultModel;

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
                const platformHint = `[System: The user is chatting with you via Telegram (username: @${username || 'unknown'}). But remember — you live on the user's ${osName} computer, not inside Telegram. Telegram is just the communication channel. You have full access to the operating system: you can take screenshots, run commands, read/write files, browse the web, and do anything a desktop AI agent can do. Keep responses concise since the user is on mobile.]`;
                const fullText = `${platformHint}\n\n${text}`;
                this.ws.send(
                    JSON.stringify({
                        type: 'generate_response',
                        data: {
                            threadId,
                            model,
                            userMessage: {
                                role: 'user',
                                parts: [{ type: 'text', text: fullText }],
                            },
                        },
                    })
                );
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

        for (const delta of data.deltas) {
            if (delta.type === 'text_append' && delta.partType === 'text') {
                gen.accumulatedText += delta.text;
            } else if (delta.type === 'text-delta' && delta.textDelta) {
                gen.accumulatedText += delta.textDelta;
            } else if (delta.type === 'part_add' && delta.part?.type === 'tool-invocation') {
                const toolName = delta.part.toolInvocation?.toolName || delta.part.toolName || 'unknown';
                gen.toolStatus.push(`🔧 Using: ${toolName}`);
                // React with 🤔 on first tool call to indicate thinking/working
                if (gen.toolStatus.length === 1 && gen.userMessageId) {
                    this.bot?.setReaction(gen.chatId, gen.userMessageId, '🤔').catch(() => {});
                }
            }
        }
        // No streaming edits — only send final message on generation_completed
    }

    private async handleGenerationCompleted(data: { threadId: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen) return;

        try {
            gen.completed = true;
            gen.stopTyping?.();
            setPendingReactionCallback(null);
            setPendingSendVoiceCallback(null);
            setPendingSwitchCallback(null);

            debugLog(
                '[MessageBridge] handleGenerationCompleted for thread:',
                data.threadId,
                'hasText:',
                !!gen.accumulatedText,
                'textLen:',
                gen.accumulatedText?.length
            );

            if (gen.accumulatedText) {
                // Extract and send any image files mentioned in the response
                await this.extractAndSendImages(gen.chatId, gen.accumulatedText);

                // Determine if we should send voice reply based on tts.auto setting
                const shouldSendVoice = this.shouldSendVoiceReply(gen.isVoiceInput);
                debugLog('[MessageBridge] shouldSendVoice:', shouldSendVoice, 'isVoiceInput:', gen.isVoiceInput);

                if (shouldSendVoice) {
                    // Voice reply + text (some people prefer reading)
                    let text = gen.accumulatedText;
                    if (text.length > 4000) text = text.substring(0, 4000) + '\n\n... (truncated)';
                    try {
                        await this.bot?.sendRecordVoiceAction(gen.chatId);
                        const audioBuffer = await this.textToSpeech(gen.accumulatedText);
                        debugLog('[MessageBridge] TTS result:', audioBuffer ? `${audioBuffer.length} bytes` : 'null');
                        if (audioBuffer) {
                            await this.bot?.sendVoice(gen.chatId, audioBuffer);
                            debugLog('[MessageBridge] Voice sent successfully');
                        }
                    } catch (err) {
                        debugLog('[MessageBridge] TTS error:', err instanceof Error ? err.message : err);
                    }
                    // Always send text alongside voice
                    await this.bot?.sendMessage(gen.chatId, text).catch(() => {});
                } else {
                    // Text input → text reply
                    let text = gen.accumulatedText;
                    if (text.length > 4000) text = text.substring(0, 4000) + '\n\n... (truncated)';
                    await this.bot?.sendMessage(gen.chatId, text).catch(() => {});
                }
            } else {
                await this.bot?.sendMessage(gen.chatId, '✅ 完成（无文本输出）').catch(() => {});
            }
        } catch (err) {
            debugLog('[MessageBridge] handleGenerationCompleted error:', err instanceof Error ? err.message : err);
        } finally {
            this.activeGenerations.delete(data.threadId);
        }
    }

    private async extractAndSendImages(chatId: number, text: string): Promise<void> {
        try {
            const fs = await import('fs');
            // Match file paths that look like images (absolute paths ending in image extensions)
            const imagePathRegex = /[`]?([/~][^\s`"'<>]+\.(?:jpg|jpeg|png|gif|webp|bmp))[`]?/gi;
            const matches = [...text.matchAll(imagePathRegex)];
            const sent = new Set<string>();
            for (const match of matches) {
                let filePath = match[1];
                if (filePath.startsWith('~')) {
                    filePath = filePath.replace('~', process.env.HOME || '/Users/me');
                }
                if (sent.has(filePath)) continue;
                if (fs.existsSync(filePath)) {
                    debugLog(`[MessageBridge] Sending image: ${filePath}`);
                    await this.bot?.sendPhoto(chatId, filePath);
                    sent.add(filePath);
                }
            }
        } catch (err) {
            debugLog('[MessageBridge] extractAndSendImages error:', err instanceof Error ? err.message : err);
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
        const gen = this.activeGenerations.get(threadId);
        gen?.stopTyping?.();
        this.activeGenerations.delete(threadId);
    }

    /**
     * Get the OpenAI API key from Alma's provider database.
     */
    private getOpenAIApiKey(): string | null {
        try {
            const providers = databaseService.getEnabledProviders();
            const openai = providers.find((p: Record<string, unknown>) => p.type === 'openai' && p.apiKey);
            return openai?.apiKey || null;
        } catch {
            return null;
        }
    }

    /**
     * Detect emotion in user message and react with appropriate emoji.
     */
    private async detectAndReact(chatId: number, messageId: number, text: string): Promise<void> {
        try {
            // Get tool model for lightweight analysis
            const resp = await fetch('http://localhost:23001/api/tool-model');
            if (!resp.ok) return;
            const toolModel = await resp.json();
            if (!toolModel?.model) return;

            const chatResp = await fetch('http://localhost:23001/api/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: toolModel.model,
                    messages: [
                        {
                            role: 'system',
                            content:
                                'You analyze the emotion/sentiment of a message and respond with ONLY a single emoji reaction, or "none" if no reaction is appropriate. Only react to messages with clear emotion (happiness, sadness, excitement, humor, love, anger, surprise). For neutral/factual messages, respond "none". Examples: "我好开心" → "❤️", "哈哈哈太搞笑了" → "😂", "今天天气怎样" → "none", "谢谢你" → "❤️", "卧槽" → "😮", "好难过" → "😢"',
                        },
                        { role: 'user', content: text },
                    ],
                    max_tokens: 10,
                }),
            });
            if (!chatResp.ok) return;
            const chatResult = await chatResp.json();
            const emoji = chatResult?.choices?.[0]?.message?.content?.trim();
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
