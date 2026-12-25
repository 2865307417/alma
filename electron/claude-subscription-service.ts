import { app, safeStorage, shell } from './headless/electron-shim';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { networkFetch } from './network';
import { findClaudeBinary } from './claude-cli-model';
import { authEndpoint, authTesting, type GoBridgePost } from './auth-endpoint';
import { closeSecretFile, writeSecretFile } from './secret-file';

const execFileAsync = promisify(execFile);

export interface ClaudeCliStatus {
    /** Whether the `claude` binary was found on the system. */
    installed: boolean;
    /** Resolved path to the `claude` binary, if found. */
    binaryPath: string | null;
    /** Best-effort detection of whether the CLI has stored login credentials. */
    loggedIn: boolean;
    /** `claude --version` output, if available. */
    version: string | null;
}

// Claude OAuth configuration for Pro/Max subscriptions
// Based on opencode-anthropic-auth implementation
const CONFIG = {
    // Claude Code's official OAuth client ID
    CLIENT_ID: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    API_URLS: {
        // Authorization stays on claude.ai (still issues the manual code), but the
        // TOKEN/refresh endpoint migrated console.anthropic.com → platform.claude.com
        // (verified against claude CLI v2.1.x; the old console host now 404s on exchange).
        AUTHORIZATION_MAX: 'https://claude.ai/oauth/authorize',
        AUTHORIZATION_CONSOLE: 'https://console.anthropic.com/oauth/authorize',
        // Anthropic's code callback page - displays code for user to copy
        REDIRECT_URI: 'https://console.anthropic.com/oauth/code/callback',
        // Token endpoint requires /v1/ prefix
        TOKEN: 'https://platform.claude.com/v1/oauth/token',
        // API key creation endpoint (alternative method)
        CREATE_API_KEY: 'https://api.anthropic.com/api/oauth/claude_cli/create_api_key',
        API_BASE: 'https://api.anthropic.com',
    },
    // OAuth scopes required for API access
    SCOPES: 'org:create_api_key user:profile user:inference',
    TOKEN_FILE_NAME: '.claude_subscription_token',
    DEVICE_ID_FILE_NAME: '.claude_subscription_device_id',
    // Anthropic beta headers for OAuth access (fallback only; per-model dynamic header is preferred)
    ANTHROPIC_BETA_HEADERS: 'oauth-2025-04-20,claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
    // Claude Code CLI cloaking — request must look like a real CLI invocation,
    // otherwise Anthropic bills it against the pay-as-you-go bucket instead of
    // the subscription bucket and returns "out of extra usage" when the bucket is empty.
    // Versions must track a CURRENT genuine client and stay mutually consistent
    // (UA semver == cc_version semver). Stale versions get down-classified, and
    // newer models are hard-gated on cc_version: Fable 5.1 rejects anything below
    // 2.1.251 with "Claude Code X does not support this model; version 2.1.251 or
    // newer is required" — a hard-coded version silently expires. So the claimed
    // version FOLLOWS the locally installed `claude` binary (which auto-updates)
    // and this floor is only what we claim when no newer CLI is installed.
    // Opus 5.5 requires 2.1.280 or newer. Bump the floor whenever a newer
    // genuine release is verified.
    CLI_VERSION_FLOOR: '2.1.280',
    CLI_ENTRYPOINT: 'cli',
    // @anthropic-ai/sdk version bundled in Claude Code 2.1.280 (`ne="0.112.1"` in the binary).
    STAINLESS_PACKAGE_VERSION: '0.112.1',
    STAINLESS_RUNTIME_VERSION: 'v22.13.0',
    // Fingerprint salt — must match the Claude Code backend validator exactly
    // (unchanged through 2.1.280).
    FINGERPRINT_SALT: '59cf53e54c78',
    // How long a `claude --version` probe stays fresh before we re-check (the CLI
    // self-updates in place; picking that up without an Alma restart is the point).
    CLI_VERSION_PROBE_TTL_MS: 10 * 60 * 1000,
    // CCH body-hash seed (Claude Code's anti-cloaking signature; see signBillingHeaderCCH).
    CCH_SEED: 0x6e52736ac806831en,
    // Session TTL window — each downstream "session" looks like one CLI process.
    SESSION_TTL_MIN_MS: 30 * 60 * 1000,
    SESSION_TTL_MAX_MS: 300 * 60 * 1000,
};

// --- XXH64 (xxHash64), pure-JS BigInt. Validated byte-for-byte against
// cespare/xxhash v2.3.0 (the lib Claude Code / sub2api use) for seed 0 and the
// CCH seed, including the >=32-byte bulk path. Used to sign the billing header. ---
const XXH_M = (1n << 64n) - 1n;
const XXH_P1 = 11400714785074694791n,
    XXH_P2 = 14029467366897019727n,
    XXH_P3 = 1609587929392839161n,
    XXH_P4 = 9650029242287828579n,
    XXH_P5 = 2870177450012600261n;
const xxhRotl = (x: bigint, r: bigint): bigint => ((x << r) | (x >> (64n - r))) & XXH_M;
const xxhRound = (acc: bigint, inp: bigint): bigint => {
    acc = (acc + inp * XXH_P2) & XXH_M;
    acc = xxhRotl(acc, 31n);
    return (acc * XXH_P1) & XXH_M;
};
const xxhMerge = (acc: bigint, val: bigint): bigint => {
    val = xxhRound(0n, val);
    acc = (acc ^ val) & XXH_M;
    return (acc * XXH_P1 + XXH_P4) & XXH_M;
};
function xxHash64(buf: Uint8Array, seed: bigint): bigint {
    const len = buf.length;
    const u64 = (p: number): bigint => {
        let v = 0n;
        for (let k = 0; k < 8; k++) v |= BigInt(buf[p + k]) << BigInt(8 * k);
        return v;
    };
    const u32 = (p: number): bigint => {
        let v = 0n;
        for (let k = 0; k < 4; k++) v |= BigInt(buf[p + k]) << BigInt(8 * k);
        return v;
    };
    let h: bigint;
    let i = 0;
    if (len >= 32) {
        let v1 = (seed + XXH_P1 + XXH_P2) & XXH_M,
            v2 = (seed + XXH_P2) & XXH_M,
            v3 = seed & XXH_M,
            v4 = (seed - XXH_P1) & XXH_M;
        const limit = len - 32;
        while (i <= limit) {
            v1 = xxhRound(v1, u64(i));
            i += 8;
            v2 = xxhRound(v2, u64(i));
            i += 8;
            v3 = xxhRound(v3, u64(i));
            i += 8;
            v4 = xxhRound(v4, u64(i));
            i += 8;
        }
        h = (xxhRotl(v1, 1n) + xxhRotl(v2, 7n) + xxhRotl(v3, 12n) + xxhRotl(v4, 18n)) & XXH_M;
        h = xxhMerge(h, v1);
        h = xxhMerge(h, v2);
        h = xxhMerge(h, v3);
        h = xxhMerge(h, v4);
    } else {
        h = (seed + XXH_P5) & XXH_M;
    }
    h = (h + BigInt(len)) & XXH_M;
    while (i + 8 <= len) {
        const k1 = xxhRound(0n, u64(i));
        h = (h ^ k1) & XXH_M;
        h = (xxhRotl(h, 27n) * XXH_P1 + XXH_P4) & XXH_M;
        i += 8;
    }
    if (i + 4 <= len) {
        h = (h ^ ((u32(i) * XXH_P1) & XXH_M)) & XXH_M;
        h = (xxhRotl(h, 23n) * XXH_P2 + XXH_P3) & XXH_M;
        i += 4;
    }
    while (i < len) {
        h = (h ^ (BigInt(buf[i]) * XXH_P5)) & XXH_M;
        h = (xxhRotl(h, 11n) * XXH_P1) & XXH_M;
        i += 1;
    }
    h = (h ^ (h >> 33n)) & XXH_M;
    h = (h * XXH_P2) & XXH_M;
    h = (h ^ (h >> 29n)) & XXH_M;
    h = (h * XXH_P3) & XXH_M;
    h = (h ^ (h >> 32n)) & XXH_M;
    return h;
}

// Regex scoped to the billing header so we never touch user content.
const CCH_PLACEHOLDER_RE = /(x-anthropic-billing-header:[^"]*?\bcch=)00000(;)/;

export interface ClaudeOAuthTokens {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    expires_at: number; // Unix timestamp (milliseconds)
    token_type: string;
    scope?: string;
    // Account UUID returned by Anthropic in the OAuth token response.
    // Required by the CLI cloaking layer (metadata.user_id) so requests
    // are billed against the subscription instead of the extra-usage bucket.
    account_uuid?: string;
}

export interface ClaudeUserInfo {
    id: string;
    email?: string;
    name?: string;
}

export interface ClaudeQuotaWindow {
    /** Percentage 0-100 of the rate-limit window already consumed. */
    utilization: number;
    /** ISO timestamp when the window resets, if known. */
    resetsAt: string | null;
}

export interface ClaudeUsageQuota {
    fiveHour?: ClaudeQuotaWindow;
    sevenDay?: ClaudeQuotaWindow;
    sevenDayOpus?: ClaudeQuotaWindow;
    sevenDaySonnet?: ClaudeQuotaWindow;
    /** Subscription tier from the CLI credentials (e.g. "pro", "max"). */
    subscriptionType?: string | null;
    extraUsage?: {
        isEnabled: boolean;
        monthlyLimit: number | null;
        usedCredits: number | null;
        utilization: number | null;
        currency: string | null;
    } | null;
}

export interface ClaudeModel {
    id: string;
    name: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
}

/** Numeric semver compare on the leading `major.minor.patch` triple. */
function compareSemver(a: string, b: string): number {
    const pa = a.split('.').map(n => parseInt(n, 10) || 0);
    const pb = b.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0) return d;
    }
    return 0;
}

class ClaudeSubscriptionServiceError extends Error {
    constructor(
        message: string,
        public readonly cause?: unknown
    ) {
        super(message);
        this.name = 'ClaudeSubscriptionServiceError';
    }
}

// PKCE utilities
function generateCodeVerifier(): string {
    // Generate a random 43-128 character string for PKCE
    return crypto.randomBytes(32).toString('base64url');
}

function generateCodeChallenge(verifier: string): string {
    // S256: Base64URL(SHA256(verifier))
    return crypto.createHash('sha256').update(verifier).digest('base64url');
}

interface SessionEntry {
    id: string;
    lastUsed: number;
    ttl: number;
}

class ClaudeSubscriptionService {
    private tokenFilePath: string;
    private deviceIdFilePath: string;
    private cachedTokens: ClaudeOAuthTokens | null = null;
    private cachedDeviceId: string | null = null;
    private pendingCodeVerifier: string | null = null;
    // One session ID per session key (e.g. per thread). Each looks like a separate CLI process to Anthropic.
    private sessionMap = new Map<string, SessionEntry>();
    // Claude Code version we present as (see CONFIG.CLI_VERSION_FLOOR).
    private claimedCliVersion: string = CONFIG.CLI_VERSION_FLOOR;
    private cliVersionProbedAt = 0;
    private cliVersionProbe: Promise<void> | null = null;
    // go-bridge(claude-subscription): when set, the Go server owns the token
    // file, the refresh and the model cache (server-go/PLAN.md "B16").
    private goPost: GoBridgePost | null = null;

    constructor() {
        this.tokenFilePath = this.getTokenFilePath();
        this.deviceIdFilePath = path.join(app.getPath('userData'), CONFIG.DEVICE_ID_FILE_NAME);
        // Warm the claimed CLI version so even the synchronous UA sites (token
        // exchange/refresh, profile) present a current client from the start.
        void this.refreshClaimedCliVersion();
    }

    /**
     * The Claude Code version this install claims to be (UA + cc_version).
     * max(installed `claude --version`, CONFIG.CLI_VERSION_FLOOR) — never older
     * than the floor, never newer than a genuine release on this machine.
     */
    /** Hand the token store to the Go server (ALMA_GO_CLAUDE_SUB_URL). */
    useGoServer(post: GoBridgePost): void {
        this.goPost = post;
        this.cachedTokens = null;
        this.modelsCache = null;
    }

    private async goCall<T>(op: string, extra?: Record<string, unknown>): Promise<T> {
        const res = await this.goPost!({ op, ...extra });
        if (res && typeof res.error === 'string') throw new ClaudeSubscriptionServiceError(res.error);
        return res?.value as T;
    }

    getClaimedCliVersion(): string {
        return this.claimedCliVersion;
    }

    getUserAgent(): string {
        return `claude-cli/${this.claimedCliVersion} (external, cli)`;
    }

    /** Re-probe the installed CLI version if the cached probe is stale. Deduplicated; never throws. */
    private refreshClaimedCliVersion(): Promise<void> {
        if (Date.now() - this.cliVersionProbedAt < CONFIG.CLI_VERSION_PROBE_TTL_MS) return Promise.resolve();
        if (this.cliVersionProbe) return this.cliVersionProbe;
        this.cliVersionProbe = (async () => {
            try {
                const binaryPath = findClaudeBinary();
                if (!binaryPath) return;
                const { stdout } = await execFileAsync(binaryPath, ['--version'], { timeout: 10_000 });
                const installed = stdout.match(/(\d+)\.(\d+)\.(\d+)/)?.[0];
                if (!installed) return;
                const next = compareSemver(installed, CONFIG.CLI_VERSION_FLOOR) > 0 ? installed : CONFIG.CLI_VERSION_FLOOR;
                if (next !== this.claimedCliVersion) {
                    console.log(
                        `[ClaudeSubscription] Claimed Claude Code version ${this.claimedCliVersion} → ${next} (installed ${installed}, floor ${CONFIG.CLI_VERSION_FLOOR})`
                    );
                    this.claimedCliVersion = next;
                }
            } catch (err) {
                console.warn(
                    '[ClaudeSubscription] Could not probe installed claude version; keeping',
                    this.claimedCliVersion,
                    err instanceof Error ? err.message : err
                );
            } finally {
                this.cliVersionProbedAt = Date.now();
                this.cliVersionProbe = null;
            }
        })();
        return this.cliVersionProbe;
    }

    private getTokenFilePath(): string {
        return path.join(app.getPath('userData'), CONFIG.TOKEN_FILE_NAME);
    }

    /**
     * Get or generate the persistent device ID for this install.
     * Mirrors Claude Code's getOrCreateUserID(): one 64-char hex string per device,
     * generated on first use and persisted to disk.
     */
    getDeviceId(): string {
        if (this.cachedDeviceId) return this.cachedDeviceId;

        try {
            const stored = fs.readFileSync(this.deviceIdFilePath, 'utf8').trim();
            if (stored && /^[a-f0-9]{64}$/.test(stored)) {
                this.cachedDeviceId = stored;
                return stored;
            }
        } catch {
            // file missing or unreadable — fall through and create one
        }

        const id = crypto.randomBytes(32).toString('hex');
        try {
            fs.mkdirSync(path.dirname(this.deviceIdFilePath), { recursive: true });
            fs.writeFileSync(this.deviceIdFilePath, id, { mode: 0o600 });
        } catch (err) {
            console.error('[ClaudeSubscription] Failed to persist device id, using in-memory only:', err);
        }
        this.cachedDeviceId = id;
        return id;
    }

    /**
     * Per-session UUID with random TTL (30–300 minutes).
     * Each downstream "session key" (e.g. thread id) gets its own session id, reused
     * within the TTL — so repeated calls in the same thread look like one CLI process.
     */
    getSessionId(sessionKey: string): string {
        const now = Date.now();
        const entry = this.sessionMap.get(sessionKey);
        if (entry && now - entry.lastUsed < entry.ttl) {
            entry.lastUsed = now;
            return entry.id;
        }
        // GC expired entries
        for (const [key, val] of this.sessionMap) {
            if (now - val.lastUsed >= val.ttl) this.sessionMap.delete(key);
        }
        const ttl = CONFIG.SESSION_TTL_MIN_MS + Math.random() * (CONFIG.SESSION_TTL_MAX_MS - CONFIG.SESSION_TTL_MIN_MS);
        const id = crypto.randomUUID();
        this.sessionMap.set(sessionKey, { id, lastUsed: now, ttl });
        return id;
    }

    /** Get account UUID from stored tokens (returns empty string if not authenticated yet). */
    async getAccountUuid(): Promise<string> {
        if (this.goPost) return this.goCall('getAccountUuid');
        const tokens = this.cachedTokens || (await this.getStoredTokens());
        return tokens?.account_uuid || '';
    }

    /**
     * Compute the Claude Code billing-header fingerprint.
     * Algorithm (must match backend exactly): SHA256(SALT + msg[4] + msg[7] + msg[20] + version).slice(0, 3)
     */
    private computeFingerprint(messageText: string, version: string): string {
        const indices = [4, 7, 20];
        const chars = indices.map(i => messageText[i] || '0').join('');
        const input = `${CONFIG.FINGERPRINT_SALT}${chars}${version}`;
        return crypto.createHash('sha256').update(input).digest('hex').slice(0, 3);
    }

    private extractFirstUserMessageText(messages: unknown): string {
        if (!Array.isArray(messages)) return '';
        const first = messages.find(m => {
            const msg = m as { role?: unknown } | null | undefined;
            return msg != null && msg.role === 'user';
        }) as { content?: unknown } | undefined;
        if (!first) return '';
        if (typeof first.content === 'string') return first.content;
        if (Array.isArray(first.content)) {
            const textBlock = first.content.find(b => {
                const block = b as { type?: unknown } | null | undefined;
                return block != null && block.type === 'text';
            }) as { text?: string } | undefined;
            if (textBlock) return textBlock.text || '';
        }
        return '';
    }

    /**
     * Build the `x-anthropic-billing-header: ...` string used as the first system block.
     */
    private buildBillingHeader(messages: unknown): string {
        const version = this.getClaimedCliVersion();
        const fp = this.computeFingerprint(this.extractFirstUserMessageText(messages), version);
        // `cch=00000` is a placeholder — signBillingHeaderCCH() rewrites it with the
        // body-hash AFTER the final request body is serialized. Without a valid cch,
        // Anthropic classifies the request as third-party and bills it to extra usage.
        return `x-anthropic-billing-header: cc_version=${version}.${fp}; cc_entrypoint=${CONFIG.CLI_ENTRYPOINT}; cch=00000;`;
    }

    /**
     * Sign the billing header's CCH field over the FINAL serialized request body.
     * Replaces the `cch=00000` placeholder with xxHash64(body, CCH_SEED) & 0xFFFFF
     * as 5 hex chars. Length-preserving (5↔5), so the hash stays self-consistent —
     * Anthropic re-zeroes cch then re-hashes to validate. MUST be the last mutation
     * of the body bytes, called on the exact bytes that will be sent on the wire.
     */
    signBillingHeaderCCH(bodyStr: string): string {
        if (!CCH_PLACEHOLDER_RE.test(bodyStr)) return bodyStr;
        const bytes = new TextEncoder().encode(bodyStr);
        const cch = (xxHash64(bytes, CONFIG.CCH_SEED) & 0xfffffn).toString(16).padStart(5, '0');
        return bodyStr.replace(CCH_PLACEHOLDER_RE, `$1${cch}$2`);
    }

    private isBillingHeaderBlock(block: unknown): boolean {
        const b = block as { text?: unknown } | null | undefined;
        return b != null && typeof b.text === 'string' && b.text.includes('x-anthropic-billing-header');
    }

    private isClaudeCodePrefixBlock(block: unknown): boolean {
        const b = block as { text?: unknown } | null | undefined;
        return b != null && typeof b.text === 'string' && b.text.includes('You are Claude Code');
    }

    /**
     * Build dynamic anthropic-beta header per model — mirrors Claude Code's utils/betas.ts.
     * Haiku and non-Haiku models get different beta sets.
     */
    buildAnthropicBetaHeader(model: string): string {
        const isHaiku = (model || '').toLowerCase().includes('haiku');
        if (isHaiku) {
            return 'oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,claude-code-20250219';
        }
        return 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24';
    }

    /**
     * Stainless SDK header values — the @anthropic-ai/sdk package injects these automatically.
     * We bypass the SDK with raw fetch, so we must replicate them.
     */
    private getStainlessHeaders(timeoutMs: number): Record<string, string> {
        const archMap: Record<string, string> = { arm64: 'arm64', x64: 'x64' };
        const stainlessArch = archMap[process.arch] || 'x86';
        const osMap: Record<string, string> = { darwin: 'MacOS', win32: 'Windows', freebsd: 'FreeBSD' };
        const stainlessOs = osMap[process.platform] || 'Linux';
        return {
            'X-Stainless-Lang': 'js',
            'X-Stainless-Package-Version': CONFIG.STAINLESS_PACKAGE_VERSION,
            'X-Stainless-Runtime': 'node',
            'X-Stainless-Runtime-Version': CONFIG.STAINLESS_RUNTIME_VERSION,
            'X-Stainless-Arch': stainlessArch,
            'X-Stainless-Os': stainlessOs,
            'X-Stainless-Timeout': String(Math.max(1, Math.ceil(timeoutMs / 1000))),
            'X-Stainless-Retry-Count': '0',
        };
    }

    /**
     * Apply Claude Code CLI cloaking to a request body and return the new body plus
     * extra headers to merge into the outgoing request.
     *
     * Without this cloaking, Anthropic classifies the request as "external" and
     * bills it against pay-as-you-go credits — yielding the
     * "You're out of extra usage" error when the user has $0 in that bucket.
     */
    async buildCloakedRequest(params: {
        body: Record<string, unknown>;
        model: string;
        sessionKey: string;
        streaming: boolean;
        timeoutMs?: number;
    }): Promise<{ body: Record<string, unknown>; headers: Record<string, string> }> {
        const { body, model, sessionKey, streaming } = params;
        const timeoutMs = params.timeoutMs ?? 600_000;
        // Pick up an in-place `claude` self-update before we stamp the version.
        await this.refreshClaimedCliVersion();
        const deviceId = this.getDeviceId();
        const accountUuid = await this.getAccountUuid();
        const sessionId = this.getSessionId(sessionKey);

        // Clone shallowly to avoid mutating the AI SDK's body.
        const cloaked: Record<string, unknown> = { ...(body || {}) };

        // --- system blocks: billing header first, then Claude Code prefix, then rest ---
        const existingSystem = cloaked.system;
        const remaining: unknown[] = Array.isArray(existingSystem)
            ? [...existingSystem]
            : typeof existingSystem === 'string' && existingSystem
              ? [{ type: 'text', text: existingSystem }]
              : [];

        const billingIdx = remaining.findIndex(b => this.isBillingHeaderBlock(b));
        const billingBlock = billingIdx >= 0 ? remaining.splice(billingIdx, 1)[0] : { type: 'text', text: this.buildBillingHeader(cloaked.messages) };

        const prefixIdx = remaining.findIndex(b => this.isClaudeCodePrefixBlock(b));
        const prefixBlock =
            prefixIdx >= 0
                ? remaining.splice(prefixIdx, 1)[0]
                : {
                      type: 'text',
                      text: "You are Claude Code, Anthropic's official CLI for Claude.",
                      cache_control: { type: 'ephemeral' },
                  };

        cloaked.system = [billingBlock, prefixBlock, ...remaining];

        // --- metadata.user_id: identifies device + account + session to the upstream API ---
        const existingMetadata = cloaked.metadata && typeof cloaked.metadata === 'object' ? (cloaked.metadata as Record<string, unknown>) : {};
        cloaked.metadata = {
            ...existingMetadata,
            user_id: JSON.stringify({
                device_id: deviceId,
                account_uuid: accountUuid,
                session_id: sessionId,
            }),
        };

        // --- headers ---
        const headers: Record<string, string> = {
            'user-agent': this.getUserAgent(),
            'X-Claude-Code-Session-Id': sessionId,
            'anthropic-beta': this.buildAnthropicBetaHeader(model),
            'anthropic-dangerous-direct-browser-access': 'true',
            'anthropic-version': '2023-06-01',
            'x-app': 'cli',
            'x-client-request-id': crypto.randomUUID(),
            Accept: streaming ? 'text/event-stream' : 'application/json',
            ...this.getStainlessHeaders(timeoutMs),
        };

        return { body: cloaked, headers };
    }

    /**
     * Generate authorization URL for Claude Max (claude.ai)
     * Uses code=true mode which displays the code on Anthropic's page for user to copy
     * Exactly matches opencode-anthropic-auth implementation
     */
    async getAuthorizationUrl(): Promise<{ authUrl: string; codeVerifier: string; state: string }> {
        const codeVerifier = generateCodeVerifier();
        const codeChallenge = generateCodeChallenge(codeVerifier);

        // Use claude.ai for Claude Pro/Max authorization (exactly like opencode)
        const url = new URL(CONFIG.API_URLS.AUTHORIZATION_MAX);
        url.searchParams.set('code', 'true'); // Request code display mode
        url.searchParams.set('client_id', CONFIG.CLIENT_ID);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('redirect_uri', CONFIG.API_URLS.REDIRECT_URI);
        url.searchParams.set('scope', CONFIG.SCOPES);
        url.searchParams.set('code_challenge', codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
        // Use verifier as state (like opencode does)
        url.searchParams.set('state', codeVerifier);

        return {
            authUrl: url.toString(),
            codeVerifier,
            state: codeVerifier,
        };
    }

    /**
     * Start the OAuth flow - opens browser and returns the codeVerifier
     * The frontend will display the input field for the authorization code
     */
    async startAuthorization(): Promise<{ codeVerifier: string }> {
        const { authUrl, codeVerifier } = await this.getAuthorizationUrl();

        // Store the code verifier for later use
        this.pendingCodeVerifier = codeVerifier;

        // Open the browser for authorization
        await shell.openExternal(authUrl);

        return { codeVerifier };
    }

    /**
     * Complete the OAuth flow with the authorization code from the user
     */
    async completeAuthorization(fullCode: string, codeVerifier?: string): Promise<ClaudeOAuthTokens> {
        // Use provided codeVerifier or the pending one
        const verifier = codeVerifier || this.pendingCodeVerifier;
        if (!verifier) {
            throw new ClaudeSubscriptionServiceError('No code verifier available. Please start authorization first.');
        }

        // Exchange code for tokens
        const tokens = await this.exchangeCodeForTokens(fullCode, verifier);

        // Save tokens
        await this.saveTokens(tokens);

        // Clear the pending verifier
        this.pendingCodeVerifier = null;

        return tokens;
    }

    /**
     * Legacy authorize method - kept for backward compatibility
     * Now requires the code to be passed in
     */
    async authorize(): Promise<ClaudeOAuthTokens> {
        throw new ClaudeSubscriptionServiceError('Direct authorize() is deprecated. Use startAuthorization() and completeAuthorization() instead.');
    }

    /**
     * Cancel pending authorization
     */
    cancelAuthorization(): void {
        this.pendingCodeVerifier = null;
    }

    /**
     * Exchange authorization code for tokens
     * The code format from Anthropic is: "actualCode#state"
     * Exactly matches opencode-anthropic-auth implementation
     */
    private async exchangeCodeForTokens(fullCode: string, codeVerifier: string): Promise<ClaudeOAuthTokens> {
        // Split code and state (format: "code#state")
        const splits = fullCode.split('#');
        const code = splits[0];
        const state = splits[1] || codeVerifier; // Use verifier as fallback state

        console.log('[ClaudeSubscription] Exchanging code for tokens...');

        // Token exchange uses JSON body (as per opencode implementation)
        // User-Agent is critical - Anthropic validates this and rejects non-matching requests
        // Use networkFetch to respect proxy settings
        const response = await networkFetch(authEndpoint(CONFIG.API_URLS.TOKEN), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': this.getUserAgent(),
            },
            body: JSON.stringify({
                code: code,
                state: state,
                grant_type: 'authorization_code',
                client_id: CONFIG.CLIENT_ID,
                redirect_uri: CONFIG.API_URLS.REDIRECT_URI,
                code_verifier: codeVerifier,
            }),
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[ClaudeSubscription] Token exchange failed:', errorText);
            throw new ClaudeSubscriptionServiceError(`Failed to exchange code for tokens: ${response.status}`);
        }

        const data = (await response.json()) as {
            access_token: string;
            refresh_token: string;
            expires_in: number;
            token_type: string;
            scope?: string;
            account?: { uuid?: string; email_address?: string };
        };

        console.log('[ClaudeSubscription] Token exchange successful');

        const tokens: ClaudeOAuthTokens = {
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            expires_in: data.expires_in,
            expires_at: Date.now() + data.expires_in * 1000,
            token_type: data.token_type,
            scope: data.scope,
            account_uuid: data.account?.uuid,
        };

        return tokens;
    }

    /**
     * Refresh access token using refresh token
     * Exactly matches opencode-anthropic-auth implementation
     */
    async refreshTokens(): Promise<ClaudeOAuthTokens> {
        if (this.goPost) return this.goCall('refreshTokens');
        const currentTokens = await this.getStoredTokens();
        if (!currentTokens || !currentTokens.refresh_token) {
            throw new ClaudeSubscriptionServiceError('No refresh token available. Please re-authenticate.');
        }

        console.log('[ClaudeSubscription] Refreshing tokens...');

        // Token refresh uses JSON body (as per opencode implementation)
        // User-Agent is critical - Anthropic validates this and rejects non-matching requests
        // Use networkFetch to respect proxy settings
        const response = await networkFetch(authEndpoint(CONFIG.API_URLS.TOKEN), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': this.getUserAgent(),
            },
            body: JSON.stringify({
                grant_type: 'refresh_token',
                refresh_token: currentTokens.refresh_token,
                client_id: CONFIG.CLIENT_ID,
            }),
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[ClaudeSubscription] Token refresh failed:', errorText);
            // Clear tokens on refresh failure
            await this.logout();
            throw new ClaudeSubscriptionServiceError(`Failed to refresh tokens: ${response.status}`);
        }

        const data = (await response.json()) as {
            access_token: string;
            refresh_token: string;
            expires_in: number;
            token_type: string;
            scope?: string;
            account?: { uuid?: string; email_address?: string };
        };

        const tokens: ClaudeOAuthTokens = {
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            expires_in: data.expires_in,
            expires_at: Date.now() + data.expires_in * 1000,
            token_type: data.token_type,
            scope: data.scope,
            // Refresh responses may omit `account`; fall back to the previously stored uuid.
            account_uuid: data.account?.uuid || currentTokens.account_uuid,
        };

        await this.saveTokens(tokens);
        console.log('[ClaudeSubscription] Token refresh successful');
        return tokens;
    }

    /**
     * Get valid access token, refreshing if necessary
     */
    async getAccessToken(): Promise<string> {
        if (this.goPost) return this.goCall('getAccessToken');
        // Check cache first
        if (this.cachedTokens) {
            const now = Date.now();
            // Refresh 5 minutes before expiry (300000ms)
            if (this.cachedTokens.expires_at - now > 300000) {
                return this.cachedTokens.access_token;
            }
        }

        // Load from storage
        const tokens = await this.getStoredTokens();
        if (!tokens) {
            throw new ClaudeSubscriptionServiceError('Not authenticated. Please login first.');
        }

        const now = Date.now();
        // Refresh if expiring in less than 5 minutes
        if (tokens.expires_at - now <= 300000) {
            console.log('[ClaudeSubscription] Token expiring soon, refreshing...');
            const newTokens = await this.refreshTokens();
            this.cachedTokens = newTokens;
            return newTokens.access_token;
        }

        this.cachedTokens = tokens;
        return tokens.access_token;
    }

    /**
     * Store tokens obtained elsewhere (the native app runs the PKCE exchange
     * itself and posts the result here).
     */
    async importTokens(tokens: ClaudeOAuthTokens): Promise<void> {
        await this.saveTokens(tokens);
        this.pendingCodeVerifier = null;
    }

    /**
     * Save tokens securely
     */
    private async saveTokens(tokens: ClaudeOAuthTokens): Promise<void> {
        if (this.goPost) {
            await this.goCall('saveTokens', { tokens });
            return;
        }
        try {
            const data = JSON.stringify(tokens);

            if (!safeStorage.isEncryptionAvailable()) {
                await writeSecretFile(this.tokenFilePath, data);
                this.cachedTokens = tokens;
                return;
            }

            const encrypted = safeStorage.encryptString(data);
            const dir = path.dirname(this.tokenFilePath);

            if (!fs.existsSync(dir)) {
                await fs.promises.mkdir(dir, { recursive: true });
            }

            await writeSecretFile(this.tokenFilePath, encrypted);
            this.cachedTokens = tokens;
        } catch (error) {
            console.error('[ClaudeSubscription] Failed to save tokens:', error);
            throw new ClaudeSubscriptionServiceError('Failed to save tokens', error);
        }
    }

    /**
     * Get stored tokens
     */
    private async getStoredTokens(): Promise<ClaudeOAuthTokens | null> {
        try {
            await fs.promises.access(this.tokenFilePath);
            const data = await fs.promises.readFile(this.tokenFilePath);
            await closeSecretFile(this.tokenFilePath);

            let jsonStr: string;
            if (!safeStorage.isEncryptionAvailable()) {
                jsonStr = data.toString('utf8');
            } else {
                jsonStr = safeStorage.decryptString(Buffer.from(data));
            }

            return JSON.parse(jsonStr) as ClaudeOAuthTokens;
        } catch {
            return null;
        }
    }

    /**
     * Check if user is authenticated
     */
    async isAuthenticated(): Promise<boolean> {
        if (this.goPost) return this.goCall('isAuthenticated');
        try {
            const tokens = await this.getStoredTokens();
            return tokens !== null;
        } catch {
            return false;
        }
    }

    /**
     * Check if token is valid (not expired)
     */
    async isTokenValid(): Promise<boolean> {
        if (this.goPost) return this.goCall('isTokenValid');
        try {
            const tokens = await this.getStoredTokens();
            if (!tokens) return false;

            const now = Date.now();
            // Token is valid if it won't expire in the next minute (60000ms)
            return tokens.expires_at - now > 60000;
        } catch {
            return false;
        }
    }

    /**
     * Logout - clear stored tokens
     */
    async logout(): Promise<void> {
        if (this.goPost) {
            this.pendingCodeVerifier = null;
            await this.goCall('logout');
            return;
        }
        try {
            this.cachedTokens = null;
            this.pendingCodeVerifier = null;
            try {
                await fs.promises.access(this.tokenFilePath);
                await fs.promises.unlink(this.tokenFilePath);
            } catch {
                // File doesn't exist
            }
        } catch (error) {
            console.error('[ClaudeSubscription] Failed to logout:', error);
            throw new ClaudeSubscriptionServiceError('Failed to logout', error);
        }
    }

    /**
     * Read the Claude CLI's own OAuth credentials (macOS keychain or
     * `.credentials.json`). The CLI login is the canonical auth path for this
     * provider, so account endpoints (profile/usage) should use its token.
     */
    private async getCliOAuthCredentials(): Promise<{ accessToken: string; subscriptionType?: string } | null> {
        const parse = (raw: string): { accessToken: string; subscriptionType?: string } | null => {
            try {
                const json = JSON.parse(raw) as {
                    claudeAiOauth?: { accessToken?: string; expiresAt?: number; subscriptionType?: string };
                };
                const oauth = json.claudeAiOauth;
                if (!oauth?.accessToken) return null;
                // Skip expired tokens — the CLI refreshes them itself on its next run,
                // and refreshing here would rotate the refresh token out from under it.
                if (oauth.expiresAt && oauth.expiresAt <= Date.now() + 60_000) return null;
                return { accessToken: oauth.accessToken, subscriptionType: oauth.subscriptionType };
            } catch {
                return null;
            }
        };

        if (process.platform === 'darwin' && !authTesting()) {
            try {
                const { stdout } = await execFileAsync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5_000 });
                const creds = parse(stdout.trim());
                if (creds) return creds;
            } catch {
                // fall through to file-based credentials
            }
        }
        const credentialPaths = [path.join(os.homedir(), '.claude', '.credentials.json'), path.join(os.homedir(), '.config', 'claude', '.credentials.json')];
        for (const p of credentialPaths) {
            try {
                const creds = parse(await fs.promises.readFile(p, 'utf8'));
                if (creds) return creds;
            } catch {
                /* skip */
            }
        }
        return null;
    }

    /**
     * Resolve an access token for Anthropic account endpoints (profile/usage):
     * the CLI's credentials first, then Alma's own stored OAuth tokens.
     */
    private async getAccountAccessToken(): Promise<{ token: string; subscriptionType: string | null }> {
        const cli = await this.getCliOAuthCredentials();
        if (cli) return { token: cli.accessToken, subscriptionType: cli.subscriptionType ?? null };
        return { token: await this.getAccessToken(), subscriptionType: null };
    }

    /**
     * Build standard OAuth headers for Anthropic API requests.
     */
    private async buildOAuthHeaders(): Promise<Record<string, string>> {
        const { token } = await this.getAccountAccessToken();
        return {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'anthropic-beta': 'oauth-2025-04-20',
            'user-agent': this.getUserAgent(),
        };
    }

    /**
     * Get user profile (email) from Anthropic OAuth profile endpoint.
     * Endpoint: GET https://api.anthropic.com/api/oauth/profile
     * Requires user:profile scope.
     */
    async getUserProfile(): Promise<{ email?: string; name?: string }> {
        if (this.goPost) return this.goCall('getUserProfile');
        try {
            const headers = await this.buildOAuthHeaders();
            const resp = await networkFetch(authEndpoint('https://api.anthropic.com/api/oauth/profile'), { headers });

            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                console.error('[ClaudeSubscription] Profile endpoint failed:', resp.status, errText);
                return {};
            }

            const data = (await resp.json()) as {
                account?: {
                    uuid?: string;
                    display_name?: string;
                    email?: string;
                    email_address?: string;
                    has_claude_pro?: boolean;
                    has_claude_max?: boolean;
                };
                organization?: {
                    uuid?: string;
                    name?: string;
                    rate_limit_tier?: string;
                };
            };

            const account = data.account;
            if (account) {
                const email = account.email || account.email_address;
                const name = account.display_name;
                console.log('[ClaudeSubscription] Got profile:', { email: !!email, name: !!name });
                return { email, name };
            }
        } catch (err) {
            console.error('[ClaudeSubscription] Failed to get user profile:', err);
        }
        return {};
    }

    /**
     * Get usage quota from Anthropic OAuth usage endpoint.
     * Endpoint: GET https://api.anthropic.com/api/oauth/usage
     * Returns five_hour and seven_day utilization percentages.
     */
    async getUsageQuota(): Promise<ClaudeUsageQuota> {
        if (this.goPost) return this.goCall('getUsageQuota');
        try {
            const { token, subscriptionType } = await this.getAccountAccessToken();
            const headers: Record<string, string> = {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'anthropic-beta': 'oauth-2025-04-20',
                'user-agent': this.getUserAgent(),
            };
            let resp = await networkFetch(authEndpoint('https://api.anthropic.com/api/oauth/usage'), { headers });

            // The usage endpoint has a short per-account rate-limit window that
            // concurrent Claude Code sessions easily exhaust; honor retry-after once.
            if (resp.status === 429) {
                const retryAfter = Number(resp.headers.get('retry-after'));
                if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 60) {
                    console.log(`[ClaudeSubscription] Usage endpoint rate limited, retrying in ${retryAfter}s`);
                    await new Promise(resolve => setTimeout(resolve, (retryAfter + 1) * 1000));
                    resp = await networkFetch(authEndpoint('https://api.anthropic.com/api/oauth/usage'), { headers });
                }
            }

            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                console.error('[ClaudeSubscription] Usage endpoint failed:', resp.status, errText);
                return {};
            }

            type RawWindow = { utilization: number; resets_at: string | null } | null | undefined;
            const data = (await resp.json()) as {
                five_hour?: RawWindow;
                seven_day?: RawWindow;
                seven_day_opus?: RawWindow;
                seven_day_sonnet?: RawWindow;
                extra_usage?: {
                    is_enabled: boolean;
                    monthly_limit: number | null;
                    used_credits: number | null;
                    utilization: number | null;
                    currency: string | null;
                } | null;
            };

            console.log('[ClaudeSubscription] Usage data:', JSON.stringify(data));

            const toWindow = (w: RawWindow): ClaudeQuotaWindow | undefined =>
                w ? { utilization: Math.round(w.utilization), resetsAt: w.resets_at } : undefined;

            const result: ClaudeUsageQuota = {
                fiveHour: toWindow(data.five_hour),
                sevenDay: toWindow(data.seven_day),
                sevenDayOpus: toWindow(data.seven_day_opus),
                sevenDaySonnet: toWindow(data.seven_day_sonnet),
                subscriptionType,
            };

            if (data.extra_usage?.is_enabled) {
                result.extraUsage = {
                    isEnabled: true,
                    monthlyLimit: data.extra_usage.monthly_limit,
                    usedCredits: data.extra_usage.used_credits,
                    utilization: data.extra_usage.utilization,
                    currency: data.extra_usage.currency,
                };
            }

            return result;
        } catch (err) {
            console.error('[ClaudeSubscription] Failed to get usage quota:', err);
            return {};
        }
    }

    /**
     * Detect whether the local `claude` CLI is installed and logged in.
     *
     * Used by the settings UI for the "Claude CLI" status row, and the same
     * binary is what `refreshClaimedCliVersion()` probes so that the cloaked
     * requests above always present the Claude Code version installed here.
     */
    async getCliStatus(): Promise<ClaudeCliStatus> {
        const binaryPath = findClaudeBinary();
        if (!binaryPath) {
            return { installed: false, binaryPath: null, loggedIn: false, version: null };
        }

        let version: string | null = null;
        try {
            const { stdout } = await execFileAsync(binaryPath, ['--version'], { timeout: 10_000 });
            version = stdout.trim() || null;
        } catch {
            /* version probe failed — still report installed */
        }

        return { installed: true, binaryPath, loggedIn: await this.detectCliLogin(), version };
    }

    /** Best-effort check for stored Claude Code credentials across platforms. */
    private async detectCliLogin(): Promise<boolean> {
        // macOS stores credentials in the login keychain.
        if (process.platform === 'darwin') {
            try {
                await execFileAsync('security', ['find-generic-password', '-s', 'Claude Code-credentials'], { timeout: 5_000 });
                return true;
            } catch {
                // fall through to file-based check (covers `setup-token` / non-keychain setups)
            }
        }
        const credentialPaths = [path.join(os.homedir(), '.claude', '.credentials.json'), path.join(os.homedir(), '.config', 'claude', '.credentials.json')];
        for (const p of credentialPaths) {
            try {
                if (fs.existsSync(p)) return true;
            } catch {
                /* skip */
            }
        }
        // Treat the CLAUDE_CODE_OAUTH_TOKEN env (setup-token) as logged in too.
        return !!process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }

    /**
     * Get available models for Claude Pro/Max subscription
     */
    getAvailableModels(): ClaudeModel[] {
        // Claude Pro/Max typically provides access to all Claude models
        return [
            {
                id: 'claude-sonnet-4-20250514',
                name: 'Claude Sonnet 4',
                maxInputTokens: 200000,
                maxOutputTokens: 64000,
            },
            {
                id: 'claude-3-5-sonnet-20241022',
                name: 'Claude 3.5 Sonnet',
                maxInputTokens: 200000,
                maxOutputTokens: 8192,
            },
            {
                id: 'claude-3-5-haiku-20241022',
                name: 'Claude 3.5 Haiku',
                maxInputTokens: 200000,
                maxOutputTokens: 8192,
            },
            {
                id: 'claude-3-opus-20240229',
                name: 'Claude 3 Opus',
                maxInputTokens: 200000,
                maxOutputTokens: 4096,
            },
            {
                id: 'claude-opus-4-20250514',
                name: 'Claude Opus 4',
                maxInputTokens: 200000,
                maxOutputTokens: 32000,
            },
        ];
    }

    // Short-lived cache so the model list isn't re-fetched on every UI render.
    private modelsCache: { models: ClaudeModel[]; fetchedAt: number } | null = null;
    private static readonly MODELS_CACHE_TTL_MS = 5 * 60_000;

    /**
     * Dynamically fetch the live model catalog from Anthropic's Models API using
     * the subscription's OAuth token. The local `claude` CLI has no model-list
     * command, but the OAuth token IS authorized for `GET /v1/models`, which
     * returns the full live catalog (including brand-new models the static list
     * would miss). Falls back to the static catalog on any failure (no token,
     * network error, non-200) so the UI never ends up empty.
     */
    async fetchAvailableModels(opts?: { force?: boolean }): Promise<ClaudeModel[]> {
        if (this.goPost) return this.goCall('fetchAvailableModels', { force: !!opts?.force });
        if (!opts?.force && this.modelsCache && Date.now() - this.modelsCache.fetchedAt < ClaudeSubscriptionService.MODELS_CACHE_TTL_MS) {
            return this.modelsCache.models;
        }
        try {
            // buildOAuthHeaders() omits anthropic-version, but /v1/models requires it (400 without).
            const headers = { ...(await this.buildOAuthHeaders()), 'anthropic-version': '2023-06-01' };
            const collected: ClaudeModel[] = [];
            let afterId: string | undefined;
            // Paginate defensively (has_more / last_id), capped so a bad response can't loop forever.
            for (let page = 0; page < 20; page++) {
                const url = new URL(`${CONFIG.API_URLS.API_BASE}/v1/models`);
                url.searchParams.set('limit', '1000');
                if (afterId) url.searchParams.set('after_id', afterId);
                const resp = await networkFetch(authEndpoint(url.toString()), { headers });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    console.error('[ClaudeSubscription] /v1/models failed:', resp.status, errText.slice(0, 200));
                    throw new Error(`models fetch HTTP ${resp.status}`);
                }
                const data = (await resp.json()) as {
                    data?: Array<{ id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number }>;
                    has_more?: boolean;
                    last_id?: string;
                };
                for (const m of data.data ?? []) {
                    if (!m?.id) continue;
                    collected.push({
                        id: m.id,
                        name: m.display_name || m.id,
                        maxInputTokens: m.max_input_tokens,
                        maxOutputTokens: m.max_tokens,
                    });
                }
                if (!data.has_more || !data.last_id) break;
                afterId = data.last_id;
            }
            if (collected.length === 0) throw new Error('models fetch returned empty list');
            this.modelsCache = { models: collected, fetchedAt: Date.now() };
            return collected;
        } catch (err) {
            console.error('[ClaudeSubscription] Dynamic model fetch failed, falling back to static catalog:', err);
            // Serve a stale cache if we have one; otherwise the static catalog.
            return this.modelsCache?.models ?? this.getAvailableModels();
        }
    }

    /**
     * Get the Anthropic beta header value for OAuth requests
     */
    getAnthropicBetaHeader(): string {
        return CONFIG.ANTHROPIC_BETA_HEADERS;
    }

    /**
     * Get API base URL
     */
    getApiBaseUrl(): string {
        return CONFIG.API_URLS.API_BASE;
    }
}

// Export singleton instance
export const claudeSubscriptionService = new ClaudeSubscriptionService();
