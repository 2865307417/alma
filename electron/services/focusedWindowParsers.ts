/**
 * Per-app AX-tree parsers: TS modules run directly in the main process.
 *
 * A parser takes a structured AX tree (flat list of text-bearing nodes
 * with role/depth/url) emitted by the Swift binary's `traverse-tree`
 * mode, and returns a cleaned, model-friendly text representation.
 *
 * Dispatch is by bundle identifier. `pickParser` is the single entry
 * point — falls back to null for apps we don't specialize, which tells
 * the probe to use the flat-text `traverse` mode instead.
 *
 * Adding a new app: write a function with signature
 *   (tree: AXTree) => string | null
 * and register it in `PARSERS` by bundle ID. Keep output < 5000 chars.
 */

import { SCRIPTABLE_BROWSER_BUNDLE_IDS } from './browserAppleScript';

export interface AXNode {
    role: string;
    depth: number;
    text: string;
    url?: string;
}

export interface AXTree {
    windowTitle: string | null;
    nodes: AXNode[];
    truncated: boolean;
}

export type Parser = (tree: AXTree) => string | null;

// ── Terminal emulators (iTerm2 / Ghostty / Terminal.app) ───────────
//
// Terminal UIs expose their scrollback via AXStaticText / AXTextArea
// nodes. We skip anything that looks like chrome (menu bars, tabs,
// status lines) and keep only large text blobs.

const TERMINAL_ROLE_WHITELIST = new Set(['AXStaticText', 'AXTextArea', 'AXTextField']);

function parseTerminal(tree: AXTree): string | null {
    const lines: string[] = [];
    for (const n of tree.nodes) {
        if (!TERMINAL_ROLE_WHITELIST.has(n.role)) continue;
        if (n.text.length < 2) continue;
        // Terminal apps often duplicate scrollback into multiple AX
        // nodes; dedupe adjacent identical lines.
        const last = lines[lines.length - 1];
        if (last === n.text) continue;
        lines.push(n.text);
    }
    if (lines.length === 0) return null;
    const joined = lines.join('\n');
    const body = joined.length > 5000 ? joined.slice(-5000) : joined;
    return body;
}

// ── Web-based chat UIs (ChatGPT / Claude.ai / Gemini) ──────────────
//
// Browser AX trees are deep and noisy — the conversation itself shows
// up as sequences of AXStaticText under heading-like containers. We
// keep paragraph-sized blobs and drop nav chrome.

const WEB_CHAT_DROP_PATTERNS = [
    /^(Home|New chat|Library|Sora|GPTs|Projects|Explore|Settings|Log out|Upgrade|Help|Support|Feedback)$/i,
    /^(Send|Stop|Regenerate|Copy|Edit|Delete|Share|Save|Retry|Like|Dislike)$/i,
    /^(You said|ChatGPT said|Claude said|Assistant said)\s*$/i,
    /^[a-z0-9]+\.(com|ai|org)$/i,
    /^(\s*|·|•|—|-)$/,
];

function parseWebChat(tree: AXTree): string | null {
    const chunks: string[] = [];
    for (const n of tree.nodes) {
        if (n.role !== 'AXStaticText' && n.role !== 'AXTextArea') continue;
        const t = n.text.trim();
        if (!t) continue;
        if (t.length < 6) continue; // drop labels like "2h", "→", single-char icons
        if (WEB_CHAT_DROP_PATTERNS.some(p => p.test(t))) continue;
        // Dedupe
        if (chunks[chunks.length - 1] === t) continue;
        chunks.push(t);
    }
    if (chunks.length === 0) return null;
    const body = chunks.join('\n\n');
    return body.length > 5000 ? body.slice(-5000) : body;
}

// ── Messaging apps (Messages / Slack / Discord / Telegram) ─────────
//
// Chat apps expose messages as rows; each row is usually a sequence of
// AXStaticText (author, body, timestamp). We pair author + body when
// adjacent and keep timestamps as separators.

function parseChatApp(tree: AXTree): string | null {
    const chunks: string[] = [];
    for (const n of tree.nodes) {
        if (n.role !== 'AXStaticText') continue;
        const t = n.text.trim();
        if (!t) continue;
        // Drop common chrome: single-char emoji reactions, "Sent",
        // "Delivered", "Read", pure timestamps.
        if (/^(Sent|Delivered|Read|Typing|Online|Offline|Just now)$/i.test(t)) continue;
        if (/^\d{1,2}:\d{2}(\s?(AM|PM))?$/i.test(t)) {
            chunks.push(`— ${t} —`);
            continue;
        }
        if (chunks[chunks.length - 1] === t) continue;
        chunks.push(t);
    }
    if (chunks.length === 0) return null;
    const body = chunks.join('\n');
    return body.length > 5000 ? body.slice(-5000) : body;
}

// ── Registry ───────────────────────────────────────────────────────

const PARSERS: Record<string, Parser> = {
    // Terminal emulators
    'com.googlecode.iterm2': parseTerminal,
    'com.mitchellh.ghostty': parseTerminal,
    'com.apple.Terminal': parseTerminal,
    'com.github.wez.wezterm': parseTerminal,
    'dev.warp.Warp-Stable': parseTerminal,
    'net.kovidgoyal.kitty': parseTerminal,
    'org.alacritty': parseTerminal,
    'co.zeit.hyper': parseTerminal,
    'org.tabby': parseTerminal,
    'com.raphaelamorim.rio': parseTerminal,
    'dev.commandline.waveterm': parseTerminal,

    // Web chat UIs (native wrappers)
    'com.openai.chat': parseWebChat, // ChatGPT Mac app
    'com.openai.codex': parseWebChat, // ChatGPT / Codex unified app
    'com.google.GeminiMacOS': parseWebChat,
    'com.anthropic.claudefordesktop': parseWebChat, // Claude Desktop

    // Messaging
    'com.apple.MobileSMS': parseChatApp, // Messages
    'com.tinyspeck.slackmacgap': parseChatApp, // Slack
    'com.hnc.Discord': parseChatApp, // Discord
    'ru.keepcoder.Telegram': parseChatApp, // Telegram
    'org.telegram.desktop': parseChatApp,
    'com.apple.iChat': parseChatApp, // legacy iMessage
    'com.tencent.xinWeChat': parseChatApp, // WeChat
    'com.electron.lark': parseChatApp, // Lark
    'com.bytedance.lark': parseChatApp, // Feishu
    'net.whatsapp.WhatsApp': parseChatApp,
    'com.microsoft.teams2': parseChatApp,
};

/**
 * Browser bundle IDs — when the frontmost app is one of these, the
 * parser pick also has to inspect the URL to pick the web-chat parser
 * (since the app itself is "Chrome" not "ChatGPT"). Handled at the
 * call site with `pickParserForBrowserUrl`.
 */
const BROWSER_BUNDLES = SCRIPTABLE_BROWSER_BUNDLE_IDS;

const WEB_CHAT_URL_PATTERNS = [
    /^https?:\/\/(www\.)?chatgpt\.com\//i,
    /^https?:\/\/(www\.)?chat\.openai\.com\//i,
    /^https?:\/\/claude\.ai\//i,
    /^https?:\/\/gemini\.google\.com\//i,
    /^https?:\/\/(www\.)?perplexity\.ai\//i,
];

export interface ParserPickInput {
    bundleId: string | null;
    url: string | null;
}

export function pickParser(input: ParserPickInput): Parser | null {
    if (input.bundleId && PARSERS[input.bundleId]) return PARSERS[input.bundleId];
    if (input.bundleId && BROWSER_BUNDLES.has(input.bundleId) && input.url) {
        if (WEB_CHAT_URL_PATTERNS.some(p => p.test(input.url!))) return parseWebChat;
    }
    return null;
}

// Re-exported for tests / ad-hoc use
export const parsers = {
    parseTerminal,
    parseWebChat,
    parseChatApp,
};
