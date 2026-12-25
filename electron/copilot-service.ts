import { app, net, safeStorage } from './headless/electron-shim';
import fs from 'fs';
import path from 'path';
import { authEndpoint, type GoBridgePost } from './auth-endpoint';
import { closeSecretFile, writeSecretFile } from './secret-file';

// GitHub OAuth configuration for Copilot
const CONFIG = {
    GITHUB_CLIENT_ID: 'Iv1.b507a08c87ecfe98', // GitHub Copilot client ID (same as VS Code)
    API_URLS: {
        GITHUB_DEVICE_CODE: 'https://github.com/login/device/code',
        GITHUB_ACCESS_TOKEN: 'https://github.com/login/oauth/access_token',
        GITHUB_USER: 'https://api.github.com/user',
        COPILOT_TOKEN: 'https://api.github.com/copilot_internal/v2/token',
        COPILOT_MODELS: 'https://api.githubcopilot.com/models',
    },
    ACCOUNTS_DIR_NAME: '.copilot_accounts',
    LEGACY_TOKEN_FILE_NAME: '.copilot_token',
    POLLING: {
        MAX_ATTEMPTS: 12,
        INITIAL_DELAY_MS: 5000,
        MAX_DELAY_MS: 16000,
    },
    DEFAULT_HEADERS: {
        accept: 'application/json',
        'editor-version': 'vscode/1.104.1',
        'editor-plugin-version': 'copilot-chat/0.26.7',
        'content-type': 'application/json',
        'user-agent': 'GitHubCopilotChat/0.26.7',
        'accept-encoding': 'gzip,deflate,br',
    } as Record<string, string>,
};

// Request headers for Copilot API calls
export const COPILOT_REQUEST_HEADERS = {
    'Copilot-Integration-Id': 'vscode-chat',
    'User-Agent': 'GitHubCopilotChat/0.26.7',
    'Editor-Version': 'vscode/1.104.1',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'editor-version': 'vscode/1.104.1',
    'editor-plugin-version': 'copilot-chat/0.26.7',
} as const;

export interface AuthResponse {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
}

export interface TokenResponse {
    access_token?: string;
    token_type?: string;
    scope?: string;
    error?: string;
    error_description?: string;
}

export interface CopilotTokenResponse {
    token: string;
    expires_at: number;
    refresh_in?: number;
    error?: string;
}

export interface UserResponse {
    login: string;
    avatar: string;
}

export interface CopilotModel {
    id: string;
    name: string;
    tokenizer?: string;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    streaming?: boolean;
    tools?: boolean;
    useResponses?: boolean;
}

/** Stored metadata for a GitHub account */
export interface CopilotAccountInfo {
    id: string; // GitHub username (unique identifier)
    username: string;
    avatar: string;
}

// Raw model response from Copilot API
interface CopilotModelApiResponse {
    id: string;
    name: string;
    // e.g. "gpt-4o-2024-11-20" — a string, despite looking numeric in old payloads
    version: string;
    capabilities: {
        type: string;
        tokenizer?: string;
        limits: {
            max_prompt_tokens?: number;
            max_output_tokens?: number;
        };
        supports: {
            streaming?: boolean;
            tool_calls?: boolean;
        };
    };
    model_picker_enabled: boolean;
    // "powerful" | "versatile" | "lightweight" — present on picker models since ~2026-06
    model_picker_category?: string | null;
    supported_endpoints?: string[];
    policy?: {
        state: string;
    };
}

class CopilotServiceError extends Error {
    constructor(
        message: string,
        public readonly cause?: unknown
    ) {
        super(message);
        this.name = 'CopilotServiceError';
    }
}

class CopilotService {
    private headers: Record<string, string>;
    private accountsDir: string;
    private legacyTokenFilePath: string;
    // Per-account cached Copilot API tokens (short-lived bearer tokens)
    private cachedCopilotTokens: Map<string, CopilotTokenResponse> = new Map();
    private cachedModels: CopilotModel[] | null = null;
    private modelsCacheTime: number = 0;
    private static readonly MODELS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
    private migrationDone = false;
    // go-bridge(copilot): when set, the Go server owns the account store,
    // the Copilot token cache and the model cache (server-go/PLAN.md "B16").
    private goPost: GoBridgePost | null = null;

    constructor() {
        this.headers = { ...CONFIG.DEFAULT_HEADERS };
        this.accountsDir = path.join(app.getPath('userData'), CONFIG.ACCOUNTS_DIR_NAME);
        this.legacyTokenFilePath = path.join(app.getPath('userData'), CONFIG.LEGACY_TOKEN_FILE_NAME);
    }

    /** Hand the account store to the Go server (ALMA_GO_COPILOT_URL). */
    useGoServer(post: GoBridgePost): void {
        this.goPost = post;
        this.cachedCopilotTokens.clear();
        this.cachedModels = null;
    }

    private async goCall<T>(op: string, extra?: Record<string, unknown>): Promise<T> {
        const res = await this.goPost!({ op, ...extra });
        if (res && typeof res.error === 'string') throw new CopilotServiceError(res.error);
        return res?.value as T;
    }

    /** customHeaders for the bridge, with their key order. */
    private static headerArgs(customHeaders?: Record<string, string>): Record<string, unknown> {
        return customHeaders ? { customHeaders, headerOrder: Object.keys(customHeaders) } : {};
    }

    // =========================================================================
    // Directory and file helpers
    // =========================================================================

    private async ensureAccountsDir(): Promise<void> {
        if (!fs.existsSync(this.accountsDir)) {
            await fs.promises.mkdir(this.accountsDir, { recursive: true });
        }
    }

    private getAccountTokenPath(accountId: string): string {
        return path.join(this.accountsDir, `${accountId}.token`);
    }

    private getAccountMetaPath(accountId: string): string {
        return path.join(this.accountsDir, `${accountId}.json`);
    }

    // =========================================================================
    // Legacy migration: .copilot_token → .copilot_accounts/
    // =========================================================================

    /**
     * Migrate legacy single-file token to multi-account storage.
     * On first call, if a .copilot_token file exists but no accounts dir,
     * we create a "default" account from the legacy token and fetch user info.
     */
    private async migrateLegacyToken(): Promise<void> {
        if (this.migrationDone) return;
        this.migrationDone = true;

        try {
            await fs.promises.access(this.legacyTokenFilePath);
        } catch {
            // No legacy token file, nothing to migrate
            return;
        }

        // Check if we already have accounts
        const accounts = await this.listAccounts();
        if (accounts.length > 0) {
            // Already migrated, clean up legacy file
            try {
                await fs.promises.unlink(this.legacyTokenFilePath);
            } catch {
                // ignore
            }
            return;
        }

        // Read legacy token
        try {
            const encryptedToken = await fs.promises.readFile(this.legacyTokenFilePath);
            let accessToken: string;

            if (!safeStorage.isEncryptionAvailable()) {
                accessToken = encryptedToken.toString('utf8');
            } else {
                accessToken = safeStorage.decryptString(Buffer.from(encryptedToken));
            }

            if (!accessToken) return;

            // Try to get user info for this token
            let username = 'default';
            let avatar = '';
            try {
                const user = await this.getUser(accessToken);
                username = user.login;
                avatar = user.avatar;
            } catch {
                // Can't get user info, use defaults
            }

            // Save as a new account
            await this.saveAccountToken(username, accessToken);
            await this.saveAccountMeta({ id: username, username, avatar });

            // Remove legacy file
            try {
                await fs.promises.unlink(this.legacyTokenFilePath);
            } catch {
                // ignore
            }

            console.log(`[Copilot] Migrated legacy token to account: ${username}`);
        } catch (error) {
            console.error('[Copilot] Failed to migrate legacy token:', error);
        }
    }

    // =========================================================================
    // Account token storage (encrypted)
    // =========================================================================

    private async saveAccountToken(accountId: string, accessToken: string): Promise<void> {
        await this.ensureAccountsDir();
        const tokenPath = this.getAccountTokenPath(accountId);

        if (!safeStorage.isEncryptionAvailable()) {
            await writeSecretFile(tokenPath, accessToken);
            return;
        }

        const encrypted = safeStorage.encryptString(accessToken);
        await writeSecretFile(tokenPath, encrypted);
    }

    private async getAccountAccessToken(accountId: string): Promise<string | null> {
        const tokenPath = this.getAccountTokenPath(accountId);
        try {
            await fs.promises.access(tokenPath);
            const data = await fs.promises.readFile(tokenPath);
            await closeSecretFile(tokenPath);

            if (!safeStorage.isEncryptionAvailable()) {
                return data.toString('utf8');
            }
            return safeStorage.decryptString(Buffer.from(data));
        } catch {
            return null;
        }
    }

    // =========================================================================
    // Account metadata storage
    // =========================================================================

    private async saveAccountMeta(info: CopilotAccountInfo): Promise<void> {
        await this.ensureAccountsDir();
        const metaPath = this.getAccountMetaPath(info.id);
        await fs.promises.writeFile(metaPath, JSON.stringify(info), 'utf8');
    }

    async getAccountMeta(accountId: string): Promise<CopilotAccountInfo | null> {
        if (this.goPost) return this.goCall('getAccountMeta', { accountId });
        const metaPath = this.getAccountMetaPath(accountId);
        try {
            const data = await fs.promises.readFile(metaPath, 'utf8');
            return JSON.parse(data) as CopilotAccountInfo;
        } catch {
            return null;
        }
    }

    // =========================================================================
    // Public: Multi-account management
    // =========================================================================

    /**
     * List all stored GitHub accounts.
     */
    async listAccounts(): Promise<CopilotAccountInfo[]> {
        if (this.goPost) return this.goCall('listAccounts');
        await this.ensureAccountsDir();
        try {
            const files = await fs.promises.readdir(this.accountsDir);
            const metaFiles = files.filter(f => f.endsWith('.json'));
            const accounts: CopilotAccountInfo[] = [];

            for (const file of metaFiles) {
                try {
                    const data = await fs.promises.readFile(path.join(this.accountsDir, file), 'utf8');
                    accounts.push(JSON.parse(data) as CopilotAccountInfo);
                } catch {
                    // Skip corrupt metadata files
                }
            }

            return accounts;
        } catch {
            return [];
        }
    }

    /**
     * Remove a specific account (token + metadata).
     */
    async removeAccount(accountId: string): Promise<void> {
        if (this.goPost) return this.goCall('removeAccount', { accountId });
        this.cachedCopilotTokens.delete(accountId);

        const tokenPath = this.getAccountTokenPath(accountId);
        const metaPath = this.getAccountMetaPath(accountId);

        try {
            await fs.promises.unlink(tokenPath);
        } catch {
            // ignore
        }
        try {
            await fs.promises.unlink(metaPath);
        } catch {
            // ignore
        }
    }

    /**
     * Check if a specific account is authenticated (has a stored token).
     */
    async isAccountAuthenticated(accountId: string): Promise<boolean> {
        if (this.goPost) return this.goCall('isAccountAuthenticated', { accountId });
        const tokenPath = this.getAccountTokenPath(accountId);
        try {
            await fs.promises.access(tokenPath);
            return true;
        } catch {
            return false;
        }
    }

    // =========================================================================
    // Public: OAuth flow (unchanged from before)
    // =========================================================================

    private updateHeaders(customHeaders?: Record<string, string>): void {
        this.headers = {
            ...CONFIG.DEFAULT_HEADERS,
            ...customHeaders,
        };
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Step 1: Get device code for OAuth flow
     */
    async getAuthMessage(customHeaders?: Record<string, string>): Promise<AuthResponse> {
        try {
            this.updateHeaders(customHeaders);
            const response = await net.fetch(authEndpoint(CONFIG.API_URLS.GITHUB_DEVICE_CODE), {
                method: 'POST',
                headers: {
                    ...this.headers,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    client_id: CONFIG.GITHUB_CLIENT_ID,
                    scope: 'read:user',
                }),
            });

            if (!response.ok) {
                throw new Error(`HTTP error: ${response.status}`);
            }

            return (await response.json()) as AuthResponse;
        } catch (error) {
            console.error('Failed to get auth message:', error);
            throw new CopilotServiceError('Failed to get GitHub authorization info', error);
        }
    }

    /**
     * Step 2: Poll for access token after user authorizes
     */
    async getCopilotToken(deviceCode: string, customHeaders?: Record<string, string>): Promise<TokenResponse> {
        this.updateHeaders(customHeaders);
        let currentDelay = CONFIG.POLLING.INITIAL_DELAY_MS;

        for (let attempt = 0; attempt < CONFIG.POLLING.MAX_ATTEMPTS; attempt++) {
            await this.delay(currentDelay);

            try {
                const response = await net.fetch(authEndpoint(CONFIG.API_URLS.GITHUB_ACCESS_TOKEN), {
                    method: 'POST',
                    headers: {
                        ...this.headers,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        client_id: CONFIG.GITHUB_CLIENT_ID,
                        device_code: deviceCode,
                        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                    }),
                });

                const data = (await response.json()) as TokenResponse;

                if (data.access_token) {
                    return data;
                }

                if (data.error === 'authorization_pending') {
                    currentDelay = Math.min(currentDelay * 2, CONFIG.POLLING.MAX_DELAY_MS);
                    continue;
                }

                if (data.error === 'slow_down') {
                    currentDelay = Math.min(currentDelay * 2, CONFIG.POLLING.MAX_DELAY_MS);
                    continue;
                }

                if (data.error === 'expired_token') {
                    throw new CopilotServiceError('Authorization request expired. Please try again.');
                }

                if (data.error === 'access_denied') {
                    throw new CopilotServiceError('Authorization was denied by the user.');
                }

                if (data.error) {
                    throw new CopilotServiceError(`Authorization error: ${data.error_description || data.error}`);
                }
            } catch (error) {
                if (error instanceof CopilotServiceError) {
                    throw error;
                }
                console.error(`Polling attempt ${attempt + 1} failed:`, error);
            }
        }

        throw new CopilotServiceError('Authorization timed out. Please try again.');
    }

    // =========================================================================
    // Public: Save token for an account (called after OAuth completes)
    // =========================================================================

    /**
     * Save access token for a specific account.
     * The accountId is the GitHub username.
     */
    async saveCopilotToken(accessToken: string, accountId?: string): Promise<CopilotAccountInfo> {
        if (this.goPost) return this.goCall('saveCopilotToken', { accessToken, accountId: accountId || '' });
        try {
            // Get user info to determine the account ID
            const user = await this.getUser(accessToken);
            const id = accountId || user.login;

            await this.saveAccountToken(id, accessToken);
            const info: CopilotAccountInfo = {
                id,
                username: user.login,
                avatar: user.avatar,
            };
            await this.saveAccountMeta(info);

            return info;
        } catch (error) {
            console.error('Failed to save copilot token:', error);
            throw new CopilotServiceError('Failed to save token', error);
        }
    }

    /**
     * Save an access token whose GitHub user the caller already fetched (the
     * native app runs the device flow itself and posts the result here).
     */
    async saveAccount(accessToken: string, user: UserResponse): Promise<CopilotAccountInfo> {
        if (this.goPost) return this.goCall('saveAccount', { accessToken, login: user.login, avatar: user.avatar });
        const id = user.login;
        await this.ensureAccountsDir();
        await this.saveAccountToken(id, accessToken);
        const info: CopilotAccountInfo = { id, username: user.login, avatar: user.avatar };
        await this.saveAccountMeta(info);
        return info;
    }

    // =========================================================================
    // Public: Check if ANY account is authenticated (backward compat)
    // =========================================================================

    async isAuthenticated(): Promise<boolean> {
        if (this.goPost) return this.goCall('isAuthenticated');
        await this.migrateLegacyToken();
        const accounts = await this.listAccounts();
        return accounts.length > 0;
    }

    // =========================================================================
    // Public: Get Copilot API token for a specific account
    // =========================================================================

    /**
     * Get Copilot API bearer token for a specific account.
     * If no accountId is provided, uses the first available account.
     */
    async getTokenForAccount(accountId: string, customHeaders?: Record<string, string>): Promise<CopilotTokenResponse> {
        if (this.goPost) return this.goCall('getTokenForAccount', { accountId, ...CopilotService.headerArgs(customHeaders) });
        try {
            this.updateHeaders(customHeaders);
            const accessToken = await this.getAccountAccessToken(accountId);

            if (!accessToken) {
                throw new CopilotServiceError(`No access token found for account "${accountId}". Please authenticate first.`);
            }

            // Check cached token
            const cached = this.cachedCopilotTokens.get(accountId);
            if (cached) {
                const now = Math.floor(Date.now() / 1000);
                if (cached.expires_at - now > 300) {
                    return cached;
                }
            }

            const response = await net.fetch(authEndpoint(CONFIG.API_URLS.COPILOT_TOKEN), {
                method: 'GET',
                headers: {
                    ...this.headers,
                    authorization: `token ${accessToken}`,
                },
            });

            if (!response.ok) {
                if (response.status === 401) {
                    await this.removeAccount(accountId);
                    throw new CopilotServiceError('Access token expired. Please re-authenticate.');
                }
                throw new Error(`HTTP error: ${response.status}`);
            }

            const data = (await response.json()) as CopilotTokenResponse;

            if (data.error) {
                throw new CopilotServiceError(`Failed to get Copilot token: ${data.error}`);
            }

            this.cachedCopilotTokens.set(accountId, data);
            return data;
        } catch (error) {
            if (error instanceof CopilotServiceError) {
                throw error;
            }
            console.error('Failed to get copilot token:', error);
            throw new CopilotServiceError('Failed to get Copilot API token', error);
        }
    }

    /**
     * Backward-compatible getToken: uses the first available account.
     * Prefer getTokenForAccount() with an explicit accountId.
     */
    async getToken(customHeaders?: Record<string, string>): Promise<CopilotTokenResponse> {
        if (this.goPost) return this.goCall('getToken', CopilotService.headerArgs(customHeaders));
        await this.migrateLegacyToken();
        const accounts = await this.listAccounts();
        if (accounts.length === 0) {
            throw new CopilotServiceError('No access token found. Please authenticate first.');
        }
        return this.getTokenForAccount(accounts[0].id, customHeaders);
    }

    // =========================================================================
    // Public: Get GitHub user information
    // =========================================================================

    async getUser(accessToken: string): Promise<UserResponse> {
        try {
            const response = await net.fetch(authEndpoint(CONFIG.API_URLS.GITHUB_USER), {
                method: 'GET',
                headers: {
                    Connection: 'keep-alive',
                    'user-agent': 'GitHubCopilotChat/0.26.7',
                    'Sec-Fetch-Site': 'none',
                    'Sec-Fetch-Mode': 'no-cors',
                    'Sec-Fetch-Dest': 'empty',
                    accept: 'application/json',
                    authorization: `token ${accessToken}`,
                },
            });

            if (!response.ok) {
                throw new Error(`HTTP error: ${response.status}`);
            }

            const data = (await response.json()) as { login: string; avatar_url: string };

            return {
                login: data.login,
                avatar: data.avatar_url,
            };
        } catch (error) {
            console.error('Failed to get user info:', error);
            throw new CopilotServiceError('Failed to get GitHub user info', error);
        }
    }

    // =========================================================================
    // Public: Logout
    // =========================================================================

    /**
     * Logout a specific account. If no accountId, removes all accounts (backward compat).
     */
    async logout(accountId?: string): Promise<void> {
        if (this.goPost) return this.goCall('logout', { accountId: accountId || '' });
        try {
            if (accountId) {
                await this.removeAccount(accountId);
            } else {
                // Legacy behavior: remove all accounts
                const accounts = await this.listAccounts();
                for (const account of accounts) {
                    await this.removeAccount(account.id);
                }
            }
        } catch (error) {
            console.error('Failed to logout:', error);
            throw new CopilotServiceError('Failed to logout', error);
        }
    }

    // =========================================================================
    // Public: Models (uses any available account for the API call)
    // =========================================================================

    /**
     * Get available Copilot models (with caching).
     * Optionally specify an accountId to use a specific account's token.
     */
    async getModels(accountId?: string): Promise<CopilotModel[]> {
        if (this.goPost) return this.goCall('getModels', { accountId: accountId || '' });
        const now = Date.now();
        // Never serve a cached empty list — an empty fetch result (transient API
        // hiccup or filter mismatch) must not blank out models for the whole TTL.
        if (this.cachedModels && this.cachedModels.length > 0 && now - this.modelsCacheTime < CopilotService.MODELS_CACHE_TTL_MS) {
            return this.cachedModels;
        }

        return this.fetchModels(accountId);
    }

    /**
     * GET the raw model list from the Copilot API.
     */
    private async requestModelList(token: string): Promise<CopilotModelApiResponse[]> {
        const response = await net.fetch(authEndpoint(CONFIG.API_URLS.COPILOT_MODELS), {
            method: 'GET',
            headers: {
                ...COPILOT_REQUEST_HEADERS,
                Authorization: `Bearer ${token}`,
            },
        });

        if (!response.ok) {
            throw new Error(`HTTP error: ${response.status}`);
        }

        const data = (await response.json()) as { data: CopilotModelApiResponse[] };
        return data.data;
    }

    /**
     * Best-effort enable of a per-model policy (what VS Code does when the user
     * picks a policy-gated model). A 200 no-op means the account's plan does not
     * include the model; the caller re-checks the policy state afterwards.
     */
    private async enableModelPolicy(modelId: string, token: string): Promise<void> {
        try {
            await net.fetch(authEndpoint(`${CONFIG.API_URLS.COPILOT_MODELS}/${encodeURIComponent(modelId)}/policy`), {
                method: 'POST',
                headers: {
                    ...COPILOT_REQUEST_HEADERS,
                    Authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ state: 'enabled' }),
            });
        } catch {
            // Best-effort: a failed enable just leaves the model policy-gated,
            // and the post-enable re-list filters it out.
        }
    }

    /**
     * Fetch fresh models from the API (bypasses cache, then repopulates it).
     */
    async fetchModels(accountId?: string): Promise<CopilotModel[]> {
        if (this.goPost) return this.goCall('fetchModels', { accountId: accountId || '' });
        try {
            const copilotToken = accountId ? await this.getTokenForAccount(accountId) : await this.getToken();

            // Picker models only. GitHub stopped setting model_picker_enabled
            // (always false since ~2026-06); the picker set is now signalled by
            // model_picker_category, so accept either signal.
            const isPickerModel = (model: CopilotModelApiResponse) =>
                model.capabilities.type === 'chat' && (model.model_picker_enabled || model.model_picker_category != null);

            let items = (await this.requestModelList(copilotToken.token)).filter(isPickerModel);

            // Policy-gated models fail with model_not_supported until enabled.
            // Try to enable them (paid plans), then re-list to see what stuck.
            const policyGated = items.filter(model => model.policy?.state === 'disabled');
            if (policyGated.length > 0) {
                await Promise.all(policyGated.map(model => this.enableModelPolicy(model.id, copilotToken.token)));
                items = (await this.requestModelList(copilotToken.token)).filter(isPickerModel);
            }

            // Drop models still gated by policy (e.g. not included in the plan —
            // Copilot Free accounts can't enable premium models via the API).
            const filteredModels = items.filter(model => model.policy?.state !== 'disabled');

            // Group by name and keep the highest version
            const nameMap = new Map<string, CopilotModelApiResponse>();
            for (const model of filteredModels) {
                const existing = nameMap.get(model.name);
                if (!existing || model.version > existing.version) {
                    nameMap.set(model.name, model);
                }
            }

            // Transform to CopilotModel format
            const models: CopilotModel[] = Array.from(nameMap.values()).map(model => {
                const supportedEndpoints = model.supported_endpoints || [];
                const useResponses = supportedEndpoints.includes('/responses');

                return {
                    id: model.id,
                    name: model.name,
                    tokenizer: model.capabilities.tokenizer,
                    maxInputTokens: model.capabilities.limits.max_prompt_tokens,
                    maxOutputTokens: model.capabilities.limits.max_output_tokens,
                    streaming: model.capabilities.supports.streaming,
                    tools: model.capabilities.supports.tool_calls,
                    useResponses,
                };
            });

            this.cachedModels = models;
            this.modelsCacheTime = Date.now();
            return models;
        } catch (error) {
            console.error('Failed to get Copilot models:', error);
            throw new CopilotServiceError('Failed to get Copilot models', error);
        }
    }

    /**
     * Check if a model should use the Responses API.
     */
    async isModelUsingResponses(modelId: string): Promise<boolean> {
        if (this.goPost) return this.goCall<boolean>('isModelUsingResponses', { modelId }).catch(() => false);
        try {
            const models = await this.getModels();
            const model = models.find(m => m.id === modelId);
            return model?.useResponses ?? false;
        } catch {
            return false;
        }
    }

    /**
     * Clear the models cache (call this after login/logout).
     */
    clearModelsCache(): void {
        if (this.goPost) {
            void this.goCall('clearModelsCache').catch(() => {});
            return;
        }
        this.cachedModels = null;
        this.modelsCacheTime = 0;
    }
}

// Export singleton instance
export const copilotService = new CopilotService();

/**
 * Create a fetch wrapper that adds dynamic Copilot-specific headers and
 * refreshes the bearer token on every request (like OpenCode does).
 *
 * This allows the SDK instance to be cached and reused — the token is always
 * fresh because it's resolved per-request inside the fetch wrapper, not baked
 * into the SDK at creation time.
 *
 * Headers added:
 * - Authorization: Bearer <fresh-copilot-token>
 * - x-initiator: "agent" or "user" based on message context (affects quota)
 * - Openai-Intent: conversation-edits
 * - Copilot-Vision-Request: only when images are present
 *
 * @param baseFetch  - The underlying fetch function to wrap (e.g. networkFetch)
 * @param accountId  - Optional GitHub account ID for multi-account support
 */
export function createCopilotFetch(baseFetch: typeof fetch, accountId?: string): typeof fetch {
    return async (input, init) => {
        // Get fresh Copilot API token on every request (cached internally with 5-min buffer)
        const copilotToken = accountId ? await copilotService.getTokenForAccount(accountId) : await copilotService.getToken();

        const url = input instanceof URL ? input.href : input instanceof Request ? input.url : input.toString();
        let isVision = false;
        let isAgent = false;
        let modelName = '';

        if (init?.body) {
            try {
                const bodyStr = typeof init.body === 'string' ? init.body : String(init.body);
                const body = JSON.parse(bodyStr);
                modelName = body.model || '';

                if (body.messages && url.includes('completions')) {
                    // Chat Completions API
                    const last = body.messages[body.messages.length - 1];
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    isVision = body.messages.some((msg: any) => Array.isArray(msg.content) && msg.content.some((part: any) => part.type === 'image_url'));
                    isAgent = last?.role !== 'user';
                } else if (body.input) {
                    // Responses API
                    const last = body.input[body.input.length - 1];
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    isVision = body.input.some((item: any) => Array.isArray(item?.content) && item.content.some((part: any) => part.type === 'input_image'));
                    isAgent = last?.role !== 'user';
                }
            } catch {
                // Ignore parse errors
            }
        }

        const headers = new Headers(init?.headers as HeadersInit);
        // Remove conflicting auth headers (matching opencode's pattern)
        headers.delete('x-api-key');
        // Override auth with fresh token (replaces SDK's placeholder apiKey)
        headers.set('Authorization', `Bearer ${copilotToken.token}`);
        headers.set('x-initiator', isAgent ? 'agent' : 'user');
        headers.set('Openai-Intent', 'conversation-edits');
        if (isVision) {
            headers.set('Copilot-Vision-Request', 'true');
        }
        // Add anthropic-beta header for Claude models on Copilot
        // Reference: opencode copilot.ts chat.headers hook (line 323-325)
        if (modelName.includes('claude')) {
            headers.set('anthropic-beta', 'interleaved-thinking-2025-05-14');
        }

        return baseFetch(input, { ...init, headers });
    };
}
