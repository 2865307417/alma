/**
 * Telegram Bot Adapter for Alma
 *
 * Lightweight Telegram Bot API client using native fetch.
 * Uses long polling (getUpdates) to receive messages and
 * sendMessage/editMessageText for responses.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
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
        from?: { id: number; first_name?: string; username?: string; is_bot?: boolean };
        chat: { id: number; type: string; title?: string };
        text?: string;
        voice?: { file_id: string; duration: number; mime_type?: string; file_size?: number };
        audio?: { file_id: string; duration: number; mime_type?: string; file_size?: number };
        photo?: Array<{ file_id: string; file_unique_id: string; width: number; height: number; file_size?: number }>;
        document?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number };
        video?: {
            file_id: string;
            file_unique_id: string;
            file_name?: string;
            mime_type?: string;
            duration?: number;
            width?: number;
            height?: number;
            file_size?: number;
        };
        video_note?: { file_id: string; file_unique_id: string; duration?: number; length?: number; file_size?: number };
        caption?: string;
        date: number;
        reply_to_message?: {
            message_id: number;
            from?: { id: number; first_name?: string; username?: string; is_bot?: boolean };
            text?: string;
            caption?: string;
            photo?: Array<{ file_id: string; file_unique_id: string; width: number; height: number; file_size?: number }>;
            document?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number };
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
    private static readonly GROUP_HISTORY_MAX = 50;
    private static readonly GROUP_HISTORY_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
    // Track last bot reply time per group for "cold chat" detection
    private lastBotReplyTime: Map<number, number> = new Map();
    // Track skipped (unresponded) messages per group
    private skippedMessages: Map<number, GroupMessage[]> = new Map();
    // Debounce for AI detection per group
    private detectionDebounce: Map<number, ReturnType<typeof setTimeout>> = new Map();
    private pendingDetection: Map<number, { senderName: string; text: string; msg: TelegramUpdate['message'] }[]> = new Map();
    private static readonly DETECTION_DEBOUNCE_MS = 2000; // Wait 2s for messages to settle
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
        // Initialize group metadata from existing log files + Telegram API
        this.initGroupMetaFromLogs().catch(err => {
            console.error('[TelegramBot] Failed to init group meta:', err);
        });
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
                    timeout: 15, // 15s server-side wait, fits within networkFetch's 30s client timeout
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
                console.error(`[TelegramBot] Poll error (attempt ${this.consecutiveErrors}):`, err, (err as Error)?.cause || '');
                console.log(`[TelegramBot] Retrying in ${backoff}ms...`);
                await this.sleep(backoff);
            }
        }
        console.log(`[TelegramBot] Poll loop ended. running=${this.running}`);
    }

    private async handleUpdate(update: TelegramUpdate): Promise<void> {
        const msg = update.message;
        if (!msg || !msg.from) return;

        // Debug: log raw reply_to_message from Telegram API
        if (msg.reply_to_message) {
            console.log('[TelegramBot] RAW reply_to_message:', JSON.stringify(msg.reply_to_message).substring(0, 500));
        }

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

            // Track group metadata (name, type, members)
            this.updateGroupMeta(chatId, msg.chat.title || `Group ${chatId}`, chatType);

            // Always track group messages for context
            // Download group photos and documents to persistent storage so Alma can access them later
            const mediaDir = path.join(os.homedir(), '.config', 'alma', 'groups', 'media');
            if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });
            let groupMediaInfo = '';
            if (msg.photo && msg.photo.length > 0) {
                try {
                    const largestPhoto = msg.photo[msg.photo.length - 1];
                    const fileUrl = await this.getFileUrl(largestPhoto.file_id);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const localPath = path.join(mediaDir, `${chatId}_photo_${Date.now()}.jpg`);
                        fs.writeFileSync(localPath, buffer);
                        groupMediaInfo = ` [image: ${localPath}]`;
                    }
                } catch {
                    /* ignore download errors for background group photos */
                }
            }
            if (msg.document) {
                try {
                    const fileUrl = await this.getFileUrl(msg.document.file_id);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const fileName = msg.document.file_name || `file_${Date.now()}`;
                        const localPath = path.join(mediaDir, `${chatId}_doc_${Date.now()}_${fileName}`);
                        fs.writeFileSync(localPath, buffer);
                        groupMediaInfo += ` [file: ${localPath}]`;
                    }
                } catch {
                    /* ignore download errors */
                }
            }
            if (msg.video || msg.video_note) {
                try {
                    const vid = msg.video || msg.video_note;
                    const fileUrl = await this.getFileUrl(vid!.file_id);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const ext = msg.video?.mime_type?.split('/')[1] || 'mp4';
                        const localPath = path.join(mediaDir, `${chatId}_video_${Date.now()}.${ext}`);
                        fs.writeFileSync(localPath, buffer);
                        groupMediaInfo += ` [video: ${localPath}]`;
                    }
                } catch {
                    /* ignore */
                }
            }
            if (msg.voice || msg.audio) {
                try {
                    const fileId = (msg.voice || msg.audio)!.file_id;
                    const fileUrl = await this.getFileUrl(fileId);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const ext = msg.voice ? 'ogg' : 'mp3';
                        const localPath = path.join(mediaDir, `${chatId}_audio_${Date.now()}.${ext}`);
                        fs.writeFileSync(localPath, buffer);
                        groupMediaInfo += ` [audio: ${localPath}]`;
                    }
                } catch {
                    /* ignore */
                }
            }
            this.addToGroupHistory(chatId, senderName, (text || '[media]') + groupMediaInfo, false, msg.from.username, msg.from.is_bot);

            // Debounced emotion analysis (non-blocking)
            this.debouncedEmotionAnalysis(chatId);

            // Cache avatar + ensure profile exists (non-blocking)
            const uname = msg.from.username || senderName;
            this.ensureUserProfile(userId, senderName, msg.from.username).catch(() => {});
            this.cacheUserAvatar(userId, uname).catch(() => {});

            if (!isReplyToBot && !isMentioned && !isNameMentioned && !isCommand) {
                // Debounce: buffer messages and check after they settle
                this.queueForDetection(chatId, senderName, text, msg);
                return;
            }
        }

        // Build reply context (used across all message types)
        // Debug: log reply_to_message structure
        if (msg.reply_to_message) {
            console.log('[TelegramBot] reply_to_message keys:', Object.keys(msg.reply_to_message));
            console.log('[TelegramBot] reply_to_message has photo:', !!msg.reply_to_message.photo, 'has document:', !!msg.reply_to_message.document);
            if (msg.reply_to_message.photo) {
                console.log('[TelegramBot] reply photo count:', msg.reply_to_message.photo.length);
            }
        }

        const replyContext = this.buildReplyContext(msg.reply_to_message);

        // Download photo from replied-to message (if any)
        const replyPhotoPath = await this.downloadReplyPhoto(msg.reply_to_message);
        // Collect all image paths (reply photo + message photo)
        const allImagePaths: string[] = [];
        if (replyPhotoPath) allImagePaths.push(replyPhotoPath);

        // Handle voice/audio messages
        const voiceFileId = msg.voice?.file_id || msg.audio?.file_id;
        if (voiceFileId) {
            // If replying to a photo, pass it along with voice
            if (allImagePaths.length > 0) {
                this.onMessage(
                    chatId,
                    userId,
                    replyContext || 'User sent a voice message replying to a photo',
                    msg.from.username,
                    msg.message_id,
                    voiceFileId,
                    allImagePaths
                );
            } else {
                this.onMessage(chatId, userId, replyContext || '', msg.from.username, msg.message_id, voiceFileId);
            }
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
                    allImagePaths.push(localPath);
                    let caption = msg.caption?.trim() || 'User sent a photo';
                    if (replyContext) caption = `${replyContext} ${caption}`;
                    this.onMessage(chatId, userId, caption, msg.from.username, msg.message_id, undefined, allImagePaths);
                    return;
                }
            } catch (err) {
                console.error('[TelegramBot] Failed to download photo:', err);
            }
            // Fallback: notify with caption only
            const caption = msg.caption?.trim();
            if (caption) {
                this.onMessage(chatId, userId, caption, msg.from.username, msg.message_id, undefined, allImagePaths.length > 0 ? allImagePaths : undefined);
            }
            return;
        }

        // Handle video messages
        if (msg.video || msg.video_note) {
            const vid = msg.video || msg.video_note;
            try {
                const fileUrl = await this.getFileUrl(vid!.file_id);
                if (fileUrl) {
                    const resp = await networkFetch(fileUrl);
                    const buffer = Buffer.from(await resp.arrayBuffer());
                    const ext = msg.video?.mime_type?.split('/')[1] || 'mp4';
                    const localPath = `/tmp/alma-telegram-video-${Date.now()}.${ext}`;
                    fs.writeFileSync(localPath, buffer);
                    let caption = msg.caption?.trim() || 'User sent a video';
                    if (replyContext) caption = `${replyContext} ${caption}`;
                    caption += `\n\n[Video saved at: ${localPath}]`;
                    this.onMessage(chatId, userId, caption, msg.from.username, msg.message_id);
                    return;
                }
            } catch (err) {
                console.error('[TelegramBot] Failed to download video:', err);
            }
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
            const botTag = msg.from.is_bot ? ' [BOT]' : '';
            text = `[From: ${senderName}${senderTag}${botTag}] ${text}`;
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
            this.onMessage(chatId, userId, text, msg.from.username, msg.message_id, undefined, allImagePaths.length > 0 ? allImagePaths : undefined);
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

            // Case-insensitive profile file lookup (AI may create "Boey.md" but we generate "boey.md")
            let profilePath = pathMod.default.join(profileDir, `${safeName}.md`);
            if (!fsMod.existsSync(profilePath)) {
                const existingFiles = fsMod.readdirSync(profileDir);
                const match = existingFiles.find((f: string) => f.toLowerCase() === `${safeName}.md` || f.toLowerCase() === `${displayName.toLowerCase()}.md`);
                if (match) profilePath = pathMod.default.join(profileDir, match);
            }

            if (!fsMod.existsSync(profilePath)) {
                // Create new profile with YAML frontmatter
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
            } else {
                // Existing profile — ensure telegram_id and username are present
                const existing = fsMod.readFileSync(profilePath, 'utf-8');
                if (!existing.includes('telegram_id:')) {
                    // Prepend frontmatter to existing content
                    const frontmatter = [
                        '---',
                        `telegram_id: ${userId}`,
                        username ? `username: "@${username}"` : '',
                        `display_name: "${displayName}"`,
                        `first_seen: "unknown"`,
                        '---',
                        '',
                    ]
                        .filter(Boolean)
                        .join('\n');
                    fsMod.writeFileSync(profilePath, frontmatter + existing, 'utf-8');
                    console.log(`[TelegramBot] Added telegram_id to existing profile: ${safeName}`);
                } else if (username && !existing.includes(`username:`)) {
                    // Add missing username to existing frontmatter
                    const updated = existing.replace('---\n', `---\nusername: "@${username}"\n`);
                    if (updated !== existing) {
                        fsMod.writeFileSync(profilePath, updated, 'utf-8');
                    }
                }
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

    async sendVideo(chatId: number, filePath: string, caption?: string): Promise<number | null> {
        const fileBuffer = fs.readFileSync(filePath);
        const fileName = path.basename(filePath);
        const formData = new FormData();
        formData.append('chat_id', String(chatId));
        formData.append('video', new Blob([fileBuffer]), fileName);
        if (caption) formData.append('caption', caption);
        formData.append('supports_streaming', 'true');

        const resp = await networkFetch(this.apiUrl('sendVideo'), {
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

        const maxLen = 200;
        const truncated = quotedText ? (quotedText.length > maxLen ? quotedText.substring(0, maxLen) + '...' : quotedText) : '';

        const isBotMessage = replyTo.from?.id === this.botId;
        const hasPhoto = replyTo.photo && replyTo.photo.length > 0;
        const hasDocument = replyTo.document != null;

        // Build context parts
        const parts: string[] = [];
        if (truncated) parts.push(`"${truncated}"`);
        if (hasPhoto) parts.push('[photo attached]');
        if (hasDocument) parts.push(`[file: ${replyTo.document?.file_name || 'document'}]`);

        if (parts.length === 0) return null;

        const context = parts.join(' ');
        if (isBotMessage) {
            return `[Replying to your message: ${context}]`;
        }
        return `[Replying to: ${context}]`;
    }

    /**
     * Download the photo from a replied-to message and return the local path.
     * Returns null if the reply has no photo or download fails.
     */
    async downloadReplyPhoto(replyTo?: TelegramUpdate['message']['reply_to_message']): Promise<string | null> {
        if (!replyTo?.photo || replyTo.photo.length === 0) return null;
        try {
            const largestPhoto = replyTo.photo[replyTo.photo.length - 1];
            const fileUrl = await this.getFileUrl(largestPhoto.file_id);
            if (!fileUrl) return null;
            const resp = await networkFetch(fileUrl);
            const buffer = Buffer.from(await resp.arrayBuffer());
            const ext = fileUrl.includes('.png') ? '.png' : '.jpg';
            const localPath = `/tmp/alma-telegram-reply-photo-${Date.now()}${ext}`;
            fs.writeFileSync(localPath, buffer);
            return localPath;
        } catch (err) {
            console.error('[TelegramBot] Failed to download reply photo:', err);
            return null;
        }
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

    async pinMessage(chatId: number, messageId: number, silent = true): Promise<boolean> {
        const result = await this.apiCall('pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: silent });
        return !!result?.ok;
    }

    async unpinMessage(chatId: number, messageId?: number): Promise<boolean> {
        const body: Record<string, unknown> = { chat_id: chatId };
        if (messageId) body.message_id = messageId;
        const result = await this.apiCall(messageId ? 'unpinChatMessage' : 'unpinAllChatMessages', body);
        return !!result?.ok;
    }

    async leaveGroup(chatId: number): Promise<boolean> {
        const result = await this.apiCall('leaveChat', { chat_id: chatId });
        if (result.ok) {
            // Log the leave event — do NOT delete history or meta
            this.addToGroupHistory(chatId, 'Alma', '[LEFT GROUP]', true);
            // Mark as left in README by updating meta title
            const meta = this.groupMeta.get(chatId);
            if (meta) {
                meta.title = `${meta.title} [LEFT]`;
            }
            this.debouncedUpdateGroupReadme();
            console.log(`[TelegramBot] Left group ${chatId} (history preserved)`);
        }
        return !!result.ok;
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    private queueForDetection(chatId: number, senderName: string, text: string, msg: TelegramUpdate['message']): void {
        if (!this.pendingDetection.has(chatId)) this.pendingDetection.set(chatId, []);
        this.pendingDetection.get(chatId)!.push({ senderName, text, msg });

        // Clear existing timer and set new one
        const existing = this.detectionDebounce.get(chatId);
        if (existing) clearTimeout(existing);

        this.detectionDebounce.set(
            chatId,
            setTimeout(() => this.processDetectionQueue(chatId), TelegramBot.DETECTION_DEBOUNCE_MS)
        );
    }

    private async processDetectionQueue(chatId: number): Promise<void> {
        const pending = this.pendingDetection.get(chatId) || [];
        this.pendingDetection.delete(chatId);
        this.detectionDebounce.delete(chatId);

        if (pending.length === 0) return;

        // Use the latest message for detection, but include all as context
        const latest = pending[pending.length - 1];
        const combinedText = pending.map(p => `[${p.senderName}]: ${p.text}`).join('\n');

        console.log(`[TelegramBot] Debounced detection: ${pending.length} messages from group ${chatId}`);

        const directed = await this.isDirectedAtBot(chatId, latest.senderName, combinedText);
        if (directed) {
            // Process the latest message through the normal handler
            // Re-emit with a flag to skip group detection
            const msg = latest.msg;
            const userId = msg.from!.id;
            const text = msg.text || msg.caption || '';
            const username = msg.from!.username;
            const messageId = msg.message_id;
            const voiceFileId = msg.voice?.file_id || msg.audio?.file_id;

            // Download reply photo if present
            const replyPhotoPath = await this.downloadReplyPhoto(msg.reply_to_message);
            const replyContext = this.buildReplyContext(msg.reply_to_message);

            if (voiceFileId) {
                const imgs = replyPhotoPath ? [replyPhotoPath] : undefined;
                this.onMessage(chatId, userId, replyContext || '', username, messageId, voiceFileId, imgs);
            } else if (msg.photo && msg.photo.length > 0) {
                // Handle photo messages from group chat detection queue
                const largestPhoto = msg.photo[msg.photo.length - 1];
                const fid = largestPhoto.file_id;
                try {
                    const fileUrl = await this.getFileUrl(fid);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const ext = fileUrl.includes('.png') ? '.png' : '.jpg';
                        const localPath = `/tmp/alma-telegram-photo-${Date.now()}${ext}`;
                        fs.writeFileSync(localPath, buffer);
                        const senderTag = username ? ` (@${username})` : '';
                        let caption = msg.caption?.trim() || 'User sent a photo';
                        if (replyContext) caption = `${replyContext} ${caption}`;
                        caption = `[From: ${latest.senderName}${senderTag}] ${caption}`;
                        const imgs = replyPhotoPath ? [replyPhotoPath, localPath] : [localPath];
                        this.onMessage(chatId, userId, caption, username, messageId, undefined, imgs);
                    } else {
                        const senderTag = username ? ` (@${username})` : '';
                        const prefixedText = `[From: ${latest.senderName}${senderTag}] ${text || '[sent a photo but download failed]'}`;
                        this.onMessage(chatId, userId, prefixedText, username, messageId);
                    }
                } catch (err) {
                    console.error('[TelegramBot] Failed to download group photo:', err);
                    const senderTag = username ? ` (@${username})` : '';
                    const prefixedText = `[From: ${latest.senderName}${senderTag}] ${text || '[sent a photo but download failed]'}`;
                    this.onMessage(chatId, userId, prefixedText, username, messageId);
                }
            } else if (msg.video || msg.video_note) {
                // Handle video messages from group chat detection queue
                const vid = msg.video || msg.video_note;
                try {
                    const fileUrl = await this.getFileUrl(vid!.file_id);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const ext = msg.video?.mime_type?.split('/')[1] || 'mp4';
                        const localPath = `/tmp/alma-telegram-video-${Date.now()}.${ext}`;
                        fs.writeFileSync(localPath, buffer);
                        const senderTag = username ? ` (@${username})` : '';
                        let vidText = msg.caption?.trim() || 'User sent a video';
                        vidText = `[From: ${latest.senderName}${senderTag}] ${vidText}\n\n[Video saved at: ${localPath}]`;
                        this.onMessage(chatId, userId, vidText, username, messageId);
                    }
                } catch (err) {
                    console.error('[TelegramBot] Failed to download group video:', err);
                    const senderTag = username ? ` (@${username})` : '';
                    const prefixedText = `[From: ${latest.senderName}${senderTag}] ${text || '[sent a video but download failed]'}`;
                    this.onMessage(chatId, userId, prefixedText, username, messageId);
                }
            } else if (msg.document) {
                // Handle document messages from group chat detection queue
                const fid = msg.document.file_id;
                try {
                    const fileUrl = await this.getFileUrl(fid);
                    if (fileUrl) {
                        const resp = await networkFetch(fileUrl);
                        const buffer = Buffer.from(await resp.arrayBuffer());
                        const fileName = msg.document.file_name || 'file';
                        const localPath = `/tmp/alma-telegram-doc-${Date.now()}-${fileName}`;
                        fs.writeFileSync(localPath, buffer);
                        const senderTag = username ? ` (@${username})` : '';
                        let docText = msg.caption?.trim() || `User sent a file: ${fileName}`;
                        docText = `[From: ${latest.senderName}${senderTag}] ${docText}\n\n[File saved at: \`${localPath}\`]`;
                        this.onMessage(
                            chatId,
                            userId,
                            docText,
                            username,
                            messageId,
                            undefined,
                            localPath.match(/\.(jpg|jpeg|png|gif|webp|bmp)$/i) ? [localPath] : undefined
                        );
                    }
                } catch (err) {
                    console.error('[TelegramBot] Failed to download group document:', err);
                }
            } else {
                // Add sender prefix for group
                const senderTag = username ? ` (@${username})` : '';
                let prefixedText = `[From: ${latest.senderName}${senderTag}]`;
                if (replyContext) prefixedText += ` ${replyContext}`;
                prefixedText += ` ${text}`;
                const imgs = replyPhotoPath ? [replyPhotoPath] : undefined;
                this.onMessage(chatId, userId, prefixedText, username, messageId, undefined, imgs);
            }
        } else {
            // Track as skipped
            for (const p of pending) {
                if (!this.skippedMessages.has(chatId)) this.skippedMessages.set(chatId, []);
                const skipped = this.skippedMessages.get(chatId)!;
                skipped.push({ from: p.senderName, text: p.text, isBot: false, timestamp: Date.now() });
                while (skipped.length > 20) skipped.shift();
            }
        }
    }

    private addToGroupHistory(chatId: number, from: string, text: string, isBot: boolean, username?: string, isBotUser?: boolean): void {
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

        // Track member info
        if (!isBot && from !== 'Alma') {
            const meta = this.groupMeta.get(chatId);
            if (meta) {
                meta.members.set(from, { username, isBot: isBotUser || false });
            }
        }

        // Persist to log file for CLI access
        this.appendToGroupLog(chatId, from, text, isBot, now).catch(() => {});
    }

    // In-memory cache of group metadata for README generation
    private groupMeta = new Map<number, { title: string; type: string; members: Map<string, { username?: string; isBot: boolean }>; lastActive: number }>();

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

            // Update group metadata
            const meta = this.groupMeta.get(chatId);
            if (meta) {
                meta.lastActive = timestamp;
            }
            this.debouncedUpdateGroupReadme();
        } catch {
            // ignore
        }
    }

    /**
     * Track group chat metadata when a message is received.
     * Call this with the full chat object from Telegram.
     */
    private emotionDebounce = new Map<number, ReturnType<typeof setTimeout>>();
    private static readonly EMOTION_DEBOUNCE_MS = 5000; // Analyze emotion every 5s at most

    private debouncedEmotionAnalysis(chatId: number): void {
        const existing = this.emotionDebounce.get(chatId);
        if (existing) clearTimeout(existing);
        this.emotionDebounce.set(
            chatId,
            setTimeout(() => {
                this.emotionDebounce.delete(chatId);
                this.analyzeContextEmotion(chatId).catch(() => {});
            }, TelegramBot.EMOTION_DEBOUNCE_MS)
        );
    }

    private async analyzeContextEmotion(chatId: number): Promise<void> {
        try {
            const { getEffectiveToolModel } = await import('../tool-model');
            const { generateText } = await import('ai');
            const { parseModelString } = await import('../model-utils');
            const { getAIModelByProviderId } = await import('../ai-model');

            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) return;
            const parsed = parseModelString(toolModelResult.model);
            if (!parsed) return;
            const aiModel = await getAIModelByProviderId(parsed.providerId, parsed.modelId);
            if (!aiModel) return;

            // Get recent messages for analysis
            const history = this.groupHistory.get(chatId) || [];
            const recent = history.slice(-10);
            if (recent.length === 0) return;

            const chatLines = recent.map(m => `${m.isBot ? '[Alma]' : `[${m.from}]`}: ${m.text.substring(0, 150)}`).join('\n');

            const result = await generateText({
                model: aiModel,
                system: `You analyze chat conversation sentiment FROM ALMA'S PERSPECTIVE. Alma is an AI participant in this chat. Based on the recent messages, determine how Alma should feel right now.
Output EXACTLY one line in this format: mood|valence|reason
- mood: one word (happy, excited, amused, content, neutral, bored, annoyed, sad, upset, angry)
- valence: 0-10 (0=very negative, 5=neutral, 10=very positive)
- reason: brief reason in Chinese (under 20 chars)
Examples:
happy|8|大家聊得很开心
annoyed|3|有人在骂我
amused|7|话题很有趣
neutral|5|普通闲聊`,
                prompt: chatLines,
                maxOutputTokens: 50,
            });

            const line = result.text.trim().split('\n')[0];
            const parts = line.split('|');
            if (parts.length >= 3) {
                const mood = parts[0].trim();
                const valence = Math.min(10, Math.max(0, parseInt(parts[1]) || 5));
                const reason = parts.slice(2).join('|').trim();

                // Write to markdown file
                const fsMod = await import('fs');
                const contextDir = path.join(os.homedir(), '.config', 'alma', 'emotions', 'context');
                if (!fsMod.existsSync(contextDir)) fsMod.mkdirSync(contextDir, { recursive: true });
                const ctxPath = path.join(contextDir, `${chatId}.md`);
                const content = `---\nmood: ${mood}\nvalence: ${valence}\nupdated: ${new Date().toISOString()}\n---\n\n${reason}\n`;
                fsMod.writeFileSync(ctxPath, content);
                console.log(`[TelegramBot] Emotion for ${chatId}: ${mood} (${valence}/10) — ${reason}`);
            }
        } catch (err) {
            console.error('[TelegramBot] analyzeContextEmotion error:', err instanceof Error ? err.stack || err.message : err);
        }
    }

    private profiledGroups = new Set<number>();

    updateGroupMeta(chatId: number, chatTitle: string, chatType: string): void {
        const isNew = !this.groupMeta.has(chatId);
        if (isNew) {
            this.groupMeta.set(chatId, { title: chatTitle, type: chatType, members: new Map(), lastActive: Date.now() });
            // Auto-profile group members on first encounter
            this.autoProfileGroupMembers(chatId).catch(() => {});
        } else {
            const meta = this.groupMeta.get(chatId)!;
            meta.title = chatTitle;
            meta.type = chatType;
            // Profile members periodically (once per session per group)
            if (!this.profiledGroups.has(chatId)) {
                this.autoProfileGroupMembers(chatId).catch(() => {});
            }
        }
    }

    /** Fetch group admins from Telegram API and ensure profiles exist for each */
    private async autoProfileGroupMembers(chatId: number): Promise<void> {
        this.profiledGroups.add(chatId);
        try {
            const adminsResult = await this.apiCall('getChatAdministrators', { chat_id: chatId });
            if (!adminsResult?.ok || !adminsResult.result) return;
            const meta = this.groupMeta.get(chatId);
            for (const admin of adminsResult.result) {
                const user = admin.user;
                if (user.is_bot && user.id === this.botId) continue; // Skip self
                const name = user.first_name || user.username || String(user.id);
                if (meta) {
                    meta.members.set(name, { username: user.username, isBot: user.is_bot || false });
                }
                // Create/update profile for each member
                this.ensureUserProfile(user.id, name, user.username).catch(() => {});
                if (user.username) this.cacheUserAvatar(user.id, user.username).catch(() => {});
            }
            console.log(`[TelegramBot] Auto-profiled ${adminsResult.result.length} admins for group ${chatId}`);
            this.debouncedUpdateGroupReadme();
        } catch (err) {
            console.error('[TelegramBot] autoProfileGroupMembers error:', err instanceof Error ? err.message : err);
        }
    }

    private groupReadmeTimer: ReturnType<typeof setTimeout> | null = null;

    private debouncedUpdateGroupReadme(): void {
        if (this.groupReadmeTimer) return; // Already scheduled
        this.groupReadmeTimer = setTimeout(() => {
            this.groupReadmeTimer = null;
            this.updateGroupReadme().catch(() => {});
        }, 10_000); // Update at most every 10 seconds
    }

    /**
     * On startup, scan existing log files and fetch group info from Telegram API to initialize groupMeta.
     */
    private async initGroupMetaFromLogs(): Promise<void> {
        try {
            const fsMod = await import('fs');
            const pathMod = await import('path');
            const osMod = await import('os');
            const groupsDir = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'groups');
            if (!fsMod.existsSync(groupsDir)) return;

            const files = fsMod.readdirSync(groupsDir).filter((f: string) => f.endsWith('.log'));
            const groupIds = [...new Set(files.map((f: string) => f.split('_')[0]))].filter(id => id.startsWith('-'));

            for (const gid of groupIds) {
                const chatId = Number(gid);
                // Extract members from log files
                const members = new Map<string, { username?: string; isBot: boolean }>();
                let lastActive = 0;
                for (const f of files.filter((f: string) => f.startsWith(gid + '_'))) {
                    const content = fsMod.readFileSync(pathMod.default.join(groupsDir, f), 'utf-8');
                    const matches = content.matchAll(/\[([^\]]+)\]:/g);
                    for (const m of matches) {
                        if (m[1] !== 'Alma' && !members.has(m[1])) members.set(m[1], { isBot: false });
                    }
                    // Get last modified time
                    const stat = fsMod.statSync(pathMod.default.join(groupsDir, f));
                    if (stat.mtimeMs > lastActive) lastActive = stat.mtimeMs;
                }

                // Fetch group title from Telegram API
                let title = `Group ${gid}`;
                let chatType = 'supergroup';
                try {
                    const chatInfo = await this.apiCall('getChat', { chat_id: chatId });
                    if (chatInfo.ok && chatInfo.result) {
                        title = chatInfo.result.title || title;
                        chatType = chatInfo.result.type || chatType;
                    }
                } catch {
                    // ignore — bot might not be in this group anymore
                }

                this.groupMeta.set(chatId, {
                    title,
                    type: chatType,
                    members,
                    lastActive: lastActive || Date.now(),
                });
            }

            // Restore recent group history and lastBotReplyTime from today's log files
            const today = new Date().toISOString().split('T')[0];
            for (const gid of groupIds) {
                const chatId = Number(gid);
                const todayLog = pathMod.default.join(groupsDir, `${gid}_${today}.log`);
                if (!fsMod.existsSync(todayLog)) continue;

                const content = fsMod.readFileSync(todayLog, 'utf-8');
                const lines = content.split('\n').filter((l: string) => l.trim());
                // Take last 30 lines for recent history
                const recentLines = lines.slice(-30);
                const history: Array<{ from: string; text: string; isBot: boolean; timestamp: number }> = [];
                let lastBotReply = 0;

                for (const line of recentLines) {
                    // Format: [HH:MM] [Name]: text  or  [HH:MM] [Alma]: text
                    const match = line.match(/^\[(\d{2}:\d{2})\]\s*\[([^\]]+)\]:\s*(.*)/);
                    if (!match) continue;
                    const [, time, from, text] = match;
                    const isBot = from === 'Alma';
                    // Reconstruct approximate timestamp from today + time
                    const [h, m] = time.split(':').map(Number);
                    const ts = new Date();
                    ts.setHours(h, m, 0, 0);
                    const timestamp = ts.getTime();

                    history.push({ from, text: text.substring(0, 300), isBot, timestamp });
                    if (isBot && timestamp > lastBotReply) lastBotReply = timestamp;
                }

                if (history.length > 0) {
                    this.groupHistory.set(chatId, history);
                }
                if (lastBotReply > 0) {
                    this.lastBotReplyTime.set(chatId, lastBotReply);
                }
            }

            if (groupIds.length > 0) {
                console.log(`[TelegramBot] Initialized metadata for ${groupIds.length} groups (with history recovery)`);
                await this.updateGroupReadme();
            }
        } catch (err) {
            console.error('[TelegramBot] initGroupMetaFromLogs error:', err);
        }
    }

    private async updateGroupReadme(): Promise<void> {
        try {
            const fsMod = await import('fs');
            const pathMod = await import('path');
            const osMod = await import('os');
            const groupsDir = pathMod.default.join(osMod.default.homedir(), '.config', 'alma', 'groups');
            if (!fsMod.existsSync(groupsDir)) fsMod.mkdirSync(groupsDir, { recursive: true });

            const readmePath = pathMod.default.join(groupsDir, 'README.md');

            // Also load existing README to preserve manually added notes
            let existingNotes = '';
            if (fsMod.existsSync(readmePath)) {
                const content = fsMod.readFileSync(readmePath, 'utf-8');
                const notesMatch = content.match(/## Notes\n([\s\S]*?)$/);
                if (notesMatch) existingNotes = notesMatch[1].trim();
            }

            // Count log files per group for stats
            const logFiles = fsMod.readdirSync(groupsDir).filter((f: string) => f.endsWith('.log'));
            const logCountByGroup = new Map<string, number>();
            for (const f of logFiles) {
                const gid = f.split('_')[0];
                logCountByGroup.set(gid, (logCountByGroup.get(gid) || 0) + 1);
            }

            const lines = ['# Telegram Groups', '', "Auto-generated directory of Alma's Telegram group chats.", ''];
            lines.push('## Groups', '');

            for (const [chatId, meta] of this.groupMeta) {
                const logDays = logCountByGroup.get(String(chatId)) || 0;
                const membersArr = [...meta.members.entries()].slice(0, 20).map(([name, info]) => {
                    const tag = info.username ? `@${info.username}` : '';
                    const bot = info.isBot ? ' 🤖' : '';
                    return tag ? `${name} (${tag}${bot})` : `${name}${bot}`;
                });
                const lastActiveStr = new Date(meta.lastActive).toISOString().replace('T', ' ').substring(0, 19);
                lines.push(`### ${meta.title}`);
                lines.push(`- **Chat ID:** \`${chatId}\``);
                lines.push(`- **Type:** ${meta.type}`);
                lines.push(`- **Known members:** ${membersArr.join(', ') || 'none yet'}`);
                lines.push(`- **Log files:** ${logDays} day(s)`);
                lines.push(`- **Last active:** ${lastActiveStr}`);
                lines.push(`- **View history:** \`alma group history ${chatId}\``);
                lines.push(`- **Search:** \`alma group search <keyword>\``);
                lines.push('');
            }

            // Include groups from log files that aren't in groupMeta (from before this session)
            for (const [gid] of logCountByGroup) {
                if (!this.groupMeta.has(Number(gid))) {
                    const logDays = logCountByGroup.get(gid) || 0;
                    lines.push(`### Unknown Group`);
                    lines.push(`- **Chat ID:** \`${gid}\``);
                    lines.push(`- **Log files:** ${logDays} day(s)`);
                    lines.push(`- **View history:** \`alma group history ${gid}\``);
                    lines.push('');
                }
            }

            lines.push('## File Format', '');
            lines.push('Log files: `<chatId>_<YYYY-MM-DD>.log`');
            lines.push('Each line: `[HH:MM:SS] [SenderName]: message text`');
            lines.push('Bot messages: `[HH:MM:SS] [Alma]: message text`');
            lines.push('');

            if (existingNotes) {
                lines.push('## Notes', existingNotes);
            }

            fsMod.writeFileSync(readmePath, lines.join('\n') + '\n', 'utf-8');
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
            if (!aiModel) { console.warn('[TelegramBot] isDirectedAtBot: no AI model'); return false; }
            if (typeof aiModel.doGenerate !== 'function') {
                console.warn('[TelegramBot] isDirectedAtBot: AI model invalid (doGenerate missing), provider:', parsed.providerId, 'model:', parsed.modelId);
                return false;
            }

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

            // Rate-limit: if Alma replied recently, be more selective
            const lastReply = this.lastBotReplyTime.get(chatId);
            const minutesSinceReply = lastReply ? (Date.now() - lastReply) / 60000 : 999;
            const recentlyActive = minutesSinceReply < 2;

            // Group size context
            const meta = this.groupMeta.get(chatId);
            const memberCount = meta?.members?.size ?? 0;
            const isSmallGroup = memberCount > 0 && memberCount <= 5;

            const cooldownHint = recentlyActive
                ? (isSmallGroup
                    ? '\nNote: Alma replied recently (<2min). Still respond if the person is talking to Alma or asking a follow-up question.'
                    : '\nNote: Alma replied recently (<2min). Only answer YES if this message DIRECTLY addresses Alma or is a direct follow-up question to her.')
                : '';

            const groupSizeHint = isSmallGroup
                ? `\nThis is a small group (${memberCount + 1} members including Alma). In small groups, most messages are likely directed at Alma or involve her. Be more willing to respond.`
                : memberCount > 0
                    ? `\nThis group has ${memberCount + 1} members including Alma.`
                    : '';

            const prompt = recentCtx
                ? `Recent group chat:\n${recentCtx}\n\nNew message from ${senderName}: "${text}"${groupSizeHint}\n\nShould Alma respond? Consider: is it directed at her? Is it a question she can help with? Is someone continuing a conversation with her? Is the person expecting a reply from Alma (e.g. complaining about no reply, asking why Alma is silent)?${cooldownHint}\nAnswer YES or NO only.`
                : `In a group chat (${memberCount > 0 ? memberCount + 1 + ' members' : 'unknown size'}), someone wrote: "${text}"\n\nShould Alma respond?${cooldownHint} Answer YES if it's a question, directed at Alma, or she can add real value. Answer YES or NO only.`;

            const result = await generateText({
                model: aiModel,
                system: 'You determine if a group chat message needs a response from an AI assistant named Alma. Answer ONLY "YES" or "NO".\nAnswer YES if:\n- Message directly mentions Alma by name\n- Message replies to Alma\'s previous message\n- Message asks a question that Alma specifically can answer\n- Someone is continuing a direct conversation with Alma\n- Someone is complaining about not getting a reply (e.g. "不回我？", "hello?", "为啥不理我")\n- In a small group (≤5 people), someone asks a general question or makes a statement that naturally invites a response\nAnswer NO if:\n- Humans are clearly chatting with each other (not involving Alma)\n- Someone already answered the question\n- The message is just a reaction or short acknowledgment between humans\n- It\'s pure small talk between humans that doesn\'t need Alma\'s input\nIn small groups, lean towards YES. In large groups, lean towards NO unless clearly directed at Alma.',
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
