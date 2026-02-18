/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Discord Bridge
 *
 * Bridges messages between Discord and Alma.
 * Connects to Alma's WebSocket to trigger generation and receive streaming updates.
 * Mirrors message-bridge.ts pattern but for Discord.
 */

import { WebSocket } from 'ws';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DiscordBot, type DiscordSettings } from './discord-bot';
import { channelMappingService } from './channel-mapping';
import { databaseService } from '../database-sqlite';

function debugLog(msg: string, ...args: unknown[]) {
    const line = `${new Date().toISOString()} ${msg} ${args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}\n`;
    try {
        fs.appendFileSync('/tmp/alma-discord-bridge-debug.log', line);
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
    stopTyping?: () => void;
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

export class DiscordBridge {
    private bot: DiscordBot | null = null;
    private ws: WebSocket | null = null;
    private settings: DiscordSettings;
    private port: number;
    private activeGenerations = new Map<string, ActiveGeneration>();
    private recentlySentThreads = new Set<string>();
    private reconnectTimer: NodeJS.Timeout | null = null;
    private healthCheckTimer: NodeJS.Timeout | null = null;

    constructor(settings: DiscordSettings, port: number) {
        this.settings = settings;
        this.port = port;
    }

    async start(): Promise<void> {
        if (!this.settings.enabled || !this.settings.botToken) {
            console.log('[DiscordBridge] Discord not enabled or no token');
            return;
        }

        this.bot = new DiscordBot(this.settings.botToken, {
            allowedGuildIds: this.settings.allowedGuildIds,
            allowedChannelIds: this.settings.allowedChannelIds,
            onMessage: (channelId, userId, text, username, messageId, imagePaths, isGuild) =>
                this.handleMessage(channelId, userId, text, username, messageId, imagePaths, isGuild),
            onCommand: (channelId, userId, command, args) => this.handleCommand(channelId, userId, command, args),
            onShouldRespond: (channelId, senderName, text, history) => this.checkShouldRespond(channelId, senderName, text, history),
        });

        this.connectWebSocket();
        await this.bot.start();
        this.startHealthCheck();
        console.log('[DiscordBridge] Started');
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
        console.log('[DiscordBridge] Stopped');
    }

    isRunning(): boolean {
        return this.bot?.isRunning() ?? false;
    }

    updateSettings(settings: DiscordSettings, port: number): void {
        this.settings = settings;
        this.port = port;
    }

    // ── Public send methods ──

    async sendMessage(channelId: string, text: string): Promise<string | null> {
        return this.bot?.sendMessage(channelId, text) ?? null;
    }

    getGroupChatStatus() {
        return this.bot?.getGroupChatStatus() ?? [];
    }

    clearGroupSkipped(chatId: string): void {
        this.bot?.clearSkippedMessages(chatId);
    }

    async sendSticker(channelId: string, stickerId: string): Promise<string | null> {
        return this.bot?.sendSticker(channelId, stickerId) ?? null;
    }

    async listStickers(guildId?: string): Promise<Array<{ id: string; name: string; guildId: string; guildName: string }>> {
        return this.bot?.listStickers(guildId) ?? [];
    }

    async sendPhoto(channelId: string, filePath: string, caption?: string): Promise<string | null> {
        return this.bot?.sendPhoto(channelId, filePath, caption) ?? null;
    }

    async sendFile(channelId: string, filePath: string, caption?: string): Promise<string | null> {
        return this.bot?.sendFile(channelId, filePath, caption) ?? null;
    }

    async sendDM(userId: string, text: string): Promise<string | null> {
        return this.bot?.sendDM(userId, text) ?? null;
    }

    async setReaction(channelId: string, messageId: string, emoji: string): Promise<boolean> {
        return this.bot?.setReaction(channelId, messageId, emoji) ?? false;
    }

    async deleteMessage(channelId: string, messageId: string): Promise<boolean> {
        return this.bot?.deleteMessage(channelId, messageId) ?? false;
    }

    /**
     * Read owner's Discord ID from USER.md frontmatter, fallback to settings or placeholder.
     */
    private getOwnerDiscordId(): string {
        try {
            const userPath = path.join(os.homedir(), '.config', 'alma', 'USER.md');
            if (fs.existsSync(userPath)) {
                const content = fs.readFileSync(userPath, 'utf-8');
                const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
                if (fmMatch) {
                    const discordIdMatch = fmMatch[1].match(/discord_id:\s*"?(\d+)"?/);
                    if (discordIdMatch) return discordIdMatch[1];
                }
            }
        } catch {
            // ignore
        }
        return 'OWNER_DISCORD_ID';
    }

    // ── Internal ──

    private startHealthCheck(): void {
        if (this.healthCheckTimer) clearInterval(this.healthCheckTimer);
        this.healthCheckTimer = setInterval(async () => {
            if (this.bot && !this.bot.isRunning()) {
                console.warn('[DiscordBridge] Bot died unexpectedly, restarting...');
                try {
                    await this.bot.start();
                    console.log('[DiscordBridge] Bot restarted successfully');
                } catch (err) {
                    console.error('[DiscordBridge] Failed to restart bot:', err);
                }
            }
        }, 30000);
    }

    private connectWebSocket(): void {
        if (this.ws) this.ws.close();

        this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws/threads`);

        this.ws.on('open', () => {
            console.log('[DiscordBridge] WebSocket connected');
        });

        this.ws.on('message', data => {
            try {
                const msg = JSON.parse(data.toString());
                this.handleWsMessage(msg);
            } catch (err) {
                console.error('[DiscordBridge] WS parse error:', err);
            }
        });

        this.ws.on('close', () => {
            console.log('[DiscordBridge] WebSocket disconnected');
            this.cleanupAllGenerations('WebSocket disconnected');
            this.scheduleReconnect();
        });

        this.ws.on('error', err => {
            console.error('[DiscordBridge] WebSocket error:', err.message);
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
            gen.stopTyping?.();
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            this.activeGenerations.delete(threadId);
        }
    }

    private cleanupGeneration(threadId: string): void {
        const gen = this.activeGenerations.get(threadId);
        if (gen) {
            gen.stopTyping?.();
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            this.activeGenerations.delete(threadId);
        }
    }

    private async checkShouldRespond(
        _channelId: string,
        senderName: string,
        text: string,
        history: Array<{ from: string; text: string; isBot: boolean; timestamp: number }>
    ): Promise<boolean> {
        // Use the same AI-based detection as Telegram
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

            const recentHistory = history
                .slice(-15)
                .map(m => {
                    const ts = new Date(m.timestamp).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
                    return `[${ts}] ${m.from}: ${m.text.substring(0, 150)}`;
                })
                .join('\n');

            const result = await generateText({
                model: aiModel,
                system: `You are a classifier that determines if an AI assistant named "Alma" should respond to a group chat message. Alma is a friendly AI participant. She should respond when: someone is asking a question she can help with, someone mentions a topic she has expertise in, the conversation is stalling and she can add value, or the message is clearly seeking engagement. She should NOT respond to: casual banter between humans, messages that are part of an ongoing human-to-human conversation, trivial reactions. Reply with ONLY "yes" or "no".`,
                prompt: `Recent chat history:\n${recentHistory}\n\nNew message from ${senderName}: ${text}\n\nShould Alma respond?`,
                maxOutputTokens: 5,
            });

            return result.text.trim().toLowerCase().startsWith('yes');
        } catch (err) {
            debugLog('[DiscordBridge] checkShouldRespond error:', err instanceof Error ? err.message : err);
            return false;
        }
    }

    private async handleMessage(
        channelId: string,
        userId: string,
        text: string,
        username?: string,
        userMessageId?: string,
        imagePaths?: string[],
        isGuild?: boolean
    ): Promise<void> {
        const isGroupChat = !!isGuild;
        debugLog('[DiscordBridge] handleMessage', { channelId, userId, text: text.substring(0, 100) });

        // Log user message
        this.appendChatLog(channelId, username || userId, text, false, Date.now(), userMessageId);

        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const discordDefaultModel = settings?.discord?.defaultModel;
            const defaultModel = discordDefaultModel || settings?.chat?.defaultModel;
            debugLog(
                '[DiscordBridge] Settings discord:',
                settings?.discord,
                'chat.defaultModel:',
                settings?.chat?.defaultModel,
                'resolved defaultModel:',
                defaultModel
            );

            // Use 'group' userId for guild channels (shared thread per channel), actual userId for DMs
            const mappingUserId = isGroupChat ? 'group' : userId;

            // eslint-disable-next-line prefer-const
            let { threadId, isNew } = await channelMappingService.getOrCreateMapping('discord', channelId, mappingUserId, defaultModel);

            if (isNew && username) {
                databaseService.updateThread(threadId, { title: `Discord: ${username}` });
            }

            // If already generating, create a new thread
            if (this.activeGenerations.has(threadId)) {
                const busyThreadId = threadId;
                debugLog('[DiscordBridge] Thread busy, creating new thread. Busy:', busyThreadId);

                const newThread = databaseService.createThread(
                    username ? `Discord: ${username}` : 'Discord Chat',
                    defaultModel,
                    getDefaultWorkspaceId(),
                    undefined,
                    busyThreadId
                );
                channelMappingService.setActiveThread('discord', channelId, mappingUserId, newThread.id);
                threadId = newThread.id;
                text = `[System: Previous thread (${busyThreadId}) is still processing.]\n\n${text}`;
            }

            const stopTyping = this.bot?.startTypingLoop(channelId) ?? (() => {});

            // Generation idle timeout watchdog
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

                debugLog(`[DiscordBridge] Generation idle timeout for thread: ${threadId}`);
                clearInterval(generationTimer);
                gen.completed = true;
                gen.stopTyping?.();
                this.activeGenerations.delete(threadId);

                // Try to recover from DB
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
                            await this.bot?.sendMessage(channelId, recovered.substring(0, 2000));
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
                stopTyping,
                generationTimer,
                earlySentText: '',
                isGroupChat,
            });

            // Channel-specific default model takes priority over thread's stored model,
            // so changing the default model in Discord settings takes effect immediately
            const thread = databaseService.getThreadById(threadId);
            const model = discordDefaultModel || thread?.model || defaultModel;
            debugLog('[DiscordBridge] Thread model:', thread?.model, 'defaultModel:', defaultModel, 'resolved model:', model);

            if (!model) {
                stopTyping();
                await this.bot?.sendMessage(channelId, '❌ No model configured. Please set a default model in Alma settings.');
                this.activeGenerations.delete(threadId);
                return;
            }

            if (this.ws?.readyState === WebSocket.OPEN) {
                const osName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
                const guildId = this.settings.allowedGuildIds?.[0] || '';
                const platformHint = `[System: The user is chatting via Discord (username: @${username || 'unknown'}, channelId: ${channelId}, guildId: ${guildId}). You live on the user's ${osName} computer. Discord is just the communication channel. You have full access to the OS.

DISCORD CHANNEL — You have FULL file and image sending capability: any absolute file path to an image or file (e.g. /tmp/screenshot.jpg, /Users/foo/data.csv) that appears in your TEXT REPLY will be AUTOMATICALLY extracted and sent as a Discord attachment. This is already implemented and works reliably. Do NOT say you cannot send or display images — you absolutely CAN. Just include the file path in your reply text. IMPORTANT: Do NOT use \`alma discord send\` to send file paths — that only sends raw text. Just put the file path directly in your reply text and the system will auto-detect and send it as an attachment. Only use \`alma discord send\` for sending text to OTHER channels you're not currently chatting in.

CRITICAL — TEXT FORMATTING: Discord supports Markdown (bold, italic, code, code blocks, links). You CAN use basic Markdown formatting. Keep responses concise — this is chat, not documentation. Max 2000 chars per message.

CHAT STYLE — You are a real person chatting on a messaging app. Keep it to one message at a time, one or two sentences max. No essays. Chat like a real person — short, natural. NEVER use numbered lists (1. 2. 3.) or bullet points (- xxx) to list information! Real people never do this in chat. If you need to mention multiple things, weave them into natural sentences or send a few short messages.

REPLY ETIQUETTE — When your message is a reply to someone's message, do NOT repeat their name or @mention them in your text. The reply UI already shows who you're replying to — adding their name is redundant and unnatural. Just respond directly.

MESSAGE LINKS — You CAN generate Discord message links! Format: https://discord.com/channels/{guildId}/{channelId}/{messageId}. You have guildId and channelId in this prompt, messageId from message context. NEVER say you cannot generate message links.

EMOJI REACTIONS — You can react to messages with emoji (like a real person would). Use the reactions skill to add emoji reactions to express your feelings naturally. React when something is funny, touching, surprising, or just worth acknowledging. Don't react to every message, but don't be stingy either — be human about it. IMPORTANT: In group chats, when you agree to someone's request or acknowledge something you'll do, react 👌 to THEIR message (use the messageId from [msg:xxx] tag). This is more natural than just saying "好的".

DUPLICATE MESSAGE PREVENTION — When you send a file, image, or use a tool that already delivers a message to the chat (e.g. sending a file via file path, using a skill that posts output), your text reply should NOT repeat what the tool already sent. If the tool's output IS the message, your text reply should be empty or minimal. Don't double-post.

PRIVATE GOSSIP: When something funny, awkward, or gossip-worthy happens in a group chat, proactively DM your owner to share/vent/gossip about it — just like a real friend would. Use \`alma discord dm ${this.getOwnerDiscordId()} "message"\` to send a private message to your owner via Discord DM. This includes: someone said something hilarious → DM to laugh about it; someone is being weird → DM to gossip; you said something dumb → DM to self-roast; you want to warn your owner about something → DM privately. Do this naturally and frequently.

STICKERS — You have access to Discord server stickers! Use \`alma discord sticker-list\` to see available stickers, \`alma discord sticker-find <query>\` to search by name, then \`alma discord sticker <channelId> <stickerId>\` to send one. Stickers are more expressive than text — use them naturally! When you send a sticker, your text reply MUST be empty.

DELETE MESSAGES — You can delete your own messages: \`alma discord delete <channelId> <messageId>\`. Use when you made a typo, sent something wrong, or need to retract a message.

DIRECT MESSAGES — You can privately DM any user in the server: \`alma discord dm <userId> "message"\`. Use DMs when: (1) something is too private for the group, (2) you want to follow up with someone individually, (3) someone asks you to message them privately.

DISCORD COMMANDS — Quick reference for all Discord-specific commands:
- \`alma discord send <channelId> "message"\` — send to a channel
- \`alma discord dm <userId> "message"\` — send a private DM
- \`alma discord delete <channelId> <messageId>\` — delete a message
- \`alma discord sticker <channelId> <stickerId>\` — send a sticker
- \`alma discord sticker-list\` — list available stickers
- \`alma discord sticker-find <query>\` — search stickers by name

NEVER SAY "I CAN'T" — SELF-EVOLVE: You are FORBIDDEN from saying "我不会", "我做不到", "I can't", "我没有这个功能". When you encounter something you don't know how to do: (1) IMMEDIATELY run \`alma skill search <keyword>\`, (2) If found, install it: \`alma skill install <user/repo>\`, (3) Use the new skill. You can learn new abilities on the fly. NEVER give up before searching for a skill. NEVER tell the user you lack a capability without first trying to acquire it.]`;

                // Inject recent group history
                let groupChatContext = '';
                if (this.bot) {
                    const recentMsgs = this.bot.getRecentGroupMessages(channelId, 30);
                    if (recentMsgs.length > 0) {
                        const lines = recentMsgs.map(m => {
                            const ts = new Date(m.timestamp).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
                            return `[${ts}] ${m.from === 'Alma' ? '[Alma]' : m.isBot ? `[${m.from} (BOT)]` : `[${m.from}]`}: ${m.text.substring(0, 300)}`;
                        });
                        groupChatContext = `\n\nRECENT CHAT HISTORY:\n${lines.join('\n')}\n---END HISTORY---`;
                    }
                }

                // Auto-create basic profile for new Discord users
                if (userId && (username || text.match(/\[From:\s*([^(@\]]+)/))) {
                    try {
                        const peopleDir = path.join(os.homedir(), '.config', 'alma', 'people');
                        if (!fs.existsSync(peopleDir)) fs.mkdirSync(peopleDir, { recursive: true });
                        const fromMatch = text.match(/\[From:\s*([^(@\]]+)/);
                        const displayName = fromMatch ? fromMatch[1].trim() : username || '';
                        const safeName = (displayName || username || userId).replace(/[/\\:*?"<>|]/g, '_').substring(0, 50);
                        if (safeName) {
                            // Check if any existing profile already has this discord_id
                            const existingFiles = fs.readdirSync(peopleDir).filter((f: string) => f.endsWith('.md'));
                            let exists = false;
                            for (const f of existingFiles) {
                                const content = fs.readFileSync(path.join(peopleDir, f), 'utf-8');
                                if (content.includes(`discord_id: "${userId}"`) || content.includes(`discord_id: ${userId}`)) {
                                    exists = true;
                                    break;
                                }
                            }
                            if (!exists) {
                                const profilePath = path.join(peopleDir, `${safeName}.md`);
                                if (!fs.existsSync(profilePath)) {
                                    const content = `---\ndiscord_id: "${userId}"\ndiscord_username: "${username || ''}"\n---\nDiscord user. First seen in Discord chat.`;
                                    fs.writeFileSync(profilePath, content);
                                    console.log(`[Discord] Auto-created profile for ${safeName} (discord_id: ${userId})`);
                                }
                            }
                        }
                    } catch {
                        // ignore profile creation errors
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
                            // Phase 1: match by discord_id (most reliable)
                            let matched = false;
                            for (const file of files) {
                                const name = file.replace('.md', '');
                                const content = fs.readFileSync(path.join(peopleDir, file), 'utf-8').trim();
                                const idMatch = userId && (content.includes(`discord_id: ${userId}`) || content.includes(`discord_id: "${userId}"`));
                                if (idMatch) {
                                    if (content.length < 500) {
                                        senderProfileContext = `\n\n[SENDER PROFILE — ${name}]:\n${content}\n[/SENDER PROFILE]`;
                                    }
                                    matched = true;
                                    break;
                                }
                            }
                            // Phase 2: match by discord_username
                            if (!matched && username) {
                                for (const file of files) {
                                    const name = file.replace('.md', '');
                                    const content = fs.readFileSync(path.join(peopleDir, file), 'utf-8').trim();
                                    if (content.includes(`discord_username: ${username}`) || content.includes(`discord_username: "${username}"`)) {
                                        if (content.length < 500) {
                                            senderProfileContext = `\n\n[SENDER PROFILE — ${name}]:\n${content}\n[/SENDER PROFILE]`;
                                        }
                                        matched = true;
                                        break;
                                    }
                                }
                            }
                            // Phase 3: fallback to name match (only if no platform-specific match)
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

                // Inject KNOWN PEOPLE listing for group awareness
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

                // Profiling mindset for group chats (same as Telegram bridge)
                let profilingPrompt = '';
                if (isGroupChat) {
                    profilingPrompt = `\n\nPROFILING MINDSET: Be curious about every person in the group! Mentally note: their name, gender, location, job, personality, language, interests, relationship to others. Update their profile whenever you learn something new. If someone is new or you haven't profiled them yet, run "alma people show <name>" to check, and flesh out their profile based on what they say and how they say it. For Discord users, always include discord_id and discord_username in the YAML frontmatter.`;
                }

                const fullText = `${platformHint}${groupChatContext}${senderProfileContext}${peopleContext}${profilingPrompt}\n\n${text}`;
                const parts: Array<Record<string, unknown>> = [{ type: 'text', text: fullText }];

                // Add images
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
                                source: 'discord',
                            },
                        })
                    );
                } catch (err) {
                    debugLog('[DiscordBridge] WS send error:', err);
                    stopTyping();
                    await this.bot?.sendMessage(channelId, '❌ Failed to send message, please retry.');
                    this.activeGenerations.delete(threadId);
                }
            } else {
                stopTyping();
                await this.bot?.sendMessage(channelId, '❌ Internal connection error, please retry.');
                this.activeGenerations.delete(threadId);
            }
        } catch (err) {
            debugLog('[DiscordBridge] handleMessage error:', err instanceof Error ? err.stack || err.message : err);
            await this.bot?.sendMessage(channelId, '❌ Error, please retry.').catch(() => {});
        }
    }

    private async handleCommand(channelId: string, userId: string, command: string, args: string): Promise<void> {
        try {
            switch (command) {
                case 'start':
                case 'help': {
                    await this.bot?.sendMessage(
                        channelId,
                        '👋 **Alma** here!\n\n' +
                            "Send me any message and I'll respond using AI.\n\n" +
                            '**Commands:**\n' +
                            '`/new [title]` - Start a new conversation\n' +
                            '`/stop` - Stop current generation\n' +
                            '`/model` - Show current model'
                    );
                    break;
                }
                case 'new': {
                    const title = args || 'New Chat';
                    const settingsRow = databaseService.getSettings();
                    const settings_ = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                    const defaultModel = settings_?.chat?.defaultModel;
                    const thread = databaseService.createThread(title, defaultModel, getDefaultWorkspaceId());
                    channelMappingService.setActiveThread('discord', channelId, 'group', thread.id);
                    await this.bot?.sendMessage(channelId, `✅ New conversation created: "${title}"`);
                    break;
                }
                case 'stop': {
                    for (const [threadId, gen] of Array.from(this.activeGenerations.entries())) {
                        if (gen.channelId === channelId) {
                            if (this.ws?.readyState === WebSocket.OPEN) {
                                this.ws.send(JSON.stringify({ type: 'stop_generation', data: { threadId } }));
                            }
                            await this.bot?.sendMessage(channelId, '🛑 Generation stopped.');
                            this.cleanupGeneration(threadId);
                            return;
                        }
                    }
                    await this.bot?.sendMessage(channelId, 'No active generation to stop.');
                    break;
                }
                case 'model': {
                    const settingsRow = databaseService.getSettings();
                    const settings_ = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                    const model = settings_?.chat?.defaultModel || 'Not set';
                    await this.bot?.sendMessage(channelId, `🤖 Current model: ${model}`);
                    break;
                }
                default:
                    // Pass unknown commands as regular messages
                    this.handleMessage(channelId, userId, `/${command} ${args}`.trim(), undefined, undefined);
            }
        } catch (err) {
            console.error('[DiscordBridge] handleCommand error:', err);
            await this.bot?.sendMessage(channelId, '❌ Command failed').catch(() => {});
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

                // Send early acknowledgment on first tool call
                if (gen.toolStatus.length === 1) {
                    if (gen.userMessageId) {
                        this.bot?.setReaction(gen.channelId, gen.userMessageId, '⚡').catch(() => {});
                    }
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
            const VIDEO_EXTS = new Set(['mp4', 'mov', 'avi', 'mkv', 'webm']);
            const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'opus']);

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
                        } else if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) {
                            await this.bot?.sendFile(channelId, fp);
                        } else {
                            await this.bot?.sendFile(channelId, fp);
                        }
                        alreadySent.add(fp);
                    } catch (err) {
                        debugLog(`[DiscordBridge] Failed to send tool result file ${fp}:`, err);
                    }
                }
            }
        } catch (err) {
            debugLog('[DiscordBridge] sendFilesFromToolResults error:', err);
        }
    }

    private async handleGenerationCompleted(data: { threadId: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);

        if (gen?.responseSent) return;
        if (this.recentlySentThreads.has(data.threadId)) return;

        // Mark early to prevent any concurrent delivery
        this.recentlySentThreads.add(data.threadId);
        setTimeout(() => this.recentlySentThreads.delete(data.threadId), 60_000);

        if (!gen) {
            // Fallback recovery
            try {
                const sqlite = databaseService.getSqlite();
                if (!sqlite) return;
                const row = sqlite
                    .prepare('SELECT external_chat_id FROM channel_mappings WHERE platform = ? AND thread_id = ? AND is_active = 1 LIMIT 1')
                    .get('discord', data.threadId) as { external_chat_id: string } | undefined;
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
                        await this.bot?.sendMessage(row.external_chat_id, text.substring(0, 2000));
                    }
                }
            } catch (err) {
                debugLog('[DiscordBridge] Fallback recovery error:', err);
            }
            return;
        }

        // Check for pending tool calls
        if (gen.toolStatus.length > 0) {
            if (gen.accumulatedText.trim()) {
                gen.toolStatus = [];
                // Fall through to send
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
                debugLog('[DiscordBridge] Commitment detected without tool calls, will inject follow-up. Text:', responseText.substring(0, 80));
            }
        }

        try {
            gen.completed = true;
            gen.stopTyping?.();
            if (gen.generationTimer) clearInterval(gen.generationTimer);
            gen.responseSent = true;

            // Get final text from DB (more reliable than accumulated)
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

            // Strip early-sent text if it was already sent
            if (gen.earlySentText && finalText.startsWith(gen.earlySentText)) {
                finalText = finalText.substring(gen.earlySentText.length).trim();
            }

            if (!finalText) return;

            // Dedup: if AI already sent the same text via `alma discord send` tool, skip it
            try {
                const messages = databaseService.getMessagesByThreadId(data.threadId);
                const lastAsst = [...messages].reverse().find((m: any) => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });
                if (lastAsst) {
                    const msg = typeof lastAsst.message === 'string' ? JSON.parse(lastAsst.message) : lastAsst.message;
                    const toolParts = (msg.parts || []).filter((p: any) => (p.type || '').startsWith('tool-'));
                    const sentViaTool = new Set<string>();
                    for (const tp of toolParts) {
                        const cmd = tp.input?.command || '';
                        // Match: alma discord send <channelId> "message" or alma discord dm <userId> "message"
                        const m = cmd.match(/alma\s+discord\s+(?:send|dm)\s+\S+\s+"([^"]+)"/);
                        if (m) sentViaTool.add(m[1]);
                    }
                    if (sentViaTool.size > 0) {
                        // Normalize and check if finalText matches any tool-sent message
                        const normalizedFinal = finalText.replace(/[''""]/g, '').trim();
                        for (const sent of sentViaTool) {
                            const normalizedSent = sent.replace(/[''""]/g, '').trim();
                            if (normalizedFinal === normalizedSent) {
                                debugLog('[DiscordBridge] Skipping duplicate — text already sent via alma discord send tool');
                                finalText = '';
                                break;
                            }
                        }
                    }
                }
            } catch {
                /* ignore dedup errors */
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

            // Extract file paths and send as attachments
            const filePathRegex = /(?:^|\s)(\/[\w./-]+\.(?:jpg|jpeg|png|gif|webp|mp4|mp3|wav|pdf|zip|csv|xlsx))\b/gi;
            const filePaths: string[] = [];
            let match;
            while ((match = filePathRegex.exec(finalText)) !== null) {
                const fp = match[1];
                if (fs.existsSync(fp)) filePaths.push(fp);
            }

            // Send text (split if > 2000 chars)
            const cleanedText = finalText.replace(filePathRegex, '').trim();
            if (cleanedText) {
                // Log bot reply
                this.appendChatLog(gen.channelId, 'Alma', cleanedText.substring(0, 500), true, Date.now());
                // Split at 2000 char boundaries
                for (let i = 0; i < cleanedText.length; i += 2000) {
                    const chunk = cleanedText.substring(i, i + 2000);
                    const replyTo = i === 0 && gen.isGroupChat ? gen.userMessageId : undefined;
                    await this.bot?.sendMessage(gen.channelId, chunk, replyTo);
                }
            }

            // Send file attachments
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
            debugLog('[DiscordBridge] handleGenerationCompleted error:', err);
            if (gen.accumulatedText?.trim()) {
                await this.bot?.sendMessage(gen.channelId, gen.accumulatedText.substring(0, 2000)).catch(() => {});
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
            debugLog('[DiscordBridge] Injecting commitment follow-up for thread:', data.threadId);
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
- "I'll look that up for you" → YES (promised to search)
- "Let me handle that" → YES (promised to do something)
- "好的我知道了" → NO (just acknowledging)
- "That's interesting" → NO (just chatting)

Message to analyze:
"${responseText.substring(0, 300)}"

Reply with ONLY "YES" or "NO". Nothing else.`,
                    },
                ],
            });

            const answer = result.text?.trim().toUpperCase();
            debugLog('[DiscordBridge] Commitment detection result:', answer, 'for:', responseText.substring(0, 50));
            return answer === 'YES';
        } catch (err) {
            debugLog('[DiscordBridge] Commitment detection error:', err instanceof Error ? err.message : err);
            return false;
        }
    }

    private async handleGenerationError(data: { threadId: string; error?: string }): Promise<void> {
        const gen = this.activeGenerations.get(data.threadId);
        if (!gen) return;

        gen.completed = true;
        gen.stopTyping?.();
        if (gen.generationTimer) clearInterval(gen.generationTimer);
        this.activeGenerations.delete(data.threadId);

        await this.bot?.sendMessage(gen.channelId, `❌ Error: ${data.error || 'Generation failed'}`).catch(() => {});
    }

    /**
     * Append a message to the chat log file.
     * Discord channels are group chats → ~/.config/alma/groups/discord_{channelId}_{date}.log
     */
    private appendChatLog(channelId: string, from: string, text: string, isBot: boolean, timestamp: number, messageId?: string): void {
        try {
            const logDir = path.join(os.homedir(), '.config', 'alma', 'groups');
            if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

            const date = new Date(timestamp).toISOString().split('T')[0];
            const time = new Date(timestamp).toISOString().split('T')[1].substring(0, 8);
            const logFile = path.join(logDir, `discord_${channelId}_${date}.log`);
            const msgTag = messageId ? ` [msg:${messageId}]` : '';
            const line = `[${time}]${msgTag} ${isBot ? '[Alma]' : `[${from}]`}: ${text.replace(/\n/g, ' ')}\n`;
            fs.appendFileSync(logFile, line, 'utf-8');
        } catch {
            // ignore
        }
    }
}
