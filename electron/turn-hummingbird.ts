/**
 * A QuickChat turn's Hummingbird context: the <hummingbird_context_guidance>
 * section of the system prompt and renderHummingbirdContext's snippet.
 *
 * go-bridge(turnhummingbird): the Go server renders both
 * (server-go/internal/turns/hummingbird.go); POST /__alma_go/turn/hummingbird
 * answers {"result": {"guidance", "snippet"}} or {"fallback": reason}, and on a
 * fallback (or a failed request) the Node rendering runs. A captured context
 * with a lone surrogate stays here (Go's decoding would replace it), as does
 * any value renderHummingbirdContext would throw on and a selection cut
 * mid-pair. Whether to inject, the macOS probe and the permission ping stay
 * in Node. ALMA_NODE_TURN_HUMMINGBIRD=1 (on the Go server) keeps it all here.
 */
import { renderHummingbirdContext, type HummingbirdContextInput } from './services/focusedWindowProbe';

export const HUMMINGBIRD_GUIDANCE = `\n\n<hummingbird_context_guidance>
QuickChat messages may be prefixed with XML tags capturing what was on the user's screen the moment they summoned you. Read but do not echo them back.

- \`<front-app name="..." bundle-id="..." window="..." url="..."/>\`: which app was frontmost and the active window title / URL. Use to ground the scene.
- \`<text-selection>...</text-selection>\`: text the user had HIGHLIGHTED at summon time. Treat this as the most likely target of their question — it's almost always what "this", "it", "that" refers to. Quote short spans when confirming you're looking at the right thing.
- \`<context>...raw AX-tree dump...</context>\`: everything else visible in the focused window. Noisy and may contain UI chrome. Use only when the user's question can't be answered from the front-app attrs or text selection alone.

Priority for resolving pronouns / deictic references: text-selection > front-app window+url > context dump > nothing.

Never:
- Quote the entire context block back to the user.
- Mention these tags as "tags" or "XML" — refer to what they describe ("your Chrome window", "the highlighted text").
- Assume the captured snapshot is current after tool calls; if you navigate / edit / scroll via tools, the snapshot becomes stale.
</hummingbird_context_guidance>`;

let goServer: { base: string; secret: string } | null = null;

export function useGoTurnHummingbird(base: string, secret: string): void {
    goServer = base && secret ? { base, secret } : null;
}

async function askGo(body: string): Promise<{ guidance: string; snippet: string | null } | null> {
    const server = goServer;
    // JSON.stringify escapes a lone surrogate; Go's decoding would replace it.
    if (!server || /\\ud[89a-f][0-9a-f]{2}/i.test(body)) return null;
    try {
        const res = await fetch(server.base + '/__alma_go/turn/hummingbird', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Alma-Go-Secret': server.secret },
            body,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = (await res.json()) as { result?: { guidance?: unknown; snippet?: unknown }; fallback?: string };
        const r = answer.result;
        if (r && typeof r.guidance === 'string' && (r.snippet === null || typeof r.snippet === 'string')) {
            return { guidance: r.guidance, snippet: r.snippet };
        }
        console.warn('[GoTurnHummingbird] fallback:', answer.fallback);
    } catch (err) {
        console.warn('[GoTurnHummingbird] bridge failed:', err instanceof Error ? err.message : err);
    }
    return null;
}

/** The system prompt's QuickChat section, with the two newlines that join it. */
export async function hummingbirdGuidance(): Promise<string> {
    return (await askGo('{}'))?.guidance ?? HUMMINGBIRD_GUIDANCE;
}

/** renderHummingbirdContext, in Go when it renders the same. */
export async function renderTurnHummingbirdContext(input: HummingbirdContextInput): Promise<string | null> {
    const go = await askGo(JSON.stringify({ context: { frontApp: input.frontApp ?? null, traversal: input.traversal ?? null } }));
    if (go) return go.snippet;
    return renderHummingbirdContext(input);
}
