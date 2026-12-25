/**
 * Auto-compaction decides when to spend a summarisation call and how much
 * history survives, and it measures against the context window. If that number
 * is wrong the feature cannot work — reported on 0.0.964: a thread reached
 * 1,101,392 tokens and was rejected while a threshold of 80% never fired, which
 * only happens if the window we believed in was at least 1.38M. The catalog for
 * that plugin model declared it; the endpoint disagreed.
 *
 * These tests pin the rule that a measurement beats a claim.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
    __resetContextLimits,
    contextLimitKey,
    effectiveContextWindow,
    getObservedLimit,
    IMPLAUSIBLE_WINDOW,
    isContextWindowError,
    OPAQUE_REJECTION_MIN_TOKENS,
    opaqueRejectionTokens,
    parseRejectedTokens,
    recordAcceptance,
    recordRejection,
    REJECTION_SAFETY,
} from './contextLimits';

const MODEL = 'plugin:openai-codex-auth:openai-codex:gpt-5.6-sol';

beforeEach(() => __resetContextLimits());

describe('isContextWindowError', () => {
    it('recognises the reported message', () => {
        expect(isContextWindowError('AI_APICallError: Your input exceeds the context window of this model.')).toBe(true);
    });

    it('recognises the other providers phrasings', () => {
        for (const m of [
            'context_length_exceeded',
            "This model's maximum context length is 128000 tokens",
            'prompt is too long: 210000 tokens',
            'Too many tokens in request',
        ]) {
            expect(isContextWindowError(m), m).toBe(true);
        }
    });

    it('does not claim unrelated failures', () => {
        for (const m of ['rate limit exceeded', 'invalid api key', 'connection reset', '']) {
            expect(isContextWindowError(m), m).toBe(false);
        }
    });
});

describe('parseRejectedTokens', () => {
    it('reads the size out of the reported error', () => {
        expect(parseRejectedTokens('Your input exceeds the context window of this model. input 1,101,392 tokens')).toBe(1_101_392);
    });

    it('reads other shapes', () => {
        expect(parseRejectedTokens('prompt is too long: 210000 tokens > 200000 maximum')).toBe(210_000);
        expect(parseRejectedTokens('requested 350,000 tokens')).toBe(350_000);
        // llama.cpp and Ollama
        const local = 'request (17545 tokens) exceeds the available context size (4096 tokens), try increasing it';
        expect(parseRejectedTokens(local)).toBe(17_545);
        expect(isContextWindowError(local)).toBe(true);
    });

    it('returns null rather than a guess', () => {
        for (const m of ['context_length_exceeded', 'too many tokens', '', 'input 42 tokens']) {
            expect(parseRejectedTokens(m), m).toBeNull();
        }
    });
});

describe('effectiveContextWindow', () => {
    it('uses the declared window when nothing has been measured', () => {
        expect(effectiveContextWindow(MODEL, 200_000)).toBe(200_000);
    });

    it('falls back when the catalog says nothing', () => {
        expect(effectiveContextWindow(MODEL, undefined)).toBe(128_000);
        expect(effectiveContextWindow(MODEL, 0)).toBe(128_000);
    });

    it('discards an implausible declared window', () => {
        // A catalog asserting tens of millions is a typo, and believing it means
        // never compacting at all — which is the reported bug in its purest form.
        expect(effectiveContextWindow(MODEL, IMPLAUSIBLE_WINDOW + 1)).toBe(128_000);
    });

    it('keeps a real 4M window (Discord: kenton)', () => {
        expect(effectiveContextWindow(MODEL, 4_194_304)).toBe(4_194_304);
        expect(effectiveContextWindow(MODEL, 4_096_000)).toBe(4_096_000);
    });

    it('clamps below a rejection, so the same wall is not hit twice', () => {
        recordRejection(MODEL, 1_101_392);
        const w = effectiveContextWindow(MODEL, 1_400_000);
        expect(w).toBe(Math.floor(1_101_392 * REJECTION_SAFETY));
        expect(w).toBeLessThan(1_101_392);
    });

    it('reproduces the reported case: 80% of the effective window is now below what failed', () => {
        recordRejection(MODEL, 1_101_392);
        const w = effectiveContextWindow(MODEL, 1_400_000);
        expect(w * 0.8).toBeLessThan(1_101_392);
    });

    it('keeps the tightest rejection seen', () => {
        recordRejection(MODEL, 900_000);
        recordRejection(MODEL, 1_101_392); // looser, ignored
        expect(getObservedLimit(MODEL)?.rejectedAt).toBe(900_000);
    });

    it('never clamps below a size the provider actually accepted', () => {
        // Otherwise one spurious rejection could shrink a working model forever.
        recordRejection(MODEL, 300_000);
        recordAcceptance(MODEL, 280_000);
        expect(effectiveContextWindow(MODEL, 1_000_000)).toBe(280_000);
    });

    it('grows a window nothing declares to what the provider took (Discord: tangcuyu)', () => {
        // A 400k context on the 128k guess read 312% and compacted at 80% of 128k.
        recordAcceptance(MODEL, 400_000);
        expect(getObservedLimit(MODEL)?.rejectedAt).toBeUndefined();
        expect(effectiveContextWindow(MODEL, undefined)).toBe(400_000);
        expect((400_000 / effectiveContextWindow(MODEL, undefined)) * 100).toBe(100);
        recordAcceptance(MODEL, 300_000);
        expect(effectiveContextWindow(MODEL, undefined)).toBe(400_000);
    });

    it("never raises a declared window — the catalog's or the user's own", () => {
        recordAcceptance(MODEL, 400_000);
        expect(effectiveContextWindow(MODEL, 200_000)).toBe(200_000);
        expect(effectiveContextWindow(MODEL, 1_000_000)).toBe(1_000_000);
    });

    it('a rejection after an accepted-only entry still clamps', () => {
        recordAcceptance(MODEL, 100_000);
        recordRejection(MODEL, 300_000);
        expect(getObservedLimit(MODEL)).toMatchObject({ rejectedAt: 300_000, acceptedAt: 100_000 });
        expect(effectiveContextWindow(MODEL, 1_000_000)).toBe(Math.floor(300_000 * REJECTION_SAFETY));
    });

    it('leaves other models alone', () => {
        recordRejection(MODEL, 300_000);
        expect(effectiveContextWindow('anthropic:claude-opus-5', 200_000)).toBe(200_000);
    });

    it('never returns something unusably small', () => {
        recordRejection(MODEL, 1_001);
        expect(effectiveContextWindow(MODEL, 200_000)).toBeGreaterThanOrEqual(8_000);
    });
});

// Discord: 0XF4 — an empty-body 400 carries no token count; the request's size is the bound.
describe('opaqueRejectionTokens', () => {
    beforeEach(() => __resetContextLimits());

    it('counts only a request big enough that size is the likely cause', () => {
        expect(opaqueRejectionTokens(OPAQUE_REJECTION_MIN_TOKENS - 1)).toBeNull();
        expect(opaqueRejectionTokens(20_000)).toBeNull();
        expect(opaqueRejectionTokens(Number.NaN)).toBeNull();
        expect(opaqueRejectionTokens(284_000.6)).toBe(284_000);
    });

    it('clamps a 1.05M catalog window below the refused size, so compaction can fire', () => {
        const model = 'gpt-6.2-astra';
        expect(effectiveContextWindow(model, 1_050_000)).toBe(1_050_000);
        recordRejection(model, opaqueRejectionTokens(284_000)!);
        expect(effectiveContextWindow(model, 1_050_000)).toBe(Math.floor(284_000 * REJECTION_SAFETY));
    });
});

describe('a learned limit belongs to one provider (Discord: kenton)', () => {
    it("one provider's refusal does not clamp the same model on another", () => {
        recordRejection(contextLimitKey('gateway', 'deepseek-v4.1-flash'), 100_000);
        expect(effectiveContextWindow(contextLimitKey('gateway', 'deepseek-v4.1-flash'), 1_000_000)).toBe(85_000);
        expect(effectiveContextWindow(contextLimitKey('workbuddy', 'deepseek-v4.1-flash'), 1_000_000)).toBe(1_000_000);
    });

    it('a bound stored under the bare model id (before provider keys) no longer applies', () => {
        recordRejection('deepseek-v4.1-flash', 100_000);
        expect(effectiveContextWindow(contextLimitKey('workbuddy', 'deepseek-v4.1-flash'), 1_000_000)).toBe(1_000_000);
    });

    it('falls back to the model id when the provider is unknown', () => {
        expect(contextLimitKey(undefined, 'm')).toBe('m');
        expect(contextLimitKey('p', 'm')).toBe('p:m');
    });
});
