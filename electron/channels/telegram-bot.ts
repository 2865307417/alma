/**
 * Telegram Bot Adapter for Alma
 *
 * Lightweight Telegram Bot API client using native fetch.
 * Uses long polling (getUpdates) to receive messages and
 * sendMessage/editMessageText for responses.
 */

import * as fs from 'fs';
import * as path from 'path';
import { networkFetch } from '../network';

export interface TelegramSettings {
    enabled: boolean;
    botToken: string;
    allowedUserIds?: string[]; // If empty, all users allowed
}

interface TelegramUpdate {
    update_id: number;
    message?: {
        message_id: number;
        from?: { id: number; first_name?: string; username?: string };
        chat: { id: number; type: string };
        text?: string;
        voice?: { file_id: string; duration: number; mime_type?: string; file_size?: number };
        audio?: { file_id: string; duration: number; mime_type?: string; file_size?: number };
        photo?: Array<{ file_id: string; file_unique_id: string; width: number; height: number; file_size?: number }>;
        document?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number };
        caption?: string;
        date: number;
        reply_to_message?: {
            message_id: number;
            from?: { id: number; first_name?: string; username?: string; is_bot?: boolean };
            text?: string;
            caption?: string;
        };
    };
    callback_query?: {
        id: string;
        from: { id: number };
        message?: { message_id: number; chat: { id: number } };
        data?: string;
    };
}

interface TelegramSendResult {
    ok: boolean;
    result?: { message_id: number };
    description?: string;
}

interface GroupMessage {
    from: string;
    text: string;
    isBot: boolean;
    timestamp: number;
}

export class TelegramBot {
    private token: string;
    private botId: number | null = null;
    private botUsername: string | null = null;
    private offset = 0;
    private running = false;
    private abortController: AbortController | null = null;
    private allowedUserIds: Set<string>;
    // Recent message history per group chat for context-aware response detection
    private groupHistory: Map<number, GroupMessage[]> = new Map();
    private static readonly GROUP_HISTORY_MAX = 20;
    private static readonly GROUP_HISTORY_TTL_MS = 30 * 60 * 1000; // 30 minutes
    // Track last bot reply time per group for "cold chat" detection
    private lastBotReplyTime: Map<number, number> = new Map();
    // Track skipped (unresponded) messages per group
    private skippedMessages: Map<number, GroupMessage[]> = new Map();
    private onMessage: (
        chatId: number,
        userId: number,
        text: string,
        username?: string,
        messageId?: number,
        voiceFileId?: string,
        imagePaths?: string[]
    ) => void;
    private onCommand: (chatId: number, userId: number, command: string, args: string) => void;

    constructor(
        token: string,
        opts: {
            allowedUserIds?: string[];
            onMessage: (
                chatId: number,
                userId: number,
                text: string,
                username?: string,
                messageId?: number,
                voiceFileId?: string,
                imagePaths?: string[]
            ) => void;
            onCommand: (chatId: number, userId: number, command: string, args: string) => void;
        }
    ) {
        this.token = token;
        this.allowedUserIds = new Set(opts.allowedUserIds || []);
        this.onMessage = opts.onMessage;
        this.onCommand = opts.onCommand;
    }

    private apiUrl(method: string): string {
        return `https://api.telegram.org/bot${this.token}/${method}`;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private async apiCall(method: string, body?: Record<string, unknown>): Promise<any> {
        const resp = await networkFetch(this.apiUrl(method), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
            signal: method === 'getUpdates' ? this.abortController?.signal : undefined,
        });
        return resp.json();
    }

    async start(): Promise<void> {
        if (this.running) return;
        this.running = true;
        // Fetch bot's own ID for reply detection
        try {
            const me = await this.apiCall('getMe');
            if (me.ok && me.result?.id) {
                this.botId = me.result.id;
                this.botUsername = me.result.username || null;
                console.log(`[TelegramBot] Bot ID: ${this.botId}, username: @${this.botUsername}`);
            }
        } catch (err) {
            console.error('[TelegramBot] Failed to get bot info:', err);
        }
        console.log('[TelegramBot] Starting long polling...');
        this.pollLoop();
    }

    async stop(): Promise<void> {
        this.running = false;
        this.abortController?.abort();
        this.abortController = null;
        console.log('[TelegramBot] Stopped');
    }

    isRunning(): boolean {
        return this.running;
    }

    private consecutiveErrors = 0;

    private async pollLoop(): Promise<void> {
        while (this.running) {
            try {
                this.abortController = new AbortController();
                const result = await this.apiCall('getUpdates', {
                    offset: this.offset,
                    timeout: 30,
                    allowed_updates: ['message', 'callback_query'],
                });

                if (!result.ok || !Array.isArray(result.result)) {
                    this.consecutiveErrors++;
                    const backoff = Math.min(5000 * Math.pow(2, this.consecutiveErrors - 1), 60000);
                    console.error(`[TelegramBot] getUpdates error (attempt ${this.consecutiveErrors}): ${result.description}. Retrying in ${backoff}ms`);
                    await this.sleep(backoff);
                    continue;
                }

                // Reset error counter on success
                this.consecutiveErrors = 0;

                for (const update of result.result as TelegramUpdate[]) {
                    this.offset = update.update_id + 1;
                    this.handleUpdate(update);
                }
            } catch (err: unknown) {
                if (err instanceof Error && err.name === 'AbortError') {
                    // Only break if we intentionally stopped
                    if (!this.running) break;
                    // Otherwise it's an unexpected abort — retry
                    console.warn('[TelegramBot] Unexpected abort, retrying...');
                    await this.sleep(2000);
                    continue;
                }
                this.consecutiveErrors++;
                const backoff = Math.min(5000 * Math.pow(2, this.consecutiveErrors - 1), 60000);
                console.error(`[TelegramBot] Poll error (attempt ${this.consecutiveErrors}):`, err);
                console.log(`[TelegramBot] Retrying in ${backoff}ms...`);
                await this.sleep(backoff);
            }
        }
        console.log(`[TelegramBot] Poll loop ended. running=${this.running}`);
    }

    private async handleUpdate(update: TelegramUpdate): Promise<void> {
        const msg = update.message;
        if (!msg || !msg.from) return;

        const userId = msg.from.id;
        const chatId = msg.chat.id;
        const chatType = msg.chat.type; // 'private', 'group', 'supergroup', 'channel'
        const isGroup = chatType === 'group' || chatType === 'supergroup';

        // Security: check allowed users (skip for groups — group access is controlled by adding bot to group)
        if (!isGroup && this.allowedUserIds.size > 0 && !this.allowedUserIds.has(String(userId))) {
            this.sendMessage(chatId, '⛔ 你没有使用此机器人的权限').catch(() => {});
            return;
        }

        // Group chat: respond to @mentions, replies to bot, commands, or contextually directed messages
        if (isGroup) {
            const text = msg.text || msg.caption || '';
            const botUsername = this.botUsername;
            const isReplyToBot = msg.reply_to_message?.from?.id === this.botId;
            const isMentioned = botUsername && text.toLowerCase().includes(`@${botUsername.toLowerCase()}`);
            const isNameMentioned = text.toLowerCase().includes('alma');
            const isCommand = text.startsWith('/');
            const senderName = msg.from.first_name || msg.from.username || String(userId);

            // Always track group messages for context
            this.addToGroupHistory(chatId, senderName, text || '[media]', false);

            // Cache avatar + ensure profile exists (non-blocking)
            const uname = msg.from.username || senderName;
            this.ensureUserProfile(userId, senderName, msg.from.username).catch(() => {});
            this.cacheUserAvatar(userId, uname).catch(() => {});

            if (!isReplyToBot && !isMentioned && !isNameMentioned && !isCommand) {
                // Use AI to check if contextually directed at bot
                const directed = await this.isDirectedAtBot(chatId, senderName, text);
                if (!directed) {
                    // Track as skipped for heartbeat review
                    if (!this.skippedMessages.has(chatId)) this.skippedMessages.set(chatId, []);
                    const skipped = this.skippedMessages.get(chatId)!;
                    skipped.push({ from: senderName, text, isBot: false, timestamp: Date.now() });
                    while (skipped.length > 20) skipped.shift();
                    return;
                }
            }
        }

        // Build reply context (used across all message types)
        const replyContext = this.buildReplyContext(msg.reply_to_message);

        // Handle voice/audio messages
        const voiceFileId = msg.voice?.file_id || msg.audio?.file_id;
        if (voiceFileId) {
            this.onMessage(chatId, userId, replyContext || '', msg.from.username, msg.message_id, voiceFileId);
            return;
        }

        // Handle photo messages
        if (msg.photo && msg.photo.length > 0) {
            // Get the largest photo (last in array)
            const largestPhoto = msg.photo[msg.photo.length - 1];
            const fileId = largestPhoto.file_id;
            try {
                const fileUrl = await this.getFileUrl(fileId);
                if (fileUrl) {
                    // Download the photo to /tmp
                    const resp = await networkFetch(fileUrl);
                    const buffer = Buffer.from(await resp.arrayBuffer());
                    const ext = fileUrl.includes('.png') ? '.png' : '.jpg';
                    const localPath = `/tmp/alma-telegram-photo-${Date.now()}${ext}`;

                    fs.writeFileSync(localPath, buffer);
                    let caption = msg.caption?.trim() || 'User sent a photo';
                    if (replyContext) caption = `${replyContext} ${caption}`;
                    this.onMessage(chatId, userId, caption, msg.from.username, msg.message_id, undefined, [localPath]);
                    return;
                }
            } catch (err) {
                console.error('[TelegramBot] Failed to download photo:', err);
            }
            // Fallback: notify with caption only
            const caption = msg.caption?.trim();
            if (caption) {
                this.onMessage(chatId, userId, caption, msg.from.username, msg.message_id);
            }
            return;
        }

        // Handle document/file messages (images sent as files, PDFs, etc.)
        if (msg.document) {
            const fileId = msg.document.file_id;
            const fileName = msg.document.file_name || 'file';
            try {
                const fileUrl = await this.getFileUrl(fileId);
                if (fileUrl) {
                    const resp = await networkFetch(fileUrl);
                    const buffer = Buffer.from(await resp.arrayBuffer());
                    const localPath = `/tmp/alma-telegram-${Date.now()}-${fileName}`;

                    fs.writeFileSync(localPath, buffer);
                    const caption = msg.caption?.trim() || '';
                    const isImage = /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(fileName);
                    if (isImage) {
                        const text = caption || 'User sent an image file';
                        this.onMessage(chatId, userId, text, msg.from.username, msg.message_id, undefined, [localPath]);
                    } else {
                        const text = caption
                            ? `${caption}\n\n[User sent a file: ${fileName}, saved to: ${localPath}]`
                            : `[User sent a file: ${fileName}, saved to: ${localPath}]`;
                        this.onMessage(chatId, userId, text, msg.from.username, msg.message_id);
                    }
                    return;
                }
            } catch (err) {
                console.error('[TelegramBot] Failed to download document:', err);
            }
            const caption = msg.caption?.trim();
            if (caption) {
                this.onMessage(chatId, userId, caption, msg.from.username, msg.message_id);
            }
            return;
        }

        if (!msg.text) return;
        let text = msg.text.trim();

        // Strip @botname mentions from text
        if (this.botUsername) {
            text = text.replace(new RegExp(`@${this.botUsername}`, 'gi'), '').trim();
        }

        if (replyContext) {
            text = `${replyContext} ${text}`;
        }

        // Add sender identity prefix for group chats
        if (isGroup) {
            const senderName = msg.from.first_name || msg.from.username || String(userId);
            const senderTag = msg.from.username ? ` (@${msg.from.username})` : '';
            text = `[From: ${senderName}${senderTag}] ${text}`;
        }

        // Check for commands
        if (msg.text.trim().startsWith('/')) {
            const cmdText = msg.text.trim();
            const spaceIdx = cmdText.indexOf(' ');
            const command = spaceIdx > 0 ? cmdText.substring(1, spaceIdx) : cmdText.substring(1);
            const args = spaceIdx > 0 ? cmdText.substring(spaceIdx + 1).trim() : '';
            // Strip @botname from command
            const cleanCmd = command.split('@')[0].toLowerCase();
            this.onCommand(chatId, userId, cleanCmd, args);
        } else {
            this.onMessage(chatId, userId, text, msg.from.username, msg.message_id);
        }
    }

    async sendMessage(chatId: number, text: string, parseMode?: string, replyToMessageId?: number): Promise<number | null> {
        const body: Record<string, unknown> = { chat_id: chatId, text: text.substring(0, 4096) };
        if (parseMode) body.parse_mode = parseMode;
        if (replyToMessageId) body.reply_parameters = { message_id: replyToMessageId };

        const result: TelegramSendResult = await this.apiCall('sendMessage', body);
        if (result.ok && result.result) {
            // Track bot replies in group history for context-aware detection
            this.addToGroupHistory(chatId, 'Alma', text.substring(0, 200), true);
            this.lastBotReplyTime.set(chatId, Date.now());
            return result.result.message_id;
        }

        // If MarkdownV2 fails, retry as plain text
        if (parseMode && !result.ok) {
            const retry: TelegramSendResult = await this.apiCall('sendMessage', {
                chat_id: chatId,
                text: text.substring(0, 4096),
            });
            return retry.ok && retry.result ? retry.result.message_id : null;
        }
        return null;
    }

    async editMessage(chatId: number, messageId: number, text: string, parseMode?: string): Promise<boolean> {
        const body: Record<string, unknown> = {
            chat_id: chatId,
            message_id: messageId,
            text: text.substring(0, 4096),
        };
        if (parseMode) body.parse_mode = parseMode;

        const result = await this.apiCall('editMessageText', body);
        if (!result.ok && parseMode) {
            // Retry without parse mode
            await this.apiCall('editMessageText', {
                chat_id: chatId,
                message_id: messageId,
                text: text.substring(0, 4096),
            });
        }
        return result.ok;
    }

    async sendChatAction(chatId: number, action: string = 'typing'): Promise<void> {
        await this.apiCall('sendChatAction', { chat_id: chatId, action }).catch(() => {});
    }

    /**
     * Set emoji reaction on a message.
     * @param emoji - Unicode emoji string (e.g. '👍', '🔥', '❤️')
     */
    async setReaction(chatId: number, messageId: number, emoji: string): Promise<boolean> {
        const result = await this.apiCall('setMessageReaction', {
            chat_id: chatId,
            message_id: messageId,
            reaction: [{ type: 'emoji', emoji }],
        }).catch(() => ({ ok: false }));
        return result?.ok ?? false;
    }

    /**
     * Start a repeating typing indicator. Returns a stop function.
     */
    startTypingLoop(chatId: number, intervalMs: number = 3000): () => void {
        let stopped = false;
        const send = () => {
            if (!stopped) this.sendChatAction(chatId, 'typing');
        };
        send();
        const timer = setInterval(send, intervalMs);
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    }

    /**
     * Get a direct download URL for a Telegram file.
     */
    /**
     * Ensure a basic profile exists for a user with their Telegram ID.
     */
    private async ensureUserProfile(userId: number, displayName: string, username?: string): Promise<void> {
        try {
            const fsMod = await import('fs');
            const pathMod = await import('path');
            const osMod = await import('os');
            const profileDir = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'people');
            if (!fsMod.existsSync(profileDir)) fsMod.mkdirSync(profileDir, { recursive: true });

            const safeName = (username || displayName)
                .replace('@', '')
                .toLowerCase()
                .replace(/[^a-z0-9_-]/g, '_');
            const profilePath = pathMod.default.join(profileDir, `${safeName}.md`);

            // Only create if doesn't exist — never overwrite user/AI edits
            if (!fsMod.existsSync(profilePath)) {
                const avatarPath = pathMod.default.join(profileDir, `${safeName}.avatar.jpg`);
                const lines = [
                    '---',
                    `telegram_id: ${userId}`,
                    username ? `username: "@${username}"` : '',
                    `display_name: "${displayName}"`,
                    `avatar: "${avatarPath}"`,
                    `first_seen: "${new Date().toISOString().split('T')[0]}"`,
                    '---',
                    '',
                    `# ${displayName}`,
                    '',
                    '(Profile not yet filled — observe this person and update with personality, preferences, interests)',
                ].filter(Boolean);
                fsMod.writeFileSync(profilePath, lines.join('\n') + '\n', 'utf-8');
                console.log(`[TelegramBot] Created profile for ${safeName} (telegram_id: ${userId})`);
            }
        } catch {
            // ignore
        }
    }

    /**
     * Download and cache a user's profile photo to ~/.config/alma/people/<name>.avatar.jpg
     */
    async cacheUserAvatar(userId: number, name: string): Promise<string | null> {
        try {
            const fsMod = await import('fs');
            const pathMod = await import('path');
            const osMod = await import('os');
            const profileDir = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'people');
            if (!fsMod.existsSync(profileDir)) fsMod.mkdirSync(profileDir, { recursive: true });

            const safeName = name
                .replace('@', '')
                .toLowerCase()
                .replace(/[^a-z0-9_-]/g, '_');
            const avatarPath = pathMod.default.join(profileDir, `${safeName}.avatar.jpg`);

            // Skip if cached recently (< 1 day)
            if (fsMod.existsSync(avatarPath)) {
                const stat = fsMod.statSync(avatarPath);
                if (Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) return avatarPath;
            }

            const result = await this.apiCall('getUserProfilePhotos', { user_id: userId, limit: 1 });
            if (!result.ok || !result.result?.photos?.length) return null;

            const photo = result.result.photos[0];
            // Get the largest size
            const largest = photo[photo.length - 1];
            const fileUrl = await this.getFileUrl(largest.file_id);
            if (!fileUrl) return null;

            const { networkFetch } = await import('../network');
            const resp = await networkFetch(fileUrl);
            if (!resp.ok) return null;
            const buffer = Buffer.from(await resp.arrayBuffer());
            fsMod.writeFileSync(avatarPath, buffer);
            console.log(`[TelegramBot] Cached avatar for ${name} at ${avatarPath}`);
            return avatarPath;
        } catch (err) {
            console.error(`[TelegramBot] Failed to cache avatar for ${name}:`, err instanceof Error ? err.message : err);
            return null;
        }
    }

    async getFileUrl(fileId: string): Promise<string | null> {
        const result = await this.apiCall('getFile', { file_id: fileId });
        if (result.ok && result.result?.file_path) {
            return `https://api.telegram.org/file/bot${this.token}/${result.result.file_path}`;
        }
        return null;
    }

    /**
     * Send a voice message (OGG/Opus).
     */
    async sendVoice(chatId: number, audioBuffer: Buffer, caption?: string): Promise<number | null> {
        const formData = new FormData();
        formData.append('chat_id', String(chatId));
        formData.append('voice', new Blob([audioBuffer], { type: 'audio/ogg' }), 'voice.ogg');
        if (caption) formData.append('caption', caption);

        const resp = await networkFetch(this.apiUrl('sendVoice'), {
            method: 'POST',
            body: formData,
        });
        const result = (await resp.json()) as TelegramSendResult;
        return result.ok && result.result ? result.result.message_id : null;
    }

    /**
     * Send audio action indicator.
     */
    async sendPhoto(chatId: number, photoPath: string, caption?: string): Promise<number | null> {
        const fileBuffer = fs.readFileSync(photoPath);
        const ext = path.extname(photoPath).toLowerCase();
        const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg';
        const formData = new FormData();
        formData.append('chat_id', String(chatId));
        formData.append('photo', new Blob([fileBuffer], { type: mimeType }), `photo${ext}`);
        if (caption) formData.append('caption', caption);

        const resp = await networkFetch(this.apiUrl('sendPhoto'), {
            method: 'POST',
            body: formData,
        });
        const result = (await resp.json()) as TelegramSendResult;
        return result.ok && result.result ? result.result.message_id : null;
    }

    async sendDocument(chatId: number, filePath: string, caption?: string): Promise<number | null> {
        const fileBuffer = fs.readFileSync(filePath);
        const fileName = path.basename(filePath);
        const formData = new FormData();
        formData.append('chat_id', String(chatId));
        formData.append('document', new Blob([fileBuffer]), fileName);
        if (caption) formData.append('caption', caption);

        const resp = await networkFetch(this.apiUrl('sendDocument'), {
            method: 'POST',
            body: formData,
        });
        const result = (await resp.json()) as TelegramSendResult;
        return result.ok && result.result ? result.result.message_id : null;
    }

    async sendRecordVoiceAction(chatId: number): Promise<void> {
        await this.apiCall('sendChatAction', { chat_id: chatId, action: 'record_voice' }).catch(() => {});
    }

    /**
     * Build a reply context prefix from a reply_to_message.
     * Returns null if there's no reply or no quoted text.
     */
    private buildReplyContext(replyTo?: TelegramUpdate['message']['reply_to_message']): string | null {
        if (!replyTo) return null;
        const quotedText = (replyTo.text || replyTo.caption || '').trim();
        if (!quotedText) return null;

        const maxLen = 200;
        const truncated = quotedText.length > maxLen ? quotedText.substring(0, maxLen) + '...' : quotedText;

        const isBotMessage = replyTo.from?.id === this.botId;
        if (isBotMessage) {
            return `[Replying to your message: "${truncated}"]`;
        }
        return `[Replying to: "${truncated}"]`;
    }

    /**
     * Get group chat status for heartbeat — returns groups with pending activity.
     * The heartbeat/cron can use this to decide if Alma should chime in.
     */
    /**
     * Get recent message history for a specific group chat.
     */
    getRecentGroupMessages(chatId: number, limit = 20): GroupMessage[] {
        const history = this.groupHistory.get(chatId) || [];
        return history.slice(-limit);
    }

    getGroupChatStatus(): Array<{
        chatId: number;
        skippedCount: number;
        recentMessages: GroupMessage[];
        lastBotReply: number | null;
        minutesSinceLastBotReply: number | null;
        minutesSinceLastMessage: number | null;
    }> {
        const now = Date.now();
        const result: Array<{
            chatId: number;
            skippedCount: number;
            recentMessages: GroupMessage[];
            lastBotReply: number | null;
            minutesSinceLastBotReply: number | null;
            minutesSinceLastMessage: number | null;
        }> = [];

        // Check all groups with any history
        const allGroupIds = new Set([...this.groupHistory.keys(), ...this.skippedMessages.keys()]);

        for (const chatId of allGroupIds) {
            const history = this.groupHistory.get(chatId) || [];
            const skipped = this.skippedMessages.get(chatId) || [];
            const lastBotReply = this.lastBotReplyTime.get(chatId) || null;
            const lastMsg = history.length > 0 ? history[history.length - 1].timestamp : null;

            result.push({
                chatId,
                skippedCount: skipped.length,
                recentMessages: history.slice(-10),
                lastBotReply,
                minutesSinceLastBotReply: lastBotReply ? Math.floor((now - lastBotReply) / 60000) : null,
                minutesSinceLastMessage: lastMsg ? Math.floor((now - lastMsg) / 60000) : null,
            });
        }

        return result;
    }

    /**
     * Clear skipped messages for a group after heartbeat processes them.
     */
    clearSkippedMessages(chatId: number): void {
        this.skippedMessages.delete(chatId);
    }

    /**
     * Send a proactive message to a group (for heartbeat-initiated engagement).
     */
    async sendProactiveMessage(chatId: number, text: string): Promise<number | null> {
        return this.sendMessage(chatId, text);
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    private addToGroupHistory(chatId: number, from: string, text: string, isBot: boolean): void {
        if (!this.groupHistory.has(chatId)) {
            this.groupHistory.set(chatId, []);
        }
        const history = this.groupHistory.get(chatId)!;
        const now = Date.now();
        // Remove stale messages
        while (history.length > 0 && now - history[0].timestamp > TelegramBot.GROUP_HISTORY_TTL_MS) {
            history.shift();
        }
        history.push({ from, text, isBot, timestamp: now });
        // Keep max size
        while (history.length > TelegramBot.GROUP_HISTORY_MAX) {
            history.shift();
        }

        // Persist to log file for CLI access
        this.appendToGroupLog(chatId, from, text, isBot, now).catch(() => {});
    }

    private async appendToGroupLog(chatId: number, from: string, text: string, isBot: boolean, timestamp: number): Promise<void> {
        try {
            const fsMod = await import('fs');
            const pathMod = await import('path');
            const osMod = await import('os');
            const logDir = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'groups');
            if (!fsMod.existsSync(logDir)) fsMod.mkdirSync(logDir, { recursive: true });

            const date = new Date(timestamp).toISOString().split('T')[0];
            const time = new Date(timestamp).toISOString().split('T')[1].substring(0, 8);
            const logFile = pathMod.default.join(logDir, `${chatId}_${date}.log`);
            const line = `[${time}] ${isBot ? '[Alma]' : `[${from}]`}: ${text.replace(/\n/g, ' ')}\n`;
            fsMod.appendFileSync(logFile, line, 'utf-8');
        } catch {
            // ignore
        }
    }

    private async isDirectedAtBot(chatId: number, senderName: string, text: string): Promise<boolean> {
        try {
            const { getEffectiveToolModel } = await import('../tool-model');
            const { parseModelString } = await import('../model-utils');
            const { getAIModelByProviderId } = await import('../ai-model');
            const { generateText } = await import('ai');

            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) return false;
            const parsed = parseModelString(toolModelResult.model);
            if (!parsed) return false;
            const aiModel = await getAIModelByProviderId(parsed.providerId, parsed.modelId);
            if (!aiModel) return false;

            // Build recent context with token budget (~500 tokens ≈ ~1500 chars for mixed CJK/English)
            const TOKEN_BUDGET_CHARS = 1500;
            const history = this.groupHistory.get(chatId) || [];
            const contextLines: string[] = [];
            let charCount = 0;
            for (let i = history.length - 1; i >= 0; i--) {
                const m = history[i];
                const line = `${m.isBot ? '[Alma]' : `[${m.from}]`}: ${m.text}`;
                if (charCount + line.length > TOKEN_BUDGET_CHARS) break;
                contextLines.unshift(line);
                charCount += line.length;
            }
            const recentCtx = contextLines.join('\n');

            const prompt = recentCtx
                ? `Recent group chat:\n${recentCtx}\n\nNew message from ${senderName}: "${text}"\n\nIs this message directed at Alma (the bot)? Consider: conversation flow, follow-up to bot's reply, asking for help/info that a bot would answer. Answer YES or NO only.`
                : `In a group chat, someone wrote: "${text}"\n\nWith no prior context, is this likely directed at an AI assistant named Alma? Answer YES or NO only.`;

            const result = await generateText({
                model: aiModel,
                system: 'You determine if a group chat message is directed at an AI assistant named Alma. Answer ONLY "YES" or "NO". Be conservative — only YES if there are clear signals (follow-up to bot conversation, asking AI-type questions, using bot\'s name without @). Casual chatter between humans → NO.',
                prompt,
                maxOutputTokens: 16,
            });

            const answer = result.text.trim().toUpperCase();
            console.log(`[TelegramBot] isDirectedAtBot: "${text.substring(0, 50)}" → ${answer}`);
            return answer.startsWith('YES');
        } catch (err) {
            console.error('[TelegramBot] isDirectedAtBot error:', err instanceof Error ? err.message : err);
            return false;
        }
    }
}
