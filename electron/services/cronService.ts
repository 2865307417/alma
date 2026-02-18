/**
 * Cron Job Service
 *
 * Manages scheduled jobs stored in JSON files (~/.config/alma/cron/).
 * Supports three schedule types: at (one-shot), every (interval), cron (cron expression).
 * Two execution modes: main session (inject into existing thread) and isolated (temp thread).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Cron } from 'croner';
import { databaseService } from '../database-sqlite';
import { WebSocket } from 'ws';
import { randomUUID } from 'crypto';

export type ScheduleType = 'at' | 'every' | 'cron';
export type ExecutionMode = 'main' | 'isolated';

export interface CronJobPayload {
    /** System event text injected as user message */
    systemEvent?: string;
    /** Agent turn prompt (for isolated mode) */
    agentTurn?: string;
    /** Model override */
    model?: string;
    /** Thread ID for main session mode */
    threadId?: string;
    /** Deliver result to Telegram chat ID */
    deliverTo?: string;
}

export interface CronJobRecord {
    id: string;
    name: string;
    scheduleType: ScheduleType;
    schedule: string; // cron expression, ISO date, or interval like "30m"
    executionMode: ExecutionMode;
    payload: CronJobPayload;
    enabled: boolean;
    createdAt: string;
    updatedAt: string;
    lastRunAt: string | null;
    lastRunResult: string | null;
    runCount: number;
}

export interface CronJobRunRecord {
    id: string;
    jobId: string;
    startedAt: string;
    completedAt: string | null;
    result: string | null;
    error: string | null;
}

const CRON_DIR = path.join(os.homedir(), '.config', 'alma', 'cron');
const JOBS_FILE = path.join(CRON_DIR, 'jobs.json');
const RUNS_FILE = path.join(CRON_DIR, 'runs.json');

/**
 * Parse interval string like "30m", "2h", "1d" to milliseconds.
 */
function parseInterval(interval: string): number {
    const match = interval.match(/^(\d+)(s|m|h|d)$/);
    if (!match) throw new Error(`Invalid interval: ${interval}`);
    const value = parseInt(match[1]);
    const unit = match[2];
    switch (unit) {
        case 's':
            return value * 1000;
        case 'm':
            return value * 60 * 1000;
        case 'h':
            return value * 60 * 60 * 1000;
        case 'd':
            return value * 24 * 60 * 60 * 1000;
        default:
            throw new Error(`Unknown unit: ${unit}`);
    }
}

export class CronService {
    private activeJobs = new Map<string, Cron | ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
    private port: number;
    private ws: WebSocket | null = null;
    private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private sendToTelegram: ((chatId: string, text: string) => Promise<void>) | null = null;
    // Track active isolated generations: jobId -> threadId
    private activeIsolatedGenerations = new Map<string, { threadId: string; jobId: string }>();

    // In-memory stores backed by JSON files
    private jobs: CronJobRecord[] = [];
    private runs: CronJobRunRecord[] = [];
    constructor(port: number) {
        this.port = port;
    }

    private getDefaultWorkspaceId(): string | undefined {
        try {
            const settingsResult = databaseService.getSettings();
            if (settingsResult?.settingsData) {
                const settings = JSON.parse(settingsResult.settingsData);
                const id = settings?.general?.defaultWorkspaceId;
                if (id && databaseService.getWorkspaceById(id)) return id;
            }
            return databaseService.getOrCreateDefaultWorkspace().id;
        } catch {
            return undefined;
        }
    }

    // ── JSON File Storage ──

    private ensureDir(): void {
        fs.mkdirSync(CRON_DIR, { recursive: true });
    }

    private saveJobsSync(): void {
        this.ensureDir();
        fs.writeFileSync(JOBS_FILE, JSON.stringify(this.jobs, null, 2), 'utf-8');
    }

    private saveRunsSync(): void {
        this.ensureDir();
        // Limit to 100 runs per job
        const runsByJob = new Map<string, CronJobRunRecord[]>();
        for (const run of this.runs) {
            const arr = runsByJob.get(run.jobId) || [];
            arr.push(run);
            runsByJob.set(run.jobId, arr);
        }
        const trimmed: CronJobRunRecord[] = [];
        for (const [, arr] of runsByJob) {
            // Sort newest first, keep 100
            arr.sort((a, b) => (b.startedAt > a.startedAt ? 1 : -1));
            trimmed.push(...arr.slice(0, 100));
        }
        this.runs = trimmed;
        fs.writeFileSync(RUNS_FILE, JSON.stringify(this.runs, null, 2), 'utf-8');
    }

    /**
     * Load jobs and runs from JSON files. Migrates from SQLite on first run.
     */
    private loadFromFile(): void {
        this.ensureDir();

        if (fs.existsSync(JOBS_FILE)) {
            try {
                this.jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf-8'));
            } catch {
                console.error('[CronService] Failed to parse jobs.json, starting fresh');
                this.jobs = [];
            }
        } else {
            // One-time migration from SQLite
            this.jobs = this.migrateFromSqlite();
            this.saveJobsSync();
        }

        if (fs.existsSync(RUNS_FILE)) {
            try {
                this.runs = JSON.parse(fs.readFileSync(RUNS_FILE, 'utf-8'));
            } catch {
                console.error('[CronService] Failed to parse runs.json, starting fresh');
                this.runs = [];
            }
        } else {
            // Migrate runs from SQLite
            this.runs = this.migrateRunsFromSqlite();
            this.saveRunsSync();
        }

        console.log(`[CronService] Loaded ${this.jobs.length} jobs, ${this.runs.length} runs from JSON`);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private migrateFromSqlite(): CronJobRecord[] {
        try {
            const sqlite = databaseService.getSqlite();
            if (!sqlite) return [];

            // Check if table exists
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const tableCheck = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cron_jobs'").get() as any;
            if (!tableCheck) return [];

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const rows = sqlite.prepare('SELECT * FROM cron_jobs ORDER BY created_at DESC').all() as any[];
            const migrated = rows.map(row => ({
                id: row.id,
                name: row.name,
                scheduleType: row.schedule_type as ScheduleType,
                schedule: row.schedule,
                executionMode: row.execution_mode as ExecutionMode,
                payload: JSON.parse(row.payload || '{}'),
                enabled: !!row.enabled,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                lastRunAt: row.last_run_at,
                lastRunResult: row.last_run_result,
                runCount: row.run_count || 0,
            }));
            if (migrated.length > 0) {
                console.log(`[CronService] Migrated ${migrated.length} jobs from SQLite`);
            }
            return migrated;
        } catch (err) {
            console.error('[CronService] SQLite migration failed:', err);
            return [];
        }
    }

    private migrateRunsFromSqlite(): CronJobRunRecord[] {
        try {
            const sqlite = databaseService.getSqlite();
            if (!sqlite) return [];

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const tableCheck = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cron_job_runs'").get() as any;
            if (!tableCheck) return [];

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const rows = sqlite.prepare('SELECT * FROM cron_job_runs ORDER BY started_at DESC').all() as any[];
            const migrated = rows.map(row => ({
                id: row.id,
                jobId: row.job_id,
                startedAt: row.started_at,
                completedAt: row.completed_at,
                result: row.result,
                error: row.error,
            }));
            if (migrated.length > 0) {
                console.log(`[CronService] Migrated ${migrated.length} runs from SQLite`);
            }
            return migrated;
        } catch {
            return [];
        }
    }

    /**
     * Set callback for sending messages to Telegram.
     */
    setSendToTelegram(fn: (chatId: string, text: string) => Promise<void>): void {
        this.sendToTelegram = fn;
    }

    /**
     * Start the cron service - load all enabled jobs and schedule them.
     */
    start(): void {
        this.loadFromFile();
        this.connectWebSocket();
        this.loadAndScheduleAll();
        console.log('[CronService] Started');
    }

    /**
     * Stop the cron service.
     */
    stop(): void {
        for (const [, job] of this.activeJobs) {
            if (job instanceof Cron) {
                job.stop();
            } else {
                clearTimeout(job as ReturnType<typeof setTimeout>);
                clearInterval(job as ReturnType<typeof setInterval>);
            }
        }
        this.activeJobs.clear();

        if (this.wsReconnectTimer) {
            clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = null;
        }
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }

        console.log('[CronService] Stopped');
    }

    /**
     * Connect WebSocket for triggering agent turns.
     */
    private connectWebSocket(): void {
        if (this.ws) this.ws.close();

        this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws/threads`);

        this.ws.on('open', () => {
            console.log('[CronService] WebSocket connected');
        });

        this.ws.on('message', data => {
            try {
                const msg = JSON.parse(data.toString());
                this.handleWsMessage(msg);
            } catch {
                // ignore
            }
        });

        this.ws.on('close', () => {
            if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = setTimeout(() => this.connectWebSocket(), 5000);
        });

        this.ws.on('error', () => {});
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private handleWsMessage(msg: { type: string; data: any }): void {
        if (msg.type === 'generation_completed') {
            // Check if this is an isolated cron job generation
            for (const [, info] of this.activeIsolatedGenerations) {
                if (info.threadId === msg.data?.threadId) {
                    // Check if thread is still generating (multi-step with tool calls)
                    const thread = databaseService.getThreadById(info.threadId);
                    if (thread?.isGenerating) {
                        console.log(`[CronService] Thread ${info.threadId} still generating, waiting for final completion`);
                        return; // Don't process yet, wait for final generation_completed
                    }
                    this.handleIsolatedJobResponse(info.jobId, info.threadId);
                    this.activeIsolatedGenerations.delete(info.jobId);
                    break;
                }
            }
        }
    }

    /**
     * Handle completion of an isolated cron job generation.
     */
    private async handleIsolatedJobResponse(jobId: string, threadId: string): Promise<void> {
        try {
            const job = this.getJob(jobId);
            if (!job) return;

            // Wait for generation to fully complete (multi-step with tool calls)
            // Poll isGenerating flag until it's false, with a max wait of 60s
            const maxWaitMs = 120_000; // 2 min max wait for tool-using generations
            const pollIntervalMs = 2000;
            const startTime = Date.now();
            while (Date.now() - startTime < maxWaitMs) {
                await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
                const thread = databaseService.getThreadById(threadId);
                if (!thread?.isGenerating) break;
                console.log(`[CronService] Waiting for generation to complete on ${threadId}...`);
            }
            // Extra buffer for DB flush
            await new Promise(resolve => setTimeout(resolve, 1000));

            // Read directly from SQLite
            const sqlite = databaseService.getSqlite();
            let responseText = '';
            if (sqlite) {
                const rows = sqlite.prepare('SELECT message FROM chat_messages WHERE thread_id = ? ORDER BY created_at DESC').all(threadId) as Array<{
                    message: string;
                }>;
                console.log(`[CronService] Raw DB messages for ${threadId}: ${rows.length} rows`);
                if (rows.length > 0) {
                    console.log(`[CronService] First row sample: ${JSON.stringify(rows[0]).substring(0, 200)}`);
                }
                for (const row of rows) {
                    try {
                        const msg = JSON.parse(row.message);
                        console.log(
                            `[CronService] Row role=${msg.role}, parts=${JSON.stringify((msg.parts || []).map((p: { type: string; text?: string }) => ({ type: p.type, text: p.text?.substring(0, 30) })))}`
                        );
                        if (msg.role === 'assistant') {
                            const textParts = (msg.parts || [])
                                .filter((p: { type: string }) => p.type === 'text')
                                .map((p: { type: string; text?: string }) => p.text || '');
                            const joined = textParts.join('\n').trim();
                            console.log(`[CronService] textParts=${JSON.stringify(textParts)}, joined="${joined}"`);
                            if (joined) {
                                responseText = joined;
                                break;
                            }
                        }
                    } catch (e) {
                        console.error(`[CronService] Parse error:`, e);
                    }
                }
            }

            // Update job run
            this.recordRun(jobId, responseText || '(no output)', null);

            // Deliver to Telegram if configured
            console.log(
                `[CronService] Delivery check: deliverTo=${job.payload.deliverTo}, hasSendFn=${!!this.sendToTelegram}, responseText=${responseText?.substring(0, 50)}`
            );
            if (job.payload.deliverTo && this.sendToTelegram && responseText) {
                // Skip delivery if the response indicates "nothing to report"
                // Skip delivery if response is exactly "(no output)" or looks like a "nothing to report" message.
                // We use both exact match AND pattern detection to catch creative AI wordings.
                const trimmed = responseText.trim();
                const isExactNoOutput = trimmed === '(no output)' || trimmed === '';
                const skipPatterns = [
                    /no.?output/i,
                    /\(no output\)/i,
                    /不提醒/,
                    /不发/,
                    /没有(新|更新)/,
                    /没(看到|发现).{0,20}(更新|新.*版)/,
                    /未(发现|检测)/,
                    /本次不/,
                    /无需/,
                    /skip/i,
                    /nothing.to.(send|report|deliver)/i,
                    /no.?(new|newer).?version/i,
                    /no.?update/i,
                    /目前.*没有/,
                    /当前.*没有/,
                    /暂(时|无)/,
                ];
                const shouldSkip = isExactNoOutput || skipPatterns.some(p => p.test(trimmed));
                if (shouldSkip) {
                    console.log(`[CronService] Skipping delivery — response indicates nothing to report: ${responseText.substring(0, 80)}`);
                } else {
                    const text = responseText;
                    const truncated = text.length > 4000 ? text.substring(0, 4000) + '\n\n... (truncated)' : text;
                    await this.sendToTelegram(job.payload.deliverTo, truncated);
                    console.log(`[CronService] Delivered to Telegram: ${job.payload.deliverTo}`);
                }
            }

            // Delete temp thread for isolated jobs
            try {
                databaseService.deleteThread(threadId);
            } catch {
                // ignore
            }
        } catch (err) {
            console.error(`[CronService] Failed to handle isolated job response for ${jobId}:`, err);
        }
    }

    /**
     * Load all enabled jobs and schedule them.
     */
    private loadAndScheduleAll(): void {
        const jobs = this.listJobs();
        for (const job of jobs) {
            if (job.enabled) {
                this.scheduleJob(job);
            }
        }
        console.log(`[CronService] Loaded ${jobs.filter(j => j.enabled).length}/${jobs.length} jobs`);
    }

    /**
     * Schedule a single job.
     */
    private scheduleJob(job: CronJobRecord): void {
        // Clear existing schedule
        this.unscheduleJob(job.id);

        try {
            switch (job.scheduleType) {
                case 'at': {
                    let delay: number;
                    // Support relative time strings like "20m", "2h", "1d"
                    if (/^\d+(s|m|h|d)$/.test(job.schedule)) {
                        delay = parseInterval(job.schedule);
                    } else {
                        const targetTime = new Date(job.schedule).getTime();
                        if (isNaN(targetTime)) {
                            console.error(`[CronService] Invalid schedule for at job "${job.name}": ${job.schedule}`);
                            return;
                        }
                        delay = targetTime - Date.now();
                    }
                    if (delay <= 0) {
                        console.log(`[CronService] One-shot job "${job.name}" is in the past, executing now`);
                        this.executeJob(job);
                        return;
                    }
                    const timer = setTimeout(() => {
                        this.executeJob(job);
                        // Auto-delete one-shot jobs
                        this.removeJob(job.id);
                    }, delay);
                    this.activeJobs.set(job.id, timer);
                    console.log(`[CronService] Scheduled one-shot "${job.name}" at ${job.schedule}`);
                    break;
                }
                case 'every': {
                    const intervalMs = parseInterval(job.schedule);
                    const timer = setInterval(() => this.executeJob(job), intervalMs);
                    this.activeJobs.set(job.id, timer);
                    console.log(`[CronService] Scheduled interval "${job.name}" every ${job.schedule}`);
                    break;
                }
                case 'cron': {
                    const cronJob = new Cron(job.schedule, () => this.executeJob(job));
                    this.activeJobs.set(job.id, cronJob);
                    console.log(`[CronService] Scheduled cron "${job.name}" with pattern ${job.schedule}`);
                    break;
                }
            }
        } catch (err) {
            console.error(`[CronService] Failed to schedule job "${job.name}":`, err);
        }
    }

    /**
     * Unschedule a job.
     */
    private unscheduleJob(id: string): void {
        const existing = this.activeJobs.get(id);
        if (existing) {
            if (existing instanceof Cron) {
                existing.stop();
            } else {
                clearTimeout(existing as ReturnType<typeof setTimeout>);
                clearInterval(existing as ReturnType<typeof setInterval>);
            }
            this.activeJobs.delete(id);
        }
    }

    /**
     * Execute a job.
     */
    private async executeJob(job: CronJobRecord): Promise<void> {
        console.log(`[CronService] Executing job "${job.name}" (${job.executionMode})`);

        try {
            if (job.executionMode === 'main') {
                await this.executeMainSession(job);
            } else {
                await this.executeIsolated(job);
            }
        } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            console.error(`[CronService] Job "${job.name}" failed:`, errorMsg);
            this.recordRun(job.id, null, errorMsg);
        }
    }

    /**
     * Execute in main session mode - inject into existing thread.
     */
    private async executeMainSession(job: CronJobRecord): Promise<void> {
        let threadId = job.payload.threadId;
        // Fallback: use heartbeat thread if no threadId specified
        if (!threadId) {
            try {
                const settingsRow = databaseService.getSettings();
                const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                threadId = settings?.heartbeat?.threadId;
            } catch {
                /* ignore */
            }
        }
        if (!threadId) {
            throw new Error('No threadId specified for main session execution and no heartbeat thread found');
        }

        const thread = databaseService.getThreadById(threadId);
        if (!thread) {
            throw new Error(`Thread ${threadId} not found`);
        }

        const messageText = job.payload.systemEvent || job.payload.agentTurn || `[CronJob: ${job.name}]`;

        // Only inject a system event into the thread — do NOT trigger LLM generation.
        // The message will be seen by the model on the next user message or heartbeat.
        const sqlite = databaseService.getSqlite();
        if (!sqlite) throw new Error('Database not initialized');

        const now = new Date().toISOString();
        const msgData = JSON.stringify({
            role: 'user',
            parts: [{ type: 'text', text: `[System Event - CronJob "${job.name}"]: ${messageText}` }],
        });
        sqlite
            .prepare('INSERT INTO chat_messages (id, thread_id, message, created_at, timestamp) VALUES (?, ?, ?, ?, ?)')
            .run(randomUUID(), threadId, msgData, now, now);

        console.log(`[CronService] Injected system event into thread ${threadId} (no LLM call)`);
        this.recordRun(job.id, 'injected (main session, no LLM)', null);
    }

    /**
     * Execute in isolated mode - create temp thread, run, deliver result.
     */
    private async executeIsolated(job: CronJobRecord): Promise<void> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error('WebSocket not connected');
        }

        const settingsRow = databaseService.getSettings();
        const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
        const model = job.payload.model || settings?.chat?.defaultModel;

        if (!model) {
            throw new Error('No model configured');
        }

        // Create temporary thread with default workspace
        const thread = databaseService.createThread(`⏰ Cron: ${job.name}`, model, this.getDefaultWorkspaceId());
        const threadId = thread.id;

        // Track for response handling
        this.activeIsolatedGenerations.set(job.id, { threadId, jobId: job.id });

        const rawMessage = job.payload.agentTurn || job.payload.systemEvent || `[CronJob: ${job.name}]`;
        const messageText = job.payload.deliverTo
            ? `${rawMessage}\n\n[System: This is a cron job. Your ENTIRE response will be sent directly to Telegram chat ${job.payload.deliverTo}. Output ONLY the final content — no meta-commentary, no "行", no "我去做了", no explanation of what you're doing. If you need to run commands, do so silently and output only the result. If there is NOTHING to report (e.g., no new version found, no updates), output EXACTLY "(no output)" and nothing else — do NOT explain why there is nothing to report.]`
            : rawMessage;

        this.ws.send(
            JSON.stringify({
                type: 'generate_response',
                data: {
                    threadId,
                    model,
                    userMessage: {
                        role: 'user',
                        parts: [{ type: 'text', text: messageText }],
                    },
                    source: 'cron',
                },
            })
        );

        console.log(`[CronService] Isolated job "${job.name}" triggered in thread ${threadId}`);
    }

    /**
     * Record a job run.
     */
    private recordRun(jobId: string, result: string | null, error: string | null): void {
        const now = new Date().toISOString();

        try {
            this.runs.push({
                id: randomUUID(),
                jobId,
                startedAt: now,
                completedAt: now,
                result,
                error,
            });

            // Update job stats
            const job = this.jobs.find(j => j.id === jobId);
            if (job) {
                job.lastRunAt = now;
                job.lastRunResult = error || result || 'ok';
                job.runCount += 1;
                job.updatedAt = now;
            }

            this.saveJobsSync();
            this.saveRunsSync();
        } catch (err) {
            console.error('[CronService] Failed to record run:', err);
        }
    }

    // ── CRUD Operations ──

    /**
     * List all cron jobs.
     */
    listJobs(): CronJobRecord[] {
        return [...this.jobs];
    }

    /**
     * Get a single job by ID.
     */
    getJob(id: string): CronJobRecord | null {
        return this.jobs.find(j => j.id === id) || null;
    }

    /**
     * Add a new cron job.
     */
    addJob(opts: {
        name: string;
        scheduleType: ScheduleType;
        schedule: string;
        executionMode?: ExecutionMode;
        payload?: CronJobPayload;
        enabled?: boolean;
    }): CronJobRecord {
        const id = randomUUID();
        const now = new Date().toISOString();

        const job: CronJobRecord = {
            id,
            name: opts.name,
            scheduleType: opts.scheduleType,
            schedule: opts.schedule,
            executionMode: opts.executionMode || 'isolated',
            payload: opts.payload || {},
            enabled: opts.enabled !== false,
            createdAt: now,
            updatedAt: now,
            lastRunAt: null,
            lastRunResult: null,
            runCount: 0,
        };

        this.jobs.push(job);
        this.saveJobsSync();

        // Schedule if enabled
        if (job.enabled) {
            this.scheduleJob(job);
        }

        return job;
    }

    /**
     * Remove a cron job.
     */
    removeJob(id: string): boolean {
        this.unscheduleJob(id);

        // Cancel any in-progress isolated generation for this job
        const activeGen = this.activeIsolatedGenerations.get(id);
        if (activeGen) {
            // Send stop_generation to abort the running generation
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(
                    JSON.stringify({
                        type: 'stop_generation',
                        data: { threadId: activeGen.threadId },
                    })
                );
                console.log(`[CronService] Stopped active generation for deleted job "${id}" (thread: ${activeGen.threadId})`);
            }
            this.activeIsolatedGenerations.delete(id);
        }

        const idx = this.jobs.findIndex(j => j.id === id);
        if (idx === -1) return false;

        this.jobs.splice(idx, 1);
        // Also remove run history for this job
        this.runs = this.runs.filter(r => r.jobId !== id);

        this.saveJobsSync();
        this.saveRunsSync();
        return true;
    }

    /**
     * Enable/disable a job.
     */
    updateJob(id: string, patch: Partial<CronJobRecord>): CronJobRecord | null {
        const job = this.jobs.find(j => j.id === id);
        if (!job) return null;

        // Update allowed fields
        if (patch.name !== undefined) job.name = patch.name;
        if (patch.schedule !== undefined) job.schedule = patch.schedule;
        if (patch.scheduleType !== undefined) job.scheduleType = patch.scheduleType;
        if (patch.executionMode !== undefined) job.executionMode = patch.executionMode;
        if (patch.enabled !== undefined) job.enabled = patch.enabled;
        if (patch.payload !== undefined) {
            // Deep merge payload
            job.payload = { ...job.payload, ...patch.payload };
        }
        job.updatedAt = new Date().toISOString();
        this.saveJobsSync();

        // Reschedule
        this.unscheduleJob(id);
        if (job.enabled) {
            this.scheduleJob(job);
        }

        return job;
    }

    toggleJob(id: string, enabled: boolean): CronJobRecord | null {
        const job = this.jobs.find(j => j.id === id);
        if (!job) return null;

        job.enabled = enabled;
        job.updatedAt = new Date().toISOString();
        this.saveJobsSync();

        if (enabled) {
            this.scheduleJob(job);
        } else {
            this.unscheduleJob(id);
        }

        return job;
    }

    /**
     * Run a job immediately (regardless of schedule).
     */
    async runJobNow(id: string): Promise<void> {
        const job = this.getJob(id);
        if (!job) throw new Error(`Job ${id} not found`);
        await this.executeJob(job);
    }

    /**
     * Get run history for a job.
     */
    getJobRuns(jobId: string, limit = 20): CronJobRunRecord[] {
        return this.runs
            .filter(r => r.jobId === jobId)
            .sort((a, b) => (b.startedAt > a.startedAt ? 1 : -1))
            .slice(0, limit);
    }
}
