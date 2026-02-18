/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Feishu (飞书/Lark) Bot Adapter for Alma
 *
 * WebSocket long-connection bot for Feishu using official SDK.
 * No public IP or webhook required.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as Lark from '@larksuiteoapi/node-sdk';

export interface FeishuSettings {
    enabled: boolean;
    appId: string;
    appSecret: string;
    /** @deprecated Not needed in WebSocket mode */
    verificationToken?: string;
    /** @deprecated Not needed in WebSocket mode */
    encryptKey?: string;
    defaultModel?: string;
}

interface GroupMessage {
    from: string;
    text: string;
    isBot: boolean;
    timestamp: number;
    messageId?: string;
    username?: string;
    userId?: string;
}

interface TokenCache {
    token: string;
    expiresAt: number;
}

function debugLog(msg: string, ...args: unknown[]) {
    const line = `${new Date().toISOString()} ${msg} ${args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}\n`;
    try {
        fs.appendFileSync('/tmp/alma-feishu-bridge-debug.log', line);
    } catch {
        /* ignore */
    }
    console.log(msg, ...args);
}

export class FeishuBot {
    private appId: string;
    private appSecret: string;
    private larkClient: Lark.Client;
    private wsClient: Lark.WSClient | null = null;
    private tokenCache: TokenCache | null = null;
    private botOpenId: string | null = null;
    private running = false;
    private groupHistory: Map<string, GroupMessage[]> = new Map();
    private lastBotReplyTime: Map<string, number> = new Map();
    private skippedMessages: Map<string, GroupMessage[]> = new Map();
    private processedEvents: Set<string> = new Set(); // 去重
    private static readonly GROUP_HISTORY_MAX = 50;
    private static readonly GROUP_HISTORY_TTL_MS = 2 * 60 * 60 * 1000;
    private static readonly STATE_FILE = path.join(os.homedir(), '.config', 'alma', 'groups', 'feishu-state.json');
    private stateSaveTimer: ReturnType<typeof setTimeout> | null = null;

    private onMessage: (chatId: string, userId: string, text: string, username?: string, messageId?: string, imagePaths?: string[], isGroup?: boolean) => void;
    private onCommand: (chatId: string, userId: string, command: string, args: string) => void;

    constructor(
        settings: FeishuSettings,
        opts: {
            onMessage: (chatId: string, userId: string, text: string, username?: string, messageId?: string, imagePaths?: string[], isGroup?: boolean) => void;
            onCommand: (chatId: string, userId: string, command: string, args: string) => void;
        }
    ) {
        this.appId = settings.appId;
        this.appSecret = settings.appSecret;
        this.larkClient = new Lark.Client({ appId: this.appId, appSecret: this.appSecret });
        this.onMessage = opts.onMessage;
        this.onCommand = opts.onCommand;
        this.loadState();
    }

    // ── Token Management ──

    private async getTenantAccessToken(): Promise<string> {
        if (this.tokenCache && Date.now() < this.tokenCache.expiresAt) {
            return this.tokenCache.token;
        }

        const resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        });
        const data = await resp.json();
        if (data.code !== 0) {
            throw new Error(`Failed to get tenant_access_token: ${data.msg}`);
        }

        this.tokenCache = {
            token: data.tenant_access_token,
            expiresAt: Date.now() + (data.expire - 300) * 1000, // 提前5分钟刷新
        };
        debugLog('[FeishuBot] Got tenant_access_token, expires in', data.expire, 'seconds');
        return this.tokenCache.token;
    }

    // ── Event Handler ──

    private async handleMessageEvent(event: any): Promise<void> {
        const sender = event.sender;
        const message = event.message;

        if (!sender || !message) return;

        // 忽略机器人自己的消息
        if (sender.sender_type === 'app') return;

        const userId = sender.sender_id?.open_id || '';
        const chatId = message.chat_id;
        const chatType = message.chat_type; // 'p2p' | 'group'
        const messageId = message.message_id;
        const messageType = message.message_type;
        const isGroup = chatType === 'group';

        let text = '';
        const imagePaths: string[] = [];

        // 解析消息内容
        try {
            const content = JSON.parse(message.content || '{}');

            if (messageType === 'text') {
                text = content.text || '';
            } else if (messageType === 'image') {
                // 下载图片
                const imageKey = content.image_key;
                if (imageKey) {
                    const localPath = await this.downloadImage(imageKey);
                    if (localPath) imagePaths.push(localPath);
                }
                text = '[图片]';
            } else if (messageType === 'file') {
                text = `[文件: ${content.file_name || 'unknown'}]`;
            } else if (messageType === 'post') {
                // 富文本消息，提取纯文本
                text = this.extractPostText(content);
            } else {
                text = `[${messageType}]`;
            }
        } catch {
            text = message.content || '';
        }

        // 群聊：检查是否 @了机器人
        if (isGroup) {
            const mentions = message.mentions || [];
            const isMentioned = mentions.some((m: any) => m.id?.open_id === this.botOpenId || m.name === 'Alma');
            const isNameMentioned = text.toLowerCase().includes('alma');

            // 去除 @mention 标记
            for (const mention of mentions) {
                text = text.replace(mention.key, '').trim();
            }

            const senderName = mentions.find((m: any) => m.id?.open_id === userId)?.name || userId;

            // 记录群聊历史
            this.addToGroupHistory(chatId, senderName, text || '[media]', false, undefined, userId, messageId);

            if (!isMentioned && !isNameMentioned) {
                // 未被 @ 且未提到名字，不响应 — track as skipped for heartbeat patrol
                if (!this.skippedMessages.has(chatId)) this.skippedMessages.set(chatId, []);
                const skippedList = this.skippedMessages.get(chatId)!;
                skippedList.push({ from: senderName, text: text || '[media]', isBot: false, timestamp: Date.now() });
                while (skippedList.length > 20) skippedList.shift();
                return;
            }

            // 添加发送者标识
            const userIdTag = ` [id:${userId}]`;
            const msgIdTag = ` [msg:${messageId}]`;
            text = `[From: ${senderName}${userIdTag}${msgIdTag}] ${text}`;
        } else {
            text = `[msg:${messageId}] ${text}`;
        }

        // 处理命令
        if (text.startsWith('/') || text.startsWith('!')) {
            const cmdText = text.replace(/^\[.*?\]\s*/, '').trim(); // 移除前缀
            if (cmdText.startsWith('/') || cmdText.startsWith('!')) {
                const rest = cmdText.substring(1);
                const spaceIdx = rest.indexOf(' ');
                const command = spaceIdx > 0 ? rest.substring(0, spaceIdx) : rest;
                const args = spaceIdx > 0 ? rest.substring(spaceIdx + 1).trim() : '';
                this.onCommand(chatId, userId, command.toLowerCase(), args);
                return;
            }
        }

        this.onMessage(chatId, userId, text, undefined, messageId, imagePaths.length > 0 ? imagePaths : undefined, isGroup);
    }

    private extractPostText(content: any): string {
        // 富文本 post 格式: { title, content: [[{tag, text}, ...], ...] }
        const parts: string[] = [];
        if (content.title) parts.push(content.title);
        if (Array.isArray(content.content)) {
            for (const line of content.content) {
                if (Array.isArray(line)) {
                    for (const item of line) {
                        if (item.tag === 'text' && item.text) parts.push(item.text);
                        else if (item.tag === 'at' && item.user_name) parts.push(`@${item.user_name}`);
                        else if (item.tag === 'a' && item.text) parts.push(item.text);
                    }
                }
            }
        }
        return parts.join(' ').trim();
    }

    // ── Image Download ──

    private async downloadImage(imageKey: string): Promise<string | null> {
        try {
            const token = await this.getTenantAccessToken();
            const mediaDir = path.join(os.homedir(), '.config', 'alma', 'groups', 'media');
            if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

            const resp = await fetch(`https://open.feishu.cn/open-apis/im/v1/images/${imageKey}`, {
                headers: { Authorization: `Bearer ${token}` },
            });

            if (!resp.ok) {
                debugLog('[FeishuBot] Failed to download image:', resp.status);
                return null;
            }

            const buffer = Buffer.from(await resp.arrayBuffer());
            const localPath = path.join(mediaDir, `feishu_${Date.now()}_${imageKey}.jpg`);
            fs.writeFileSync(localPath, buffer);
            return localPath;
        } catch (err) {
            debugLog('[FeishuBot] Image download error:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    // ── Send Methods ──

    async sendMessage(chatId: string, text: string, replyToMessageId?: string): Promise<string | null> {
        try {
            const token = await this.getTenantAccessToken();
            const url = replyToMessageId
                ? `https://open.feishu.cn/open-apis/im/v1/messages/${replyToMessageId}/reply`
                : `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id`;

            const body: any = {
                msg_type: 'text',
                content: JSON.stringify({ text }),
            };

            if (!replyToMessageId) {
                body.receive_id = chatId;
            }

            const resp = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify(body),
            });

            const data = await resp.json();
            if (data.code !== 0) {
                debugLog('[FeishuBot] sendMessage error:', data.msg);
                return null;
            }

            const sentMessageId = data.data?.message_id;
            this.addToGroupHistory(chatId, 'Alma', text.substring(0, 200), true, undefined, undefined, sentMessageId);
            this.lastBotReplyTime.set(chatId, Date.now());
            this.saveState();
            return sentMessageId || null;
        } catch (err) {
            debugLog('[FeishuBot] sendMessage error:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    async sendPhoto(chatId: string, filePath: string, caption?: string): Promise<string | null> {
        try {
            const token = await this.getTenantAccessToken();

            // 先上传图片获取 image_key
            const imageBuffer = fs.readFileSync(filePath);
            const formData = new FormData();
            formData.append('image_type', 'message');
            formData.append('image', new Blob([imageBuffer]), path.basename(filePath));

            const uploadResp = await fetch('https://open.feishu.cn/open-apis/im/v1/images', {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                body: formData,
            });
            const uploadData = await uploadResp.json();
            if (uploadData.code !== 0) {
                debugLog('[FeishuBot] Image upload error:', uploadData.msg);
                return null;
            }

            const imageKey = uploadData.data?.image_key;
            if (!imageKey) return null;

            // 发送图片消息
            const resp = await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                    receive_id: chatId,
                    msg_type: 'image',
                    content: JSON.stringify({ image_key: imageKey }),
                }),
            });

            const data = await resp.json();
            if (data.code !== 0) {
                debugLog('[FeishuBot] sendPhoto error:', data.msg);
                return null;
            }

            // 如果有 caption，额外发送文字消息
            if (caption) {
                await this.sendMessage(chatId, caption);
            }

            this.addToGroupHistory(chatId, 'Alma', caption || '[photo]', true);
            return data.data?.message_id || null;
        } catch (err) {
            debugLog('[FeishuBot] sendPhoto error:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    async sendFile(chatId: string, filePath: string, caption?: string): Promise<string | null> {
        // 飞书文件发送需要先上传到文件平台，这里简化为发送文件路径文本
        const fileName = path.basename(filePath);
        const text = caption ? `${caption}\n📎 ${fileName}` : `📎 ${fileName}`;
        return this.sendMessage(chatId, text);
    }

    async setReaction(messageId: string, emojiType: string): Promise<boolean> {
        try {
            const token = await this.getTenantAccessToken();
            const resp = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/reactions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                    reaction_type: { emoji_type: emojiType },
                }),
            });
            const data = await resp.json();
            if (data.code !== 0) {
                debugLog('[FeishuBot] setReaction error:', data.msg);
                return false;
            }
            return true;
        } catch (err) {
            debugLog('[FeishuBot] setReaction error:', err instanceof Error ? err.message : err);
            return false;
        }
    }

    // ── Group History ──

    addToGroupHistory(chatId: string, senderName: string, text: string, isBot: boolean, username?: string, userId?: string, messageId?: string): void {
        const history = this.groupHistory.get(chatId) || [];
        history.push({
            from: senderName,
            text: text.substring(0, 500),
            isBot,
            timestamp: Date.now(),
            messageId,
            username,
            userId,
        });

        const now = Date.now();
        const filtered = history.filter(m => now - m.timestamp < FeishuBot.GROUP_HISTORY_TTL_MS).slice(-FeishuBot.GROUP_HISTORY_MAX);
        this.groupHistory.set(chatId, filtered);
        this.saveState();
    }

    getRecentGroupMessages(chatId: string, limit = 20): GroupMessage[] {
        const history = this.groupHistory.get(chatId) || [];
        return history.slice(-limit);
    }

    getGroupChatStatus(): Array<{
        chatId: string;
        platform: 'feishu';
        skippedCount: number;
        recentMessages: GroupMessage[];
        lastBotReply: number | null;
        minutesSinceLastBotReply: number | null;
        minutesSinceLastMessage: number | null;
    }> {
        const now = Date.now();
        const result: Array<{
            chatId: string;
            platform: 'feishu';
            skippedCount: number;
            recentMessages: GroupMessage[];
            lastBotReply: number | null;
            minutesSinceLastBotReply: number | null;
            minutesSinceLastMessage: number | null;
        }> = [];

        const allChatIds = new Set([...Array.from(this.groupHistory.keys()), ...Array.from(this.skippedMessages.keys())]);

        for (const channelId of Array.from(allChatIds)) {
            const history = this.groupHistory.get(channelId) || [];
            const skipped = this.skippedMessages.get(channelId) || [];
            const lastBotReply = this.lastBotReplyTime.get(channelId) || null;
            const lastMsg = history.length > 0 ? history[history.length - 1].timestamp : null;

            result.push({
                chatId: channelId,
                platform: 'feishu',
                skippedCount: skipped.length,
                recentMessages: history.slice(-10),
                lastBotReply,
                minutesSinceLastBotReply: lastBotReply ? Math.floor((now - lastBotReply) / 60000) : null,
                minutesSinceLastMessage: lastMsg ? Math.floor((now - lastMsg) / 60000) : null,
            });
        }
        return result;
    }

    clearSkippedMessages(chatId: string): void {
        this.skippedMessages.delete(chatId);
    }

    // ── State Persistence ──

    private loadState(): void {
        try {
            if (!fs.existsSync(FeishuBot.STATE_FILE)) return;
            const raw = JSON.parse(fs.readFileSync(FeishuBot.STATE_FILE, 'utf-8'));
            const now = Date.now();

            if (raw.lastBotReplyTime) {
                for (const [k, v] of Object.entries(raw.lastBotReplyTime)) {
                    this.lastBotReplyTime.set(k, v as number);
                }
            }

            if (raw.groupHistory) {
                for (const [k, msgs] of Object.entries(raw.groupHistory)) {
                    const valid = (msgs as GroupMessage[]).filter(m => now - m.timestamp < FeishuBot.GROUP_HISTORY_TTL_MS);
                    if (valid.length > 0) {
                        this.groupHistory.set(k, valid);
                    }
                }
            }
            debugLog(`[FeishuBot] Loaded state: ${this.lastBotReplyTime.size} reply times, ${this.groupHistory.size} histories`);
        } catch (err) {
            debugLog('[FeishuBot] Failed to load state:', err);
        }
    }

    private saveState(): void {
        if (this.stateSaveTimer) clearTimeout(this.stateSaveTimer);
        this.stateSaveTimer = setTimeout(() => {
            try {
                const dir = path.dirname(FeishuBot.STATE_FILE);
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

                const state = {
                    lastBotReplyTime: Object.fromEntries(this.lastBotReplyTime),
                    groupHistory: Object.fromEntries(Array.from(this.groupHistory.entries()).map(([k, v]) => [k, v.slice(-30)])),
                    savedAt: new Date().toISOString(),
                };
                fs.writeFileSync(FeishuBot.STATE_FILE, JSON.stringify(state, null, 2));
            } catch (err) {
                debugLog('[FeishuBot] Failed to save state:', err);
            }
        }, 2000);
    }

    // ── Lifecycle ──

    async start(): Promise<void> {
        if (this.running) return;
        this.running = true;

        // 获取机器人自身信息
        try {
            const token = await this.getTenantAccessToken();
            const resp = await fetch('https://open.feishu.cn/open-apis/bot/v3/info', {
                headers: { Authorization: `Bearer ${token}` },
            });
            const data = await resp.json();
            if (data.code === 0 && data.bot) {
                this.botOpenId = data.bot.open_id || null;
                debugLog(`[FeishuBot] Bot info: ${data.bot.app_name} (open_id: ${this.botOpenId})`);
            }
        } catch (err) {
            debugLog('[FeishuBot] Failed to get bot info:', err instanceof Error ? err.message : err);
        }

        // Start WebSocket long connection
        this.wsClient = new Lark.WSClient({
            appId: this.appId,
            appSecret: this.appSecret,
            loggerLevel: Lark.LoggerLevel.info,
        });

        this.wsClient.start({
            eventDispatcher: new Lark.EventDispatcher({}).register({
                'im.message.receive_v1': async (data: any) => {
                    try {
                        // Event dedup
                        const eventId = data?.event_id || data?.header?.event_id || `${data?.message?.message_id}_${Date.now()}`;
                        if (this.processedEvents.has(eventId)) {
                            debugLog('[FeishuBot] Duplicate event ignored:', eventId);
                            return;
                        }
                        this.processedEvents.add(eventId);
                        if (this.processedEvents.size > 1000) {
                            const arr = Array.from(this.processedEvents);
                            this.processedEvents = new Set(arr.slice(-500));
                        }

                        await this.handleMessageEvent(data);
                    } catch (err) {
                        debugLog('[FeishuBot] WSClient event error:', err instanceof Error ? err.message : err);
                    }
                },
            }),
        });

        debugLog('[FeishuBot] Started with WebSocket mode');
    }

    async stop(): Promise<void> {
        this.running = false;
        // WSClient doesn't expose a stop method; setting to null allows GC
        this.wsClient = null;
        debugLog('[FeishuBot] Stopped');
    }

    isRunning(): boolean {
        return this.running;
    }

    getBotOpenId(): string | null {
        return this.botOpenId;
    }
}
