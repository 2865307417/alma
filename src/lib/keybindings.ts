import { AppSettings } from '@/types';

export interface KeyBinding {
    key: string;
    callback: () => void;
    preventDefault?: boolean;
}

class KeybindingManager {
    private listeners: Map<string, KeyBinding> = new Map();
    private isListening = false;

    constructor() {
        this.startListening();
    }

    private startListening() {
        if (this.isListening) return;

        document.addEventListener('keydown', this.handleKeyDown);
        this.isListening = true;
    }

    private stopListening() {
        if (!this.isListening) return;

        document.removeEventListener('keydown', this.handleKeyDown);
        this.isListening = false;
    }

    private handleKeyDown = (event: KeyboardEvent) => {
        // A focused control may already have handled this keystroke (the chat
        // textarea handles its submit binding locally). Respect that decision
        // so modifier-based bindings such as Cmd+Enter do not submit once from
        // the textarea and a second time from this document-level listener.
        if (event.defaultPrevented) return;

        const target = event.target as HTMLElement;
        const keyString = this.eventToKeyString(event);
        const binding = this.listeners.get(keyString);

        if (!binding) return;

        // Check if we should allow this shortcut in input fields
        const isInInputField = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
        const hasModifier = event.metaKey || event.ctrlKey || event.altKey;

        // Allow shortcuts with modifiers (like Cmd+N, Ctrl+N) even in input fields
        // Block shortcuts without modifiers when in input fields to avoid interfering with typing
        if (isInInputField && !hasModifier) {
            return;
        }

        if (binding.preventDefault !== false) {
            event.preventDefault();
            event.stopPropagation();
        }
        binding.callback();
    };

    private eventToKeyString(event: KeyboardEvent): string {
        const modifiers = [];
        if (event.metaKey) modifiers.push('Cmd');
        if (event.ctrlKey) modifiers.push('Ctrl');
        if (event.altKey) modifiers.push('Alt');
        if (event.shiftKey) modifiers.push('Shift');

        let key = event.key;
        if (key === ' ') key = 'Space';
        else if (key === 'Escape') key = 'Esc';
        else if (key.length === 1) key = key.toUpperCase();

        return modifiers.length > 0 ? `${modifiers.join('+')}+${key}` : key;
    }

    register(keyString: string, callback: () => void, preventDefault = true) {
        this.listeners.set(keyString, { key: keyString, callback, preventDefault });
    }

    unregister(keyString: string) {
        this.listeners.delete(keyString);
    }

    clear() {
        this.listeners.clear();
    }

    // Register keybindings from settings
    async registerFromSettings(keybindings: AppSettings['keybindings']) {
        // Register new chat thread shortcut
        if (keybindings.newChatThread) {
            this.register(keybindings.newChatThread, () => {
                // Dispatch a custom event that components can listen to
                window.dispatchEvent(new CustomEvent('app:newChatThread'));
            });
        }

        // Register search threads modal shortcut
        if (keybindings.searchThreads) {
            this.register(keybindings.searchThreads, () => {
                window.dispatchEvent(new CustomEvent('app:openSearchModal'));
            });
        }

        // Register send message shortcut
        if (keybindings.sendMessage) {
            this.register(keybindings.sendMessage, () => {
                window.dispatchEvent(new CustomEvent('app:sendMessage'));
            });
        }

        // Register open settings shortcut
        if (keybindings.openSettings) {
            this.register(keybindings.openSettings, () => {
                window.dispatchEvent(new CustomEvent('app:openSettings'));
            });
        }

        // Register toggle sidebar shortcut
        if (keybindings.toggleSidebar) {
            this.register(keybindings.toggleSidebar, () => {
                window.dispatchEvent(new CustomEvent('app:toggleSidebar'));
            });
        }

        // Register toggle whisper (speech input) shortcut
        if (keybindings.toggleWhisper) {
            this.register(keybindings.toggleWhisper, () => {
                window.dispatchEvent(new CustomEvent('app:toggleWhisper'));
            });
        }

        // Register next thread shortcut
        if (keybindings.nextThread) {
            this.register(keybindings.nextThread, () => {
                window.dispatchEvent(new CustomEvent('app:nextThread'));
            });
        }

        // Register previous thread shortcut
        if (keybindings.previousThread) {
            this.register(keybindings.previousThread, () => {
                window.dispatchEvent(new CustomEvent('app:previousThread'));
            });
        }
    }

    // Update keybindings when settings change
    updateFromSettings(keybindings: AppSettings['keybindings']) {
        this.clear();
        this.registerFromSettings(keybindings);
    }

    destroy() {
        this.stopListening();
        this.clear();
    }
}

export const keybindingManager = new KeybindingManager();
