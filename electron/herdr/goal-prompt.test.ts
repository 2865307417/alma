// The Go tests are server-go/internal/herdr/goalprompt_test.go; the screens are the same.
import { describe, expect, it } from 'vitest';
import { goalPromptOpen } from './core-status';

const WIDE = [
    '• answer 3',
    '',
    '  Worked for 1s • 1  Resume paused goal?',
    '                     Goal: write a haiku in a.txt',
    '',
    '',
    '                   › 1. Resume goal   Mark it active and continue when idle',
    '                     2. Leave paused  Keep it paused; use /goal resume later',
    '',
    '                     enter select · esc back',
    '',
    '',
    '────────────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────────────',
    '  GPT-6.2 Sol default · /w · what is 1+1?',
].join('\n');
const NARROW = [
    '› what is 1+1?',
    '',
    '•',
    '    Resume paused goal?',
    '    Goal: write a haiku in a.txt',
    '',
    '  › 1. Resume goal',
    '    2. Leave paused',
    '',
    '    enter select · esc back',
    '',
    '────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────',
    '  GPT-6.2 Sol default · /private/tmp/claude-',
    '  501/work · what is 1+1?',
].join('\n');
const CLOSED = [
    '• answer 3',
    '',
    '  Worked for 1s • 1:02 PM',
    '',
    '',
    '────────────────────────────────────────────────────────────',
    '› Ask Codex to do anything',
    '────────────────────────────────────────────────────────────',
    '  GPT-6.2 Sol default · /w · what is 1+1?',
].join('\n');
const WORKING = [
    '• It drew this:',
    '',
    '  Resume paused goal?',
    '  › 1. Resume goal',
    '    2. Leave paused',
    '',
    '• Working (12s • esc to interrupt)',
    '',
    '› Ask Codex to do anything',
    '',
    '  GPT-6.2 Sol default · /w',
].join('\n');

describe("Codex's Resume paused goal?", () => {
    it('is seen on a wide pane and a narrow one', () => {
        expect(goalPromptOpen(WIDE)).toBe(true);
        expect(goalPromptOpen(NARROW)).toBe(true);
    });
    it('is not seen once closed, nor in what Codex writes about it', () => {
        expect(goalPromptOpen(CLOSED)).toBe(false);
        expect(goalPromptOpen(WORKING)).toBe(false);
        expect(goalPromptOpen(WIDE.replace('› 1.', '  1.'))).toBe(false);
    });
});
