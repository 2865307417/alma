/// <reference types="vite/client" />

declare module '*.ttf' {
    const src: string;
    export default src;
}

declare module '*.woff' {
    const src: string;
    export default src;
}

declare module '*.woff2' {
    const src: string;
    export default src;
}

interface CopilotAuthResponse {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
}

interface CopilotTokenResponse {
    access_token?: string;
    token_type?: string;
    scope?: string;
    error?: string;
    error_description?: string;
}

interface CopilotApiTokenResponse {
    token: string;
    expires_at: number;
    refresh_in?: number;
    error?: string;
}

interface CopilotUserResponse {
    login: string;
    avatar: string;
}

interface ClaudeSubscriptionAuthUrl {
    authUrl: string;
    codeVerifier: string;
    state: string;
}

interface ClaudeSubscriptionTokens {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    expires_at: number;
    token_type: string;
    scope?: string;
}

interface ClaudeSubscriptionModel {
    id: string;
    name: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
}

interface WhisperStatus {
    initialized: boolean;
    currentModel: string | null;
    downloadedModels: string[];
}

interface WhisperTranscribeResult {
    text: string;
    error?: string;
}

interface MCPOAuthStatus {
    isAuthorized: boolean;
    needsReauth: boolean;
    expiresAt?: number;
    scope?: string;
    error?: string;
}

interface Window {
    promptAppRunner?: {
        open: (promptApp: unknown) => Promise<string>;
        close: () => Promise<void>;
        getPromptApp: () => Promise<unknown>;
        navigateToThread: (threadId: string) => Promise<string>;
        saveWindowSize: (promptAppId: string, width: number, height: number) => Promise<boolean>;
        registerShortcut: (promptAppId: string, promptAppData: { name: string; shortcut: string }) => Promise<boolean>;
        unregisterShortcut: (promptAppId: string) => Promise<boolean>;
    };
    settingsWindow?: {
        open: (initialTab?: string) => Promise<string>;
        close: () => Promise<void>;
        getInitialTab: () => Promise<string | null>;
        onTabChange: (callback: (tab: string) => void) => () => void;
        navigateToThread: (threadId: string) => Promise<string>;
    };
    selectDirectory?: () => Promise<string | null>;
    selectAndReadFile?: (options?: {
        filters?: { name: string; extensions: string[] }[];
    }) => Promise<{ filePath: string; content: string; encoding?: 'utf-8' | 'base64' } | null>;
    copilot?: {
        getAuthMessage: (headers?: Record<string, string>) => Promise<CopilotAuthResponse>;
        getCopilotToken: (deviceCode: string, headers?: Record<string, string>) => Promise<CopilotTokenResponse>;
        saveCopilotToken: (accessToken: string) => Promise<void>;
        getToken: (headers?: Record<string, string>) => Promise<CopilotApiTokenResponse>;
        logout: () => Promise<void>;
        getUser: (accessToken: string) => Promise<CopilotUserResponse>;
        isAuthenticated: () => Promise<boolean>;
    };
    claudeSubscription?: {
        getAuthUrl: () => Promise<ClaudeSubscriptionAuthUrl>;
        startAuthorization: () => Promise<{ codeVerifier: string }>;
        completeAuthorization: (code: string, codeVerifier?: string) => Promise<ClaudeSubscriptionTokens>;
        cancelAuthorization: () => Promise<void>;
        authorize: () => Promise<ClaudeSubscriptionTokens>;
        getAccessToken: () => Promise<string>;
        refreshTokens: () => Promise<ClaudeSubscriptionTokens>;
        isAuthenticated: () => Promise<boolean>;
        isTokenValid: () => Promise<boolean>;
        logout: () => Promise<void>;
        getModels: () => Promise<ClaudeSubscriptionModel[]>;
    };
    whisper?: {
        getStatus: () => Promise<WhisperStatus>;
        initialize: (modelId: string, language?: string) => Promise<{ success: boolean; error?: string }>;
        transcribe: (audioData: Float32Array, sampleRate: number) => Promise<WhisperTranscribeResult>;
        dispose: () => Promise<void>;
        getMicrophoneStatus: () => Promise<string>;
        requestMicrophonePermission: () => Promise<{ granted: boolean; status?: string }>;
        openMicrophoneSettings: () => Promise<void>;
    };
    electronClipboard?: {
        writeText: (text: string) => Promise<boolean>;
        readText: () => Promise<string>;
        writeImage: (dataURL: string) => Promise<boolean>;
        write: (data: { text?: string; html?: string; rtf?: string }) => Promise<boolean>;
    };
    webSearch?: {
        openDebugWindow: () => Promise<string>;
        openXiaohongshuDebugWindow: () => Promise<string>;
    };
    webFetch?: {
        openBrowser: (url?: string) => Promise<string>;
    };
    mcpOAuth?: {
        getStatus: (serverId: string) => Promise<MCPOAuthStatus>;
        startAuth: (serverId: string, serverUrl: string) => Promise<{ success: boolean; error?: string }>;
        revoke: (serverId: string) => Promise<{ success: boolean }>;
        onAuthCallback: (callback: (serverId: string, result: { success: boolean; error?: string }) => void) => () => void;
        onNeedsReauth: (callback: (serverId: string, serverName: string) => void) => () => void;
    };
    pluginInputBox?: {
        onShow: (
            callback: (request: { requestId: string; title?: string; prompt?: string; placeholder?: string; value?: string; password?: boolean }) => void
        ) => () => void;
        respond: (requestId: string, value: string | null) => Promise<void>;
    };
    pluginQuickPick?: {
        onShow: (
            callback: (request: {
                requestId: string;
                items: { label: string; description?: string; detail?: string; value: unknown }[];
                title?: string;
                placeholder?: string;
                canSelectMany?: boolean;
            }) => void
        ) => () => void;
        respond: (requestId: string, value: unknown | null) => Promise<void>;
    };
    pluginConfirmDialog?: {
        onShow: (
            callback: (request: {
                requestId: string;
                message: string;
                title?: string;
                confirmLabel?: string;
                cancelLabel?: string;
                type?: 'info' | 'warning' | 'danger';
            }) => void
        ) => () => void;
        respond: (requestId: string, confirmed: boolean) => Promise<void>;
    };
    pluginNotification?: {
        onShow: (callback: (request: { message: string; type: 'info' | 'success' | 'warning' | 'error'; duration?: number }) => void) => () => void;
    };
    pluginCommands?: {
        getAll: () => Promise<{ id: string; pluginId: string; title?: string; description?: string }[]>;
        execute: (commandId: string, ...args: unknown[]) => Promise<unknown>;
    };
}
