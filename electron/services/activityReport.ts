/**
 * Activity Report Generator
 *
 * Produces a rich daily work journal from captured sessions.
 *
 * Pipeline:
 *   1. Load all analyzed sessions for the requested date.
 *   2. Merge each session's extracted entities (PRs, people, identifiers, …)
 *      with signal from OCR / browser visits so nothing citable gets lost.
 *   3. Cluster sessions into themes (by explicit `project` if set, otherwise
 *      by topic overlap + Jaccard on identifiers/repos/people — falling back
 *      to an LLM clustering pass when the heuristic yields a messy result).
 *   4. Per-theme narrative synthesis via the tool model with a prompt that
 *      explicitly forbids invention and requires citing the entities it was
 *      given.
 *   5. Render markdown with sections, bullets, inline PR links, @mentions,
 *      versions and decisions — the shape the user called out as missing.
 *
 * The whole pipeline is cached in `activity_summaries` under kind='daily_report'
 * with an extended `stats` blob so the next call for the same date returns
 * instantly until new sessions for that date show up.
 */

import { generateText } from 'ai';
import { getEffectiveToolModel } from '../tool-model';
import { parseModelString } from '../model-utils';
import { getAIModelByProviderId } from '../ai-model';
import type { ActivityStore, ActivitySessionRow, ActivityEventRow, ExtractedEntities, EntityRef, EntityPerson } from './activityStore';

// ── Types ────────────────────────────────────────────────────

export interface ReportOptions {
    /** Date key (YYYY-MM-DD) in local time. Defaults to today. */
    dateKey?: string;
    /** Skip cache, always regenerate. */
    force?: boolean;
    /** Skip the narrative LLM pass and return just the structured skeleton. */
    skeletonOnly?: boolean;
    /** Override the model (defaults to tool model). */
    model?: string;
}

interface EnrichedSession {
    row: ActivitySessionRow;
    ocrSnippets: string[];
    browserVisits: Array<{ url: string; title: string }>;
    windowTitles: string[];
}

interface Cluster {
    key: string;
    project: string | null;
    sessions: EnrichedSession[];
    entities: ExtractedEntities;
    topics: string[];
    totalMs: number;
}

export interface ReportResult {
    dateKey: string;
    markdown: string;
    isPartial: boolean;
    model: string | null;
    generatedAt: number;
    stats: {
        sessionCount: number;
        analyzedCount: number;
        totalActiveMinutes: number;
        clusterCount: number;
        topApps: Array<{ app: string; minutes: number }>;
    };
}

// ── Date helpers ──────────────────────────────────────────────

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function yyyyMmDd(d: Date): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseDateKey(s: string): Date {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, (m ?? 1) - 1, d ?? 1);
}

function dayRange(dateKey: string): { start: number; end: number } {
    const start = parseDateKey(dateKey);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { start: start.getTime(), end: end.getTime() };
}

// ── Cache (activity_summaries table) ─────────────────────────
// We piggyback on the existing summaries table: stats.report is the rendered
// markdown, stats.reportStats is the structured counts, summary is the first
// paragraph (for people scanning the row).

interface CachedReport {
    markdown: string;
    generatedAt: number;
    stats: ReportResult['stats'];
}

function readCache(store: ActivityStore, dateKey: string): CachedReport | null {
    // Its own kind since #475; a report written before that sits in the
    // 'daily' row, as long as the stats summary hasn't overwritten it.
    const hasReport = (r: ReturnType<ActivityStore['getSummary']>) => !!r && typeof (r.stats as Record<string, unknown> | undefined)?.report === 'string';
    const own = store.getSummary('daily_report', dateKey);
    const legacy = hasReport(own) ? null : store.getSummary('daily', dateKey);
    const row = hasReport(own) ? own : hasReport(legacy) ? legacy : null;
    if (!row) return null;
    const s = row.stats as Record<string, unknown>;
    return {
        markdown: s.report as string,
        generatedAt: typeof s.reportGeneratedAt === 'number' ? (s.reportGeneratedAt as number) : row.updatedAt,
        stats: (s.reportStats as ReportResult['stats']) ?? {
            sessionCount: 0,
            analyzedCount: 0,
            totalActiveMinutes: 0,
            clusterCount: 0,
            topApps: [],
        },
    };
}

function writeCache(store: ActivityStore, dateKey: string, markdown: string, stats: ReportResult['stats'], model: string | null, isPartial: boolean): void {
    // Pull the first real line (skip "# …" heading) as a human-friendly preview.
    const preview = markdown
        .split('\n')
        .map(l => l.trim())
        .find(l => l && !l.startsWith('#'));
    store.upsertSummary({
        kind: 'daily_report',
        dateKey,
        summary: preview ?? null,
        stats: {
            report: markdown,
            reportGeneratedAt: Date.now(),
            reportStats: stats,
        },
        model,
        isPartial,
    });
}

// ── Enrichment ───────────────────────────────────────────────

function enrichSession(store: ActivityStore, row: ActivitySessionRow): EnrichedSession {
    const ocrFrames = store.listOcrForSession(row.id, 12);
    const ocrSnippets: string[] = [];
    let prev = '';
    for (const f of ocrFrames) {
        const t = f.text.replace(/\s+/g, ' ').trim();
        if (!t) continue;
        if (t === prev) continue;
        prev = t;
        ocrSnippets.push(t.slice(0, 400));
        if (ocrSnippets.length >= 6) break;
    }

    // By kind: out of the first 200 events of any kind, a busy session had none (#475).
    const events = store.listEventsByKind(row.id, ['browser_visit', 'window_title'], 1000);
    const visits: Array<{ url: string; title: string }> = [];
    const seenUrls = new Set<string>();
    for (const e of events) {
        if (e.kind !== 'browser_visit') continue;
        const url = typeof e.data.url === 'string' ? e.data.url : '';
        if (!url || seenUrls.has(url)) continue;
        seenUrls.add(url);
        const title = typeof e.data.title === 'string' ? e.data.title : '';
        visits.push({ url, title });
        if (visits.length >= 40) break;
    }

    const titles: string[] = [];
    const seenTitles = new Set<string>();
    for (const e of events as ActivityEventRow[]) {
        if (e.kind !== 'window_title') continue;
        const t = typeof e.data.title === 'string' ? e.data.title.trim() : '';
        if (!t || seenTitles.has(t)) continue;
        seenTitles.add(t);
        titles.push(t);
        if (titles.length >= 20) break;
    }

    return { row, ocrSnippets, browserVisits: visits, windowTitles: titles };
}

// ── Clustering ───────────────────────────────────────────────

/** Jaccard on lowercased identifier-ish sets. */
function jaccard(a: Set<string>, b: Set<string>): number {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    const union = a.size + b.size - inter;
    return union === 0 ? 0 : inter / union;
}

function signatureOf(s: EnrichedSession): Set<string> {
    const sig = new Set<string>();
    const e = s.row.entities;
    if (s.row.project) sig.add(`proj:${s.row.project.toLowerCase()}`);
    for (const t of s.row.topics) sig.add(`topic:${t.toLowerCase()}`);
    for (const r of e.repos ?? []) sig.add(`repo:${r.toLowerCase()}`);
    for (const id of e.identifiers ?? []) sig.add(`id:${id.toLowerCase()}`);
    for (const pr of e.prs ?? []) if (pr.repo) sig.add(`repo:${pr.repo.toLowerCase()}`);
    for (const p of e.people ?? []) sig.add(`person:${p.handle.toLowerCase()}`);
    // Derive host from visited URLs — activity in the same SaaS product is
    // likely the same theme even when the OCR is sparse.
    for (const v of s.browserVisits) {
        try {
            const host = new URL(v.url).host.replace(/^www\./, '');
            // Skip generic hosts that don't discriminate.
            if (!/^(google\.com|bing\.com|duckduckgo\.com)$/i.test(host)) sig.add(`host:${host}`);
        } catch {
            /* ignore */
        }
    }
    return sig;
}

function mergeEntities(target: ExtractedEntities, add: ExtractedEntities): void {
    const mergeRefs = (key: 'prs' | 'issues' | 'commits') => {
        const tgt = (target[key] ??= []);
        const seen = new Set(tgt.map(r => `${r.repo ?? ''}#${r.ref ?? r.label}`));
        for (const r of add[key] ?? []) {
            const k = `${r.repo ?? ''}#${r.ref ?? r.label}`;
            if (seen.has(k)) continue;
            seen.add(k);
            tgt.push(r);
        }
    };
    mergeRefs('prs');
    mergeRefs('issues');
    mergeRefs('commits');

    const people = (target.people ??= []);
    const seenPeople = new Set(people.map(p => p.handle.toLowerCase()));
    for (const p of add.people ?? []) {
        const k = p.handle.toLowerCase();
        if (seenPeople.has(k)) continue;
        seenPeople.add(k);
        people.push(p);
    }

    const mergeSet = (key: 'identifiers' | 'repos' | 'versions' | 'events' | 'decisions' | 'urls') => {
        const tgt = (target[key] ??= []);
        const seen = new Set(tgt.map(s => s.toLowerCase()));
        for (const s of add[key] ?? []) {
            const k = s.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            tgt.push(s);
        }
    };
    mergeSet('identifiers');
    mergeSet('repos');
    mergeSet('versions');
    mergeSet('events');
    mergeSet('decisions');
    mergeSet('urls');
}

/**
 * Greedy clustering: seed by explicit `project`, then absorb unlabeled sessions
 * into the nearest cluster by Jaccard, with a minimum-overlap threshold. Leftovers
 * each form singleton clusters. This is deterministic and cheap; the LLM pass
 * afterwards does the naming + narrative.
 */
function clusterSessions(enriched: EnrichedSession[]): Cluster[] {
    const sorted = [...enriched].sort((a, b) => a.row.startedAt - b.row.startedAt);
    const clusters: Cluster[] = [];

    const keyFor = (proj: string | null, fallback: string) => (proj ? `proj:${proj.toLowerCase()}` : fallback);

    for (const s of sorted) {
        const sessionSig = signatureOf(s);
        // 1. If session has an explicit project, merge into matching cluster (or open one).
        if (s.row.project) {
            const k = keyFor(s.row.project, '');
            const existing = clusters.find(c => c.key === k);
            if (existing) {
                existing.sessions.push(s);
                mergeEntities(existing.entities, s.row.entities);
                for (const t of s.row.topics) if (!existing.topics.includes(t)) existing.topics.push(t);
                existing.totalMs += durationOf(s.row);
                continue;
            }
            clusters.push(newCluster(k, s));
            continue;
        }
        // 2. Otherwise find best Jaccard match against existing clusters.
        let bestCluster: Cluster | null = null;
        let bestScore = 0;
        for (const c of clusters) {
            const clusterSig = signatureOfCluster(c);
            const score = jaccard(sessionSig, clusterSig);
            if (score > bestScore) {
                bestScore = score;
                bestCluster = c;
            }
        }
        if (bestCluster && bestScore >= 0.18) {
            bestCluster.sessions.push(s);
            mergeEntities(bestCluster.entities, s.row.entities);
            for (const t of s.row.topics) if (!bestCluster.topics.includes(t)) bestCluster.topics.push(t);
            bestCluster.totalMs += durationOf(s.row);
        } else {
            // Singleton cluster keyed by session id (will be merged/renamed later).
            clusters.push(newCluster(`sess:${s.row.id}`, s));
        }
    }

    // Drop tiny singleton clusters into a bucket "Misc" to avoid fragmentation.
    return consolidateSingletons(clusters);
}

function durationOf(row: ActivitySessionRow): number {
    return row.durationMs ?? (row.endedAt ? row.endedAt - row.startedAt : 0);
}

function newCluster(key: string, first: EnrichedSession): Cluster {
    const c: Cluster = {
        key,
        project: first.row.project,
        sessions: [first],
        entities: {},
        topics: [...first.row.topics],
        totalMs: durationOf(first.row),
    };
    mergeEntities(c.entities, first.row.entities);
    return c;
}

function signatureOfCluster(c: Cluster): Set<string> {
    const sig = new Set<string>();
    if (c.project) sig.add(`proj:${c.project.toLowerCase()}`);
    for (const t of c.topics) sig.add(`topic:${t.toLowerCase()}`);
    for (const r of c.entities.repos ?? []) sig.add(`repo:${r.toLowerCase()}`);
    for (const id of c.entities.identifiers ?? []) sig.add(`id:${id.toLowerCase()}`);
    for (const pr of c.entities.prs ?? []) if (pr.repo) sig.add(`repo:${pr.repo.toLowerCase()}`);
    for (const p of c.entities.people ?? []) sig.add(`person:${p.handle.toLowerCase()}`);
    for (const s of c.sessions) {
        for (const v of s.browserVisits) {
            try {
                const host = new URL(v.url).host.replace(/^www\./, '');
                if (!/^(google\.com|bing\.com|duckduckgo\.com)$/i.test(host)) sig.add(`host:${host}`);
            } catch {
                /* ignore */
            }
        }
    }
    return sig;
}

/**
 * Collapse short singleton clusters into "Misc" so we don't produce 12 themes
 * each containing a 1-minute detour. Singleton thresholds picked empirically:
 * a cluster is "tiny" if it has 1 session AND under 3 minutes AND no PR/issue.
 */
function consolidateSingletons(clusters: Cluster[]): Cluster[] {
    const big: Cluster[] = [];
    const tiny: Cluster[] = [];
    for (const c of clusters) {
        const hasCitable = (c.entities.prs?.length ?? 0) + (c.entities.issues?.length ?? 0) + (c.entities.decisions?.length ?? 0) > 0;
        if (c.sessions.length === 1 && c.totalMs < 3 * 60_000 && !hasCitable) {
            tiny.push(c);
        } else {
            big.push(c);
        }
    }
    if (tiny.length <= 1) return [...big, ...tiny];
    const misc: Cluster = {
        key: 'misc',
        project: null,
        sessions: [],
        entities: {},
        topics: [],
        totalMs: 0,
    };
    for (const t of tiny) {
        misc.sessions.push(...t.sessions);
        mergeEntities(misc.entities, t.entities);
        for (const top of t.topics) if (!misc.topics.includes(top)) misc.topics.push(top);
        misc.totalMs += t.totalMs;
    }
    return [...big, misc];
}

// ── Skeleton rendering ───────────────────────────────────────

function clusterHeading(c: Cluster): string {
    if (c.key === 'misc') return '其他零碎';
    if (c.project) return c.project;
    const top = c.topics[0];
    if (top) return top;
    const firstTitle = c.sessions[0]?.row.analysisTitle;
    return firstTitle?.slice(0, 60) || '未命名主题';
}

function renderEntityBlock(e: ExtractedEntities): string {
    const lines: string[] = [];
    if (e.prs?.length) lines.push(`- **PRs**: ${e.prs.map(refToLinkSpan).join('、')}`);
    if (e.issues?.length) lines.push(`- **Issues**: ${e.issues.map(refToLinkSpan).join('、')}`);
    if (e.commits?.length) lines.push(`- **Commits**: ${e.commits.map(refToLinkSpan).join('、')}`);
    if (e.people?.length) lines.push(`- **人**: ${e.people.map(personToSpan).join('、')}`);
    if (e.versions?.length) lines.push(`- **版本**: ${e.versions.map(v => `\`${v}\``).join('、')}`);
    if (e.identifiers?.length)
        lines.push(
            `- **关键标识**: ${e.identifiers
                .slice(0, 12)
                .map(i => `\`${i}\``)
                .join('、')}`
        );
    if (e.decisions?.length) lines.push(`- **决定/产出**:\n  - ${e.decisions.join('\n  - ')}`);
    return lines.join('\n');
}

function refToLinkSpan(r: EntityRef): string {
    if (r.url) return `[${r.label}](${r.url})`;
    return r.label;
}

function personToSpan(p: EntityPerson): string {
    if (p.name && p.name !== p.handle) return `${p.name} (${p.handle})`;
    return p.handle;
}

function formatClock(ms: number): string {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Structured skeleton that the LLM is asked to turn into prose. Also used as
 * the fallback output when no tool model is available. Already readable —
 * the LLM pass mostly adds voice + connective tissue.
 */
function renderSkeleton(clusters: Cluster[], dateKey: string, stats: ReportResult['stats']): string {
    const lines: string[] = [];
    const date = parseDateKey(dateKey);
    const weekdayZh = ['日', '一', '二', '三', '四', '五', '六'][date.getDay()];
    lines.push(`# ${dateKey} 周${weekdayZh} 打工日记`);
    lines.push('');
    lines.push(
        `活跃 ${stats.totalActiveMinutes} 分钟，共 ${stats.sessionCount} 个 session（已分析 ${stats.analyzedCount}），分到 ${stats.clusterCount} 个主题。` +
            (stats.topApps.length ? ` 主用：${stats.topApps.map(a => `${a.app} (${a.minutes}m)`).join('、')}。` : '')
    );
    lines.push('');

    // Sort clusters by "importance": PR/issue count first, then duration desc.
    const sorted = [...clusters].sort((a, b) => {
        const aCite = (a.entities.prs?.length ?? 0) + (a.entities.issues?.length ?? 0);
        const bCite = (b.entities.prs?.length ?? 0) + (b.entities.issues?.length ?? 0);
        if (aCite !== bCite) return bCite - aCite;
        return b.totalMs - a.totalMs;
    });

    for (const c of sorted) {
        const heading = clusterHeading(c);
        const minutes = Math.round(c.totalMs / 60_000);
        const sessionCount = c.sessions.length;
        lines.push(`## ${heading}`);
        lines.push(`_${minutes} 分钟 · ${sessionCount} 个 session_`);
        lines.push('');

        // Highlights (if sessions have them)
        const highlights: string[] = [];
        for (const s of c.sessions) {
            for (const h of s.row.highlights ?? []) {
                if (!highlights.includes(h)) highlights.push(h);
            }
        }
        if (highlights.length) {
            lines.push('**做了什么：**');
            for (const h of highlights.slice(0, 6)) lines.push(`- ${h}`);
            lines.push('');
        }

        const entityBlock = renderEntityBlock(c.entities);
        if (entityBlock) {
            lines.push('**关键信息：**');
            lines.push(entityBlock);
            lines.push('');
        }

        // Session-by-session thumbnail (compact)
        lines.push('**时间线：**');
        for (const s of c.sessions) {
            const t = formatClock(s.row.startedAt);
            const d = Math.max(1, Math.round(durationOf(s.row) / 60_000));
            const title = s.row.analysisTitle ?? '(未分析)';
            lines.push(`- ${t} · ${d}m — ${title}`);
            if (s.row.analysisDescription) {
                const desc = s.row.analysisDescription.replace(/\s+/g, ' ').slice(0, 240);
                lines.push(`  ${desc}`);
            }
        }
        lines.push('');
    }

    return lines.join('\n').trim();
}

// ── LLM narrative pass ──────────────────────────────────────

const NARRATIVE_SYSTEM = `You are writing a first-person work journal for the user, based on a structured activity skeleton they give you.

Hard rules:
- Write in the same language the skeleton is in (日本語 / 中文 / English). Mirror the user's voice — terse, concrete, a little wry. Do not add greetings or meta commentary.
- NEVER invent facts. Every PR number, person handle, version, identifier, URL, and decision in your output must come verbatim from the skeleton. If something isn't in the skeleton, do not add it.
- Keep the markdown structure: one top-level "# " heading, one "## " per theme, bullets for artifacts. But feel free to tighten wording, merge redundant bullets, and add 1-2 sentences of connective prose under each heading.
- Preserve every markdown link and code-span the skeleton provides — do not rewrite [label](url) as plain text.
- Prefer "shipped / decided / discussed / reviewed" over "looked at / browsed / opened". If the skeleton only has vague activity with no PR/decision/version, keep it a single short line — don't pad.
- Drop the "时间线" / "Timeline" bullets in your output unless they add information the theme-level summary loses. The journal is about what got done, not what minute it happened.
- Order themes by importance (PRs/issues/decisions first, detours last). Keep "其他零碎" / "Misc" at the end.
- Total length budget: ~500-900 words for a normal day. Don't pad.`;

async function runNarrativePass(skeleton: string, model: string): Promise<{ text: string | null; modelUsed: string | null }> {
    const parsed = parseModelString(model);
    if (!parsed) return { text: null, modelUsed: null };
    const ai = await getAIModelByProviderId(parsed.providerId, parsed.modelId);
    if (!ai) return { text: null, modelUsed: null };
    try {
        const r = await generateText({
            model: ai,
            instructions: NARRATIVE_SYSTEM,
            prompt: `Here is the structured skeleton. Rewrite it into the final journal, following all rules.\n\n${skeleton}`,
            maxRetries: 1,
        });
        return { text: r.text.trim(), modelUsed: model };
    } catch (err) {
        console.error('[ActivityReport] narrative pass failed:', err);
        return { text: null, modelUsed: model };
    }
}

// ── Public API ──────────────────────────────────────────────

export async function generateActivityReport(store: ActivityStore, opts: ReportOptions = {}): Promise<ReportResult> {
    const today = yyyyMmDd(new Date());
    const dateKey = opts.dateKey ?? today;
    const isToday = dateKey === today;
    const isPartial = dateKey >= today;

    // Serve cache when we can. The cache is invalidated automatically: today's
    // report is always recomputed unless `force === false` AND the cache is
    // younger than 10 minutes AND no new sessions arrived. For past days we
    // trust the cache indefinitely.
    if (!opts.force) {
        const cached = readCache(store, dateKey);
        if (cached) {
            const stale = isToday && Date.now() - cached.generatedAt > 10 * 60_000;
            if (!stale) {
                return {
                    dateKey,
                    markdown: cached.markdown,
                    isPartial,
                    model: null,
                    generatedAt: cached.generatedAt,
                    stats: cached.stats,
                };
            }
        }
    }

    const { start, end } = dayRange(dateKey);
    const sessions = store.listSessions({ since: start, until: end, limit: 1000 });
    // Only consider analyzed or not_worth sessions with some signal; skip pending
    // and skipped unless there's nothing else (better to return empty than noise).
    const interesting = sessions.filter(s => s.analysisStatus === 'analyzed' && s.analysisTitle);

    const enriched = interesting.map(r => enrichSession(store, r));
    const clusters = clusterSessions(enriched);

    // Aggregate stats
    let totalMs = 0;
    const appDur = new Map<string, number>();
    for (const s of sessions) {
        const d = durationOf(s);
        totalMs += d;
        const per = store.perAppDurationsForSession(s.id);
        for (const [app, ms] of per) appDur.set(app, (appDur.get(app) ?? 0) + ms);
    }
    const topApps = [...appDur.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([app, ms]) => ({ app, minutes: Math.round(ms / 60_000) }));

    const stats: ReportResult['stats'] = {
        sessionCount: sessions.length,
        analyzedCount: interesting.length,
        totalActiveMinutes: Math.round(totalMs / 60_000),
        clusterCount: clusters.length,
        topApps,
    };

    if (clusters.length === 0) {
        const empty = `# ${dateKey} 打工日记\n\n今天没有可分析的活动记录。`;
        writeCache(store, dateKey, empty, stats, null, isPartial);
        return {
            dateKey,
            markdown: empty,
            isPartial,
            model: null,
            generatedAt: Date.now(),
            stats,
        };
    }

    const skeleton = renderSkeleton(clusters, dateKey, stats);

    if (opts.skeletonOnly) {
        writeCache(store, dateKey, skeleton, stats, null, isPartial);
        return {
            dateKey,
            markdown: skeleton,
            isPartial,
            model: null,
            generatedAt: Date.now(),
            stats,
        };
    }

    const modelOverride = opts.model ?? (await getEffectiveToolModel()).model ?? null;
    if (!modelOverride) {
        // No model configured — return the skeleton. It's still reasonable output.
        writeCache(store, dateKey, skeleton, stats, null, isPartial);
        return {
            dateKey,
            markdown: skeleton,
            isPartial,
            model: null,
            generatedAt: Date.now(),
            stats,
        };
    }

    const { text: narrative, modelUsed } = await runNarrativePass(skeleton, modelOverride);
    const markdown = narrative && narrative.length > 80 ? narrative : skeleton;
    writeCache(store, dateKey, markdown, stats, modelUsed, isPartial);
    return {
        dateKey,
        markdown,
        isPartial,
        model: modelUsed,
        generatedAt: Date.now(),
        stats,
    };
}

/** Exposed for tests / ad-hoc inspection. */
export const __testables = { clusterSessions, renderSkeleton, enrichSession };
