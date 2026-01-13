import { tool, zodSchema } from 'ai';
import { BrowserWindow, session } from 'electron';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { DEFAULT_MAX_BYTES } from './utils';
import { networkFetch, applyProxyToSession, setupProxyAuth } from '../network';

const _require = createRequire(import.meta.url);
const TurndownService: typeof import('turndown') = _require('turndown');
const turndown = new TurndownService({
    codeBlockStyle: 'fenced',
    headingStyle: 'atx',
});
const { gfm } = _require('turndown-plugin-gfm') as {
    gfm: Parameters<(typeof turndown)['use']>[0];
};
turndown.use(gfm);

const MAX_MARKDOWN_CHARS = 60_000;
const SELECTORS_TO_REMOVE: readonly string[] = ['script,noscript,style,link,svg,img,video,iframe,canvas', '.reflist'];
const MAX_VISIT_TIMEOUT_MS = 20_000;
// Use Chrome 124 User-Agent to match Electron 30's Chromium version
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const webFetchInputSchema = z.object({
    url: z.string().url(),
    prompt: z.string().min(1),
    max_bytes: z.number().int().positive().max(2_000_000).optional().default(DEFAULT_MAX_BYTES),
});

const webFetchOutputSchema = z.object({
    url: z.string(),
    contentType: z.string().nullable(),
    markdown: z.string(),
    truncated: z.boolean(),
    summary: z.string().optional(),
    highlights: z.array(z.string()).optional(),
    retrievedAt: z.string(),
});

let readabilityBundle: string | null = null;
const getReadabilityBundle = (): string => {
    if (readabilityBundle) {
        return readabilityBundle;
    }
    const readabilityPath = _require.resolve('@mozilla/readability/Readability.js');
    const source = readFileSync(readabilityPath, 'utf8');
    readabilityBundle = `
        (() => {
            const module = { exports: {} };
            const exports = module.exports;
            ${source}
            window.Readability = module.exports || exports;
        })();
    `;
    return readabilityBundle;
};

/**
 * Create a BrowserWindow for fetching web content
 * Window is positioned off-screen and transparent to avoid disturbing user
 * but still "shown" to avoid triggering anti-bot detection.
 * Uses a dedicated session partition to avoid blocking the main app's network requests.
 */
const createFetchWindow = async (): Promise<BrowserWindow> => {
    // Use a dedicated session partition for WebFetch to avoid interfering with the main app's requests
    // The persist: prefix ensures cookies are persisted across sessions
    const webFetchSession = session.fromPartition('persist:webfetch');

    const fetchWindow = new BrowserWindow({
        width: 1280,
        height: 800,
        // Position far off-screen and make transparent so it doesn't disturb the user
        // Window is still "shown" to avoid anti-bot detection
        x: -99999,
        y: -99999,
        opacity: 0,
        show: false,
        title: 'WebFetch',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            session: webFetchSession,
        },
    });

    // Apply proxy settings to the WebFetch session
    await applyProxyToSession(webFetchSession);

    // Set up proxy authentication for this window
    setupProxyAuth(fetchWindow.webContents);

    // Session-level User-Agent spoofing to avoid anti-bot detection
    // This only affects the WebFetch session, not the main app
    webFetchSession.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
        const headers = {
            ...details.requestHeaders,
            'User-Agent': USER_AGENT,
        };
        callback({ requestHeaders: headers });
    });

    // Mute audio
    fetchWindow.webContents.setAudioMuted(true);

    // Ignore mouse events so users can't accidentally click on the invisible window
    fetchWindow.setIgnoreMouseEvents(true);

    // Show window off-screen without stealing focus
    fetchWindow.showInactive();

    return fetchWindow;
};

const htmlToMarkdown = (html: string): string => {
    const markdown = turndown.turndown(html);
    return markdown
        .split('\n')
        .map(line => line.trimEnd())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
};

/**
 * Wait for page to be fully loaded by tracking:
 * 1. Network requests via Electron's webRequest API
 * 2. DOM stability (no changes for a period)
 */
const waitForPageLoad = async (window: BrowserWindow, maxWaitMs: number = 20000): Promise<void> => {
    return new Promise(resolve => {
        const startTime = Date.now();
        const networkIdleThreshold = 2000; // No network activity for 2 seconds
        const domStableThreshold = 1500; // DOM must be stable for 1.5 seconds
        const checkInterval = 300;

        let pendingRequests = 0;
        let lastNetworkActivity = Date.now();
        let lastDomSize = 0;
        let domStableSince = 0;

        // Track network requests using Electron's webRequest API
        const onBeforeRequest = () => {
            pendingRequests++;
            lastNetworkActivity = Date.now();
        };

        const onCompleted = () => {
            pendingRequests = Math.max(0, pendingRequests - 1);
            lastNetworkActivity = Date.now();
        };

        const onErrorOccurred = () => {
            pendingRequests = Math.max(0, pendingRequests - 1);
            lastNetworkActivity = Date.now();
        };

        // Register listeners
        const ses = window.webContents.session;
        ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, onBeforeRequest);
        ses.webRequest.onCompleted({ urls: ['*://*/*'] }, onCompleted);
        ses.webRequest.onErrorOccurred({ urls: ['*://*/*'] }, onErrorOccurred);

        const cleanup = () => {
            // Remove listeners by setting null handlers
            ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, null);
            ses.webRequest.onCompleted({ urls: ['*://*/*'] }, null);
            ses.webRequest.onErrorOccurred({ urls: ['*://*/*'] }, null);
        };

        const checkStability = async () => {
            // Timeout check
            if (Date.now() - startTime >= maxWaitMs) {
                console.log('[WebFetch] Max wait time reached, proceeding anyway');
                cleanup();
                resolve();
                return;
            }

            try {
                // Check DOM size
                const domSize = await window.webContents.executeJavaScript('document.body ? document.body.innerHTML.length : 0');

                const now = Date.now();
                const networkIdle = pendingRequests === 0 && now - lastNetworkActivity >= networkIdleThreshold;

                // Check DOM stability
                if (domSize === lastDomSize) {
                    if (domStableSince === 0) {
                        domStableSince = now;
                    }
                } else {
                    domStableSince = 0;
                    lastDomSize = domSize;
                }

                const domStable = domStableSince > 0 && now - domStableSince >= domStableThreshold;

                // Both network idle and DOM stable
                if (networkIdle && domStable) {
                    console.log(`[WebFetch] Page loaded and stable (DOM size: ${domSize}, waited: ${now - startTime}ms)`);
                    cleanup();
                    resolve();
                    return;
                }
            } catch {
                // Page might be navigating, continue waiting
            }

            setTimeout(checkStability, checkInterval);
        };

        // Start checking after initial delay to let page start loading
        setTimeout(checkStability, 500);
    });
};

const fetchWithElectron = async (url: string): Promise<{ html: string; contentType: string | null }> => {
    const window = await createFetchWindow();

    try {
        // Load URL with timeout
        const loadTimeout = setTimeout(() => {
            if (!window.isDestroyed()) {
                window.webContents.stop();
            }
        }, MAX_VISIT_TIMEOUT_MS);

        try {
            await window.loadURL(url);
        } catch (error) {
            console.error('[WebFetch] Failed to load URL:', error);
            throw error;
        } finally {
            clearTimeout(loadTimeout);
        }

        // Wait for page to be fully loaded (dynamic content, network idle, DOM stable)
        await waitForPageLoad(window);

        // Debug: log page info
        const pageInfo = await window.webContents.executeJavaScript(`
            (function() {
                return {
                    url: window.location.href,
                    title: document.title,
                    bodyLength: document.body ? document.body.innerHTML.length : 0,
                    textLength: document.body ? document.body.innerText.length : 0,
                };
            })()
        `);
        console.log('[WebFetch] Page info:', pageInfo);

        let html: string;

        // Try site-specific extraction FIRST (before removing elements)
        const currentUrl = pageInfo.url as string;

        if (currentUrl.includes('xiaohongshu.com')) {
            console.log('[WebFetch] Detected Xiaohongshu, using site-specific extraction');

            const xhsContent = await window.webContents.executeJavaScript(`
                (function() {
                    const noteContainer = document.querySelector('.note-content');
                    const detailTitle = document.querySelector('#detail-title');
                    const detailDesc = document.querySelector('#detail-desc');
                    const noteText = document.querySelector('.note-text');

                    // Return debug info along with content
                    const debug = {
                        hasNoteContainer: !!noteContainer,
                        hasDetailTitle: !!detailTitle,
                        hasDetailDesc: !!detailDesc,
                        hasNoteText: !!noteText,
                        noteContainerText: noteContainer ? noteContainer.innerText.substring(0, 100) : null,
                        detailTitleText: detailTitle ? detailTitle.innerText : null,
                        noteTextContent: noteText ? noteText.innerText.substring(0, 100) : null,
                    };

                    let content = '';

                    // Title
                    if (detailTitle && detailTitle.innerText.trim()) {
                        content += '# ' + detailTitle.innerText.trim() + '\\n\\n';
                    }

                    // Main text content
                    if (noteText && noteText.innerText.trim()) {
                        content += noteText.innerText.trim();
                    } else if (detailDesc && detailDesc.innerText.trim()) {
                        content += detailDesc.innerText.trim();
                    } else if (noteContainer && noteContainer.innerText.trim()) {
                        content += noteContainer.innerText.trim();
                    }

                    return { debug, content };
                })()
            `);

            console.log('[WebFetch] XHS debug info:', xhsContent.debug);
            console.log('[WebFetch] XHS content length:', xhsContent.content?.length || 0);

            if (xhsContent.content && xhsContent.content.length > 50) {
                html = xhsContent.content;
                console.log('[WebFetch] Using Xiaohongshu extraction');
            } else {
                // Fallback to body text for XHS
                html = await window.webContents.executeJavaScript('document.body ? document.body.innerText : ""');
                console.log('[WebFetch] XHS fallback to body.innerText, length:', html.length);
            }
        } else {
            // For other sites, use Readability

            // Remove unwanted elements
            await window.webContents.executeJavaScript(`
                (function() {
                    const selectors = ${JSON.stringify(SELECTORS_TO_REMOVE)};
                    selectors.forEach(selector => {
                        document.querySelectorAll(selector).forEach(el => el.remove());
                    });
                })()
            `);

            // Inject Readability and extract article
            await window.webContents.executeJavaScript(getReadabilityBundle());

            const article = await window.webContents.executeJavaScript(`
                (function() {
                    const Readability = window.Readability;
                    if (typeof Readability !== 'function') return null;
                    const reader = new Readability(document.cloneNode(true));
                    const parsed = reader.parse();
                    if (!parsed) return null;
                    return {
                        title: parsed.title,
                        content: parsed.content,
                        textContent: parsed.textContent,
                        contentLength: parsed.content ? parsed.content.length : 0,
                    };
                })()
            `);

            console.log('[WebFetch] Readability result:', article ? { title: article.title, contentLength: article.contentLength } : 'null');

            if (article?.content) {
                html = article.content;
            } else {
                // Fallback to body
                html = await window.webContents.executeJavaScript(`
                    (function() {
                        const selectors = ['main', 'article', '[role="main"]', '.content', '#content', '.post', '.article'];
                        for (const sel of selectors) {
                            const el = document.querySelector(sel);
                            if (el && el.innerHTML.length > 500) {
                                return el.innerHTML;
                            }
                        }
                        return document.body ? document.body.innerHTML : '';
                    })()
                `);
                console.log('[WebFetch] Fallback content length:', html.length);
            }
        }

        const contentType = 'text/html';

        return { html, contentType };
    } finally {
        if (!window.isDestroyed()) {
            window.destroy();
        }
    }
};

const buildSummary = (markdown: string): string => {
    const lines = markdown.split('\n').filter(Boolean);
    return lines.slice(0, 5).join(' ');
};

const extractHighlights = (markdown: string, prompt: string): string[] => {
    const keywords = Array.from(new Set(prompt.split(/[^a-zA-Z0-9]+/).filter(token => token.length >= 4))).slice(0, 5);
    if (keywords.length === 0) return [];
    const lowerLines = markdown
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
    const highlights: string[] = [];
    for (const keyword of keywords) {
        const lowerKeyword = keyword.toLowerCase();
        const line = lowerLines.find(candidate => candidate.toLowerCase().includes(lowerKeyword));
        if (line) {
            highlights.push(`(${keyword}) ${line}`);
        }
        if (highlights.length >= 5) break;
    }
    return highlights;
};

export const webFetchTool = tool<z.infer<typeof webFetchInputSchema>, z.infer<typeof webFetchOutputSchema>>({
    description: 'Fetch a URL using hidden browser window to capture JS-rendered content, convert HTML to markdown, and return prompt-aligned highlights.',
    inputSchema: zodSchema(webFetchInputSchema),
    outputSchema: zodSchema(webFetchOutputSchema),
    execute: async ({ url, prompt, max_bytes }) => {
        let html: string;
        let contentType: string | null;

        try {
            // Try Electron BrowserWindow first to get JS-rendered content
            const result = await fetchWithElectron(url);
            html = result.html;
            contentType = result.contentType;
        } catch {
            // Fallback to simple fetch if Electron fails
            const response = await networkFetch(url);
            if (!response.ok) {
                throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
            }
            const buffer = await response.arrayBuffer();
            const truncatedBuffer = buffer.byteLength > max_bytes;
            const limited = truncatedBuffer ? buffer.slice(0, max_bytes) : buffer;
            html = new TextDecoder('utf8').decode(limited);
            contentType = response.headers.get('content-type');
        }

        const markdown = contentType?.toLowerCase().includes('html') ? htmlToMarkdown(html) : html;
        const truncated = markdown.length > MAX_MARKDOWN_CHARS;
        const slicedMarkdown = truncated ? `${markdown.slice(0, MAX_MARKDOWN_CHARS)}\n…` : markdown;
        const highlights = extractHighlights(slicedMarkdown, prompt);
        return {
            url,
            contentType,
            markdown: slicedMarkdown,
            truncated,
            summary: buildSummary(slicedMarkdown),
            highlights,
            retrievedAt: new Date().toISOString(),
        };
    },
});
