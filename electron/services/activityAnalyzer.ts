/**
 * Activity Analyzer
 *
 * Periodically analyzes closed activity sessions through an LLM to decide:
 *   - Is this session worth remembering (worthMemory / worthKnowledge)?
 *   - What's a useful short title + description?
 *
 * Gated by thresholds so trivial / empty sessions don't waste tokens.
 */

import { generateText, type LanguageModel } from 'ai';
import { getEffectiveToolModel } from '../tool-model';
import { parseModelString } from '../model-utils';
import { getAIModelByProviderId } from '../ai-model';
import { localEmbeddingService } from '../local-embedding-service';
import { memoryService, type EmbeddingProvider } from '../memory-service';
import type { ActivityStore, ActivitySessionRow, ExtractedEntities, EntityRef, EntityPerson } from './activityStore';

export interface AnalyzerConfig {
    checkIntervalMs: number;
    minDurationMs: number;
    minEventCount: number;
    minSnapshotCount: number;
    minAppCount: number;
    maxOcrChars: number;
    maxEventsInPrompt: number;
    /** Merge adjacent sessions whose gap is under this many ms */
    mergeGapMs: number;
    /** Failed attempts after which a session stays failed (until re-analyzed by hand). */
    maxRetries: number;
    /** Wait before the first retry; it doubles each time, up to `retryMaxDelayMs`. */
    retryBaseDelayMs: number;
    retryMaxDelayMs: number;
    /** Failed sessions one pass retries at most. */
    retriesPerPass: number;
}

export const DEFAULT_ANALYZER_CONFIG: AnalyzerConfig = {
    checkIntervalMs: 10 * 60 * 1000,
    minDurationMs: 30_000,
    minEventCount: 20,
    minSnapshotCount: 3,
    minAppCount: 1,
    // Bigger budget: entity extraction needs to see more text. The analyzer runs
    // once per session in the background so a larger prompt is fine.
    maxOcrChars: 18000,
    maxEventsInPrompt: 80,
    mergeGapMs: 5 * 60 * 1000,
    maxRetries: 5,
    retryBaseDelayMs: 30 * 60 * 1000,
    retryMaxDelayMs: 24 * 60 * 60 * 1000,
    retriesPerPass: 3,
};

/** Wait before retry number `attempts` (1-based): base · 2^(attempts−1), capped. */
export function retryDelayMs(attempts: number, config: Pick<AnalyzerConfig, 'retryBaseDelayMs' | 'retryMaxDelayMs'> = DEFAULT_ANALYZER_CONFIG): number {
    const n = Math.max(1, Math.min(attempts, 30));
    return Math.min(config.retryMaxDelayMs, config.retryBaseDelayMs * 2 ** (n - 1));
}

export type AnalyzeOutcome = 'skipped' | 'analyzed' | 'failed';

export type MemoryCandidateType = 'project' | 'feedback' | 'reference' | 'user';

export interface MemoryCandidate {
    type: MemoryCandidateType;
    content: string;
    why?: string;
}

interface AnalysisResult {
    worth: boolean;
    title: string;
    description: string;
    worthKnowledge?: boolean;
    isMeeting?: boolean;
    project?: string | null;
    topics?: string[];
    highlights?: string[];
    entities?: ExtractedEntities;
    memoryCandidates?: MemoryCandidate[];
}

export class ActivityAnalyzer {
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(
        private readonly store: ActivityStore,
        private readonly config: AnalyzerConfig = DEFAULT_ANALYZER_CONFIG,
        /** Optional: returns true while the user is actively interacting, so the
         *  periodic pass is skipped to keep the UI smooth. */
        private readonly isUserActive?: () => boolean,
        /** go-bridge(activity, B87b): runs processSession in the Go server;
         *  null means Go deferred and the session is analyzed here. */
        private readonly delegate?: (sessionId: string) => Promise<'skipped' | 'analyzed' | 'failed' | null>
    ) {}

    start(): void {
        if (this.timer) return;
        // G24: the Go server runs the analyzer's loop (it hands this process
        // the sessions only a model here can analyze: attemptById).
        if (process.env.ALMA_GO_ACTIVITY_RECORDER === '1') return;
        // First pass after 2 minutes
        setTimeout(() => {
            if (this.isUserActive?.()) return;
            this.runOnce().catch(err => console.error('[ActivityAnalyzer] first pass error:', err));
        }, 120_000);
        this.timer = setInterval(() => {
            // Defer while the user is actively interacting — the next tick will pick it up.
            if (this.isUserActive?.()) return;
            this.runOnce().catch(err => console.error('[ActivityAnalyzer] periodic error:', err));
        }, this.config.checkIntervalMs);
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Trigger immediate evaluation of one specific session — the per-session
     * re-analyze. Asked for by hand, so it starts the retry budget over.
     */
    async analyzeSession(sessionId: string): Promise<AnalyzeOutcome | null> {
        const session = this.store.getSession(sessionId);
        if (!session) return null;
        this.store.clearAnalysisRetry(session.id);
        return await this.attempt(session);
    }

    /**
     * Re-analyze every failed session: they go back to pending with a fresh
     * retry budget, and a pass starts now (in the background) unless one is
     * already running. Returns how many were queued.
     */
    retryFailed(): number {
        const n = this.store.resetFailedSessions();
        if (n > 0) this.runOnce().catch(err => console.error('[ActivityAnalyzer] retry-failed pass error:', err));
        return n;
    }

    async runOnce(): Promise<{ processed: number; skipped: number; analyzed: number; failed: number; merged: number; retried: number }> {
        if (this.running) return { processed: 0, skipped: 0, analyzed: 0, failed: 0, merged: 0, retried: 0 };
        this.running = true;
        let processed = 0,
            skipped = 0,
            analyzed = 0,
            failed = 0,
            retried = 0;
        let merged = 0;
        const count = (result: AnalyzeOutcome) => {
            if (result === 'skipped') skipped++;
            else if (result === 'analyzed') analyzed++;
            else failed++;
        };
        try {
            merged = this.mergePendingAdjacent();
            const pending = this.store.listSessions({ analysisStatus: 'pending', limit: 10 });
            // A failure ends the pass: a model that timed out or errored on
            // one session would do the same on the next, and a pass that
            // kept going sent one doomed request after another in the
            // background (X: @AnderLu29 — a 499 every ~30s). The rest wait
            // for the next pass; the failed one for its backoff.
            let stop = false;
            for (const session of pending) {
                if (!session.endedAt) continue; // still open
                processed++;
                const outcome = await this.attempt(session);
                count(outcome);
                if (outcome === 'failed') {
                    stop = true;
                    break;
                }
                await this.pause();
            }
            // Failed sessions whose backoff has run out get another try, a
            // few per pass; after maxRetries they stay failed until the user
            // re-analyzes them (alma-releases#620).
            const due = stop ? [] : this.store.listRetryableFailedSessions(Date.now(), this.config.maxRetries, this.config.retriesPerPass);
            for (const session of due) {
                if (this.isUserActive?.()) break;
                processed++;
                retried++;
                const outcome = await this.attempt(session);
                count(outcome);
                if (outcome === 'failed') break;
                await this.pause();
            }
            if (processed || merged) {
                console.log(
                    `[ActivityAnalyzer] processed=${processed} analyzed=${analyzed} skipped=${skipped} failed=${failed} retried=${retried} merged=${merged}`
                );
            }
        } finally {
            this.running = false;
        }
        return { processed, skipped, analyzed, failed, merged, retried };
    }

    /** Between sessions, so a pass never hammers the model. */
    protected pause(): Promise<void> {
        return new Promise(r => setTimeout(r, 3000));
    }

    /** G24: attempt() for the Go server's loop; null when there is no such session. */
    async attemptById(id: string): Promise<AnalyzeOutcome | null> {
        const session = this.store.getSession(id);
        return session ? this.attempt(session) : null;
    }

    /**
     * processSession plus the retry bookkeeping: a failure counts an attempt
     * and schedules the next (also when Go analyzed it, or when it threw
     * before writing anything, which would otherwise leave it pending and
     * retried every pass without bound); a success clears it.
     */
    private async attempt(session: ActivitySessionRow): Promise<AnalyzeOutcome> {
        let result: AnalyzeOutcome;
        try {
            result = await this.processSession(session);
        } catch (err) {
            console.error('[ActivityAnalyzer] session failed:', session.id, err);
            const now = this.store.getSession(session.id);
            if (now && (now.analysisStatus === 'pending' || now.analysisStatus === 'failed')) {
                this.store.setSessionAnalysis(session.id, { status: 'failed', error: err instanceof Error ? err.message : String(err) });
            }
            result = 'failed';
        }
        try {
            if (result === 'failed') this.store.recordAnalysisFailure(session.id, n => retryDelayMs(n, this.config));
            else this.store.clearAnalysisRetry(session.id);
        } catch (err) {
            console.warn('[ActivityAnalyzer] retry bookkeeping failed:', session.id, err);
        }
        return result;
    }

    private async pushToMemory(session: ActivitySessionRow, candidates: MemoryCandidate[], llmModel: LanguageModel): Promise<void> {
        await pushActivityMemory(session, candidates, llmModel);
    }

    /**
     * Merge adjacent pending sessions: if session N ends < mergeGapMs before
     * session N+1 starts AND they share at least one app, fold N+1 into N.
     * Returns the number of merges performed.
     */
    private mergePendingAdjacent(): number {
        const pending = this.store
            .listSessions({ analysisStatus: 'pending', limit: 200 })
            .filter(s => s.endedAt)
            .sort((a, b) => a.startedAt - b.startedAt);
        let merges = 0;
        for (let i = 0; i < pending.length - 1; i++) {
            const a = pending[i];
            const b = pending[i + 1];
            const gap = b.startedAt - (a.endedAt ?? a.startedAt);
            if (gap < 0 || gap > this.config.mergeGapMs) continue;
            const shareApp = a.appNames.some(app => b.appNames.includes(app));
            if (!shareApp && a.appNames.length > 0 && b.appNames.length > 0) continue;
            if (this.store.mergeSessionInto(b.id, a.id)) {
                merges++;
                pending.splice(i + 1, 1);
                i--;
            }
        }
        return merges;
    }

    private async processSession(session: ActivitySessionRow): Promise<AnalyzeOutcome> {
        if (this.delegate) {
            const outcome = await this.delegate(session.id);
            if (outcome) return outcome;
        }
        if (
            (session.durationMs ?? 0) < this.config.minDurationMs &&
            session.eventCount < this.config.minEventCount &&
            session.snapshotCount < this.config.minSnapshotCount
        ) {
            this.store.setSessionAnalysis(session.id, {
                status: 'skipped',
                title: null,
                description: 'Below threshold — not analyzed.',
            });
            return 'skipped';
        }

        const toolModel = await getEffectiveToolModel();
        if (!toolModel.model) {
            this.store.setSessionAnalysis(session.id, {
                status: 'skipped',
                title: null,
                description: 'No tool model configured.',
            });
            return 'skipped';
        }
        const parsed = parseModelString(toolModel.model);
        if (!parsed) {
            this.store.setSessionAnalysis(session.id, { status: 'skipped' });
            return 'skipped';
        }
        const ai = await getAIModelByProviderId(parsed.providerId, parsed.modelId);
        if (!ai) {
            this.store.setSessionAnalysis(session.id, { status: 'skipped' });
            return 'skipped';
        }

        const ocrFrames = this.store.listOcrForSession(session.id, 400);
        const uniqueTexts = dedupeOcrTexts(ocrFrames.map(f => f.text));
        const ocrBody = truncateTo(uniqueTexts.join('\n---\n'), this.config.maxOcrChars);

        const events = this.store.listEvents(session.id, this.config.maxEventsInPrompt);
        const eventSummary = summarizeEvents(events);
        // By kind, not out of the LIMITed list above: a busy session's first
        // events are all app switches and input, which left these empty (#475).
        const browserVisits = summarizeBrowserVisits(this.store.listEventsByKind(session.id, ['browser_visit'], 400));
        const windowTitles = summarizeWindowTitles(this.store.listEventsByKind(session.id, ['window_title'], 400));

        const appList = session.appNames.length ? session.appNames.join(', ') : '(unknown)';
        const durationSec = Math.round((session.durationMs ?? 0) / 1000);

        const systemPrompt = `You analyze one session of a user's on-screen activity and extract rich, citable structure for a later work-journal generator.

Respond ONLY with a single JSON object — no prose, no markdown fence, no commentary.

Schema:
{
  "worth": boolean,
  "title": string,                     // <=80 chars, concrete, names things ("Review PR #282 screen-capture service")
  "description": string,               // 2-4 sentences; WHAT got done and WHY; avoid filler like "browsed", "looked at"
  "project": string | null,            // canonical project/codebase/workspace this belongs to (e.g. "alma", "tokenspeed"). null if unclear/mixed.
  "topics": string[],                  // 1-5 short tags for clustering ("grpc", "activity-recorder", "onboarding-flow")
  "highlights": string[],              // 1-3 ultra-short bullets of accomplishments/decisions ("Shipped PR #282 activity recorder", "Decided to self-host grpc proto"). Empty if nothing concrete.
  "entities": {
    "prs":         [{"label": string, "ref"?: string, "repo"?: string, "url"?: string}],  // e.g. {"label":"PR #282","ref":"282","repo":"yetone/alma","url":"https://..."}
    "issues":      [{"label": string, "ref"?: string, "repo"?: string, "url"?: string}],
    "commits":     [{"label": string, "ref"?: string, "repo"?: string, "url"?: string}],
    "people":      [{"handle": string, "name"?: string}], // people other than the user themselves. Include @mentions from Slack/GitHub/Twitter.
    "identifiers": string[],           // file names, function names, type names, proto names, config keys, CLI subcommands worth quoting verbatim
    "repos":       string[],           // "org/repo" slugs
    "versions":    string[],           // "v0.0.760", "1.24.1"
    "events":      string[],           // meeting/event names ("refactor standup")
    "decisions":   string[],           // short phrases describing decisions reached
    "urls":        string[]            // full URLs visible in this session (browser or OCR)
  },
  "memoryCandidates": [                // ZERO OR MORE durable facts worth long-term recall. Default is []. See rules below.
    {
      "type": "project" | "feedback" | "reference" | "user",
      "content": string,               // ONE clean, self-contained fact (<= 200 chars). See "content style" rules. This is stored verbatim and shown to the user — make it elegant.
      "why": string                    // <= 160 chars. INTERNAL gate only — never stored in the fact. Justify why this survives 6+ months. If you cannot, set content to "" and drop it.
    }
  ],
  "worthKnowledge": boolean,           // reusable knowledge (docs, APIs, code techniques)
  "isMeeting": boolean                 // true if this session was a sync meeting (Zoom/Meet/Teams/Feishu call)
}

Rules:
- "worth" must be false for idle scrolling, random browsing, system idle, transient app switches, or empty OCR.
- Be specific. Prefer "Merged PR #282 (activity-recorder service) into main" over "Worked on Alma".
- Every entity you list MUST appear verbatim in the OCR/events/visits. Never invent a PR number, person, version, or URL.
- Identifiers: only things a technical reader would recognize as named code/config (e.g. "spec_verify_ct", "tokenspeed-grpc-proto"). Skip common English words.
- If you can't attribute a project, set "project" to null. Do not guess.
- Return arrays even when empty — never omit keys in "entities".

memoryCandidates rules (CRITICAL — the bar is HIGH; the great majority of sessions must produce []):
- Default is the empty array. Emitting [] is the correct, expected outcome for normal work sessions. Only emit a candidate when a fact would still earn its place in a hand-curated memory list 6+ months from now, WITHOUT replaying the timeline.
- Each candidate is ONE durable fact / preference / decision / reference — never a recap of what happened this session.
- The "why" field is your INTERNAL precision gate. Write it first, honestly. If the strongest "why" you can muster is "it happened" or "might be useful", that is a fail → drop the candidate (do not emit it). The "why" is NOT stored anywhere; it only forces you to justify durability.
- Types:
  - "project"   = a standing fact/decision/constraint about ongoing work. (e.g. "Alma defaults to disabling MCPHub because auto-loaded MCP servers confused users.")
  - "feedback"  = the user's stated, reusable preference about how they work or want to be helped. (e.g. "User prefers Linode over Hetzner for EU regions due to past billing reliability.")
  - "reference" = a pointer to an external system/dashboard/doc the user returns to repeatedly. (e.g. "Zeabur billing dashboard (zeabur.com/billing) is where saved cards and invoice history live.")
  - "user"      = stable info about the user's role/expertise/responsibilities.

CONTENT STYLE (this is stored verbatim and shown to the user — it must read as a clean, elegant knowledge-base entry):
- Write it as a STANDALONE third-person fact about the world/project/user. Not a diary entry, not a task, not a sentence about "this session".
- NO narration verbs about the user's clicks: never start with or contain "User browsed / checked / looked at / opened / reviewed / triaged / investigated / spent time on".
- NO timeline or session framing: no timestamps, durations, "today", "this session", "while working", "was seen".
- NO first person ("I", "we"). Present tense. Name concrete things (projects, services, URLs, decisions) so the fact is self-explanatory with zero context.
- Self-contained: a reader who never saw the session must fully understand it. Resolve pronouns and vague referents.
- Examples:
  - ❌ "User opened Zeabur to investigate a $6 payment failure."   ✅ "Zeabur billing dashboard (zeabur.com/billing) holds saved cards and invoice history."
  - ❌ "Spent 20 minutes reviewing PR #282."                        ✅ (usually emit [] — a single review pass is not durable)
  - ❌ "User decided to use grpc."                                  ✅ "Alma self-hosts the tokenspeed grpc proto rather than pulling it from the upstream registry."
  - ❌ "Was looking at the activity-recorder code."                 ✅ (emit [] — code details are derivable from the repo)

DO NOT emit candidates for any of the following — emit [] instead:
- Timeline facts: "User browsed/checked/looked-at/triaged X". The activity log already captures this.
- One-time operational tasks: a failed payment retry, a single PR review pass, an email triage round.
- Code patterns, file paths, function names, architecture details — derivable from the code.
- Commit/PR summaries, who-changed-what — git history is authoritative.
- Debugging steps or fix recipes — the fix lives in the diff/commit message.
- Anything that would feel embarrassing, obvious, or noisy to find in a curated memory list 6 months later.

When in doubt, emit []. One clean durable fact is worth more than ten plausible ones; a noisy memory store is far worse than a sparse one.`;

        const userPrompt = `Session ${session.id}
Started: ${new Date(session.startedAt).toISOString()}
Duration: ${durationSec}s
Apps: ${appList}
Events: ${session.eventCount}  Snapshots: ${session.snapshotCount}

Event sample:
${eventSummary}

${windowTitles ? `Window titles (frontmost app state):\n${windowTitles}\n\n` : ''}${browserVisits ? `Browser visits (URL + tab title):\n${browserVisits}\n\n` : ''}OCR text (deduped across frames):
${ocrBody || '(no OCR text)'}`;

        try {
            const result = await generateText({
                model: ai,
                instructions: systemPrompt,
                prompt: userPrompt,
                maxRetries: 1,
            });

            const analysis = parseAnalysis(result.text);
            if (!analysis) {
                this.store.setSessionAnalysis(session.id, {
                    status: 'failed',
                    error: 'LLM did not return parseable JSON',
                    model: toolModel.model,
                });
                return 'failed';
            }

            if (!analysis.worth) {
                this.store.setSessionAnalysis(session.id, {
                    status: 'not_worth',
                    title: analysis.title || null,
                    description: analysis.description || null,
                    model: toolModel.model,
                    worthMemory: false,
                    worthKnowledge: false,
                    isMeeting: !!analysis.isMeeting,
                    entities: analysis.entities ?? {},
                    topics: analysis.topics ?? [],
                    project: analysis.project ?? null,
                    highlights: analysis.highlights ?? [],
                });
                return 'analyzed';
            }

            const candidates = analysis.memoryCandidates ?? [];

            this.store.setSessionAnalysis(session.id, {
                status: 'analyzed',
                title: analysis.title,
                description: analysis.description,
                model: toolModel.model,
                worthMemory: candidates.length > 0,
                worthKnowledge: !!analysis.worthKnowledge,
                isMeeting: !!analysis.isMeeting,
                entities: analysis.entities ?? {},
                topics: analysis.topics ?? [],
                project: analysis.project ?? null,
                highlights: analysis.highlights ?? [],
            });

            if (candidates.length) {
                this.pushToMemory(session, candidates, ai).catch(err => console.error('[ActivityAnalyzer] memory push failed:', err));
            }

            return 'analyzed';
        } catch (err) {
            this.store.setSessionAnalysis(session.id, {
                status: 'failed',
                error: err instanceof Error ? err.message : String(err),
                model: toolModel.model,
            });
            return 'failed';
        }
    }
}

/** pushToMemory: an analysed session's memory candidates into memoryService.
 *  The Go analyzer (B87b) reaches it through /__alma_go/activity/memory-push. */
export async function pushActivityMemory(
    session: Pick<ActivitySessionRow, 'id' | 'project'>,
    candidates: MemoryCandidate[],
    llmModel: LanguageModel
): Promise<void> {
    if (!memoryService.isReady()) return;
    if (!candidates.length) return;

    const importanceByType: Record<MemoryCandidateType, number> = {
        feedback: 0.8,
        user: 0.8,
        project: 0.7,
        reference: 0.7,
    };

    // Tag with the canonical project so recall can scope by codebase/workspace.
    const projectTag = session.project?.trim();
    // Use the configured memory embedding provider (e.g. 3072-dim gemini-embedding-2)
    // so ActivityAnalyzer vectors match vec_memories dimensions instead of silently
    // falling back to the 384-dim local all-MiniLM-L6-v2 model.
    let embeddingProvider: EmbeddingProvider | null = null;
    try {
        const { getEmbeddingProvider } = await import('../tools/recall');
        embeddingProvider = getEmbeddingProvider();
    } catch {
        // Fallback to local embedding when DB/settings are unavailable (e.g. unit tests).
    }
    for (const cand of candidates) {
        // The stored memory is ONLY the clean, self-contained fact. The "why"
        // is a durability rationale used by the extractor as a precision gate —
        // it is metadata, not part of the recallable fact, so it must never
        // pollute the memory body or its embedding.
        const content = cand.content.trim();
        if (!content) continue;
        let embedding: number[] = [];
        try {
            embedding = embeddingProvider
                ? await memoryService.generateEmbedding(content, embeddingProvider)
                : await localEmbeddingService.generateEmbedding(content);
        } catch (err) {
            console.error('[ActivityAnalyzer] embedding unavailable, skipping memory push:', err);
            return;
        }
        try {
            const tags = projectTag ? [cand.type, `project:${projectTag}`] : [cand.type];
            const { skipped, reason } = await memoryService.addMemoryWithLLMDedup(content, embedding, llmModel, {
                metadata: {
                    source: 'auto',
                    tags,
                    importance: importanceByType[cand.type] ?? 0.7,
                    rationale: cand.why?.trim() || undefined,
                    activitySource: 'activity_session',
                    activitySessionId: session.id,
                },
            });
            if (skipped) {
                console.log(`[ActivityAnalyzer] dedup skipped candidate (${cand.type}): ${reason ?? 'duplicate'}`);
            }
        } catch (err) {
            console.error('[ActivityAnalyzer] addMemoryWithLLMDedup failed:', err);
        }
    }
}

// ── Helpers ───────────────────────────────────────────────────

function parseAnalysis(text: string): AnalysisResult | null {
    if (!text) return null;
    const stripped = text
        .replace(/```(?:json)?/gi, '')
        .replace(/```/g, '')
        .trim();
    const firstBrace = stripped.indexOf('{');
    const lastBrace = stripped.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) return null;
    try {
        const obj = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
        if (typeof obj !== 'object' || obj === null) return null;
        return {
            worth: !!obj.worth,
            title: typeof obj.title === 'string' ? obj.title.slice(0, 160) : '',
            description: typeof obj.description === 'string' ? obj.description.slice(0, 800) : '',
            worthKnowledge: !!obj.worthKnowledge,
            isMeeting: !!obj.isMeeting,
            project: typeof obj.project === 'string' ? obj.project.slice(0, 120) : null,
            topics: sanitizeStringArray(obj.topics, 5, 40),
            highlights: sanitizeStringArray(obj.highlights, 3, 200),
            entities: sanitizeEntities(obj.entities),
            memoryCandidates: sanitizeMemoryCandidates(obj.memoryCandidates),
        };
    } catch {
        return null;
    }
}

function sanitizeStringArray(v: unknown, maxItems: number, maxChars: number): string[] {
    if (!Array.isArray(v)) return [];
    const out: string[] = [];
    for (const x of v) {
        if (typeof x !== 'string') continue;
        const s = x.trim().slice(0, maxChars);
        if (!s) continue;
        out.push(s);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeEntityRefs(v: unknown, maxItems: number): EntityRef[] {
    if (!Array.isArray(v)) return [];
    const out: EntityRef[] = [];
    for (const x of v) {
        if (!x || typeof x !== 'object') continue;
        const o = x as Record<string, unknown>;
        const label = typeof o.label === 'string' ? o.label.trim().slice(0, 80) : '';
        if (!label) continue;
        const row: EntityRef = { label };
        if (typeof o.ref === 'string' && o.ref.trim()) row.ref = o.ref.trim().slice(0, 80);
        if (typeof o.repo === 'string' && o.repo.trim()) row.repo = o.repo.trim().slice(0, 120);
        if (typeof o.url === 'string' && /^https?:\/\//.test(o.url)) row.url = o.url.slice(0, 500);
        out.push(row);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizePeople(v: unknown, maxItems: number): EntityPerson[] {
    if (!Array.isArray(v)) return [];
    const out: EntityPerson[] = [];
    for (const x of v) {
        if (!x || typeof x !== 'object') continue;
        const o = x as Record<string, unknown>;
        const handle = typeof o.handle === 'string' ? o.handle.trim().slice(0, 80) : '';
        if (!handle) continue;
        const row: EntityPerson = { handle };
        if (typeof o.name === 'string' && o.name.trim()) row.name = o.name.trim().slice(0, 80);
        out.push(row);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeEntities(v: unknown): ExtractedEntities {
    if (!v || typeof v !== 'object') return {};
    const o = v as Record<string, unknown>;
    return {
        prs: sanitizeEntityRefs(o.prs, 20),
        issues: sanitizeEntityRefs(o.issues, 20),
        commits: sanitizeEntityRefs(o.commits, 20),
        people: sanitizePeople(o.people, 20),
        identifiers: sanitizeStringArray(o.identifiers, 30, 120),
        repos: sanitizeStringArray(o.repos, 10, 120),
        versions: sanitizeStringArray(o.versions, 10, 40),
        events: sanitizeStringArray(o.events, 10, 80),
        decisions: sanitizeStringArray(o.decisions, 10, 200),
        urls: sanitizeStringArray(o.urls, 30, 500).filter(u => /^https?:\/\//.test(u)),
    };
}

const ALLOWED_CANDIDATE_TYPES: ReadonlySet<MemoryCandidateType> = new Set(['project', 'feedback', 'reference', 'user']);

function sanitizeMemoryCandidates(v: unknown): MemoryCandidate[] {
    if (!Array.isArray(v)) return [];
    const out: MemoryCandidate[] = [];
    for (const x of v) {
        if (!x || typeof x !== 'object') continue;
        const o = x as Record<string, unknown>;
        const type = typeof o.type === 'string' ? (o.type.trim().toLowerCase() as MemoryCandidateType) : null;
        if (!type || !ALLOWED_CANDIDATE_TYPES.has(type)) continue;
        const content = typeof o.content === 'string' ? o.content.trim().slice(0, 240) : '';
        if (!content) continue;
        const cand: MemoryCandidate = { type, content };
        if (typeof o.why === 'string' && o.why.trim()) cand.why = o.why.trim().slice(0, 200);
        out.push(cand);
        if (out.length >= 5) break; // hard cap per session
    }
    return out;
}

function truncateTo(s: string, maxChars: number): string {
    if (s.length <= maxChars) return s;
    return s.slice(0, maxChars) + '\n… [truncated]';
}

function dedupeOcrTexts(texts: string[]): string[] {
    const out: string[] = [];
    let prev = '';
    for (const raw of texts) {
        const t = raw.trim();
        if (!t) continue;
        if (jaccardSimilarity(t, prev) > 0.9) continue;
        out.push(t);
        prev = t;
    }
    return out;
}

function jaccardSimilarity(a: string, b: string): number {
    if (!a || !b) return 0;
    const ta = new Set(tokenize(a));
    const tb = new Set(tokenize(b));
    if (!ta.size || !tb.size) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    const union = ta.size + tb.size - inter;
    return union === 0 ? 0 : inter / union;
}

function tokenize(s: string): string[] {
    return s
        .toLowerCase()
        .split(/[^a-z0-9\u4e00-\u9fff]+/)
        .filter(Boolean);
}

interface EventRow {
    timestamp: number;
    kind: string;
    appName: string | null;
    data: Record<string, unknown>;
}

function summarizeEvents(events: EventRow[]): string {
    const lines: string[] = [];
    for (const e of events) {
        const time = new Date(e.timestamp).toISOString().slice(11, 19);
        const app = e.appName ? `[${e.appName}]` : '';
        if (e.kind === 'click') lines.push(`${time} ${app} click`);
        else if (e.kind === 'keypress') lines.push(`${time} ${app} key`);
        else if (e.kind === 'app_focus') lines.push(`${time} ${app} focus`);
        else if (e.kind === 'browser_visit')
            continue; // summarized separately
        else if (e.kind === 'window_title')
            continue; // summarized separately
        else lines.push(`${time} ${app} ${e.kind}`);
    }
    return lines.slice(0, 40).join('\n');
}

function summarizeBrowserVisits(events: EventRow[]): string {
    // Dedupe consecutive visits to the same URL; keep title when present.
    const visits: string[] = [];
    let prevUrl = '';
    for (const e of events) {
        if (e.kind !== 'browser_visit') continue;
        const url = typeof e.data.url === 'string' ? e.data.url : '';
        if (!url || url === prevUrl) continue;
        prevUrl = url;
        const title = typeof e.data.title === 'string' ? e.data.title.trim().slice(0, 140) : '';
        const time = new Date(e.timestamp).toISOString().slice(11, 16);
        visits.push(`${time} ${url}${title ? `  —  ${title}` : ''}`);
        if (visits.length >= 30) break;
    }
    return visits.join('\n');
}

function summarizeWindowTitles(events: EventRow[]): string {
    // Collapse consecutive identical (app, title) pairs.
    const titles: string[] = [];
    let prev = '';
    for (const e of events) {
        if (e.kind !== 'window_title') continue;
        const title = typeof e.data.title === 'string' ? e.data.title.trim().slice(0, 180) : '';
        if (!title) continue;
        const key = `${e.appName ?? ''}||${title}`;
        if (key === prev) continue;
        prev = key;
        const time = new Date(e.timestamp).toISOString().slice(11, 16);
        titles.push(`${time} [${e.appName ?? '?'}] ${title}`);
        if (titles.length >= 40) break;
    }
    return titles.join('\n');
}
