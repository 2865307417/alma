import fs from 'node:fs';
import path from 'node:path';

/**
 * The phone's Live Activity for herdr's agents: how many are working, how
 * many wait on the user, and the one that matters most. The phone starts
 * it (only an app on screen may) and hands over its push token; from then
 * on the Mac keeps it current through the relay, since a phone in a pocket
 * runs no code of its own. Ending it gives the token up: the next activity
 * brings a new one.
 */
export interface HerdrActivityState {
    working: number;
    blocked: number;
    /** The agent shown: the first one waiting on the user, else the first at work. */
    workspace: string;
    agent: string;
    title: string;
    status: string;
    /** The agents listed, those waiting on the user first, then those at work. */
    agents: HerdrActivityAgent[];
}

export interface HerdrActivityAgent {
    title: string;
    workspace: string;
    agent: string;
    status: string;
}

/** As many as the lock screen has room for; the payload stays far under Apple's 4 KB. */
const LISTED = 3;
const TITLE_MAX = 80;

export interface HerdrActivityToken {
    token: string;
    environment: 'production' | 'development';
}

export interface HerdrActivityPush extends HerdrActivityToken {
    payload: Record<string, unknown>;
    /** 10 for what the user should see now, 5 for the rest (Apple budgets 10s). */
    priority: 5 | 10;
}

interface Snap {
    workspaces?: { workspace_id: string; label?: string | null }[];
    tabs?: { tab_id: string; label?: string | null; number?: number }[];
    panes?: {
        pane_id: string;
        tab_id: string;
        workspace_id: string;
        agent?: string | null;
        agent_status?: string | null;
        turn_title?: string | null;
        scheduled_resume?: { send_at?: number } | null;
    }[];
}

/**
 * The same rule the phone draws its first state with (AgentsActivity.swift).
 * `turns` names each pane's latest turn (turn-title.ts), as does the pane's
 * own `turn_title`: the title is what the agent is on now, else the tab.
 */
export function activityState(snapshot: unknown, turns?: ReadonlyMap<string, string>): HerdrActivityState {
    const snap = (snapshot ?? {}) as Snap;
    const agents = (snap.panes ?? []).filter(p => p.agent);
    const blocked = agents.filter(p => p.agent_status === 'blocked' && !(p.scheduled_resume && (p.scheduled_resume.send_at ?? 0) > 0));
    const working = agents.filter(p => p.agent_status === 'working');
    const row = (p: NonNullable<Snap['panes']>[number]): HerdrActivityAgent => {
        const tab = snap.tabs?.find(t => t.tab_id === p.tab_id);
        const agent = p.agent ?? '';
        return {
            title: (turns?.get(p.pane_id) || p.turn_title || (tab ? tab.label || `Tab ${tab.number ?? ''}`.trim() : '')).slice(0, TITLE_MAX),
            workspace: snap.workspaces?.find(w => w.workspace_id === p.workspace_id)?.label || '',
            agent: agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : '',
            status: p.agent_status ?? 'idle',
        };
    };
    const listed = [...blocked, ...working].slice(0, LISTED).map(row);
    const top = listed[0];
    return {
        working: working.length,
        blocked: blocked.length,
        workspace: top?.workspace ?? '',
        agent: top?.agent ?? '',
        title: top?.title ?? '',
        status: top?.status ?? 'idle',
        agents: listed,
    };
}

const UPDATE_GAP_MS = 3_000;
/** How long an ended activity stays on the lock screen. */
const LINGER_S = 15 * 60;

export class HerdrLiveActivity {
    private token: HerdrActivityToken | null = null;
    private last: string | null = null;
    private lastBlocked = 0;
    private sentAt = 0;
    private pending: ReturnType<typeof setTimeout> | null = null;
    private latest: unknown = null;
    /** Each pane's latest turn, named. */
    private readonly turns = new Map<string, string>();

    constructor(
        private readonly file: string,
        private readonly send: (push: HerdrActivityPush) => void,
        private readonly now: () => number = Date.now
    ) {
        try {
            const t = JSON.parse(fs.readFileSync(file, 'utf8')) as HerdrActivityToken;
            if (typeof t.token === 'string') this.token = t;
        } catch {
            /* none yet */
        }
    }

    get active(): boolean {
        return this.token !== null;
    }

    register(token: HerdrActivityToken, snapshot: unknown): void {
        this.token = token;
        this.last = null;
        this.lastBlocked = activityState(snapshot).blocked;
        this.save();
        this.update(snapshot);
    }

    /** A pane's latest turn got its name; the activity shows it if the pane is listed. */
    setTurnTitle(paneId: string, title: string): void {
        if (this.turns.get(paneId) === title) return;
        this.turns.set(paneId, title);
        if (this.latest !== null) this.update(this.latest);
    }

    unregister(token?: string): void {
        if (token && this.token?.token !== token) return;
        this.token = null;
        this.last = null;
        if (this.pending) clearTimeout(this.pending);
        this.pending = null;
        this.save();
    }

    /**
     * A new snapshot. Pushes only when what the activity shows changed, and
     * a burst of changes goes out as one; an agent starting to wait on the
     * user goes at once.
     */
    update(snapshot: unknown): void {
        if (!this.token) return;
        this.latest = snapshot;
        const panes = (snapshot as Snap | null)?.panes;
        if (panes) for (const id of this.turns.keys()) if (!panes.some(p => p.pane_id === id)) this.turns.delete(id);
        const state = activityState(snapshot, this.turns);
        const json = JSON.stringify(state);
        if (json === this.last) return;
        const urgent = state.blocked > this.lastBlocked;
        const wait = this.sentAt + UPDATE_GAP_MS - this.now();
        if (!urgent && wait > 0) {
            this.pending ??= setTimeout(() => {
                this.pending = null;
                this.update(this.latest);
            }, wait);
            return;
        }
        this.push(state, json, urgent);
    }

    private push(state: HerdrActivityState, json: string, urgent: boolean): void {
        const token = this.token;
        if (!token) return;
        const timestamp = Math.floor(this.now() / 1000);
        const end = state.working === 0 && state.blocked === 0;
        const aps: Record<string, unknown> = { timestamp, event: end ? 'end' : 'update', 'content-state': state };
        if (end) aps['dismissal-date'] = timestamp + LINGER_S;
        // No alert: the agent's own notification already buzzes.
        this.send({ ...token, payload: { aps }, priority: urgent || end ? 10 : 5 });
        this.last = json;
        this.lastBlocked = state.blocked;
        this.sentAt = this.now();
        if (end) this.unregister();
    }

    private save(): void {
        try {
            if (!this.token) {
                fs.rmSync(this.file, { force: true });
                return;
            }
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            // A push token: for this user's eyes only, also in a file an older version wrote.
            if (fs.existsSync(this.file)) fs.chmodSync(this.file, 0o600);
            fs.writeFileSync(this.file, JSON.stringify(this.token), { mode: 0o600 });
        } catch {
            /* the token only lasts this run */
        }
    }
}
