/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Discord Bot Adapter for Alma
 *
 * Lightweight Discord.js bot wrapper with message handling.
 * Mirrors the TelegramBot pattern: receive messages, route to callbacks.
 */

import { Client, GatewayIntentBits, Message, Partials, TextChannel, AttachmentBuilder } from 'discord.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface DiscordSettings {
    enabled: boolean;
    botToken: string;
    allowedGuildIds?: string[];
    allowedChannelIds?: string[];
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

export class DiscordBot {
    private client: Client;
    private token: string;
    private botId: string | null = null;
    private botUsername: string | null = null;
    private running = false;
    private allowedGuildIds: Set<string>;
    private allowedChannelIds: Set<string>;
    private groupHistory: Map<string, GroupMessage[]> = new Map();
    private lastBotReplyTime: Map<string, number> = new Map();
    private skippedMessages: Map<string, GroupMessage[]> = new Map();
    private static readonly GROUP_HISTORY_MAX = 50;
    private static readonly GROUP_HISTORY_TTL_MS = 2 * 60 * 60 * 1000;
    private static readonly STATE_FILE = path.join(os.homedir(), '.config', 'alma', 'groups', 'discord-state.json');
    private stateSaveTimer: ReturnType<typeof setTimeout> | null = null;

    // Debounce for AI detection per channel
    private detectionDebounce: Map<string, ReturnType<typeof setTimeout>> = new Map();
    private pendingDetection: Map<string, { senderName: string; text: string; msg: Message }[]> = new Map();
    private static readonly DETECTION_DEBOUNCE_MS = 1500;

    private onMessage: (
        channelId: string,
        userId: string,
        text: string,
        username?: string,
        messageId?: string,
        imagePaths?: string[],
        isGuild?: boolean
    ) => void;
    private onCommand: (channelId: string, userId: string, command: string, args: string) => void;
    private onShouldRespond: (channelId: string, senderName: string, text: string, history: GroupMessage[]) => Promise<boolean>;

    constructor(
        token: string,
        opts: {
            allowedGuildIds?: string[];
            allowedChannelIds?: string[];
            onMessage: (
                channelId: string,
                userId: string,
                text: string,
                username?: string,
                messageId?: string,
                imagePaths?: string[],
                isGuild?: boolean
            ) => void;
            onCommand: (channelId: string, userId: string, command: string, args: string) => void;
            onShouldRespond: (channelId: string, senderName: string, text: string, history: GroupMessage[]) => Promise<boolean>;
        }
    ) {
        this.token = token;
        this.allowedGuildIds = new Set(opts.allowedGuildIds || []);
        this.allowedChannelIds = new Set(opts.allowedChannelIds || []);
        this.onMessage = opts.onMessage;
        this.onCommand = opts.onCommand;
        this.onShouldRespond = opts.onShouldRespond;

        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.GuildMessageReactions,
            ],
            partials: [Partials.Channel, Partials.Message],
        });

        this.loadState();
        this.setupEventHandlers();
    }

    private setupEventHandlers(): void {
        this.client.on('ready', () => {
            this.botId = this.client.user?.id || null;
            this.botUsername = this.client.user?.username || null;
            console.log(`[DiscordBot] Logged in as ${this.client.user?.tag} (ID: ${this.botId})`);
        });

        this.client.on('messageCreate', msg => this.handleMessage(msg));

        this.client.on('error', err => {
            console.error('[DiscordBot] Client error:', err.message);
        });

        this.client.on('shardDisconnect', (event, shardId) => {
            console.warn(`[DiscordBot] Shard ${shardId} disconnected (code ${event.code}). Will auto-reconnect.`);
        });

        this.client.on('shardReconnecting', shardId => {
            console.log(`[DiscordBot] Shard ${shardId} reconnecting...`);
        });

        this.client.on('shardResume', (shardId, replayedEvents) => {
            console.log(`[DiscordBot] Shard ${shardId} resumed (replayed ${replayedEvents} events)`);
        });

        this.client.on('shardError', (err, shardId) => {
            console.error(`[DiscordBot] Shard ${shardId} error:`, err.message);
        });
    }

    private async handleMessage(msg: Message): Promise<void> {
        // Ignore own messages
        if (msg.author.id === this.botId) return;

        const channelId = msg.channelId;
        const userId = msg.author.id;
        const isGuild = !!msg.guild;
        const isDM = !isGuild;

        // Access control for guild messages
        // DMs are allowed through (private conversation with the bot)
        if (isGuild) {
            if (this.allowedGuildIds.size > 0 && !this.allowedGuildIds.has(msg.guild!.id)) return;
            if (this.allowedChannelIds.size > 0 && !this.allowedChannelIds.has(channelId)) return;
        }

        const senderName = msg.member?.displayName || msg.author.displayName || msg.author.username;
        const username = msg.author.username;
        // Extract text from content + embeds (webhooks often use embeds instead of content)
        let text = msg.content || '';
        if (!text.trim() && msg.embeds?.length > 0) {
            const embedTexts = msg.embeds
                .map(e => [e.title, e.description, ...(e.fields?.map(f => `${f.name}: ${f.value}`) || [])].filter(Boolean).join('\n'))
                .filter(Boolean);
            if (embedTexts.length > 0) {
                text = embedTexts.join('\n');
            }
        } else if (text && msg.embeds?.length > 0) {
            // Append embed content to regular text for context
            const embedSummary = msg.embeds
                .map(e => [e.title, e.description].filter(Boolean).join(': '))
                .filter(Boolean)
                .join('; ');
            if (embedSummary) {
                text += ` [embed: ${embedSummary.substring(0, 300)}]`;
            }
        }

        // Download attachments
        const imagePaths: string[] = [];
        const mediaDir = path.join(os.homedir(), '.config', 'alma', 'groups', 'media');
        if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

        for (const attachment of Array.from(msg.attachments.values())) {
            try {
                const resp = await fetch(attachment.url);
                const buffer = Buffer.from(await resp.arrayBuffer());
                const ext = path.extname(attachment.name || 'file') || '.bin';
                const isImage = /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(ext);
                const localPath = path.join(mediaDir, `discord_${channelId}_${Date.now()}${ext}`);
                fs.writeFileSync(localPath, buffer);
                if (isImage) {
                    imagePaths.push(localPath);
                }
            } catch {
                // ignore download errors
            }
        }

        // Track in group history
        if (isGuild) {
            this.addToGroupHistory(channelId, senderName, text || '[media]', msg.author.bot, username, userId, msg.id);
        }

        // Check if bot is mentioned, replied to, or DM
        const isMentioned = msg.mentions.has(this.client.user!);
        const isReplyToBot = msg.reference?.messageId
            ? (await msg.channel.messages.fetch(msg.reference.messageId).catch(() => null))?.author?.id === this.botId
            : false;
        const isNameMentioned = text.toLowerCase().includes('alma');
        const isCommand = text.startsWith('!') || text.startsWith('/');

        if (isDM || isMentioned || isReplyToBot || isNameMentioned || isCommand) {
            // Direct response path
            let processedText = text;

            // Strip bot mentions
            if (this.client.user) {
                processedText = processedText.replace(new RegExp(`<@!?${this.client.user.id}>`, 'g'), '').trim();
            }

            // Build reply context
            if (msg.reference?.messageId) {
                try {
                    const referencedMsg = await msg.channel.messages.fetch(msg.reference.messageId);
                    const quotedText = referencedMsg.content?.substring(0, 200);
                    if (quotedText) {
                        const isBotMsg = referencedMsg.author.id === this.botId;
                        processedText = `[Replying to ${isBotMsg ? 'your' : referencedMsg.author.displayName + "'s"} message: "${quotedText}"] ${processedText}`;
                    }
                } catch {
                    /* ignore */
                }
            }

            // Add sender identity for guild messages
            if (isGuild) {
                const senderTag = username ? ` (@${username})` : '';
                const botTag = msg.author.bot ? ' [BOT]' : '';
                const userIdTag = ` [id:${userId}]`;
                const msgIdTag = ` [msg:${msg.id}]`;
                processedText = `[From: ${senderName}${senderTag}${userIdTag}${msgIdTag}${botTag}] ${processedText}`;
            } else {
                processedText = `[msg:${msg.id}] ${processedText}`;
            }

            // Handle commands
            if (isCommand) {
                const cmdText = text.trim();
                const rest = cmdText.substring(1);
                const spaceIdx = rest.indexOf(' ');
                const command = spaceIdx > 0 ? rest.substring(0, spaceIdx) : rest;
                const args = spaceIdx > 0 ? rest.substring(spaceIdx + 1).trim() : '';
                this.onCommand(channelId, userId, command.toLowerCase(), args);
                return;
            }

            this.onMessage(channelId, userId, processedText, username, msg.id, imagePaths.length > 0 ? imagePaths : undefined, isGuild);
        } else if (isGuild) {
            // Debounced detection for undirected group messages
            this.queueForDetection(channelId, senderName, text, msg);
        }
    }

    private queueForDetection(channelId: string, senderName: string, text: string, msg: Message): void {
        if (!text.trim()) return;

        const pending = this.pendingDetection.get(channelId) || [];
        pending.push({ senderName, text, msg });
        this.pendingDetection.set(channelId, pending);

        // Clear existing debounce
        const existing = this.detectionDebounce.get(channelId);
        if (existing) clearTimeout(existing);

        this.detectionDebounce.set(
            channelId,
            setTimeout(async () => {
                const batch = this.pendingDetection.get(channelId) || [];
                this.pendingDetection.delete(channelId);
                if (batch.length === 0) return;

                const combinedText = batch.map(b => `${b.senderName}: ${b.text}`).join('\n');
                const history = this.groupHistory.get(channelId) || [];

                try {
                    const shouldRespond = await this.onShouldRespond(channelId, batch[batch.length - 1].senderName, combinedText, history);
                    if (!shouldRespond) {
                        // Track as skipped for heartbeat patrol
                        for (const b of batch) {
                            if (!this.skippedMessages.has(channelId)) this.skippedMessages.set(channelId, []);
                            const skipped = this.skippedMessages.get(channelId)!;
                            skipped.push({ from: b.senderName, text: b.text, isBot: false, timestamp: Date.now() });
                            while (skipped.length > 20) skipped.shift();
                        }
                    }
                    if (shouldRespond) {
                        const lastItem = batch[batch.length - 1];
                        const lastMsg = lastItem.msg;
                        const userId = lastMsg.author.id;
                        const username = lastMsg.author.username;

                        let processedText = combinedText;
                        // Add sender prefixes for each message in batch
                        processedText = batch
                            .map(b => {
                                const m = b.msg;
                                const tag = m.author.username ? ` (@${m.author.username})` : '';
                                const botTag = m.author.bot ? ' [BOT]' : '';
                                return `[From: ${b.senderName}${tag} [id:${m.author.id}] [msg:${m.id}]${botTag}] ${b.text}`;
                            })
                            .join('\n');

                        this.onMessage(channelId, userId, processedText, username, lastMsg.id, undefined, isGuild);
                    }
                } catch (err) {
                    console.error('[DiscordBot] Detection error:', err);
                }
            }, DiscordBot.DETECTION_DEBOUNCE_MS)
        );
    }

    addToGroupHistory(channelId: string, senderName: string, text: string, isBot: boolean, username?: string, userId?: string, messageId?: string): void {
        const history = this.groupHistory.get(channelId) || [];
        history.push({
            from: senderName,
            text: text.substring(0, 500),
            isBot,
            timestamp: Date.now(),
            messageId,
            username,
            userId,
        });

        // Prune old messages
        const now = Date.now();
        const filtered = history.filter(m => now - m.timestamp < DiscordBot.GROUP_HISTORY_TTL_MS).slice(-DiscordBot.GROUP_HISTORY_MAX);
        this.groupHistory.set(channelId, filtered);
        this.saveState();
    }

    getRecentGroupMessages(channelId: string, limit = 20): GroupMessage[] {
        const history = this.groupHistory.get(channelId) || [];
        return history.slice(-limit);
    }

    getGroupChatStatus(): Array<{
        chatId: string;
        platform: 'discord';
        skippedCount: number;
        recentMessages: GroupMessage[];
        lastBotReply: number | null;
        minutesSinceLastBotReply: number | null;
        minutesSinceLastMessage: number | null;
    }> {
        const now = Date.now();
        const result: Array<{
            chatId: string;
            platform: 'discord';
            skippedCount: number;
            recentMessages: GroupMessage[];
            lastBotReply: number | null;
            minutesSinceLastBotReply: number | null;
            minutesSinceLastMessage: number | null;
        }> = [];

        const allChannelIds = new Set([...Array.from(this.groupHistory.keys()), ...Array.from(this.skippedMessages.keys())]);

        for (const channelId of Array.from(allChannelIds)) {
            const history = this.groupHistory.get(channelId) || [];
            const skipped = this.skippedMessages.get(channelId) || [];
            const lastBotReply = this.lastBotReplyTime.get(channelId) || null;
            const lastMsg = history.length > 0 ? history[history.length - 1].timestamp : null;

            result.push({
                chatId: channelId,
                platform: 'discord',
                skippedCount: skipped.length,
                recentMessages: history.slice(-10),
                lastBotReply,
                minutesSinceLastBotReply: lastBotReply ? Math.floor((now - lastBotReply) / 60000) : null,
                minutesSinceLastMessage: lastMsg ? Math.floor((now - lastMsg) / 60000) : null,
            });
        }
        return result;
    }

    clearSkippedMessages(channelId: string): void {
        this.skippedMessages.delete(channelId);
    }

    // ── Send methods ──

    async sendMessage(channelId: string, text: string, replyToMessageId?: string): Promise<string | null> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (!channel || !('send' in channel)) return null;

            // Discord has 2000 char limit
            const truncated = text.substring(0, 2000);
            const options: Record<string, unknown> = { content: truncated };
            if (replyToMessageId) {
                options.reply = { messageReference: replyToMessageId };
            }

            const sent = await (channel as TextChannel).send(options as any);
            this.addToGroupHistory(channelId, 'Alma', text.substring(0, 200), true, undefined, this.botId || undefined, sent.id);
            this.lastBotReplyTime.set(channelId, Date.now());
            this.saveState();
            return sent.id;
        } catch (err) {
            console.error('[DiscordBot] sendMessage error:', err);
            return null;
        }
    }

    async sendSticker(channelId: string, stickerId: string): Promise<string | null> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (!channel || !('send' in channel)) return null;
            const sent = await (channel as TextChannel).send({ stickers: [stickerId] } as any);
            this.addToGroupHistory(channelId, 'Alma', '[sticker]', true);
            return sent.id;
        } catch (err) {
            console.error('[DiscordBot] sendSticker error:', err);
            return null;
        }
    }

    async listStickers(guildId?: string): Promise<Array<{ id: string; name: string; guildId: string; guildName: string }>> {
        const results: Array<{ id: string; name: string; guildId: string; guildName: string }> = [];
        try {
            const guilds = guildId
                ? [await this.client.guilds.fetch(guildId)]
                : Array.from((await this.client.guilds.fetch()).values())
                      .map(g => this.client.guilds.cache.get(g.id))
                      .filter(Boolean);

            for (const guild of guilds) {
                if (!guild) continue;
                const fullGuild = guild.stickers ? guild : await guild.fetch();
                const stickers = await fullGuild.stickers.fetch();
                for (const [id, sticker] of stickers) {
                    results.push({ id, name: sticker.name, guildId: fullGuild.id, guildName: fullGuild.name });
                }
            }
        } catch (err) {
            console.error('[DiscordBot] listStickers error:', err);
        }
        return results;
    }

    async sendPhoto(channelId: string, filePath: string, caption?: string): Promise<string | null> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (!channel || !('send' in channel)) return null;

            const attachment = new AttachmentBuilder(filePath);
            const sent = await (channel as TextChannel).send({
                content: caption || undefined,
                files: [attachment],
            });
            this.addToGroupHistory(channelId, 'Alma', caption || '[photo]', true);
            return sent.id;
        } catch (err) {
            console.error('[DiscordBot] sendPhoto error:', err);
            return null;
        }
    }

    async sendFile(channelId: string, filePath: string, caption?: string): Promise<string | null> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (!channel || !('send' in channel)) return null;

            const attachment = new AttachmentBuilder(filePath);
            const sent = await (channel as TextChannel).send({
                content: caption || undefined,
                files: [attachment],
            });
            this.addToGroupHistory(channelId, 'Alma', caption || '[file]', true);
            return sent.id;
        } catch (err) {
            console.error('[DiscordBot] sendFile error:', err);
            return null;
        }
    }

    async sendTyping(channelId: string): Promise<void> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (channel && 'sendTyping' in channel) {
                await (channel as TextChannel).sendTyping();
            }
        } catch {
            /* ignore */
        }
    }

    startTypingLoop(channelId: string, intervalMs = 5000): () => void {
        let stopped = false;
        const send = () => {
            if (!stopped) this.sendTyping(channelId);
        };
        send();
        const timer = setInterval(send, intervalMs);
        return () => {
            stopped = true;
            clearInterval(timer);
        };
    }

    async setReaction(channelId: string, messageId: string, emoji: string): Promise<boolean> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (!channel || !('messages' in channel)) return false;
            const msg = await (channel as TextChannel).messages.fetch(messageId);
            await msg.react(emoji);
            return true;
        } catch (err) {
            console.error('[DiscordBot] setReaction error:', err);
            return false;
        }
    }

    async deleteMessage(channelId: string, messageId: string): Promise<boolean> {
        try {
            const channel = await this.client.channels.fetch(channelId);
            if (!channel || !('messages' in channel)) return false;
            const msg = await (channel as TextChannel).messages.fetch(messageId);
            await msg.delete();
            return true;
        } catch (err) {
            console.error('[DiscordBot] deleteMessage error:', err);
            return false;
        }
    }

    async sendDM(userId: string, text: string): Promise<string | null> {
        try {
            const user = await this.client.users.fetch(userId);
            const dm = await user.createDM();
            const sent = await dm.send(text.substring(0, 2000));
            return sent.id;
        } catch (err) {
            console.error('[DiscordBot] sendDM error:', err);
            return null;
        }
    }

    // ── State persistence ──

    private loadState(): void {
        try {
            if (!fs.existsSync(DiscordBot.STATE_FILE)) return;
            const raw = JSON.parse(fs.readFileSync(DiscordBot.STATE_FILE, 'utf-8'));
            const now = Date.now();

            if (raw.lastBotReplyTime) {
                for (const [k, v] of Object.entries(raw.lastBotReplyTime)) {
                    this.lastBotReplyTime.set(k, v as number);
                }
            }

            if (raw.groupHistory) {
                for (const [k, msgs] of Object.entries(raw.groupHistory)) {
                    const valid = (msgs as GroupMessage[]).filter(m => now - m.timestamp < DiscordBot.GROUP_HISTORY_TTL_MS);
                    if (valid.length > 0) {
                        this.groupHistory.set(k, valid);
                    }
                }
            }
            console.log(`[DiscordBot] Loaded state: ${this.lastBotReplyTime.size} reply times, ${this.groupHistory.size} histories`);
        } catch (err) {
            console.error('[DiscordBot] Failed to load state:', err);
        }
    }

    private saveState(): void {
        if (this.stateSaveTimer) clearTimeout(this.stateSaveTimer);
        this.stateSaveTimer = setTimeout(() => {
            try {
                const dir = path.dirname(DiscordBot.STATE_FILE);
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

                const state = {
                    lastBotReplyTime: Object.fromEntries(this.lastBotReplyTime),
                    groupHistory: Object.fromEntries(Array.from(this.groupHistory.entries()).map(([k, v]) => [k, v.slice(-30)])),
                    savedAt: new Date().toISOString(),
                };
                fs.writeFileSync(DiscordBot.STATE_FILE, JSON.stringify(state, null, 2));
            } catch (err) {
                console.error('[DiscordBot] Failed to save state:', err);
            }
        }, 2000);
    }

    // ── Lifecycle ──

    async start(): Promise<void> {
        if (this.running) return;
        this.running = true;
        console.log('[DiscordBot] Starting...');
        await this.client.login(this.token);
    }

    async stop(): Promise<void> {
        this.running = false;
        this.client.destroy();
        console.log('[DiscordBot] Stopped');
    }

    isRunning(): boolean {
        return this.running && this.client.isReady();
    }

    getBotId(): string | null {
        return this.botId;
    }

    getBotUsername(): string | null {
        return this.botUsername;
    }
}
