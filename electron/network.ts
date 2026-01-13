import { databaseService } from './database-sqlite';
import { Agent, ProxyAgent, buildConnector, type Dispatcher } from 'undici';
import { SocksClient } from 'socks';

export type ProxyType = 'http' | 'https' | 'socks5';

export interface ProxySettings {
    enabled: boolean;
    type: ProxyType;
    host: string;
    port: number;
    username?: string;
    password?: string;
}

export interface NetworkSettings {
    proxy: ProxySettings;
    timeout: number;
    retryAttempts: number;
    userAgent?: string;
}

const defaultNetworkSettings: NetworkSettings = {
    proxy: {
        enabled: false,
        type: 'http',
        host: '',
        port: 8080,
    },
    timeout: 30_000,
    retryAttempts: 3,
    userAgent: undefined,
};

const clamp = (value: number, min: number, max: number): number => {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
};

let cachedSettings: NetworkSettings = defaultNetworkSettings;
let lastLoadedAt = 0;
let cachedProxyDispatcher: Dispatcher | undefined;
let cachedDispatcherKey: string | undefined;

export function normalizeProxySettings(proxy: unknown): ProxySettings {
    if (!proxy || typeof proxy !== 'object') {
        return { ...defaultNetworkSettings.proxy };
    }

    const { enabled, type, host, port, username, password } = proxy as Partial<ProxySettings>;
    return {
        enabled: Boolean(enabled),
        type: type === 'https' || type === 'socks5' ? type : 'http',
        host: typeof host === 'string' ? host : '',
        port: clamp(typeof port === 'number' ? port : Number(port), 1, 65535) || defaultNetworkSettings.proxy.port,
        username: typeof username === 'string' && username.length > 0 ? username : undefined,
        password: typeof password === 'string' && password.length > 0 ? password : undefined,
    };
}

function normalizeNetworkSettings(raw: unknown): NetworkSettings {
    if (!raw || typeof raw !== 'object') {
        return { ...defaultNetworkSettings };
    }

    const source = raw as Partial<NetworkSettings>;

    return {
        proxy: normalizeProxySettings((source as Record<string, unknown>).proxy),
        timeout: clamp(typeof source.timeout === 'number' ? source.timeout : Number(source.timeout), 5_000, 120_000) || defaultNetworkSettings.timeout,
        retryAttempts: clamp(typeof source.retryAttempts === 'number' ? source.retryAttempts : Number(source.retryAttempts), 0, 10) || 0,
        userAgent: typeof source.userAgent === 'string' && source.userAgent.trim().length > 0 ? source.userAgent.trim() : undefined,
    };
}

function loadSettingsFromStore(): NetworkSettings {
    try {
        const stored = databaseService.getSettings();
        if (!stored) {
            return { ...defaultNetworkSettings };
        }
        const parsed = JSON.parse(stored.settingsData);
        const network = (parsed && typeof parsed === 'object' ? parsed.network : undefined) as unknown;
        return normalizeNetworkSettings(network);
    } catch (error) {
        console.warn('Failed to read network settings, falling back to defaults:', error);
        return { ...defaultNetworkSettings };
    }
}

export function getNetworkSettings(): NetworkSettings {
    const now = Date.now();
    if (now - lastLoadedAt > 5_000) {
        cachedSettings = loadSettingsFromStore();
        lastLoadedAt = now;
    }
    return cachedSettings;
}

function disposeCachedDispatcher(): void {
    if (cachedProxyDispatcher) {
        const dispatcher = cachedProxyDispatcher;
        cachedProxyDispatcher = undefined;
        cachedDispatcherKey = undefined;
        dispatcher
            .close()
            .catch(error => {
                console.warn('Failed to close proxy dispatcher', error);
            })
            .finally(() => undefined);
    }
}

export function invalidateNetworkSettingsCache(): void {
    lastLoadedAt = 0;
    disposeCachedDispatcher();
}

function buildProxyUrl(proxy: ProxySettings): string {
    const protocol = proxy.type === 'https' ? 'https' : 'http';
    const credentials = proxy.username ? `${encodeURIComponent(proxy.username)}${proxy.password ? `:${encodeURIComponent(proxy.password)}` : ''}@` : '';
    return `${protocol}://${credentials}${proxy.host}:${proxy.port}`;
}

function createHttpProxyDispatcher(proxy: ProxySettings): Dispatcher {
    return new ProxyAgent({
        uri: buildProxyUrl(proxy),
    });
}

function createSocksProxyDispatcher(proxy: ProxySettings): Dispatcher {
    const tlsConnector = buildConnector({ allowH2: false });
    return new Agent({
        connect: (opts, callback) => {
            const host = opts.hostname ?? opts.host;
            const port = typeof opts.port === 'number' ? opts.port : Number(opts.port) || (opts.protocol === 'https:' ? 443 : 80);

            SocksClient.createConnection({
                proxy: {
                    host: proxy.host,
                    port: proxy.port,
                    type: 5,
                    userId: proxy.username,
                    password: proxy.password,
                },
                command: 'connect',
                destination: { host, port },
            })
                .then(({ socket }) => {
                    socket.setKeepAlive(true, 60_000);

                    const cleanupOnError = (error: unknown) => {
                        socket.destroy();
                        callback(error as Error, null);
                    };

                    if (opts.protocol === 'https:') {
                        const servername = opts.servername ?? host;
                        const tlsOptions = {
                            ...opts,
                            servername,
                            host,
                            hostname: host,
                            httpSocket: socket,
                        } as Parameters<typeof tlsConnector>[0];
                        tlsOptions.port = String(port);

                        tlsConnector(tlsOptions, (err, tlsSocket) => {
                            if (err) {
                                cleanupOnError(err);
                                return;
                            }
                            tlsSocket.setKeepAlive(true, 60_000);
                            callback(null, tlsSocket);
                        });
                    } else {
                        callback(null, socket);
                    }
                })
                .catch(error => {
                    callback(error as Error, null);
                });
        },
    });
}

function createProxyDispatcher(proxy: ProxySettings): Dispatcher {
    return proxy.type === 'socks5' ? createSocksProxyDispatcher(proxy) : createHttpProxyDispatcher(proxy);
}

function getProxyDispatcher(settings: NetworkSettings): Dispatcher | undefined {
    const proxy = settings.proxy;
    if (!proxy.enabled || !proxy.host || !proxy.port) {
        return undefined;
    }

    const key = JSON.stringify([proxy.type, proxy.host, proxy.port, proxy.username, proxy.password]);
    if (cachedProxyDispatcher && cachedDispatcherKey === key) {
        return cachedProxyDispatcher;
    }

    disposeCachedDispatcher();

    cachedDispatcherKey = key;
    cachedProxyDispatcher = createProxyDispatcher(proxy);
    return cachedProxyDispatcher;
}

const baseFetch: typeof fetch = globalThis.fetch.bind(globalThis);

type InternalRequestInit = RequestInit & { dispatcher?: Dispatcher };

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function createAbortController(signal: AbortSignal | null | undefined, timeoutMs: number) {
    const controller = new AbortController();
    let timedOut = false;
    let abortedExternally = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('Request timeout'));
    }, timeoutMs);

    const onAbort = () => {
        abortedExternally = true;
        if (!controller.signal.aborted) {
            controller.abort(signal?.reason);
        }
    };

    if (signal) {
        if (signal.aborted) {
            onAbort();
        } else {
            signal.addEventListener('abort', onAbort);
        }
    }

    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        abortedExternally: () => abortedExternally,
        cleanup: () => {
            clearTimeout(timeoutId);
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        },
    };
}

function shouldRetryResponse(response: Response): boolean {
    if (response.ok) return false;
    const status = response.status;
    return status === 408 || status === 425 || status === 429 || status >= 500;
}

function getRetryDelay(attempt: number): number {
    const base = 250 * Math.pow(2, attempt);
    return clamp(base, 250, 5_000);
}

function isAbortError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name: string }).name === 'AbortError');
}

export const networkFetch: typeof fetch = async (input, init = {}) => {
    if (input instanceof Request) {
        console.warn('networkFetch received a Request object; falling back to native fetch without overrides.');
        return baseFetch(input, init);
    }

    const settings = getNetworkSettings();
    const headers = new Headers(init.headers ?? undefined);
    if (settings.userAgent) {
        headers.set('User-Agent', settings.userAgent);
    }

    const dispatcher = getProxyDispatcher(settings);
    const retries = clamp(settings.retryAttempts, 0, 10);
    const timeoutMs = clamp(settings.timeout, 1_000, 300_000);

    let attempt = 0;
    let lastError: unknown;

    while (attempt <= retries) {
        const abortController = createAbortController(init.signal, timeoutMs);
        try {
            const response = await baseFetch(input, {
                ...init,
                headers,
                dispatcher,
                signal: abortController.signal,
            } as InternalRequestInit);

            if (!shouldRetryResponse(response) || attempt === retries) {
                return response;
            }

            lastError = new Error(`HTTP ${response.status}`);
            await response.arrayBuffer().catch(() => undefined);
        } catch (error) {
            lastError = error;
            const abortTriggered = isAbortError(error);
            if (abortController.abortedExternally() || (abortTriggered && !abortController.timedOut())) {
                throw error;
            }
            if (attempt === retries) {
                throw error;
            }
        } finally {
            abortController.cleanup();
        }

        await delay(getRetryDelay(attempt));
        attempt += 1;
    }

    throw lastError instanceof Error ? lastError : new Error('Network request failed');
};

/**
 * Wrap a custom fetch function with proxy support.
 * If customFetch is provided, it will be called with the proxy dispatcher added to the options.
 * If customFetch is not provided, networkFetch will be used.
 *
 * @param customFetch - Optional custom fetch function to wrap
 * @returns A fetch function that applies proxy settings
 */
export function wrapFetchWithProxy(customFetch?: typeof fetch): typeof fetch {
    if (!customFetch) {
        return networkFetch;
    }

    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const settings = getNetworkSettings();
        const dispatcher = getProxyDispatcher(settings);

        // Add User-Agent if configured
        const headers = new Headers(init?.headers ?? undefined);
        if (settings.userAgent) {
            headers.set('User-Agent', settings.userAgent);
        }

        // Call the custom fetch with the proxy dispatcher
        return customFetch(input, {
            ...init,
            headers,
            dispatcher,
        } as InternalRequestInit);
    };
}

export interface ProxyTestResult {
    ok: boolean;
    status?: number;
    latencyMs?: number;
    ip?: string;
    countryCode?: string;
    countryFlag?: string;
    error?: string;
}

const DEFAULT_PROXY_TEST_URL = 'https://icanhazip.com';

/**
 * Build Electron session proxy configuration from network settings.
 * Returns proxy config for use with session.setProxy().
 */
export function buildElectronProxyConfig(): Electron.ProxyConfig {
    const settings = getNetworkSettings();
    const proxy = settings.proxy;

    if (!proxy.enabled || !proxy.host || !proxy.port) {
        return { mode: 'direct' as const };
    }

    // Build proxy rules string
    // Format: [<scheme>=]<uri>[;<uri>...]
    // For SOCKS5: socks5://host:port
    // For HTTP/HTTPS: http://host:port (works for both http and https targets)
    let proxyUrl: string;
    if (proxy.type === 'socks5') {
        proxyUrl = `socks5://${proxy.host}:${proxy.port}`;
    } else {
        // HTTP and HTTPS proxies use the same format
        proxyUrl = `http://${proxy.host}:${proxy.port}`;
    }

    return {
        mode: 'fixed_servers' as const,
        proxyRules: proxyUrl,
    };
}

/**
 * Apply proxy settings to an Electron session.
 * Call this after creating a BrowserWindow to route its traffic through the configured proxy.
 */
export async function applyProxyToSession(session: Electron.Session): Promise<void> {
    const proxyConfig = buildElectronProxyConfig();
    await session.setProxy(proxyConfig);
}

/**
 * Set up proxy authentication for a webContents.
 * Call this after creating a BrowserWindow to handle proxy authentication.
 */
export function setupProxyAuth(webContents: Electron.WebContents): void {
    const settings = getNetworkSettings();
    const proxy = settings.proxy;

    if (proxy.enabled && proxy.username) {
        webContents.on('login', (event, _details, authInfo, callback) => {
            // Only respond to proxy authentication requests
            if (authInfo.isProxy) {
                event.preventDefault();
                callback(proxy.username!, proxy.password || '');
            }
        });
    }
}

export async function testProxyConnection(proxy: ProxySettings, testUrl: string = DEFAULT_PROXY_TEST_URL, timeoutMs = 8_000): Promise<ProxyTestResult> {
    const normalized = normalizeProxySettings(proxy);
    if (!normalized.enabled) {
        return { ok: false, error: 'Proxy disabled' };
    }
    if (!normalized.host || !normalized.port) {
        return { ok: false, error: 'Proxy host/port required' };
    }

    const dispatcher = createProxyDispatcher(normalized);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error('Proxy test timeout')), timeoutMs);
    const started = Date.now();

    try {
        const response = await baseFetch(testUrl, {
            dispatcher,
            signal: controller.signal,
        } as InternalRequestInit);

        const latencyMs = Date.now() - started;
        if (response.ok) {
            let ip: string | undefined;
            try {
                ip = (await response.text()).trim();
            } catch {
                ip = undefined;
            }
            let countryCode: string | undefined;
            if (ip) {
                try {
                    const countryRes = await baseFetch(`https://api.country.is/${encodeURIComponent(ip)}`, {
                        dispatcher,
                        signal: controller.signal,
                    } as InternalRequestInit);
                    if (countryRes.ok) {
                        const json = (await countryRes.json()) as { country?: string };
                        countryCode = json.country;
                    }
                } catch {
                    // ignore country lookup errors
                }
            }
            const countryFlag =
                countryCode && countryCode.length === 2
                    ? String.fromCodePoint(
                          ...countryCode
                              .toUpperCase()
                              .split('')
                              .map(c => 0x1f1e6 - 65 + c.charCodeAt(0))
                      )
                    : undefined;
            return { ok: true, status: response.status, latencyMs, ip, countryCode, countryFlag };
        }
        return { ok: false, status: response.status, latencyMs, error: `HTTP ${response.status}` };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
        clearTimeout(timeoutId);
        // Ensure we don't leak sockets
        if (typeof dispatcher.close === 'function') {
            await dispatcher.close().catch(() => undefined);
        }
    }
}
