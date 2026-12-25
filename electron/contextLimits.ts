/**
 * What a model's context window really is, as opposed to what its catalog says.
 *
 * Reported on 0.0.964: a thread ran to 1,101,392 tokens and was rejected by the
 * provider, and auto-compaction never fired even though the threshold was 80%.
 * The arithmetic says why — for 1.1M to sit under 80%, the window we believed in
 * was at least 1.38M. It was not the `|| 128000` fallback failing; it was a
 * plugin catalog (openai-codex-auth, gpt-5.6-sol) declaring a window far larger
 * than the endpoint actually accepts, and resolve-model-capabilities merging
 * that in as authoritative. The threshold was measured against a line that did
 * not exist, so compaction could only ever happen after the failure.
 *
 * Rather than argue with catalogs one model at a time, this learns from the
 * rejection: the size that was refused is an upper bound on the truth, so the
 * effective window is clamped below it and the same model cannot hit the wall
 * twice. It costs one failure per model and needs nobody to maintain a table.
 */

import fs from 'node:fs';
import path from 'node:path';

export type ObservedLimit = {
    /** The smallest request size the provider has rejected (none yet: undefined). */
    rejectedAt?: number;
    /** The largest request it has accepted: the window is at least this big. */
    acceptedAt?: number;
    updatedAt: number;
};

/**
 * How far below a rejection to sit.
 *
 * The rejected number is an upper bound, not the limit itself — the true window
 * is somewhere at or below it, and requests are not perfectly measurable in
 * advance (tool results and injected context land after the estimate). 85%
 * leaves room for that without throwing away most of the window.
 */
export const REJECTION_SAFETY = 0.85;

/**
 * Nothing declares a real window this large; treat it as a catalog typo.
 * Was 4,000,000, which threw out real 4M models (4,194,304 tokens) and showed
 * them as 128k (Discord: kenton).
 */
export const IMPLAUSIBLE_WINDOW = 16_000_000;

/**
 * The key a learned limit is stored under: the provider and the model. A
 * refusal is a measurement of one provider's endpoint, so it must not clamp
 * the same model id served by another provider. Keyed by model id alone, a
 * 100k refusal elsewhere showed a 1M DeepSeek model as an 85k window
 * (Discord: kenton). Entries from before (bare model ids) no longer apply;
 * a provider that really refuses relearns its bound on the next refusal.
 */
export function contextLimitKey(providerId: string | null | undefined, modelId: string): string {
    return providerId && modelId ? `${providerId}:${modelId}` : modelId;
}

const store = new Map<string, ObservedLimit>();
let storePath: string | null = null;

export type ReportedWindow = {
    /** The context window the agent itself says this model has. */
    window: number;
    updatedAt: number;
};

/**
 * Windows reported at runtime by the agent that runs the model (an ACP agent's
 * `usage_update.size`), keyed `providerId:modelId`. Kept apart from rejections:
 * a rejection bounds the window from above, a report states it.
 */
const reportedStore = new Map<string, ReportedWindow>();
let reportedStorePath: string | null = null;

export function initContextLimits(userDataPath: string): void {
    storePath = path.join(userDataPath, 'context-limits.json');
    try {
        const raw = fs.readFileSync(storePath, 'utf8');
        for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, ObservedLimit>)) {
            if (v && (typeof v.rejectedAt === 'number' || typeof v.acceptedAt === 'number')) store.set(k, v);
        }
    } catch {
        // No file yet, or unreadable — an empty store is correct either way.
    }
    reportedStorePath = path.join(userDataPath, 'reported-context-windows.json');
    try {
        const raw = fs.readFileSync(reportedStorePath, 'utf8');
        for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, ReportedWindow>)) {
            if (v && isPlausibleWindow(v.window)) reportedStore.set(k, v);
        }
    } catch {
        // Same as above: nothing learned yet.
    }
}

function isPlausibleWindow(window: unknown): window is number {
    return typeof window === 'number' && Number.isFinite(window) && window >= 1000 && window <= IMPLAUSIBLE_WINDOW;
}

/**
 * Record the window an agent reported for a model. The latest report wins — a
 * user who changes the model's configuration changes what the agent reports.
 */
export function recordReportedContextWindow(modelKey: string, window: number): void {
    if (!modelKey || !isPlausibleWindow(window)) return;
    const rounded = Math.floor(window);
    if (reportedStore.get(modelKey)?.window === rounded) return;
    reportedStore.set(modelKey, { window: rounded, updatedAt: Date.now() });
    if (!reportedStorePath) return;
    try {
        fs.writeFileSync(reportedStorePath, JSON.stringify(Object.fromEntries(reportedStore), null, 2));
    } catch {
        // Best-effort: the next turn reports it again.
    }
}

export function getReportedContextWindow(modelKey: string): number | undefined {
    return reportedStore.get(modelKey)?.window;
}

function persist(): void {
    if (!storePath) return;
    try {
        fs.writeFileSync(storePath, JSON.stringify(Object.fromEntries(store), null, 2));
    } catch {
        // Learning is best-effort; losing it costs one more rejection, not correctness.
    }
}

/**
 * Does this error mean "your input was too big"?
 *
 * Providers word it differently and none of them use a machine-readable code
 * for it, so this matches the phrasings actually seen rather than pretending
 * there is a standard.
 */
export function isContextWindowError(message: string): boolean {
    const m = (message || '').toLowerCase();
    return (
        m.includes('exceeds the context window') ||
        m.includes('exceeds the available context') || // llama.cpp and Ollama
        m.includes('context window') ||
        m.includes('context_length_exceeded') ||
        m.includes('maximum context length') ||
        m.includes('too many tokens') ||
        m.includes('prompt is too long') ||
        m.includes('exceeds the model') ||
        m.includes('已超过该模型') ||
        m.includes('超过上下文') ||
        m.includes('上下文超限')
    );
}

/**
 * Pull the offending size out of the message.
 *
 * Worth doing rather than guessing: the number the provider counted is the only
 * measurement of this request that both sides agree on.
 */
export function parseRejectedTokens(message: string): number | null {
    const text = message || '';
    const patterns = [
        /input\s+([\d,]{4,})\s+tokens/i,
        /([\d,]{4,})\s+tokens?\)?\s*(?:>|exceeds|exceed)/i,
        /(?:requested|resulted in)\s+([\d,]{4,})\s+tokens/i,
        /your input[^.]*?([\d,]{5,})/i,
        /(?:上下文约|约)\s*([\d,]{4,})\s*tokens?/i,
    ];
    for (const re of patterns) {
        const m = text.match(re);
        if (m) {
            const n = Number(m[1].replace(/,/g, ''));
            if (Number.isFinite(n) && n > 1000) return n;
        }
    }
    return null;
}

/**
 * The smallest request an opaque refusal (an empty-body 400, a 413; see
 * isOpaqueRequestRejection in generation-error.ts) is taken as a size limit at.
 *
 * Such a refusal names no cause, so it only counts when the request was big
 * enough that size is the likely one: below this a generic 400 is far more
 * often a malformed request, and compacting would not fix it. When it does
 * count, the request's estimated size stands in for the number the provider
 * would have reported — an upper bound like any other rejection, and
 * recordAcceptance still keeps the window above what has gone through.
 */
export const OPAQUE_REJECTION_MIN_TOKENS = 100_000;

/** The size to record for an opaque refusal of a request this big, or null. */
export function opaqueRejectionTokens(estimatedTokens: number): number | null {
    return Number.isFinite(estimatedTokens) && estimatedTokens >= OPAQUE_REJECTION_MIN_TOKENS ? Math.floor(estimatedTokens) : null;
}

/** Record a rejection. Keeps the smallest one seen — that is the tightest bound. */
export function recordRejection(modelKey: string, rejectedTokens: number): void {
    if (!modelKey || !Number.isFinite(rejectedTokens) || rejectedTokens <= 1000) return;
    const existing = store.get(modelKey);
    if (existing && typeof existing.rejectedAt === 'number' && existing.rejectedAt <= rejectedTokens) return;
    store.set(modelKey, { rejectedAt: rejectedTokens, acceptedAt: existing?.acceptedAt, updatedAt: Date.now() });
    persist();
}

/**
 * Record a request that went through: the window is at least that big, so a
 * bound can never fall below what works, and a window the catalog does not
 * know (the 128k guess) grows to what the provider has taken. Before, only
 * a model with a rejection kept this, and a 400k context on an unknown
 * window read 312% and compacted at 80% of 128k (Discord: tangcuyu).
 */
export function recordAcceptance(modelKey: string, acceptedTokens: number): void {
    if (!modelKey || !Number.isFinite(acceptedTokens) || acceptedTokens <= 1000) return;
    const existing = store.get(modelKey);
    if ((existing?.acceptedAt ?? 0) >= acceptedTokens) return;
    store.set(modelKey, { ...existing, acceptedAt: acceptedTokens, updatedAt: Date.now() });
    persist();
}

export function getObservedLimit(modelKey: string): ObservedLimit | undefined {
    return store.get(modelKey);
}

/**
 * The window to actually plan against.
 *
 * A rejection outranks the catalog, because one of them is a measurement and
 * the other is a claim. An implausible declared window is discarded outright —
 * a catalog asserting tens of millions is a typo, and trusting it means never
 * compacting at all.
 */
export function effectiveContextWindow(modelKey: string, declared: number | undefined, fallback = 128_000): number {
    let window = declared && declared > 0 ? declared : fallback;
    if (window > IMPLAUSIBLE_WINDOW) window = fallback;
    const guessed = !(declared && declared > 0 && declared <= IMPLAUSIBLE_WINDOW);

    const observed = store.get(modelKey);
    if (observed) {
        // Never clamp below something the provider has actually accepted.
        const floor = observed.acceptedAt ?? 0;
        if (typeof observed.rejectedAt === 'number') {
            window = Math.min(window, Math.max(Math.floor(observed.rejectedAt * REJECTION_SAFETY), floor));
        }
        // Nothing declares this model's window (the catalog does not know it,
        // the user set none): what the provider took is the better guess than
        // 128k. A declared window, the user's own above all, is never raised.
        if (guessed) window = Math.max(window, floor);
    }
    return Math.max(8_000, window);
}

/** Test seam. */
export function __resetContextLimits(): void {
    store.clear();
    storePath = null;
    reportedStore.clear();
    reportedStorePath = null;
}
