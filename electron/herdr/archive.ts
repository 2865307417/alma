/**
 * Archived chats: herdr tabs the user closed with Archive, kept on record so
 * they can open them again.
 *
 * Archiving closes the tab (the agent quits), and what it takes to open the
 * same session again — the agent, its session, its flags, where it ran —
 * goes on this list. Reopening starts the agent on that session in a new
 * tab of the same workspace.
 *
 * Only the user archives a chat. Alma used to archive idle chats by itself
 * (a workspace over 6 tabs lost the ones idle 3 hours); that closed chats
 * people were still using, and sleeping (sleep.ts) frees the computer
 * without closing anything, so it is gone (postmortem/356). The chats it
 * archived are opened again asleep (index.ts restoreAutoArchived).
 */
import fs from 'fs';
import path from 'path';
import { isResumable } from './restart';

export interface ArchivedChat {
    id: string;
    archived_at: number;
    /**
     * 'manual': the user archived it; 'room': alma-server did, to free a
     * sleeping chat's terminal (ptyroom.go), and it stays archived; 'auto':
     * the old idle sweep did, waiting to be opened again asleep; 'past': a session on disk for the
     * workspace's folder that no tab holds (past-sessions.ts), never stored.
     */
    reason: 'auto' | 'manual' | 'room' | 'past';
    workspace_id: string;
    workspace: string;
    /** The workspace's folder, to open it again if it is gone. */
    folder: string | null;
    /** The tab's own label, when it had one. */
    tab: string;
    /** What the chat was about: its latest turn, else the terminal title. */
    title: string;
    agent: string;
    /** The agent's session id (pi: its session file). */
    session: string;
    cwd: string | null;
    /** The flags the agent was started with (restart.ts keptFlags). */
    args: string[];
    /** When the chat was last used, before it was archived. */
    last_active_at: number | null;
}

/** When idle chats go to sleep (sleep.ts); kept in the archive's file. */
export interface ArchiveSettings {
    /** Quit the agents of idle chats and keep their tabs; the first input wakes them (sleep.ts). */
    sleep_enabled: boolean;
    /** How long a chat sits unused before its agent goes to sleep. */
    sleep_minutes: number;
    /** Chats Alma opened for a task quit their agent sooner, once the task is over (sleep.ts sleepLimit). */
    reap_enabled: boolean;
    /** How long such a chat sits unused before its agent quits. */
    reap_minutes: number;
}

export const DEFAULT_ARCHIVE_SETTINGS: ArchiveSettings = { sleep_enabled: true, sleep_minutes: 30, reap_enabled: true, reap_minutes: 10 };

interface ArchiveFile {
    settings?: Partial<ArchiveSettings>;
    chats?: unknown[];
    /** Past sessions removed from the list (`agent\nsession`). */
    hidden?: unknown[];
}

export class HerdrArchive {
    private chats: ArchivedChat[];
    private prefs: ArchiveSettings;
    private hiddenKeys: string[];

    constructor(private readonly file: string) {
        const f = HerdrArchive.read(file);
        this.prefs = HerdrArchive.cleanSettings(f.settings);
        this.chats = (f.chats ?? []).map(HerdrArchive.cleanChat).filter((c): c is ArchivedChat => !!c);
        this.hiddenKeys = (Array.isArray(f.hidden) ? f.hidden : []).filter((k): k is string => typeof k === 'string');
    }

    /** The sessions on the list, and the past ones removed from it: what the past sessions leave out. */
    knownSessions(): Set<string> {
        return new Set([...this.chats.map(c => `${c.agent}\n${c.session}`), ...this.hiddenKeys]);
    }

    /** Takes a past session off the list for good (its session stays on disk). */
    hide(agent: string, session: string): void {
        const key = `${agent}\n${session}`;
        if (this.hiddenKeys.includes(key)) return;
        this.hiddenKeys = [key, ...this.hiddenKeys].slice(0, 2_000);
        this.save();
    }

    list(): ArchivedChat[] {
        return this.chats.map(c => ({ ...c, args: [...c.args] }));
    }

    count(): number {
        return this.chats.length;
    }

    get(id: string): ArchivedChat | undefined {
        return this.chats.find(c => c.id === id);
    }

    settings(): ArchiveSettings {
        return { ...this.prefs };
    }

    setSettings(change: Partial<ArchiveSettings>): ArchiveSettings {
        this.prefs = HerdrArchive.cleanSettings({ ...this.prefs, ...change });
        this.save();
        return this.settings();
    }

    /** Puts a chat first; one already archived for the same session is replaced. */
    add(chat: Omit<ArchivedChat, 'id'> & { id?: string }): ArchivedChat {
        const entry: ArchivedChat = { ...chat, id: chat.id || `${chat.archived_at.toString(36)}-${Math.random().toString(36).slice(2, 8)}` };
        this.chats = [entry, ...this.chats.filter(c => !(c.agent === entry.agent && c.session === entry.session))];
        this.save();
        return entry;
    }

    remove(id: string): boolean {
        const before = this.chats.length;
        this.chats = this.chats.filter(c => c.id !== id);
        if (this.chats.length === before) return false;
        this.save();
        return true;
    }

    /** A session that is open again (reopened by hand, resumed in a terminal) leaves the list. */
    forgetSessions(open: { agent: string; session: string }[]): boolean {
        if (!open.length || !this.chats.length) return false;
        const keys = new Set(open.map(o => `${o.agent}\n${o.session}`));
        const left = this.chats.filter(c => !keys.has(`${c.agent}\n${c.session}`));
        if (left.length === this.chats.length) return false;
        this.chats = left;
        this.save();
        return true;
    }

    private save(): void {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify({ settings: this.prefs, chats: this.chats, hidden: this.hiddenKeys }));
        } catch {
            /* the list only lasts this run */
        }
    }

    static cleanSettings(v: Partial<ArchiveSettings> | undefined): ArchiveSettings {
        const d = DEFAULT_ARCHIVE_SETTINGS;
        const num = (x: unknown, min: number, max: number, def: number) =>
            typeof x === 'number' && Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : def;
        return {
            sleep_enabled: typeof v?.sleep_enabled === 'boolean' ? v.sleep_enabled : d.sleep_enabled,
            sleep_minutes: Math.round(num(v?.sleep_minutes, 5, 24 * 60, d.sleep_minutes)),
            reap_enabled: typeof v?.reap_enabled === 'boolean' ? v.reap_enabled : d.reap_enabled,
            reap_minutes: Math.round(num(v?.reap_minutes, 1, 24 * 60, d.reap_minutes)),
        };
    }

    private static cleanChat(v: unknown): ArchivedChat | null {
        if (!v || typeof v !== 'object') return null;
        const o = v as Record<string, unknown>;
        const str = (x: unknown) => (typeof x === 'string' ? x : '');
        if (!str(o.id) || !str(o.agent) || !str(o.session)) return null;
        return {
            id: str(o.id),
            archived_at: typeof o.archived_at === 'number' ? o.archived_at : 0,
            reason: o.reason === 'manual' || o.reason === 'room' ? o.reason : 'auto',
            workspace_id: str(o.workspace_id),
            workspace: str(o.workspace),
            folder: typeof o.folder === 'string' ? o.folder : null,
            tab: str(o.tab),
            title: str(o.title),
            agent: str(o.agent),
            session: str(o.session),
            cwd: typeof o.cwd === 'string' ? o.cwd : null,
            args: Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string') : [],
            last_active_at: typeof o.last_active_at === 'number' ? o.last_active_at : null,
        };
    }

    private static read(file: string): ArchiveFile {
        try {
            const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
            return v && typeof v === 'object' && !Array.isArray(v) ? (v as ArchiveFile) : {};
        } catch {
            return {};
        }
    }
}

export interface ArchivePane {
    pane_id: string;
    workspace_id: string;
    tab_id: string;
    agent?: string | null;
    agent_status?: string | null;
    agent_session?: { agent?: string; kind?: string; value?: string } | null;
    focused?: boolean;
}

/** The agent a pane's session opens with (omp's session goes out as pi's). */
export function resumableAgentOf(p: ArchivePane): string | null {
    const agent = p.agent === 'omp' ? 'omp' : (p.agent_session?.agent ?? p.agent ?? null);
    return isResumable(agent) ? agent : null;
}
