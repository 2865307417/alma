import { AppSettings } from '@/types';

export interface ProxyTestResult {
    ok: boolean;
    status?: number;
    latencyMs?: number;
    ip?: string;
    countryCode?: string;
    countryFlag?: string;
    error?: string;
}

// Default settings - defined here to avoid circular dependency
const defaultSettings: AppSettings = {
    general: {
        language: 'en',
        theme: 'system',
        autoStart: false,
        minimizeToTray: true,
        closeToTray: false,
        startMinimized: false,
        quickChatHideOnBlur: false,
    },
    chat: {
        defaultModel: '',
        temperature: 0.7,
        maxTokens: 2048,
        streamResponse: true,
        autoSaveHistory: true,
        historyRetentionDays: 30,
        showTokenUsage: true,
        enableMarkdown: true,
        singleDollarTextMath: false,
        infographicEnabled: true,
        modelUsageHistory: {},
        defaultToolSelection: 'auto',
        defaultSkillSelection: 'auto',
        soundEffects: {
            enabled: false,
            volume: 1.0,
            synthPreset: 'classic',
        },
        autoCompact: {
            enabled: true,
            threshold: 80,
            keepRecentMessages: 4,
        },
        autoSuggestions: {
            enabled: true,
        },
    },
    ui: {
        fontFamily: undefined,
        fontSize: 15,
        density: 'comfortable',
        sidebarWidth: 256,
        showLineNumbers: false,
        wordWrap: true,
        showMinimap: false,
        useSystemCaret: false,
        sidebarMode: 'simple',
        gtdSidebarSections: {
            favorites: false,
            inbox: false,
            todo: false,
            in_progress: false,
            done: false,
            archived: false,
            labels: {},
        },
        projectSidebarSections: {},
    },
    network: {
        proxy: {
            enabled: false,
            type: 'http',
            host: '',
            port: 8080,
        },
        timeout: 30000,
        retryAttempts: 3,
    },
    data: {
        dataPath: '',
        enableBackup: true,
        backupInterval: 'daily',
        maxBackups: 7,
        enableSync: false,
    },
    security: {
        encryptApiKeys: true,
        requirePassword: false,
        sessionTimeout: 60,
        enableLogging: true,
        logLevel: 'info',
    },
    advanced: {
        enableExperimentalFeatures: false,
        debugMode: false,
        developerMode: false,
    },
    keybindings: {
        newChatThread: 'Ctrl+N',
        quickChat: 'Ctrl+Shift+Space',
        searchThreads: 'Ctrl+F',
        sendMessage: 'Enter',
        openSettings: 'Ctrl+,',
        toggleSidebar: 'Ctrl+B',
        toggleWhisper: 'Ctrl+Shift+V',
        nextThread: 'Ctrl+Tab',
        previousThread: 'Ctrl+Shift+Tab',
    },
    memory: {
        enabled: true,
        autoSummarize: true,
        autoRetrieve: true,
        maxRetrievedMemories: 5,
        similarityThreshold: 0.1,
    },
    toolModel: {},
    onboarding: {
        dismissed: false,
    },
    whisper: {
        enabled: false,
        model: 'base',
        language: 'auto',
    },
    telegram: {
        enabled: false,
        botToken: '',
        allowedUserIds: [],
    },
    webSearch: {
        engine: 'google',
    },
    terminal: {
        fontFamily: 'Menlo, Monaco, "Courier New", monospace',
        fontSize: 13,
        persistTerminals: true,
    },
    themeConfig: {
        darkTheme: null,
        lightTheme: null,
        pluginThemeId: null,
        nvchad: {
            enabled: false,
            configPath: null,
            autoSync: false,
        },
    },
};

export class SettingsAPIService {
    private baseURL: string | null = null;

    async initialize(): Promise<void> {
        if (typeof window !== 'undefined' && window.apiServer) {
            const info = await window.apiServer.getInfo();
            this.baseURL = info.baseURL;
        }
    }

    private async ensureInitialized(): Promise<void> {
        if (!this.baseURL) {
            await this.initialize();
        }
        if (!this.baseURL) {
            throw new Error('API server not available');
        }
    }

    // Load settings from backend
    async loadSettings(): Promise<AppSettings> {
        try {
            await this.ensureInitialized();
            const response = await fetch(`${this.baseURL}/api/settings`);
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }
            const settings = await response.json();

            // If empty response, return default settings
            if (Object.keys(settings).length === 0) {
                return this.migrateFromLocalStorage({ ...defaultSettings });
            }

            // Merge with default settings to ensure all fields exist
            const mergedSettings = this.deepMerge(defaultSettings, settings);
            this.normalizeUIFontSize(mergedSettings);
            // Sanitize deprecated sound presets to supported ones
            const preset = mergedSettings.chat?.soundEffects?.synthPreset;
            const allowedPresets = ['classic', 'ethereal', 'digital', 'retro', 'off'];
            if (!allowedPresets.includes(preset)) {
                mergedSettings.chat.soundEffects.synthPreset = 'classic';
            }
            return this.migrateFromLocalStorage(mergedSettings);
        } catch (error) {
            console.error('Failed to load settings from API:', error);
            // Return default settings on error
            return this.migrateFromLocalStorage({ ...defaultSettings });
        }
    }

    async testTelegram(
        botToken: string,
        chatId?: string,
        autoDiscover?: boolean
    ): Promise<{ ok: boolean; bot?: { username: string; first_name: string }; messageSent?: boolean; sendError?: string; error?: string }> {
        await this.ensureInitialized();
        const response = await fetch(`${this.baseURL}/api/settings/test-telegram`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ botToken, chatId, autoDiscover }),
        });
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        return await response.json();
    }

    async detectTelegramUsers(botToken: string): Promise<{ ok: boolean; users?: Array<{ id: string; firstName: string; username?: string }>; error?: string }> {
        await this.ensureInitialized();
        const response = await fetch(`${this.baseURL}/api/settings/detect-telegram-users`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ botToken }),
        });
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        return await response.json();
    }

    async testProxy(proxy: AppSettings['network']['proxy']): Promise<ProxyTestResult> {
        await this.ensureInitialized();
        const response = await fetch(`${this.baseURL}/api/settings/test-proxy`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ proxy }),
        });
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        return (await response.json()) as ProxyTestResult;
    }

    // Save settings to backend
    async saveSettings(settings: AppSettings): Promise<AppSettings> {
        try {
            await this.ensureInitialized();
            const payload = JSON.parse(JSON.stringify(settings)) as AppSettings;
            this.normalizeUIFontSize(payload);
            const response = await fetch(`${this.baseURL}/api/settings`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const savedSettings = (await response.json()) as AppSettings;
            this.normalizeUIFontSize(savedSettings);
            return savedSettings;
        } catch (error) {
            console.error('Failed to save settings to API:', error);
            throw error;
        }
    }

    // Reset settings (delete from backend)
    async resetSettings(): Promise<AppSettings> {
        try {
            await this.ensureInitialized();
            const response = await fetch(`${this.baseURL}/api/settings/reset`, {
                method: 'POST',
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            // Return default settings after reset
            return { ...defaultSettings };
        } catch (error) {
            console.error('Failed to reset settings via API:', error);
            throw error;
        }
    }

    // Deep merge utility method (same as the original SettingsManager)
    private deepMerge(target: AppSettings, source: Partial<AppSettings>): AppSettings {
        const result = JSON.parse(JSON.stringify(target)) as AppSettings;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const merge = (obj1: any, obj2: any): any => {
            for (const key in obj2) {
                if (obj2[key] && typeof obj2[key] === 'object' && !Array.isArray(obj2[key])) {
                    obj1[key] = merge(obj1[key] || {}, obj2[key]);
                } else {
                    obj1[key] = obj2[key];
                }
            }
            return obj1;
        };

        return merge(result, source);
    }

    private normalizeUIFontSize(settings: AppSettings): void {
        if (!settings.ui) {
            settings.ui = { ...defaultSettings.ui };
            return;
        }

        const legacyMap: Record<string, number> = {
            small: 12,
            medium: 14,
            large: 16,
        };

        const rawFontSize = settings.ui.fontSize;

        if (typeof rawFontSize === 'number' && Number.isFinite(rawFontSize)) {
            settings.ui.fontSize = this.clampFontSize(rawFontSize);
            return;
        }

        if (typeof rawFontSize === 'string') {
            const mappedSize = legacyMap[rawFontSize];
            settings.ui.fontSize = mappedSize ?? defaultSettings.ui.fontSize;
            return;
        }

        settings.ui.fontSize = defaultSettings.ui.fontSize;
    }

    private clampFontSize(value: number): number {
        const min = 10;
        const max = 32;
        return Math.min(max, Math.max(min, value));
    }

    // Migrate sound settings from localStorage to AppSettings
    private migrateFromLocalStorage(settings: AppSettings): AppSettings {
        try {
            const storedConfig = localStorage.getItem('typing-sound-config');
            if (storedConfig) {
                const soundConfig = JSON.parse(storedConfig);

                // Migrate old localStorage sound config to new synth-based settings
                // Old style values are mapped to new presets
                const styleToPresetMap: Record<string, string> = {
                    animalese: 'classic',
                    soft: 'ethereal',
                };
                const migratedPreset = styleToPresetMap[soundConfig.style] || 'classic';

                settings.chat.soundEffects = {
                    enabled: soundConfig.enabled ?? defaultSettings.chat.soundEffects.enabled,
                    volume: soundConfig.volume ?? defaultSettings.chat.soundEffects.volume,
                    synthPreset: migratedPreset as 'classic' | 'ethereal' | 'digital' | 'retro' | 'off',
                };

                // Remove old localStorage entry
                localStorage.removeItem('typing-sound-config');

                console.log('Migrated sound effects settings from localStorage to AppSettings');
            }
        } catch (error) {
            console.warn('Failed to migrate sound settings from localStorage:', error);
        }

        return settings;
    }
}

export const settingsApiService = new SettingsAPIService();
