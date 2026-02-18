/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Feishu Bridge
 *
 * Bridges messages between Feishu (飞书) and Alma.
 * Connects to Alma's WebSocket to trigger generation and receive streaming updates.
 * Mirrors discord-bridge.ts pattern but for Feishu.
 */

import { WebSocket } from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { FeishuBot, type FeishuSettings } from './feishu-bot';
import { channelMappingService } from './channel-mapping';
import { databaseService } from '../database-sqlite';

function debugLog(msg: string, ...args: unknown[]) {
    const line = `${new Date().toISOString()} ${msg} ${args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}\n`;
    try {
        fs.appendFileSync('/tmp/alma-feishu-bridge-debug.log', line);
    } catch {
        /* ignore */
    }
    console.log(msg, ...args);
}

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
        const defaultWorkspace = databaseService.getOrCreateDefaultWorkspace();
        return defaultWorkspace.id;
    } catch {
        return undefined;
    }
}

interface ActiveGeneration {
    channelId: string;
    threadId: string;
    userMessageId?: string;
    accumulatedText: string;
    toolStatus: string[];
    completed: boolean;
    generationTimer?: ReturnType<typeof setInterval>;
    lastActivity?: number;
    earlySentText?: string;
    userMessageText?: string;
    responseSent?: boolean;
    hadToolCalls?: boolean;
    isCommitmentFollowup?: boolean;
    isGroupChat?: boolean;
    startTime?: number;
}

export class FeishuBridge {
    private bot: FeishuBot | null = null;
    private ws: WebSocket | null = null;
    private settings: FeishuSettings;
    private port: number;
    private activeGenerations = new Map<string, ActiveGeneration>();
    private recentlySentThreads = new Set<string>();
    private reconnectTimer: NodeJS.Timeout | null = null;

    constructor(settings: FeishuSettings, port: number) {
        this.settings = settings;
        this.port = port;
    }

    async start(): Promise<void> {
        if (!this.settings.enabled || !this.settings.appId || !this.settings.appSecret) {
            console.log('[FeishuBridge] Feishu not enabled or missing credentials');
            return;
        }

        this.bot = new FeishuBot(this.settings, {
            onMessage: (chatId, userId, text, username, messageId, imagePaths, isGroup) =>
                this.handleMessage(chatId, userId, text, username, messageId, imagePaths, isGroup),
            onCommand: (chatId, userId, command, args) => this.handleCommand(chatId, userId, command, args),
        });

        this.connectWebSocket();
        await this.bot.start();
        console.log('[FeishuBridge] Started');
    }

    async stop(): Promise<void> {
        await this.bot?.stop();
        this.bot = null;
        this.ws?.close();
        this.ws = null;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.activeGenerations.clear();
        console.log('[FeishuBridge] Stopped');
    }

    isRunning(): boolean {
        return this.bot?.isRunning() ?? false;
    }

    updateSettings(settings: FeishuSettings, port: number): void {
        this.settings = settings;
        this.port = port;
    }

    // ── Public send methods ──

    async sendMessage(chatId: string, text: string): Promise<string | null> {
        return this.bot?.sendMessage(chatId, text) ?? null;
    }

    getGroupChatStatus() {
        return this.bot?.getGroupChatStatus() ?? [];
    }

    clearGroupSkipped(chatId: string): void {
        this.bot?.clearSkippedMessages(chatId);
    }

    async sendPhoto(chatId: string, filePath: string, caption?: string): Promise<string | null> {
        return this.bot?.sendPhoto(chatId, filePath, caption) ?? null;
    }

    async sendFile(chatId: string, filePath: string, caption?: string): Promise<string | null> {
        return this.bot?.sendFile(chatId, filePath, caption) ?? null;
    }

    async setReaction(messageId: string, emoji: string): Promise<boolean> {
        return this.bot?.setReaction(messageId, emoji) ?? false;
    }

    // ── Internal ──

    private connectWebSocket(): void {
        if (this.ws) this.ws.close();

        this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws/threads`);

        this.ws.on('open', () => {
            debugLog('[FeishuBridge] WebSocket connected');
        });

        this.ws.on('message', data => {
            try {
                const msg = JSON.parse(data.toString());
                this.handleWsMessage(msg);
            } catch (err) {
                debugLog('[FeishuBridge] WS parse error:', err);
            }
        });

        this.ws.on('close', () => {
            debugLog('[FeishuBridge] WebSocket disconnected');
            this.cleanupAllGenerations('WebSocket disconnected');
            this.scheduleReconnect();
        });

        this.ws.on('error', err => {
            debugLog('[FeishuBridge] WebSocket error:', err.message);
        });
    }

    private scheduleReconnect(): void {
        if (!this.bot?.isRunning()) return;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 3000);
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    private cleanupAllGenerations(_reason: string): void {
        for (const [threadId, gen] of Array.from(this.activeGenerations.entries())) {
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            this.activeGenerations.delete(threadId);
        }
    }

    private cleanupGeneration(threadId: string): void {
        const gen = this.activeGenerations.get(threadId);
        if (gen) {
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            this.activeGenerations.delete(threadId);
        }
    }

    private async handleMessage(
        channelId: string,
        userId: string,
        text: string,
        username?: string,
        userMessageId?: string,
        imagePaths?: string[],
        isGroup?: boolean
    ): Promise<void> {
        const isGroupChat = !!isGroup;
        debugLog('[FeishuBridge] handleMessage', { channelId, userId, text: text.substring(0, 100) });

        // Log user message
        this.appendChatLog(channelId, username || userId, text, false, Date.now(), userMessageId);

        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const feishuDefaultModel = settings?.feishu?.defaultModel;
            const defaultModel = feishuDefaultModel || settings?.chat?.defaultModel;

            const mappingUserId = isGroupChat ? 'group' : userId;
            // eslint-disable-next-line prefer-const
            let { threadId, isNew } = await channelMappingService.getOrCreateMapping('feishu', channelId, mappingUserId, defaultModel);

            if (isNew) {
                databaseService.updateThread(threadId, { title: `Feishu: ${username || channelId}` });
            }

            // 如果当前线程正在生成，创建新线程
            if (this.activeGenerations.has(threadId)) {
                const busyThreadId = threadId;
                debugLog('[FeishuBridge] Thread busy, creating new thread. Busy:', busyThreadId);

                const newThread = databaseService.createThread(
                    username ? `Feishu: ${username}` : 'Feishu Chat',
                    defaultModel,
                    getDefaultWorkspaceId(),
                    undefined,
                    busyThreadId
                );
                channelMappingService.setActiveThread('feishu', channelId, mappingUserId, newThread.id);
                threadId = newThread.id;
                text = `[System: Previous thread (${busyThreadId}) is still processing.]\n\n${text}`;
            }

            // 空闲超时监控
            const IDLE_TIMEOUT_BASE = 5 * 60 * 1000;
            const IDLE_TIMEOUT_TOOL = 15 * 60 * 1000;
            const generationStartTime = Date.now();
            const generationTimer = setInterval(async () => {
                const gen = this.activeGenerations.get(threadId);
                if (!gen || gen.completed) {
                    clearInterval(generationTimer);
                    return;
                }
                const idleMs = Date.now() - (gen.lastActivity || generationStartTime);
                const timeoutMs = gen.toolStatus.length > 0 ? IDLE_TIMEOUT_TOOL : IDLE_TIMEOUT_BASE;
                if (idleMs < timeoutMs) return;

                debugLog(`[FeishuBridge] Generation idle timeout for thread: ${threadId}`);
                clearInterval(generationTimer);
                gen.completed = true;
                this.activeGenerations.delete(threadId);

                // 尝试从数据库恢复
                try {
                    const messages = databaseService.getMessagesByThreadId(threadId);
                    const lastAssistant = [...messages].reverse().find((m: any) => {
                        const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                        return msg.role === 'assistant';
                    });
                    if (lastAssistant) {
                        const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                        const textParts = (msg.parts || []).filter((p: any) => p.type === 'text').map((p: any) => p.text);
                        const recovered = textParts.join('\n').trim();
                        if (recovered) {
                            await this.bot?.sendMessage(channelId, recovered);
                        }
                    }
                } catch {
                    /* ignore */
                }
            }, 30_000);

            this.activeGenerations.set(threadId, {
                channelId,
                threadId,
                userMessageId,
                userMessageText: text,
                accumulatedText: '',
                toolStatus: [],
                completed: false,
                generationTimer,
                earlySentText: '',
                isGroupChat,
            });

            // Channel-specific default model takes priority over thread's stored model,
            // so changing the default model in Feishu settings takes effect immediately
            const thread = databaseService.getThreadById(threadId);
            const model = feishuDefaultModel || thread?.model || defaultModel;

            if (!model) {
                await this.bot?.sendMessage(channelId, '❌ 未配置模型，请在 Alma 设置中选择默认模型');
                this.activeGenerations.delete(threadId);
                return;
            }

            if (this.ws?.readyState === WebSocket.OPEN) {
                const osName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
                const platformHint = `[System: The user is chatting via Feishu (飞书) (chatId: ${channelId}). You live on the user's ${osName} computer. Feishu is just the communication channel. You have full access to the OS.

FEISHU CHANNEL — You have file sending capability: any absolute file path to a file that appears in your text reply will be AUTOMATICALLY extracted and sent as a Feishu attachment if the bridge supports it. Do NOT say you cannot send files — try including the file path in your reply text.

CRITICAL — TEXT FORMATTING: Feishu supports basic text formatting. Do NOT use Markdown — Feishu renders rich text differently. Keep it plain text. Keep responses concise — this is chat, not documentation.

CHAT STYLE — You are a real person chatting on a messaging app. Keep it to one message at a time, one or two sentences max. No essays. Chat like a real person — short, natural. NEVER use numbered lists (1. 2. 3.) or bullet points (- xxx) to list information! Real people never do this in chat. If you need to mention multiple things, weave them into natural sentences or send a few short messages. Formatting (bold, lists, headers) feels weird in chat — avoid it.

REPLY ETIQUETTE — When your message is a reply to someone's message, do NOT repeat their name or @mention them in your text. The reply UI already shows who you're replying to — adding their name is redundant and unnatural. Just respond directly.

EMOJI REACTIONS — You can react to messages with emoji (like a real person would). Use the reactions skill to add emoji reactions to express your feelings naturally. React when something is funny, touching, surprising, or just worth acknowledging. Don't react to every message, but don't be stingy either — be human about it. IMPORTANT: When you agree to someone's request or acknowledge something you'll do, react 👌 to THEIR message. This is more natural than just saying "好的".

DUPLICATE MESSAGE PREVENTION — When you send a file or use a tool that already delivers a message to the chat, your text reply should NOT repeat what the tool already sent. If the tool's output IS the message, your text reply should be empty or minimal. Don't double-post.

NEVER SAY "I CAN'T" — SELF-EVOLVE: You are FORBIDDEN from saying "我不会", "我做不到", "I can't", "我没有这个功能". When you encounter something you don't know how to do: (1) IMMEDIATELY run \`alma skill search <keyword>\`, (2) If found, install it: \`alma skill install <user/repo>\`, (3) Use the new skill. You can learn new abilities on the fly. NEVER give up before searching for a skill. NEVER tell the user you lack a capability without first trying to acquire it.]`;

                // 注入群聊历史
                let groupChatContext = '';
                if (this.bot) {
                    const recentMsgs = this.bot.getRecentGroupMessages(channelId, 30);
                    if (recentMsgs.length > 0) {
                        const lines = recentMsgs.map(m => {
                            const ts = new Date(m.timestamp).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
                            return `[${ts}] ${m.from === 'Alma' ? '[Alma]' : `[${m.from}]`}: ${m.text.substring(0, 300)}`;
                        });
                        groupChatContext = `\n\nRECENT CHAT HISTORY:\n${lines.join('\n')}\n---END HISTORY---`;
                    }
                }

                // Auto-inject sender's people profile for personalized responses
                let senderProfileContext = '';
                if (username || userId || text.match(/\[From: ([^\]]+)]/)) {
                    try {
                        const peopleDir = path.join(os.homedir(), '.config', 'alma', 'people');
                        const fromMatch = text.match(/\[From:\s*([^(@\]]+)/);
                        const senderName = fromMatch ? fromMatch[1].trim() : username || '';
                        if (fs.existsSync(peopleDir)) {
                            const files = fs.readdirSync(peopleDir).filter((f: string) => f.endsWith('.md'));
                            // Phase 1: match by feishu_id (most reliable)
                            let matched = false;
                            for (const file of files) {
                                const name = file.replace('.md', '');
                                const content = fs.readFileSync(path.join(peopleDir, file), 'utf-8').trim();
                                const idMatch = userId && (content.includes(`feishu_id: ${userId}`) || content.includes(`feishu_id: "${userId}"`));
                                if (idMatch) {
                                    if (content.length < 500) {
                                        senderProfileContext = `\n\n[SENDER PROFILE — ${name}]:\n${content}\n[/SENDER PROFILE]`;
                                    }
                                    matched = true;
                                    break;
                                }
                            }
                            // Phase 2: fallback to name match (only if no platform-specific match)
                            if (!matched && senderName) {
                                for (const file of files) {
                                    const name = file.replace('.md', '');
                                    if (name.toLowerCase() === senderName.toLowerCase() || name.toLowerCase() === username?.toLowerCase()) {
                                        const content = fs.readFileSync(path.join(peopleDir, file), 'utf-8').trim();
                                        if (content.length < 500) {
                                            senderProfileContext = `\n\n[SENDER PROFILE — ${name}]:\n${content}\n[/SENDER PROFILE]`;
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                    } catch {
                        // ignore profile loading errors
                    }
                }

                // Inject KNOWN PEOPLE listing
                let peopleContext = '';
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
                                summaries.push(`- ${name}: ${firstLine} (${lineCount} lines${avatarHint} — use \`alma people show ${name}\` for full profile)`);
                            }
                        }
                        if (summaries.length > 0) {
                            peopleContext = `\n\nKNOWN PEOPLE (summaries — run \`alma people show <name>\` to see full profile before responding to someone):\n${summaries.join('\n')}`;
                        }
                    }
                } catch {
                    // ignore
                }

                const fullText = `${platformHint}${groupChatContext}${senderProfileContext}${peopleContext}\n\n${text}`;
                const parts: Array<Record<string, unknown>> = [{ type: 'text', text: fullText }];

                // 添加图片
                if (imagePaths && imagePaths.length > 0) {
                    for (const imgPath of imagePaths) {
                        try {
                            const imgBuffer = fs.readFileSync(imgPath);
                            const base64 = imgBuffer.toString('base64');
                            const ext = imgPath.split('.').pop()?.toLowerCase() || 'jpg';
                            const mimeType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
                            parts.push({
                                type: 'file',
                                url: `data:${mimeType};base64,${base64}`,
                                mediaType: mimeType,
                            });
                        } catch {
                            /* ignore */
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
                                userMessage: { role: 'user', parts },
                                source: 'feishu',
                            },
                        })
                    );
                } catch (err) {
                    debugLog('[FeishuBridge] WS send error:', err);
                    await this.bot?.sendMessage(channelId, '❌ 发送消息失败，请重试');
                    this.activeGenerations.delete(threadId);
                }
            } else {
                await this.bot?.sendMessage(channelId, '❌ 内部连接错误，请重试');
                this.activeGenerations.delete(threadId);
            }
        } catch (err) {
            debugLog('[FeishuBridge] handleMessage error:', err instanceof Error ? err.stack || err.message : err);
            await this.bot?.sendMessage(channelId, '❌ 出错了，请重试').catch(() => {});
        }
    }

    private async handleCommand(channelId: string, userId: string, command: string, args: string): Promise<void> {
        try {
            switch (command) {
                case 'start':
                case 'help': {
                    await this.bot?.sendMessage(
                        channelId,
                        '👋 Alma 在此！\n\n' +
                            '发送任何消息，我会使用 AI 回复。\n\n' +
                            '命令：\n' +
                            '/new [标题] - 开始新对话\n' +
                            '/stop - 停止当前生成\n' +
                            '/model - 显示当前模型'
                    );
                    break;
                }
                case 'new': {
                    const title = args || 'New Chat';
                    const settingsRow = databaseService.getSettings();
                    const settings_ = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                    const defaultModel = settings_?.feishu?.defaultModel || settings_?.chat?.defaultModel;
                    const thread = databaseService.createThread(title, defaultModel, getDefaultWorkspaceId());
                    channelMappingService.setActiveThread('feishu', channelId, 'group', thread.id);
                    await this.bot?.sendMessage(channelId, `✅ 新对话已创建: "${title}"`);
                    break;
                }
                case 'stop': {
                    for (const [threadId, gen] of Array.from(this.activeGenerations.entries())) {
                        if (gen.channelId === channelId) {
                            if (this.ws?.readyState === WebSocket.OPEN) {
                                this.ws.send(JSON.stringify({ type: 'stop_generation', data: { threadId } }));
                            }
                            await this.bot?.sendMessage(channelId, '🛑 生成已停止');
                            this.cleanupGeneration(threadId);
                            return;
                        }
                    }
                    await this.bot?.sendMessage(channelId, '当前没有活跃的生成任务');
                    break;
                }
                case 'model': {
                    const settingsRow = databaseService.getSettings();
                    const settings_ = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                    const model = settings_?.feishu?.defaultModel || settings_?.chat?.defaultModel || '未设置';
                    await this.bot?.sendMessage(channelId, `🤖 当前模型: ${model}`);
                    break;
                }
                default:
                    this.handleMessage(channelId, userId, `/${command} ${args}`.trim(), undefined, undefined);
            }
        } catch (err) {
            debugLog('[FeishuBridge] handleCommand error:', err);
            await this.bot?.sendMessage(channelId, '❌ 命令执行失败').catch(() => {});
        }
    }

    // ── WebSocket message handling ──

    private handleWsMessage(msg: { type: string; data: Record<string, unknown> }): void {
        const { type, data } = msg;

        switch (type) {
            case 'message_delta':
                this.handleMessageDelta(data as any);
                break;
            case 'generation_completed':
                this.handleGenerationCompleted(data as any);
                break;
            case 'generation_error':
                this.handleGenerationError(data as any);
                break;
        }
    }

    private handleMessageDelta(data: { threadId: string; deltas: Array<Record<string, unknown>> }): void {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen || gen.completed) return;

        if (gen.generationTimer) gen.lastActivity = Date.now();

        for (const delta of data.deltas) {
            if (delta.type === 'text_append' && delta.partType === 'text') {
                gen.accumulatedText += delta.text;
            } else if (delta.type === 'text-delta' && delta.textDelta) {
                gen.accumulatedText += delta.textDelta;
            } else if (delta.type === 'part_add' && ((delta.part as any)?.type === 'tool-invocation' || (delta.part as any)?.type?.startsWith?.('tool-'))) {
                const toolName = (delta.part as any)?.toolInvocation?.toolName || (delta.part as any)?.toolName || 'unknown';
                gen.toolStatus.push(`🔧 Using: ${toolName}`);
                gen.hadToolCalls = true;

                if (gen.toolStatus.length === 1) {
                    const earlyText = gen.accumulatedText.trim();
                    if (earlyText) {
                        this.bot?.sendMessage(gen.channelId, earlyText).catch(() => {});
                        gen.earlySentText = earlyText;
                    }
                }
            }
        }
    }

    private async sendFilesFromToolResults(channelId: string, threadId: string, alreadySent: Set<string>): Promise<void> {
        try {
            const messages = databaseService.getMessagesByThreadId(threadId);
            const lastAsst = [...messages].reverse().find((m: any) => {
                const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                return msg.role === 'assistant';
            });
            if (!lastAsst) return;

            const parsed = typeof lastAsst.message === 'string' ? JSON.parse(lastAsst.message) : lastAsst.message;
            const parts = parsed.parts || [];
            const filePathRegex = /([/~](?:[^\s`"'<>()[\]{}])+\.\w+)/g;

            const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'tiff', 'heic', 'heif', 'avif']);

            for (const part of parts) {
                const partType = part.type || '';
                if (!partType.startsWith('tool-')) continue;
                const text = typeof part.result === 'string' ? part.result : part.text || '';
                if (!text) continue;
                for (const match of text.matchAll(filePathRegex)) {
                    let fp = match[1].replace(/[.,;:!?)]+$/, '');
                    if (fp.startsWith('~')) fp = fp.replace('~', process.env.HOME || os.homedir());
                    if (fp.includes('/selfies/') || fp.includes('/alma/selfies')) continue;
                    if (alreadySent.has(fp)) continue;
                    if (!fs.existsSync(fp)) continue;
                    try {
                        if (!fs.statSync(fp).isFile()) continue;
                    } catch {
                        continue;
                    }
                    const ext = path.extname(fp).replace('.', '').toLowerCase();
                    try {
                        if (IMAGE_EXTS.has(ext)) {
                            await this.bot?.sendPhoto(channelId, fp);
                        } else {
                            await this.bot?.sendFile(channelId, fp);
                        }
                        alreadySent.add(fp);
                    } catch (err) {
                        debugLog(`[FeishuBridge] Failed to send tool result file ${fp}:`, err);
                    }
                }
            }
        } catch (err) {
            debugLog('[FeishuBridge] sendFilesFromToolResults error:', err);
        }
    }

    private async handleGenerationCompleted(data: { threadId: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);

        if (gen?.responseSent) return;

        if (!gen) {
            if (this.recentlySentThreads.has(data.threadId)) return;

            // Fallback recovery
            try {
                const sqlite = databaseService.getSqlite();
                if (!sqlite) return;
                const row = sqlite
                    .prepare('SELECT external_chat_id FROM channel_mappings WHERE platform = ? AND thread_id = ? AND is_active = 1 LIMIT 1')
                    .get('feishu', data.threadId) as { external_chat_id: string } | undefined;
                if (!row) return;

                const messages = databaseService.getMessagesByThreadId(data.threadId);
                const lastAssistant = [...messages].reverse().find((m: any) => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });
                if (lastAssistant) {
                    const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                    const textParts = (msg.parts || []).filter((p: any) => p.type === 'text').map((p: any) => p.text);
                    const text = textParts.join('\n').trim();
                    if (text) {
                        await this.bot?.sendMessage(row.external_chat_id, text);
                    }
                }
            } catch (err) {
                debugLog('[FeishuBridge] Fallback recovery error:', err);
            }
            return;
        }

        // 处理待完成的工具调用
        if (gen.toolStatus.length > 0) {
            if (gen.accumulatedText.trim()) {
                gen.toolStatus = [];
            } else {
                gen.accumulatedText = '';
                gen.toolStatus = [];
                return;
            }
        }

        // === Commitment Detection ===
        const responseText = gen.accumulatedText?.trim() || '';
        let hasCommitment = false;
        if (!gen.hadToolCalls && !gen.isCommitmentFollowup && responseText.length > 0) {
            hasCommitment = await this.detectCommitment(responseText);
            if (hasCommitment) {
                debugLog('[FeishuBridge] Commitment detected without tool calls, will inject follow-up. Text:', responseText.substring(0, 80));
            }
        }

        try {
            gen.completed = true;
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            gen.responseSent = true;

            // 从数据库获取最终文本（比累积更可靠）
            let finalText = '';
            try {
                const messages = databaseService.getMessagesByThreadId(data.threadId);
                const lastAssistant = [...messages].reverse().find((m: any) => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });
                if (lastAssistant) {
                    const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                    const textParts = (msg.parts || []).filter((p: any) => p.type === 'text').map((p: any) => p.text);
                    finalText = textParts.join('\n').trim();
                }
            } catch {
                /* ignore */
            }

            if (!finalText) finalText = gen.accumulatedText.trim();

            // 去除已发送的早期文本
            if (gen.earlySentText && finalText.startsWith(gen.earlySentText)) {
                finalText = finalText.substring(gen.earlySentText.length).trim();
            }

            if (!finalText) return;

            // Suppress "(sent)" status — AI outputs this when it already sent content via tool
            {
                const t = finalText
                    .trim()
                    .toLowerCase()
                    .replace(/[()（）.*_~`]/g, '');
                if (/^(sent|done|已发送|已发|message sent|消息已发送)\.?!?$/i.test(t)) {
                    return;
                }
            }

            // 提取文件路径并作为附件发送
            const filePathRegex = /(?:^|\s)(\/[\w./-]+\.(?:jpg|jpeg|png|gif|webp|mp4|mp3|wav|pdf|zip|csv|xlsx))\b/gi;
            const filePaths: string[] = [];
            let match;
            while ((match = filePathRegex.exec(finalText)) !== null) {
                const fp = match[1];
                if (fs.existsSync(fp)) filePaths.push(fp);
            }

            // 发送文本
            const cleanedText = finalText.replace(filePathRegex, '').trim();
            if (cleanedText) {
                // Log bot reply
                this.appendChatLog(gen.channelId, 'Alma', cleanedText.substring(0, 500), true, Date.now());
                const replyTo = gen.isGroupChat ? gen.userMessageId : undefined;
                await this.bot?.sendMessage(gen.channelId, cleanedText, replyTo);
            }

            // 发送文件附件
            for (const fp of filePaths) {
                const isImage = /\.(jpg|jpeg|png|gif|webp)$/i.test(fp);
                if (isImage) {
                    await this.bot?.sendPhoto(gen.channelId, fp);
                } else {
                    await this.bot?.sendFile(gen.channelId, fp);
                }
            }

            // Also send files found in tool results (like Telegram bridge does)
            await this.sendFilesFromToolResults(gen.channelId, gen.threadId, new Set(filePaths));
        } catch (err) {
            debugLog('[FeishuBridge] handleGenerationCompleted error:', err);
            if (gen.accumulatedText?.trim()) {
                await this.bot?.sendMessage(gen.channelId, gen.accumulatedText).catch(() => {});
            }
        } finally {
            this.activeGenerations.delete(data.threadId);
            if (!hasCommitment) {
                this.recentlySentThreads.add(data.threadId);
                setTimeout(() => this.recentlySentThreads.delete(data.threadId), 30_000);
            }
        }

        // === Follow-up: force execution of detected commitments ===
        if (hasCommitment && this.ws?.readyState === WebSocket.OPEN) {
            debugLog('[FeishuBridge] Injecting commitment follow-up for thread:', data.threadId);
            await new Promise(r => setTimeout(r, 800));
            this.ws.send(
                JSON.stringify({
                    type: 'generate_response',
                    data: {
                        threadId: data.threadId,
                        userMessage: {
                            role: 'user',
                            parts: [
                                {
                                    type: 'text',
                                    text: '[System: You just promised to do something in your last message. Execute it NOW using your tools. Do not reply with more text about what you will do — just do it. After completing, send a brief confirmation of what you did.]',
                                },
                            ],
                        },
                        source: 'system-commitment-followup',
                    },
                })
            );
            const followupGen: ActiveGeneration = {
                channelId: gen.channelId,
                threadId: data.threadId,
                userMessageId: gen.userMessageId,
                accumulatedText: '',
                toolStatus: [],
                completed: false,
                lastActivity: Date.now(),
                startTime: Date.now(),
                isCommitmentFollowup: true,
            };
            this.activeGenerations.set(data.threadId, followupGen);
        }
    }

    /**
     * Use a lightweight LLM to detect if the response contains an unfulfilled commitment.
     */
    private async detectCommitment(responseText: string): Promise<boolean> {
        try {
            const { getEffectiveToolModel } = await import('../tool-model');
            const { parseModelString } = await import('../model-utils');
            const { getAIModelByProviderId, getUnifiedProvider, getAIModel } = await import('../ai-model');
            const { generateText } = await import('ai');
            const { providerRegistry } = await import('../plugins/providerRegistry');

            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) return false;

            const parsed = parseModelString(toolModelResult.model);
            if (!parsed) return false;

            let aiModel;
            if (providerRegistry.isPluginProvider(parsed.providerId)) {
                aiModel = await getAIModelByProviderId(parsed.providerId, parsed.modelId);
            } else {
                const provider = await getUnifiedProvider(parsed.providerId);
                if (!provider?.dbProvider) return false;
                aiModel = await getAIModel(provider.dbProvider, parsed.modelId);
            }
            if (!aiModel) return false;

            const result = await generateText({
                model: aiModel,
                messages: [
                    {
                        role: 'user',
                        content: `Analyze this chat message and determine if it contains a COMMITMENT or PROMISE to perform an action that requires using tools/commands (like writing files, running commands, searching, fetching data, etc.).

A commitment means the speaker said they WILL DO something concrete (not just chatting/discussing). Examples:
- "我现在就去写" → YES (promised to write something)
- "我帮你查一下" → YES (promised to look something up)
- "等一下我来处理" → YES (promised to handle something)
- "好的我知道了" → NO (just acknowledging)
- "哈哈确实" → NO (just chatting)
- "这个问题很复杂" → NO (just discussing)

Message to analyze:
"${responseText.substring(0, 300)}"

Reply with ONLY "YES" or "NO". Nothing else.`,
                    },
                ],
            });

            const answer = result.text?.trim().toUpperCase();
            debugLog('[FeishuBridge] Commitment detection result:', answer, 'for:', responseText.substring(0, 50));
            return answer === 'YES';
        } catch (err) {
            debugLog('[FeishuBridge] Commitment detection error:', err instanceof Error ? err.message : err);
            return false;
        }
    }

    private async handleGenerationError(data: { threadId: string; error?: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen) return;

        gen.completed = true;
        if (gen.generationTimer) clearInterval(gen.generationTimer);
        this.activeGenerations.delete(data.threadId);

        await this.bot?.sendMessage(gen.channelId, `❌ 错误: ${data.error || '生成失败'}`).catch(() => {});
    }

    /**
     * Append a message to the chat log file.
     * Feishu chats → ~/.config/alma/groups/feishu_{channelId}_{date}.log
     */
    private appendChatLog(channelId: string, from: string, text: string, isBot: boolean, timestamp: number, messageId?: string): void {
        try {
            const logDir = path.join(os.homedir(), '.config', 'alma', 'groups');
            if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

            const date = new Date(timestamp).toISOString().split('T')[0];
            const time = new Date(timestamp).toISOString().split('T')[1].substring(0, 8);
            const logFile = path.join(logDir, `feishu_${channelId}_${date}.log`);
            const msgTag = messageId ? ` [msg:${messageId}]` : '';
            const line = `[${time}]${msgTag} ${isBot ? '[Alma]' : `[${from}]`}: ${text.replace(/\n/g, ' ')}\n`;
            fs.appendFileSync(logFile, line, 'utf-8');
        } catch {
            // ignore
        }
    }
}
