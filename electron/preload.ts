import { ipcRenderer, contextBridge } from 'electron';
import type { AppInfo, AutoUpdateStatusPayload, ManualUpdateResult, UpdateInfoPayload } from '../src/types/auto-update';

// --------- Expose some API to the Renderer process ---------
contextBridge.exposeInMainWorld('ipcRenderer', {
    on(...args: Parameters<typeof ipcRenderer.on>) {
        const [channel, listener] = args;
        return ipcRenderer.on(channel, (event, ...args) => listener(event, ...args));
    },
    off(...args: Parameters<typeof ipcRenderer.off>) {
        const [channel, ...omit] = args;
        return ipcRenderer.off(channel, ...omit);
    },
    send(...args: Parameters<typeof ipcRenderer.send>) {
        const [channel, ...omit] = args;
        return ipcRenderer.send(channel, ...omit);
    },
    invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
        const [channel, ...omit] = args;
        return ipcRenderer.invoke(channel, ...omit);
    },

    // You can expose other APTs you need here.
    // ...
});

// Expose window control APIs
contextBridge.exposeInMainWorld('windowControls', {
    minimize: () => ipcRenderer.invoke('window-minimize'),
    maximize: () => ipcRenderer.invoke('window-maximize'),
    close: () => ipcRenderer.invoke('window-close'),
    isMaximized: () => ipcRenderer.invoke('window-is-maximized'),
    isFocused: () => ipcRenderer.invoke('window-is-focused'),
    onFocusChange: (callback: (focused: boolean) => void) => {
        ipcRenderer.on('window-focus-changed', (_, focused) => callback(focused));
        return () => ipcRenderer.removeAllListeners('window-focus-changed');
    },
});

// Expose platform information API
contextBridge.exposeInMainWorld('platform', {
    get: () => ipcRenderer.invoke('platform-get'),
});

// Expose API server information API
contextBridge.exposeInMainWorld('apiServer', {
    getInfo: () => ipcRenderer.invoke('api-server-info'),
});

// Expose settings window API
contextBridge.exposeInMainWorld('settingsWindow', {
    open: (initialTab?: string) => ipcRenderer.invoke('settings-window-open', initialTab),
    close: () => ipcRenderer.invoke('settings-window-close'),
    getInitialTab: () => ipcRenderer.invoke('settings-window-get-initial-tab'),
    onTabChange: (callback: (tab: string) => void) => {
        ipcRenderer.on('settings-change-tab', (_, tab) => callback(tab));
        return () => ipcRenderer.removeAllListeners('settings-change-tab');
    },
    navigateToThread: (threadId: string) => ipcRenderer.invoke('settings-navigate-to-thread', threadId),
});

// Expose prompt app runner window API
contextBridge.exposeInMainWorld('promptAppRunner', {
    open: (promptApp: unknown) => ipcRenderer.invoke('prompt-app-runner-open', promptApp),
    close: () => ipcRenderer.invoke('prompt-app-runner-close'),
    getPromptApp: () => ipcRenderer.invoke('prompt-app-runner-get-prompt-app'),
    navigateToThread: (threadId: string) => ipcRenderer.invoke('prompt-app-runner-navigate-to-thread', threadId),
    saveWindowSize: (promptAppId: string, width: number, height: number) =>
        ipcRenderer.invoke('prompt-app-save-window-size', promptAppId, width, height) as Promise<boolean>,
    registerShortcut: (promptAppId: string, promptAppData: { name: string; shortcut: string }) =>
        ipcRenderer.invoke('register-prompt-app-shortcut', promptAppId, promptAppData) as Promise<boolean>,
    unregisterShortcut: (promptAppId: string) => ipcRenderer.invoke('unregister-prompt-app-shortcut', promptAppId) as Promise<boolean>,
});

// Expose quick chat window API
contextBridge.exposeInMainWorld('quickChatWindow', {
    toggle: () => ipcRenderer.invoke('quick-chat-window-toggle'),
    close: () => ipcRenderer.invoke('quick-chat-window-close'),
    hide: () => ipcRenderer.invoke('quick-chat-window-hide'),
    expand: (threadId?: string, options?: { selectedMCPServers?: string[]; selectedTools?: string[] | '__auto__' }) =>
        ipcRenderer.invoke('quick-chat-window-expand', threadId, options),
    updateShortcut: (shortcut: string) => ipcRenderer.invoke('update-quick-chat-shortcut', shortcut),
    initializeShortcut: (shortcut?: string) => ipcRenderer.invoke('initialize-quick-chat-shortcut', shortcut),
    onFocusInput: (callback: () => void) => {
        ipcRenderer.on('quick-chat-focus-input', callback);
        return () => ipcRenderer.removeAllListeners('quick-chat-focus-input');
    },
});

// Expose system file operations API
contextBridge.exposeInMainWorld('systemFile', {
    openInPreview: (filePath: string) => ipcRenderer.invoke('open-in-system-preview', filePath),
    openExternal: (url: string) => ipcRenderer.invoke('open-external-url', url),
    showItemInFolder: (filePath: string) => ipcRenderer.invoke('show-item-in-folder', filePath) as Promise<boolean>,
    readAsDataUrl: (fileUrl: string) => ipcRenderer.invoke('read-file-as-data-url', fileUrl) as Promise<{ success: boolean; dataUrl?: string; error?: string }>,
});

// Expose clipboard API (bypasses Web API permission issues in Electron)
contextBridge.exposeInMainWorld('electronClipboard', {
    writeText: (text: string) => ipcRenderer.invoke('clipboard-write-text', text),
    readText: () => ipcRenderer.invoke('clipboard-read-text') as Promise<string>,
    writeImage: (dataURL: string) => ipcRenderer.invoke('clipboard-write-image', dataURL),
    write: (data: { text?: string; html?: string; rtf?: string }) => ipcRenderer.invoke('clipboard-write', data),
});

// Expose gallery window API
contextBridge.exposeInMainWorld('galleryWindow', {
    open: (imageId?: string) => ipcRenderer.invoke('gallery-window-open', imageId),
    close: () => ipcRenderer.invoke('gallery-window-close'),
    navigateToThread: (threadId: string) => ipcRenderer.invoke('gallery-navigate-to-thread', threadId),
    onNavigateToImage: (callback: (imageId: string) => void) => {
        ipcRenderer.on('gallery-navigate-to-image', (_, imageId) => callback(imageId));
        return () => ipcRenderer.removeAllListeners('gallery-navigate-to-image');
    },
});

interface GalleryImageMeta {
    id: string;
    mediaType: string;
    filename?: string;
    threadId?: string;
    threadTitle?: string;
    messageId?: string;
    partIndex?: number;
    createdAt?: string;
    url?: string; // Direct URL - if provided, skip API fetch
}

interface LightboxParams {
    images: GalleryImageMeta[];
    currentIndex: number;
    totalCount?: number;
    hasMore?: boolean;
}

// Expose lightbox window API
contextBridge.exposeInMainWorld('lightboxWindow', {
    open: (params: LightboxParams) => ipcRenderer.invoke('lightbox-window-open', params),
    close: () => ipcRenderer.invoke('lightbox-window-close'),
    navigateToThread: (threadId: string) => ipcRenderer.invoke('lightbox-navigate-to-thread', threadId),
    onUpdate: (callback: (params: LightboxParams) => void) => {
        ipcRenderer.on('lightbox-update', (_, params) => callback(params));
        return () => ipcRenderer.removeAllListeners('lightbox-update');
    },
});

contextBridge.exposeInMainWorld('almaApp', {
    getInfo: () => ipcRenderer.invoke('app-get-info') as Promise<AppInfo>,
    checkForUpdates: () => ipcRenderer.invoke('app-check-for-updates') as Promise<ManualUpdateResult>,
    getUpdateInfo: () => ipcRenderer.invoke('app-get-update-info') as Promise<UpdateInfoPayload | null>,
    downloadUpdate: () => ipcRenderer.invoke('app-download-update') as Promise<{ success: boolean; error?: string }>,
    quitAndInstall: () => ipcRenderer.invoke('app-quit-and-install') as Promise<void>,
    onAutoUpdateStatus: (callback: (payload: AutoUpdateStatusPayload) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, payload: AutoUpdateStatusPayload) => callback(payload);
        ipcRenderer.on('auto-update-status', handler);
        return () => ipcRenderer.removeListener('auto-update-status', handler);
    },
    setAutoStart: (enabled: boolean) => ipcRenderer.invoke('set-auto-start', enabled) as Promise<boolean>,
    getAutoStart: () => ipcRenderer.invoke('get-auto-start') as Promise<boolean>,
});

// Plugin commands API
export interface PluginCommand {
    id: string;
    pluginId: string;
    title?: string;
    description?: string;
}

contextBridge.exposeInMainWorld('pluginCommands', {
    getAll: () => ipcRenderer.invoke('plugin-get-commands') as Promise<PluginCommand[]>,
    execute: (commandId: string, ...args: unknown[]) => ipcRenderer.invoke('plugin-execute-command', commandId, ...args),
});

// Playwright browser installation status
export type PlaywrightInstallStatus = {
    installed: boolean;
    installing: boolean;
    error?: string;
    progress?: string;
};

contextBridge.exposeInMainWorld('playwright', {
    getStatus: () => ipcRenderer.invoke('playwright-get-status') as Promise<PlaywrightInstallStatus>,
    install: () => ipcRenderer.invoke('playwright-install') as Promise<{ success: boolean; error?: string }>,
    onStatusChange: (callback: (status: PlaywrightInstallStatus) => void) => {
        const handler = (_event: Electron.IpcRendererEvent, status: PlaywrightInstallStatus) => callback(status);
        ipcRenderer.on('playwright-install-status', handler);
        return () => ipcRenderer.removeListener('playwright-install-status', handler);
    },
});

// Expose directory selection API
contextBridge.exposeInMainWorld('selectDirectory', () => ipcRenderer.invoke('select-directory') as Promise<string | null>);

// Expose file selection and read API
contextBridge.exposeInMainWorld(
    'selectAndReadFile',
    (options?: { filters?: { name: string; extensions: string[] }[] }) =>
        ipcRenderer.invoke('select-and-read-file', options) as Promise<{ filePath: string; content: string } | null>
);

// GitHub Copilot OAuth types
export interface CopilotAuthResponse {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
}

export interface CopilotTokenResponse {
    access_token?: string;
    token_type?: string;
    scope?: string;
    error?: string;
    error_description?: string;
}

export interface CopilotApiTokenResponse {
    token: string;
    expires_at: number;
    refresh_in?: number;
    error?: string;
}

export interface CopilotUserResponse {
    login: string;
    avatar: string;
}

// Expose GitHub Copilot OAuth API
contextBridge.exposeInMainWorld('copilot', {
    getAuthMessage: (headers?: Record<string, string>) => ipcRenderer.invoke('copilot-get-auth-message', headers) as Promise<CopilotAuthResponse>,
    getCopilotToken: (deviceCode: string, headers?: Record<string, string>) =>
        ipcRenderer.invoke('copilot-get-copilot-token', deviceCode, headers) as Promise<CopilotTokenResponse>,
    saveCopilotToken: (accessToken: string) => ipcRenderer.invoke('copilot-save-copilot-token', accessToken) as Promise<void>,
    getToken: (headers?: Record<string, string>) => ipcRenderer.invoke('copilot-get-token', headers) as Promise<CopilotApiTokenResponse>,
    logout: () => ipcRenderer.invoke('copilot-logout') as Promise<void>,
    getUser: (accessToken: string) => ipcRenderer.invoke('copilot-get-user', accessToken) as Promise<CopilotUserResponse>,
    isAuthenticated: () => ipcRenderer.invoke('copilot-is-authenticated') as Promise<boolean>,
});

// Claude Subscribe (Pro/Max) OAuth types
export interface ClaudeSubscriptionAuthUrl {
    authUrl: string;
    codeVerifier: string;
    state: string;
}

export interface ClaudeSubscriptionTokens {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    expires_at: number;
    token_type: string;
    scope?: string;
}

export interface ClaudeSubscriptionModel {
    id: string;
    name: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
}

// Expose Claude Subscribe (Pro/Max) OAuth API
contextBridge.exposeInMainWorld('claudeSubscription', {
    getAuthUrl: () => ipcRenderer.invoke('claude-subscription-get-auth-url') as Promise<ClaudeSubscriptionAuthUrl>,
    startAuthorization: () => ipcRenderer.invoke('claude-subscription-start-authorization') as Promise<{ codeVerifier: string }>,
    completeAuthorization: (code: string, codeVerifier?: string) =>
        ipcRenderer.invoke('claude-subscription-complete-authorization', code, codeVerifier) as Promise<ClaudeSubscriptionTokens>,
    cancelAuthorization: () => ipcRenderer.invoke('claude-subscription-cancel-authorization') as Promise<void>,
    authorize: () => ipcRenderer.invoke('claude-subscription-authorize') as Promise<ClaudeSubscriptionTokens>,
    getAccessToken: () => ipcRenderer.invoke('claude-subscription-get-access-token') as Promise<string>,
    refreshTokens: () => ipcRenderer.invoke('claude-subscription-refresh-tokens') as Promise<ClaudeSubscriptionTokens>,
    isAuthenticated: () => ipcRenderer.invoke('claude-subscription-is-authenticated') as Promise<boolean>,
    isTokenValid: () => ipcRenderer.invoke('claude-subscription-is-token-valid') as Promise<boolean>,
    logout: () => ipcRenderer.invoke('claude-subscription-logout') as Promise<void>,
    getModels: () => ipcRenderer.invoke('claude-subscription-get-models') as Promise<ClaudeSubscriptionModel[]>,
});

// MCP OAuth types
export interface MCPOAuthStatus {
    isAuthorized: boolean;
    needsReauth: boolean;
    expiresAt?: number;
    scope?: string;
    error?: string;
}

// Expose MCP OAuth API
contextBridge.exposeInMainWorld('mcpOAuth', {
    getStatus: (serverId: string) => ipcRenderer.invoke('mcp-oauth-get-status', serverId) as Promise<MCPOAuthStatus>,
    startAuth: (serverId: string, serverUrl: string) =>
        ipcRenderer.invoke('mcp-oauth-start', serverId, serverUrl) as Promise<{ success: boolean; error?: string }>,
    revoke: (serverId: string) => ipcRenderer.invoke('mcp-oauth-revoke', serverId) as Promise<{ success: boolean }>,
    onAuthCallback: (callback: (serverId: string, result: { success: boolean; error?: string }) => void) => {
        const handler = (_: unknown, serverId: string, result: { success: boolean; error?: string }) => callback(serverId, result);
        ipcRenderer.on('mcp-oauth-callback', handler);
        return () => ipcRenderer.removeListener('mcp-oauth-callback', handler);
    },
    // Listen for servers that need re-authorization (token expired or refresh failed)
    onNeedsReauth: (callback: (serverId: string, serverName: string) => void) => {
        const handler = (_: unknown, serverId: string, serverName: string) => callback(serverId, serverName);
        ipcRenderer.on('mcp-oauth-needs-reauth', handler);
        return () => ipcRenderer.removeListener('mcp-oauth-needs-reauth', handler);
    },
});

// Whisper speech-to-text types
export interface WhisperStatus {
    initialized: boolean;
    currentModel: string | null;
    downloadedModels: string[];
}

export interface WhisperTranscribeResult {
    text: string;
    error?: string;
}

// Expose Whisper speech-to-text API
contextBridge.exposeInMainWorld('whisper', {
    getStatus: () => ipcRenderer.invoke('whisper-get-status') as Promise<WhisperStatus>,
    initialize: (modelId: string, language?: string) =>
        ipcRenderer.invoke('whisper-initialize', modelId, language) as Promise<{ success: boolean; error?: string }>,
    transcribe: (audioData: Float32Array, sampleRate: number) => {
        // Convert Float32Array to regular array for IPC serialization
        const audioArray = Array.from(audioData);
        return ipcRenderer.invoke('whisper-transcribe', audioArray, sampleRate) as Promise<WhisperTranscribeResult>;
    },
    dispose: () => ipcRenderer.invoke('whisper-dispose') as Promise<void>,
    getMicrophoneStatus: () => ipcRenderer.invoke('get-microphone-status') as Promise<string>,
    requestMicrophonePermission: () => ipcRenderer.invoke('request-microphone-permission') as Promise<{ granted: boolean; status?: string }>,
    openMicrophoneSettings: () => ipcRenderer.invoke('open-microphone-settings') as Promise<void>,
});

// Expose WebSearch debug API
contextBridge.exposeInMainWorld('webSearch', {
    openDebugWindow: () => ipcRenderer.invoke('websearch-open-debug-window') as Promise<string>,
    openXiaohongshuDebugWindow: () => ipcRenderer.invoke('websearch-open-xiaohongshu-debug-window') as Promise<string>,
});

// Expose WebFetch debug API
contextBridge.exposeInMainWorld('webFetch', {
    openBrowser: (url?: string) => ipcRenderer.invoke('webfetch-open-debug-window', url) as Promise<string>,
});

// Plugin Theme types
export interface PluginThemeApplyEvent {
    themeId: string;
    themeName: string;
    type: 'dark' | 'light';
    cssVariables: Record<string, string>;
}

// Expose plugin theme API
contextBridge.exposeInMainWorld('pluginTheme', {
    onApply: (callback: (event: PluginThemeApplyEvent) => void) => {
        const handler = (_: Electron.IpcRendererEvent, event: PluginThemeApplyEvent) => callback(event);
        ipcRenderer.on('plugin-theme-apply', handler);
        return () => ipcRenderer.removeListener('plugin-theme-apply', handler);
    },
    onClear: (callback: () => void) => {
        const handler = () => callback();
        ipcRenderer.on('plugin-theme-clear', handler);
        return () => ipcRenderer.removeListener('plugin-theme-clear', handler);
    },
});

// Plugin Status Bar types
export interface StatusBarItemState {
    id: string;
    pluginId: string;
    text: string;
    tooltip?: string;
    command?: string;
    alignment: 'left' | 'right';
    priority: number;
    visible: boolean;
}

export interface PluginStatusBarUpdateEvent {
    items: StatusBarItemState[];
}

// Expose plugin status bar API
contextBridge.exposeInMainWorld('pluginStatusBar', {
    onUpdate: (callback: (event: PluginStatusBarUpdateEvent) => void) => {
        const handler = (_: Electron.IpcRendererEvent, event: PluginStatusBarUpdateEvent) => callback(event);
        ipcRenderer.on('plugin-statusbar-update', handler);
        return () => ipcRenderer.removeListener('plugin-statusbar-update', handler);
    },
    getState: () => ipcRenderer.invoke('plugin-statusbar-get-state') as Promise<PluginStatusBarUpdateEvent>,
    executeCommand: (pluginId: string, command: string) => ipcRenderer.invoke('plugin-statusbar-execute-command', pluginId, command),
});

// Plugin Input Box types
export interface PluginInputBoxRequest {
    requestId: string;
    title?: string;
    prompt?: string;
    placeholder?: string;
    value?: string;
    password?: boolean;
}

// Expose plugin input box API for in-app modal
contextBridge.exposeInMainWorld('pluginInputBox', {
    onShow: (callback: (request: PluginInputBoxRequest) => void) => {
        const handler = (_: Electron.IpcRendererEvent, request: PluginInputBoxRequest) => callback(request);
        ipcRenderer.on('plugin-input-box-show', handler);
        return () => ipcRenderer.removeListener('plugin-input-box-show', handler);
    },
    respond: (requestId: string, value: string | null) => ipcRenderer.invoke('plugin-input-box-respond', requestId, value),
});

// Quick pick item interface
interface PluginQuickPickItem<T = unknown> {
    label: string;
    description?: string;
    detail?: string;
    value: T;
}

// Quick pick request interface
interface PluginQuickPickRequest {
    requestId: string;
    items: PluginQuickPickItem[];
    title?: string;
    placeholder?: string;
    canSelectMany?: boolean;
}

// Expose plugin quick pick API for in-app modal
contextBridge.exposeInMainWorld('pluginQuickPick', {
    onShow: (callback: (request: PluginQuickPickRequest) => void) => {
        const handler = (_: Electron.IpcRendererEvent, request: PluginQuickPickRequest) => callback(request);
        ipcRenderer.on('plugin-quick-pick-show', handler);
        return () => ipcRenderer.removeListener('plugin-quick-pick-show', handler);
    },
    respond: (requestId: string, value: unknown | null) => ipcRenderer.invoke('plugin-quick-pick-respond', requestId, value),
});

// Confirm dialog request interface
interface PluginConfirmDialogRequest {
    requestId: string;
    message: string;
    title?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    type?: 'info' | 'warning' | 'danger';
}

// Expose plugin confirm dialog API for in-app modal
contextBridge.exposeInMainWorld('pluginConfirmDialog', {
    onShow: (callback: (request: PluginConfirmDialogRequest) => void) => {
        const handler = (_: Electron.IpcRendererEvent, request: PluginConfirmDialogRequest) => callback(request);
        ipcRenderer.on('plugin-confirm-dialog-show', handler);
        return () => ipcRenderer.removeListener('plugin-confirm-dialog-show', handler);
    },
    respond: (requestId: string, confirmed: boolean) => ipcRenderer.invoke('plugin-confirm-dialog-respond', requestId, confirmed),
});

// Notification request interface
interface PluginNotificationRequest {
    message: string;
    type: 'info' | 'success' | 'warning' | 'error';
    duration?: number;
}

// Expose plugin notification API
contextBridge.exposeInMainWorld('pluginNotification', {
    onShow: (callback: (request: PluginNotificationRequest) => void) => {
        const handler = (_: Electron.IpcRendererEvent, request: PluginNotificationRequest) => callback(request);
        ipcRenderer.on('plugin-notification-show', handler);
        return () => ipcRenderer.removeListener('plugin-notification-show', handler);
    },
});
