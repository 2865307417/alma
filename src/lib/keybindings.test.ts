// @vitest-environment jsdom

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { keybindingManager } from './keybindings';

describe('keybindingManager', () => {
    beforeEach(() => {
        keybindingManager.clear();
        document.body.replaceChildren();
    });

    afterAll(() => {
        keybindingManager.destroy();
    });

    it('runs a registered modifier shortcut once when it is otherwise unhandled', () => {
        const callback = vi.fn();
        const textarea = document.createElement('textarea');
        document.body.appendChild(textarea);
        keybindingManager.register('Cmd+Enter', callback);

        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));

        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('does not run the global shortcut when the focused control already handled it', () => {
        const callback = vi.fn();
        const textarea = document.createElement('textarea');
        textarea.addEventListener('keydown', event => event.preventDefault());
        document.body.appendChild(textarea);
        keybindingManager.register('Cmd+Enter', callback);

        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));

        expect(callback).not.toHaveBeenCalled();
    });
});
