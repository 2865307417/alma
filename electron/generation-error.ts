import { fatalProviderError, usageLimitResetFromText } from './retry-classify';
export interface PublicGenerationError {
    message: string;
    statusCode?: number;
    type?: string;
    code?: string;
    retryable?: boolean;
    responseBody?: string;
    /**
     * When a rate/usage limit lifts (ISO time), read from the provider's
     * Retry-After / x-ratelimit-reset-* / anthropic-ratelimit-*-reset
     * headers or a Google RetryInfo retryDelay in the body.
     */
    resetAt?: string;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : undefined;
}

function optionalString(value: unknown): string | undefined {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
    return undefined;
}

function redactSecrets(value: string): string {
    return value
        .replace(/(authorization\s*[:=]\s*["']?bearer\s+)[^\s,"'}]+/gi, '$1[REDACTED]')
        .replace(/(["']?(?:api[_-]?key|token|secret)["']?\s*[:=]\s*["'])[^"']+(["'])/gi, '$1[REDACTED]$2')
        .slice(0, 2000);
}

function parseProviderError(value: unknown, depth = 0): { message?: string; type?: string; code?: string } {
    const root = asRecord(value);
    const error = asRecord(root?.error) ?? root;
    const metadata = asRecord(error?.metadata);
    let nested: { message?: string; type?: string; code?: string } = {};
    if (depth < 2 && typeof metadata?.raw === 'string') {
        try {
            nested = parseProviderError(JSON.parse(metadata.raw), depth + 1);
        } catch {
            // Keep the outer provider fields when metadata.raw is not JSON.
        }
    }
    return {
        message: nested.message ?? optionalString(error?.message),
        type: nested.type ?? optionalString(error?.type),
        code: nested.code ?? optionalString(error?.code),
    };
}

function parseResponseBody(value: unknown): { raw?: string; message?: string; type?: string; code?: string } {
    if (typeof value !== 'string' || !value.trim()) return {};
    const raw = redactSecrets(value.trim());
    try {
        return { raw, ...parseProviderError(JSON.parse(value)) };
    } catch {
        return { raw };
    }
}

function headerOf(headers: unknown, name: string): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const h = headers as { get?: (k: string) => string | null } & Record<string, unknown>;
    if (typeof h.get === 'function') return optionalString(h.get(name));
    for (const [k, v] of Object.entries(h)) {
        if (k.toLowerCase() === name) return optionalString(v);
    }
    return undefined;
}

/** Parses "1s", "6m0s", "1h2m3.5s", "250ms" or bare seconds into ms. */
export function parseDurationMs(value: string): number | undefined {
    const v = value.trim();
    if (/^\d+(\.\d+)?$/.test(v)) return Number(v) * 1000;
    const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
    let total = 0;
    let matched = '';
    for (let m = re.exec(v); m; m = re.exec(v)) {
        const n = Number(m[1]);
        total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
        matched += m[0];
    }
    return matched && matched === v ? total : undefined;
}

/**
 * The moment a rate/usage limit lifts, from response headers or a body's
 * retryDelay; the latest of the hints, since every limit must lift.
 */
export function limitResetAt(headers: unknown, body: string | undefined, now = Date.now()): string | undefined {
    const at: number[] = [];
    const ms = headerOf(headers, 'retry-after-ms');
    if (ms && Number.isFinite(Number(ms))) at.push(now + Number(ms));
    const ra = headerOf(headers, 'retry-after');
    if (ra) {
        if (Number.isFinite(Number(ra))) at.push(now + Number(ra) * 1000);
        else if (Number.isFinite(Date.parse(ra))) at.push(Date.parse(ra));
    }
    if (headers && typeof headers === 'object') {
        const names =
            typeof (headers as { keys?: unknown }).keys === 'function' && typeof (headers as { get?: unknown }).get === 'function'
                ? [...(headers as { keys: () => Iterable<string> }).keys()]
                : Object.keys(headers as object);
        for (const name of names) {
            const k = name.toLowerCase();
            const v = headerOf(headers, k);
            if (!v) continue;
            // anthropic-ratelimit-{requests,tokens,...}-reset: RFC 3339, only
            // for a budget that is spent.
            if (/^anthropic-ratelimit-.*-reset$/.test(k)) {
                const left = headerOf(headers, k.replace(/-reset$/, '-remaining'));
                if (left === '0' && Number.isFinite(Date.parse(v))) at.push(Date.parse(v));
            } else if (/^x-ratelimit-reset(-|$)/.test(k)) {
                const left = headerOf(headers, k.replace('-reset', '-remaining'));
                const d = parseDurationMs(v);
                if (d !== undefined && (left === undefined || left === '0')) at.push(now + d);
            }
        }
    }
    if (body) {
        const m = /"retryDelay"\s*:\s*"([^"]+)"/.exec(body);
        const d = m ? parseDurationMs(m[1]) : undefined;
        if (d !== undefined) at.push(now + d);
        // A usage limit that says when it lifts in words: "try again before 18:00 UTC+8".
        const written = usageLimitResetFromText(body, now);
        if (written) at.push(Date.parse(written));
    }
    if (at.length === 0) return undefined;
    return new Date(Math.max(...at)).toISOString();
}

/**
 * Convert an arbitrary AI SDK/provider error into fields that are safe and
 * useful to expose in the renderer. Request bodies, headers, URLs and API keys
 * are deliberately excluded.
 */
export function toPublicGenerationError(error: unknown, fallback = 'Generation failed'): PublicGenerationError {
    const queue: unknown[] = [error];
    const seen = new Set<unknown>();
    let message: string | undefined;
    let providerMessage: string | undefined;
    let statusCode: number | undefined;
    let type: string | undefined;
    let code: string | undefined;
    let retryable: boolean | undefined;
    let responseBody: string | undefined;
    let resetAt: string | undefined;

    while (queue.length > 0 && seen.size < 12) {
        const current = queue.shift();
        if (current == null || seen.has(current)) continue;
        seen.add(current);

        if (typeof current === 'string') {
            message ??= optionalString(current);
            continue;
        }

        const record = asRecord(current);
        if (!record) continue;

        message ??= optionalString(record.message);
        if (statusCode === undefined && typeof record.statusCode === 'number') statusCode = record.statusCode;
        if (retryable === undefined && typeof record.isRetryable === 'boolean') retryable = record.isRetryable;

        const dataError = parseProviderError(record.data);
        providerMessage ??= dataError.message;
        type ??= dataError.type;
        code ??= dataError.code;

        if (!resetAt && (record.responseHeaders || typeof record.responseBody === 'string')) {
            resetAt = limitResetAt(
                record.responseHeaders,
                typeof record.responseBody === 'string' ? record.responseBody : undefined
            );
        }

        const bodyError = parseResponseBody(record.responseBody);
        responseBody ??= bodyError.raw;
        providerMessage ??= bodyError.message;
        type ??= bodyError.type;
        code ??= bodyError.code;

        // SSE failures arrive as the error object itself instead of `data` or
        // `responseBody`. Read the root last so a parsed HTTP body wins when it
        // contains a more specific upstream diagnostic.
        const hasDirectProviderPayload = 'error' in record || 'type' in record || 'code' in record || 'metadata' in record;
        if (hasDirectProviderPayload) {
            const directError = parseProviderError(record);
            providerMessage ??= directError.message;
            type ??= directError.type;
            code ??= directError.code;
        }

        if (record.lastError) queue.push(record.lastError);
        if (record.originalError) queue.push(record.originalError);
        if (record.cause) queue.push(record.cause);
        if (Array.isArray(record.errors)) queue.push(...record.errors);
    }

    // A rate/usage limit whose message alone says when it lifts (no headers, no body).
    const rateKind = `${code ?? ''} ${type ?? ''}`.toLowerCase();
    const isRateLimit =
        statusCode === 429 ||
        fatalProviderError(error) === 'usage-limit' ||
        /rate_limit|ratelimit|usage_limit|quota|resource_exhausted|too_many_requests/.test(rateKind);
    if (!resetAt && isRateLimit) resetAt = usageLimitResetFromText(`${providerMessage ?? ''}\n${message ?? ''}`);

    return {
        message: providerMessage ?? message ?? fallback,
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(type ? { type } : {}),
        ...(code ? { code } : {}),
        ...(retryable !== undefined ? { retryable } : {}),
        ...(responseBody ? { responseBody } : {}),
        ...(resetAt ? { resetAt } : {}),
    };
}

/**
 * True when an error indicates the INPUT/context was too long — the only
 * failure compaction can fix.
 *
 * Matches ONLY against the error's own narrow fields (message, provider
 * responseBody/data, and the cause/lastError chain). It must NEVER see the
 * outgoing REQUEST body: the prompt itself routinely contains phrases like
 * "context window" or "token limit" (system prompt, tool docs), so matching
 * a formatter that embeds requestBodyValues classified EVERY provider error
 * as a token-limit error — e.g. Copilot's 400 model_not_supported — and sent
 * threads into a compact→retry→fail loop ("每周 cron 只 compact 不干活").
 */
export function isTokenLimitError(error: unknown): boolean {
    const parts: string[] = [];
    const collect = (value: unknown, depth: number): void => {
        if (value === null || value === undefined || depth > 4) return;
        if (typeof value === 'string') {
            parts.push(value);
            return;
        }
        if (value instanceof Error) {
            parts.push(value.message);
            const enriched = value as Error & {
                responseBody?: unknown;
                data?: unknown;
                cause?: unknown;
                lastError?: unknown;
                errors?: unknown[];
            };
            if (typeof enriched.responseBody === 'string') parts.push(enriched.responseBody);
            if (enriched.data !== undefined) {
                try {
                    parts.push(JSON.stringify(enriched.data));
                } catch {
                    /* unserializable data adds nothing */
                }
            }
            collect(enriched.cause, depth + 1);
            collect(enriched.lastError, depth + 1);
            if (Array.isArray(enriched.errors)) {
                for (const inner of enriched.errors) collect(inner, depth + 1);
            }
            return;
        }
        try {
            parts.push(JSON.stringify(value));
        } catch {
            parts.push(String(value));
        }
    };
    collect(error, 0);
    const errorString = parts.join('\n').toLowerCase();

    const tokenLimitPatterns = [
        'context length exceeded',
        'context_length_exceeded',
        'maximum context length',
        'max_context_length',
        'exceeds the context window',
        'exceeds the available context', // llama.cpp and Ollama
        'context window',
        'token limit',
        'tokens exceed',
        'too many tokens',
        'input is too long',
        'input_too_long',
        'prompt is too long',
        'exceeds max length',
        'exceeds the model',
        'reduce the length',
        'reduce your prompt',
        'request too large',
        'request_too_large',
        'content_too_large',
        '已超过该模型',
        '超过上下文',
        '上下文超限',
    ];

    return tokenLimitPatterns.some(pattern => errorString.includes(pattern));
}

/**
 * A request the provider refused without saying why: HTTP 413, or a 400 whose
 * body is empty (the SDK then reports only the status text, "Bad Request").
 *
 * Some OpenAI-compatible relays answer an over-long request exactly like this
 * (Discord: 0XF4 — a 1 MB, 355-message thread on a relay that took ~156K
 * tokens). With no words to match and no token count to parse, nothing learned
 * the window, compaction never ran, and every send failed the same way. On its
 * own this says nothing about size; the caller pairs it with the request's
 * estimated size (see OPAQUE_REJECTION_MIN_TOKENS in contextLimits.ts).
 */
export function isOpaqueRequestRejection(error: unknown): boolean {
    const queue: unknown[] = [error];
    const seen = new Set<unknown>();
    while (queue.length > 0 && seen.size < 12) {
        const value = queue.shift();
        if (!value || typeof value !== 'object' || seen.has(value)) continue;
        seen.add(value);
        const record = value as Record<string, unknown>;
        const status = typeof record.statusCode === 'number' ? record.statusCode : typeof record.status === 'number' ? record.status : undefined;
        const message = typeof record.message === 'string' ? record.message.trim() : '';
        if (status === 413 || /payload too large|request entity too large/i.test(message)) return true;
        if (status === 400) {
            const body = record.responseBody;
            const bodyEmpty = body === undefined || body === null || (typeof body === 'string' && body.trim() === '');
            if (bodyEmpty && (message === '' || /^(?:bad request|400(?: bad request)?)\.?$/i.test(message))) return true;
        }
        for (const key of ['originalError', 'cause', 'lastError']) if (record[key]) queue.push(record[key]);
        if (Array.isArray(record.errors)) queue.push(...record.errors);
    }
    return false;
}

/**
 * Condense an HTTP error body for DISPLAY (alma-releases#62): upstreams that
 * reject a request (403 from a WAF, a proxy error page) often return a full
 * HTML document — dumping it raw into the chat error bubble buries the actual
 * status. HTML bodies collapse to "[HTML error page] <title> — first text";
 * very long non-HTML bodies are truncated. Classification (isTokenLimitError)
 * keeps reading the RAW body — this is presentation only.
 */
export function condenseErrorResponseBody(body: string, maxLen = 400): string {
    const trimmed = body.trim();
    const looksHtml = /^\s*(<!doctype\s+html|<html[\s>])/i.test(trimmed) || (/<html[\s>]/i.test(trimmed) && /<\/html>/i.test(trimmed));
    if (looksHtml) {
        const title = /<title[^>]*>([^<]*)<\/title>/i.exec(trimmed)?.[1]?.trim();
        const text = trimmed
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const excerpt = text.slice(0, maxLen);
        const parts = [`[HTML error page, ${trimmed.length} bytes]`];
        if (title) parts.push(title);
        if (excerpt && excerpt !== title) parts.push(excerpt);
        return parts.join(' — ');
    }
    if (trimmed.length > maxLen * 5) {
        return `${trimmed.slice(0, maxLen * 5)}… [truncated, ${trimmed.length} bytes total]`;
    }
    return trimmed;
}

/**
 * The error shown when the input is too large for the model and automatic
 * compaction could not bring it under the context window. The raw provider
 * error ("prompt is too long", "maximum context length is …") is accurate but
 * does not tell the user what to do, and a huge paste is the usual cause —
 * so lead with a plain explanation and keep the technical detail below it.
 */
export function describeContextOverflowError(
    technicalDetail: string,
    opts: { model?: string; rejectedTokens?: number | null; autoCompactEnabled?: boolean; inferred?: boolean } = {}
): string {
    const modelName = opts.model ? (opts.model.includes(':') ? opts.model.slice(opts.model.indexOf(':') + 1) : opts.model) : '';
    const target = modelName ? `${modelName}'s context window` : "the model's context window";
    const size = typeof opts.rejectedTokens === 'number' && opts.rejectedTokens > 0 ? ` (about ${opts.rejectedTokens.toLocaleString('en-US')} tokens)` : '';
    const compaction = opts.autoCompactEnabled === false ? ' Automatic context compaction is turned off.' : ' Automatic compaction could not shrink it enough.';
    const lead =
        (opts.inferred
            ? `The provider refused the request without giving a reason${size}; at that size it is most likely too large for ${target}.`
            : `Your message is too large for ${target}${size}.`) +
        `${compaction} ` +
        'Shorten or split the pasted content, start a new thread, or switch to a model with a larger context window.';
    const detail = technicalDetail.trim();
    return detail ? `${lead}\n\nDetails: ${detail}` : lead;
}
