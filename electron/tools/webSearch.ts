import { tool, zodSchema } from 'ai';
import { BrowserWindow, session } from 'electron';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { databaseService } from '../database-sqlite';
import { applyProxyToSession, setupProxyAuth } from '../network';

type SearchEngine = 'google' | 'xiaohongshu';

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

const SELECTORS_TO_REMOVE: readonly string[] = ['script,noscript,style,link,svg,img,video,iframe,canvas', '.reflist'];
const DEFAULT_SKIPPED_DOMAINS = ['reddit.com', 'x.com', 'twitter.com', 'youtube.com'];
const MAX_VISIT_TIMEOUT_MS = 30_000;
const MAX_SERP_TIMEOUT_MS = 60_000; // 60 seconds to allow user to solve CAPTCHA
const MAX_SERP_SELECTOR_TIMEOUT_MS = 60_000; // Wait up to 60 seconds for search results
const MAX_MARKDOWN_CHARS = 12_000;
// Use Chrome 124 User-Agent to match Electron 30's Chromium version
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

type BaseResult = {
    title: string;
    url: string;
    snippet?: string;
};

type EnrichedResult = BaseResult & {
    markdown?: string;
    summary?: string;
    fetchedAt?: string;
    truncated?: boolean;
    wordCount?: number;
    error?: string;
};

const webSearchInputSchema = z.object({
    query: z.string().min(2),
    allowed_domains: z.array(z.string()).optional(),
    blocked_domains: z.array(z.string()).optional(),
    max_results: z.number().int().positive().max(10).optional().default(5),
});

const searchResultSchema = z.object({
    citationIndex: z.number().int().positive(),
    title: z.string(),
    url: z.string(),
    snippet: z.string().optional(),
    markdown: z.string().optional(),
    summary: z.string().optional(),
    fetchedAt: z.string().optional(),
    truncated: z.boolean().optional(),
    wordCount: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
});

const webSearchOutputSchema = z.object({
    query: z.string(),
    results: z.array(searchResultSchema),
});

const normalizeDomain = (input: string): string => {
    try {
        const url = input.includes('://') ? new URL(input) : new URL(`https://${input}`);
        const hostname = url.hostname.toLowerCase();
        return hostname.startsWith('www.') ? hostname.slice(4) : hostname;
    } catch {
        const sanitized =
            input
                .toLowerCase()
                .replace(/^https?:\/\//, '')
                .split('/')[0] ?? '';
        return sanitized.startsWith('www.') ? sanitized.slice(4) : sanitized;
    }
};

const domainMatches = (domain: string, patterns: Set<string>): boolean => {
    for (const pattern of patterns) {
        if (!pattern) continue;
        if (domain === pattern) return true;
        if (domain.endsWith(`.${pattern}`)) return true;
    }
    return false;
};

const collapseWhitespace = (value: string): string => value.replace(/\s+/g, ' ').trim();

const stripHtml = (html: string): string => html.replace(/<[^>]*>/g, ' ');

const decodeDuckDuckGoRedirect = (input: string): string => {
    if (!input) return input;
    try {
        const parsed = new URL(input);
        const isDuckDuckGoHost = parsed.hostname.toLowerCase().endsWith('duckduckgo.com');
        if (!isDuckDuckGoHost) {
            return input;
        }
        const targetParam = parsed.searchParams.get('uddg') ?? parsed.searchParams.get('u');
        if (targetParam && parsed.pathname.startsWith('/l')) {
            try {
                return decodeURIComponent(targetParam);
            } catch {
                return targetParam;
            }
        }
        return input;
    } catch {
        return input;
    }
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

const buildSummary = (markdown?: string): string | undefined => {
    if (!markdown) return undefined;
    const sentences = markdown
        .replace(/\n+/g, ' ')
        .split(/(?<=[.!?])\s+/)
        .filter(Boolean);
    const summary = sentences.slice(0, 2).join(' ');
    if (!summary) return undefined;
    return summary.length > 400 ? `${summary.slice(0, 397)}…` : summary;
};

const buildSnippet = (fallback?: string, markdown?: string): string | undefined => {
    if (fallback && fallback.trim().length > 0) {
        const cleaned = collapseWhitespace(stripHtml(fallback));
        if (cleaned) {
            return cleaned.length > 280 ? `${cleaned.slice(0, 277)}…` : cleaned;
        }
    }
    if (!markdown) return undefined;
    const snippetSource = markdown.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const cleaned = collapseWhitespace(snippetSource);
    if (!cleaned) return undefined;
    return cleaned.length > 280 ? `${cleaned.slice(0, 277)}…` : cleaned;
};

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
 * Anti-detection script to hide automation fingerprints
 * Injected before page loads to avoid Google detecting Electron/automation
 */
const ANTI_DETECTION_SCRIPT = `
    // Hide webdriver property
    Object.defineProperty(navigator, 'webdriver', {
        get: () => undefined,
        configurable: true
    });

    // Add chrome object if missing
    if (!window.chrome) {
        window.chrome = {
            runtime: {},
            loadTimes: function() {},
            csi: function() {},
            app: {}
        };
    }

    // Override permissions query to return granted for notifications
    const originalQuery = window.navigator.permissions?.query?.bind(window.navigator.permissions);
    if (originalQuery) {
        window.navigator.permissions.query = (parameters) => {
            if (parameters.name === 'notifications') {
                return Promise.resolve({ state: Notification.permission });
            }
            return originalQuery(parameters);
        };
    }

    // Hide automation-related properties
    delete navigator.__proto__.webdriver;
`;

/**
 * Create an Electron BrowserWindow for web searching
 * Uses a dedicated session partition to avoid blocking the main app's network requests
 * Uses session-level User-Agent spoofing like deepchat
 */
const createSearchWindow = async (show: boolean = true): Promise<BrowserWindow> => {
    // Use a dedicated session partition for WebSearch to avoid interfering with the main app's requests
    // The persist: prefix ensures cookies are persisted across sessions
    const webSearchSession = session.fromPartition('persist:websearch');

    const searchWindow = new BrowserWindow({
        width: 1280,
        height: 800,
        // Position far off-screen and make transparent so it doesn't disturb the user
        // Window is still "shown" for Google anti-bot detection but not visible
        x: -99999,
        y: -99999,
        opacity: 0,
        show: false,
        title: 'Web Search',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            session: webSearchSession,
            // Note: don't set webSecurity - follow deepchat's approach
        },
    });

    // Apply proxy settings to the WebSearch session
    await applyProxyToSession(webSearchSession);

    // Set up proxy authentication for this window
    setupProxyAuth(searchWindow.webContents);

    // Session-level User-Agent spoofing (like deepchat)
    // This only affects the WebSearch session, not the main app
    webSearchSession.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
        const headers = {
            ...details.requestHeaders,
            'User-Agent': USER_AGENT,
        };
        callback({ requestHeaders: headers });
    });

    // Inject anti-detection script before page loads
    searchWindow.webContents.on('did-start-navigation', () => {
        if (searchWindow.isDestroyed()) return;
        searchWindow.webContents.executeJavaScript(ANTI_DETECTION_SCRIPT).catch(() => {
            // Ignore errors - script might fail on some pages
        });
    });

    // Mute audio for all search windows
    searchWindow.webContents.setAudioMuted(true);

    // Ignore mouse events so users can't accidentally click on the invisible window
    searchWindow.setIgnoreMouseEvents(true);

    if (show) {
        // Show window off-screen without stealing focus
        searchWindow.showInactive();
    }

    return searchWindow;
};

const buildGoogleSearchUrl = (query: string) => {
    // Simple URL like deepchat - no extra parameters that trigger bot detection
    const searchParams = new URLSearchParams({
        q: query,
    });
    return `https://www.google.com/search?${searchParams.toString()}`;
};

const buildXiaohongshuSearchUrl = (query: string) => {
    const searchParams = new URLSearchParams({
        keyword: query,
        source: 'web_search_result_notes',
    });
    return `https://www.xiaohongshu.com/search_result?${searchParams.toString()}`;
};

const getSearchEngineFromSettings = (): SearchEngine => {
    try {
        const settings = databaseService.getSettings();
        if (settings?.settingsData) {
            const parsed = JSON.parse(settings.settingsData);
            return parsed?.webSearch?.engine || 'google';
        }
    } catch (error) {
        console.log('[WebSearch] Failed to get search engine from settings:', error);
    }
    return 'google';
};

function googleSerpExtractor(): BaseResult[] {
    function collapse(value?: string | null): string {
        return (value ?? '').replace(/\s+/g, ' ').trim();
    }

    const results: BaseResult[] = [];
    const seen = new Set<string>();

    function isGoogleInternalUrl(url: string): boolean {
        try {
            const parsed = new URL(url);
            const host = parsed.hostname.toLowerCase();
            return host.includes('google.com') || host.includes('google.co.') || host.includes('gstatic.com');
        } catch {
            return false;
        }
    }

    // Method 1: Use deepchat's proven selector - #search .MjjYud
    document.querySelectorAll('#search .MjjYud').forEach(item => {
        const titleEl = item.querySelector('h3');
        const linkEl = item.querySelector('a');
        const descEl = item.querySelector('.VwiC3b');

        if (titleEl && linkEl) {
            const title = collapse(titleEl.textContent);
            const url = (linkEl as HTMLAnchorElement).href;

            if (!title || !url) return;
            if (seen.has(url)) return;
            if (isGoogleInternalUrl(url)) return;

            seen.add(url);
            results.push({
                title,
                url,
                snippet: descEl ? collapse(descEl.textContent) : undefined,
            });
        }
    });

    // Method 2: Standard div.g containers as fallback
    if (results.length === 0) {
        document.querySelectorAll('div.g').forEach(result => {
            if (result.closest('[data-text-ad]') || result.closest('.commercial-unit-desktop-top')) return;

            const titleEl = result.querySelector('h3');
            if (!titleEl) return;

            let anchor = titleEl.closest('a') as HTMLAnchorElement | null;
            if (!anchor) {
                anchor = result.querySelector('a[href^="http"]') as HTMLAnchorElement | null;
            }
            if (!anchor) return;

            const title = collapse(titleEl.textContent);
            const url = anchor.href;

            if (!title || !url) return;
            if (seen.has(url)) return;
            if (isGoogleInternalUrl(url)) return;

            seen.add(url);

            const descEl = result.querySelector('.VwiC3b, [data-sncf], [data-content-feature]');
            results.push({
                title,
                url,
                snippet: descEl ? collapse(descEl.textContent) : undefined,
            });
        });
    }

    // Method 3: Find all h3 elements and work backwards
    if (results.length === 0) {
        document.querySelectorAll('h3').forEach(h3 => {
            const container = h3.closest('div[class]') || h3.parentElement;
            if (!container) return;

            let anchor = h3.closest('a') as HTMLAnchorElement | null;
            if (!anchor) {
                anchor = container.querySelector('a[href^="http"]') as HTMLAnchorElement | null;
            }
            if (!anchor) return;

            const title = collapse(h3.textContent);
            const url = anchor.href;

            if (!title || !url) return;
            if (seen.has(url)) return;
            if (isGoogleInternalUrl(url)) return;

            seen.add(url);
            results.push({ title, url });
        });
    }

    return results;
}

function duckDuckGoSerpExtractor(): BaseResult[] {
    function collapse(value?: string | null): string {
        return (value ?? '').replace(/\s+/g, ' ').trim();
    }

    const snippetSelectors = [
        '[data-testid="result-snippet"]',
        '[data-testid="result-extras"]',
        '[data-testid="result-description"]',
        '.result__snippet',
        '.result__body',
        '.result__summary',
        '.result__description',
    ];

    function isAdContainer(element: Element | null): boolean {
        if (!element) return false;
        return Boolean(element.closest('#ads, #ads_wrapper, .results--ads'));
    }

    function isSponsored(element: Element | null): boolean {
        if (!element) return false;
        const attributesToCheck = [
            element.getAttribute('data-testid'),
            element.getAttribute('data-layout'),
            element.closest('[data-testid]')?.getAttribute('data-testid') ?? null,
            element.closest('[data-layout]')?.getAttribute('data-layout') ?? null,
        ]
            .filter((value): value is string => Boolean(value))
            .map(value => value.toLowerCase());
        if (attributesToCheck.some(value => value.includes('sponsored') || value === 'ad' || value.includes('ads'))) {
            return true;
        }
        return isAdContainer(element);
    }

    function extractSnippet(scope: Element | null): string | undefined {
        if (!scope) return undefined;
        for (const selector of snippetSelectors) {
            const snippetText = collapse(scope.querySelector(selector)?.textContent);
            if (snippetText) {
                return snippetText;
            }
        }
        return undefined;
    }

    const results: BaseResult[] = [];
    const seen = new Set<string>();

    function pushResult(anchor: HTMLAnchorElement | null, providedScope?: Element | null): void {
        if (!anchor) return;
        const title = collapse(anchor.textContent);
        const url = anchor.href;
        if (!title || !url) return;
        if (seen.has(url)) return;
        const scope = providedScope ?? anchor.closest('[data-testid="result"], article[data-nrn="result"], .result, li') ?? anchor;
        if (isAdContainer(scope)) return;
        if (isSponsored(scope)) return;
        seen.add(url);
        const snippet = extractSnippet(scope) ?? extractSnippet(anchor.parentElement);
        results.push({
            title,
            url,
            snippet: snippet || undefined,
        });
    }

    function scopedPush(containerSelector: string, anchorSelector: string): void {
        document.querySelectorAll(containerSelector).forEach(function (container) {
            const anchor = container.querySelector<HTMLAnchorElement>(anchorSelector);
            pushResult(anchor, container);
        });
    }

    scopedPush('[data-testid="result"]', 'a[data-testid="result-title-a"], a[data-testid="result-title"], a[href]');
    scopedPush('article[data-nrn="result"]', 'a[data-testid="result-title-a"], a[data-testid="result-title"], a.result__a');
    scopedPush('.result', 'a.result__a');

    if (results.length === 0) {
        document.querySelectorAll('a.result__a').forEach(function (anchor) {
            pushResult(anchor as HTMLAnchorElement);
        });
    }

    if (results.length === 0) {
        document.querySelectorAll('#links article a[href]').forEach(function (anchor) {
            const htmlAnchor = anchor as HTMLAnchorElement;
            if (htmlAnchor.closest('#ads, #ads_wrapper, .results--ads')) return;
            pushResult(htmlAnchor);
        });
    }

    return results;
}

function braveSerpExtractor(): BaseResult[] {
    function collapse(value?: string | null): string {
        return (value ?? '').replace(/\s+/g, ' ').trim();
    }

    const snippetSelectors = ['.generic-snippet .content', '.result-content'];
    const results: BaseResult[] = [];
    const seen = new Set<string>();

    document.querySelectorAll('div.snippet[data-type="web"]').forEach(result => {
        const anchor = result.querySelector<HTMLAnchorElement>('a[href]');
        const title = collapse(anchor?.textContent);
        const url = anchor?.href ?? '';
        if (!title || !url) return;
        if (seen.has(url)) return;
        seen.add(url);

        let snippet: string | undefined;
        for (const selector of snippetSelectors) {
            const text = collapse(result.querySelector(selector)?.textContent);
            if (text) {
                snippet = text.length > 280 ? `${text.slice(0, 277)}…` : text;
                break;
            }
        }

        results.push({
            title,
            url,
            snippet: snippet || undefined,
        });
    });

    return results;
}

function bingSerpExtractor(): BaseResult[] {
    function collapse(value?: string | null): string {
        return (value ?? '').replace(/\s+/g, ' ').trim();
    }

    const results: BaseResult[] = [];
    const seen = new Set<string>();
    const snippetSelectors = ['.b_caption p', '.b_snippet', '.b_lineclamp2', '.b_paractl'];

    document.querySelectorAll('li.b_algo').forEach(result => {
        const anchor = result.querySelector<HTMLAnchorElement>('h2 > a, a[data-bm]');
        const title = collapse(anchor?.textContent);
        const url = anchor?.href ?? '';
        if (!title || !url) return;
        if (seen.has(url)) return;
        seen.add(url);

        let snippet: string | undefined;
        for (const selector of snippetSelectors) {
            const text = collapse(result.querySelector(selector)?.textContent);
            if (text) {
                snippet = text.length > 280 ? `${text.slice(0, 277)}…` : text;
                break;
            }
        }

        results.push({
            title,
            url,
            snippet: snippet || undefined,
        });
    });

    return results;
}

function xiaohongshuSerpExtractor(): BaseResult[] {
    function collapse(value?: string | null): string {
        return (value ?? '').replace(/\s+/g, ' ').trim();
    }

    const results: BaseResult[] = [];
    const seen = new Set<string>();

    // Xiaohongshu search results - note cards
    // Try multiple selectors for different page layouts
    const noteSelectors = [
        'section.note-item',
        '[data-v-a264b01a].note-item',
        '.feeds-container .note-item',
        'a.cover[href*="/explore/"]',
        'a.cover[href*="/search_result/"]',
    ];

    for (const selector of noteSelectors) {
        if (results.length > 0) break;

        document.querySelectorAll(selector).forEach(item => {
            // Find the link - it might be the item itself or a child
            let anchor: HTMLAnchorElement | null = null;
            if (item.tagName === 'A') {
                anchor = item as HTMLAnchorElement;
            } else {
                anchor = item.querySelector<HTMLAnchorElement>('a.cover, a[href*="/explore/"], a[href*="/search_result/"]');
            }

            if (!anchor) return;

            const url = anchor.href;
            if (!url || seen.has(url)) return;

            // Get title from various possible elements
            const titleEl = item.querySelector('.title, .note-title, span.title, .footer .title');
            let title = collapse(titleEl?.textContent);

            // Fallback: try to get title from image alt or other attributes
            if (!title) {
                const img = item.querySelector('img');
                title = collapse(img?.alt);
            }

            // Skip if no meaningful title
            if (!title) {
                title = 'Xiaohongshu Note';
            }

            seen.add(url);

            // Get snippet/description if available
            const descEl = item.querySelector('.desc, .note-desc, .content');
            const snippet = collapse(descEl?.textContent);

            // Get author info if available
            const authorEl = item.querySelector('.author-wrapper .name, .nickname, .author');
            const author = collapse(authorEl?.textContent);

            results.push({
                title: author ? `${title} - ${author}` : title,
                url,
                snippet: snippet || undefined,
            });
        });
    }

    // Fallback: try to find any links that look like note URLs
    if (results.length === 0) {
        document.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"]').forEach(anchor => {
            const a = anchor as HTMLAnchorElement;
            const url = a.href;
            if (!url || seen.has(url)) return;
            if (url.includes('/search_result')) return; // Skip search result page links

            seen.add(url);

            // Try to find title in parent container
            const container = a.closest('.note-item, section, article') || a.parentElement;
            const titleEl = container?.querySelector('.title, span, h3');
            const title = collapse(titleEl?.textContent) || 'Xiaohongshu Note';

            results.push({
                title,
                url,
                snippet: undefined,
            });
        });
    }

    return results;
}

const sanitizeSerpResults = (rawResults: BaseResult[]): BaseResult[] => {
    const sanitized: BaseResult[] = [];
    const seen = new Set<string>();
    for (const result of rawResults) {
        const decodedUrl = decodeDuckDuckGoRedirect(result.url);
        if (!decodedUrl) continue;
        if (!/^https?:/i.test(decodedUrl)) continue;
        let normalizedUrl = decodedUrl;
        try {
            normalizedUrl = new URL(decodedUrl).toString();
        } catch {
            continue;
        }
        if (seen.has(normalizedUrl)) continue;
        seen.add(normalizedUrl);
        sanitized.push({
            ...result,
            url: normalizedUrl,
        });
    }
    return sanitized;
};

const GOOGLE_SERP_EXTRACTOR_SOURCE = googleSerpExtractor.toString().replace(/__name\d*\([^)]*\);?/g, '');
const BING_SERP_EXTRACTOR_SOURCE = bingSerpExtractor.toString().replace(/__name\d*\([^)]*\);?/g, '');
const BRAVE_SERP_EXTRACTOR_SOURCE = braveSerpExtractor.toString().replace(/__name\d*\([^)]*\);?/g, '');
const DUCK_SERP_EXTRACTOR_SOURCE = duckDuckGoSerpExtractor.toString().replace(/__name\d*\([^)]*\);?/g, '');
const XIAOHONGSHU_SERP_EXTRACTOR_SOURCE = xiaohongshuSerpExtractor.toString().replace(/__name\d*\([^)]*\);?/g, '');

/**
 * Extract search results using Electron's executeJavaScript
 */
const extractSerpResults = async (window: BrowserWindow, extractorSource: string): Promise<BaseResult[]> => {
    const rawResults = await window.webContents.executeJavaScript(`
        (function() {
            const factory = new Function('return (' + ${JSON.stringify(extractorSource)} + ');');
            const extractor = factory();
            if (typeof extractor !== 'function') {
                return [];
            }
            return extractor();
        })()
    `);
    return sanitizeSerpResults(rawResults);
};

const filterSerpResults = (candidates: BaseResult[], allowed: Set<string>, blocked: Set<string>): BaseResult[] => {
    const seen = new Set<string>();
    const results: BaseResult[] = [];
    for (const candidate of candidates) {
        if (!candidate.url || !candidate.title) continue;
        if (seen.has(candidate.url)) continue;
        seen.add(candidate.url);
        const domain = normalizeDomain(candidate.url);
        if (!domain) continue;
        if (domainMatches(domain, blocked)) continue;
        if (allowed.size > 0 && !domainMatches(domain, allowed)) continue;
        results.push({
            title: candidate.title,
            url: candidate.url,
            snippet: candidate.snippet ? collapseWhitespace(candidate.snippet) : undefined,
        });
    }
    return results;
};

/**
 * Visit a URL and extract content using Electron BrowserWindow
 * Uses hidden window since no user interaction is needed
 */
const visitAndExtract = async (result: BaseResult): Promise<EnrichedResult> => {
    const window = await createSearchWindow(false); // Hidden window for content extraction

    try {
        // Load the URL with timeout
        const loadPromise = window.loadURL(result.url);
        const timeoutPromise = new Promise<void>((_, reject) => {
            setTimeout(() => reject(new Error('Load timeout')), MAX_VISIT_TIMEOUT_MS);
        });

        try {
            await Promise.race([loadPromise, timeoutPromise]);
        } catch (error) {
            return {
                ...result,
                error: error instanceof Error ? error.message : 'Failed to load page',
            };
        }

        // Wait a bit for dynamic content
        await new Promise(resolve => setTimeout(resolve, 1000));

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
                const reader = new Readability(document);
                const parsed = reader.parse();
                if (!parsed) return null;
                return {
                    title: parsed.title,
                    content: parsed.content,
                    textContent: parsed.textContent,
                };
            })()
        `);

        const htmlContent = article?.content ?? (await window.webContents.executeJavaScript('document.body.innerHTML'));
        const markdown = htmlToMarkdown(htmlContent);
        const truncated = markdown.length > MAX_MARKDOWN_CHARS;
        const limitedMarkdown = truncated ? `${markdown.slice(0, MAX_MARKDOWN_CHARS)}\n…` : markdown;
        const snippet = buildSnippet(result.snippet, limitedMarkdown);

        return {
            title: article?.title?.trim() || result.title,
            url: result.url,
            markdown: limitedMarkdown,
            summary: buildSummary(limitedMarkdown),
            snippet,
            fetchedAt: new Date().toISOString(),
            truncated,
            wordCount: limitedMarkdown ? limitedMarkdown.split(/\s+/).filter(Boolean).length : undefined,
        };
    } catch (error) {
        return {
            ...result,
            error: error instanceof Error ? error.message : 'Failed to load page',
        };
    } finally {
        window.destroy();
    }
};

/**
 * Simulate page scrolling to trigger lazy-loaded content (like deepchat does)
 */
const simulatePageScrolling = async (window: BrowserWindow): Promise<void> => {
    try {
        const viewportHeight = await window.webContents.executeJavaScript('window.innerHeight');
        const scrollIterations = 3;
        const scrollDistance = viewportHeight * 0.8;

        for (let i = 0; i < scrollIterations; i++) {
            await window.webContents.executeJavaScript(`
                new Promise((resolve) => {
                    const currentScroll = window.scrollY || document.documentElement.scrollTop;
                    const targetScroll = currentScroll + ${scrollDistance};
                    window.scrollTo({
                        top: targetScroll,
                        behavior: 'smooth'
                    });
                    setTimeout(resolve, 300);
                })
            `);

            // Wait for lazy-loaded content
            await new Promise(resolve => setTimeout(resolve, 500));
        }

        // Final wait for page to settle
        await new Promise(resolve => setTimeout(resolve, 500));
    } catch (error) {
        console.log('[WebSearch] Scroll simulation failed, continuing anyway');
    }
};

/**
 * Detect if the page shows a CAPTCHA or verification challenge
 */
const detectCaptcha = async (window: BrowserWindow): Promise<boolean> => {
    try {
        return await window.webContents.executeJavaScript(`
            (function() {
                // Google reCAPTCHA indicators
                if (document.querySelector('iframe[src*="recaptcha"]')) return true;
                if (document.querySelector('iframe[src*="google.com/recaptcha"]')) return true;
                if (document.querySelector('.g-recaptcha')) return true;
                if (document.querySelector('#recaptcha')) return true;

                // Google verification page indicators
                if (document.title.includes('unusual traffic')) return true;
                if (document.body?.innerText?.includes('unusual traffic from your computer')) return true;
                if (document.body?.innerText?.includes('我们的系统检测到您的计算机网络中存在异常流量')) return true;
                if (document.body?.innerText?.includes('automated queries')) return true;

                // Generic CAPTCHA indicators
                if (document.querySelector('[id*="captcha"]')) return true;
                if (document.querySelector('[class*="captcha"]')) return true;
                if (document.querySelector('img[alt*="CAPTCHA"]')) return true;

                // Cloudflare challenge
                if (document.querySelector('#challenge-form')) return true;
                if (document.title.includes('Just a moment')) return true;

                return false;
            })()
        `);
    } catch {
        return false;
    }
};

/**
 * Wait for a selector to appear in the page
 * If CAPTCHA is detected, brings window to front and waits indefinitely until user solves it
 */
const waitForSelector = (window: BrowserWindow, selector: string, timeout: number = MAX_SERP_SELECTOR_TIMEOUT_MS): Promise<boolean> => {
    return new Promise(resolve => {
        let timeoutId: NodeJS.Timeout | null = setTimeout(() => {
            console.log(`[WebSearch] Timeout waiting for selector: ${selector}`);
            resolve(false);
        }, timeout);

        let captchaDetected = false;

        const checkInterval = setInterval(async () => {
            // Check if window is destroyed before accessing it
            if (window.isDestroyed()) {
                clearInterval(checkInterval);
                if (timeoutId) clearTimeout(timeoutId);
                resolve(false);
                return;
            }

            try {
                // Check if results are found
                const found = await window.webContents.executeJavaScript(`!!document.querySelector('${selector}')`);
                if (found) {
                    clearInterval(checkInterval);
                    if (timeoutId) clearTimeout(timeoutId);
                    console.log(`[WebSearch] Found selector: ${selector}`);
                    resolve(true);
                    return;
                }

                // Check for CAPTCHA - if found, bring window to front and disable timeout
                if (!captchaDetected && !window.isDestroyed()) {
                    const hasCaptcha = await detectCaptcha(window);
                    if (hasCaptcha && !window.isDestroyed()) {
                        captchaDetected = true;
                        if (timeoutId) {
                            clearTimeout(timeoutId);
                            timeoutId = null;
                        }
                        console.log('[WebSearch] CAPTCHA detected, bringing window to front...');
                        // Make window visible, interactive, and move to visible area for user to solve CAPTCHA
                        window.setOpacity(1);
                        window.setIgnoreMouseEvents(false);
                        const mainWindow = BrowserWindow.getAllWindows().find(w => w !== window);
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            const mainBounds = mainWindow.getBounds();
                            window.setBounds({
                                x: mainBounds.x,
                                y: mainBounds.y,
                                width: mainBounds.width,
                                height: mainBounds.height,
                            });
                        } else {
                            // Fallback to center of screen
                            window.center();
                        }
                        window.moveTop();
                        window.focus();
                    }
                }
            } catch {
                // Window might be destroyed, stop checking
                clearInterval(checkInterval);
                if (timeoutId) clearTimeout(timeoutId);
                resolve(false);
            }
        }, 1000); // Check every second

        // Handle window close event
        window.once('closed', () => {
            clearInterval(checkInterval);
            if (timeoutId) clearTimeout(timeoutId);
            resolve(false);
        });
    });
};

/**
 * Simulate typing in Google search box and clicking search
 * This avoids 403 errors from direct URL access
 */
const simulateGoogleSearch = async (window: BrowserWindow, query: string): Promise<boolean> => {
    try {
        // Wait for the search input to be ready
        const inputReady = await window.webContents.executeJavaScript(`
            new Promise((resolve) => {
                const checkInput = () => {
                    const input = document.querySelector('textarea[name="q"], input[name="q"]');
                    if (input) {
                        resolve(true);
                    } else {
                        setTimeout(checkInput, 100);
                    }
                };
                checkInput();
                // Timeout after 5 seconds
                setTimeout(() => resolve(false), 5000);
            })
        `);

        if (!inputReady) {
            console.log('[WebSearch] Search input not found');
            return false;
        }

        // Type the query into the search box and submit
        const searchSuccess = await window.webContents.executeJavaScript(`
            new Promise((resolve) => {
                const input = document.querySelector('textarea[name="q"], input[name="q"]');
                if (!input) {
                    resolve(false);
                    return;
                }

                // Focus and set value
                input.focus();
                input.value = ${JSON.stringify(query)};

                // Trigger input event to simulate typing
                input.dispatchEvent(new Event('input', { bubbles: true }));

                // Small delay then submit
                setTimeout(() => {
                    // Try to find and click the search button, or submit the form
                    const form = input.closest('form');
                    if (form) {
                        form.submit();
                        resolve(true);
                    } else {
                        // Fallback: press Enter
                        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
                        resolve(true);
                    }
                }, 300);
            })
        `);

        return searchSuccess;
    } catch (error) {
        console.error('[WebSearch] Failed to simulate search:', error);
        return false;
    }
};

/**
 * Collect search results from a search engine using Electron BrowserWindow
 * For Google: simulate typing in search box to avoid 403
 */
const collectSerpResults = async (url: string, extractorSource: string, waitSelector?: string): Promise<BaseResult[]> => {
    const searchWindow = await createSearchWindow(true); // Visible window for search (may need CAPTCHA solving)

    // Use deepchat's timeout pattern: setTimeout + stop() instead of Promise.race
    const loadTimeout = setTimeout(() => {
        if (!searchWindow.isDestroyed()) {
            searchWindow.webContents.stop();
        }
    }, MAX_SERP_TIMEOUT_MS);

    try {
        // For Google: load homepage and simulate search to avoid 403
        if (url.includes('google.com/search')) {
            console.log('[WebSearch] Loading Google homepage...');
            try {
                await searchWindow.loadURL('https://www.google.com/');
                console.log('[WebSearch] Google homepage loaded');

                // Wait for page to be ready
                await new Promise(resolve => setTimeout(resolve, 1000));

                // Extract query from URL
                const urlObj = new URL(url);
                const query = urlObj.searchParams.get('q') || '';

                if (query) {
                    console.log(`[WebSearch] Simulating search for: ${query}`);
                    const success = await simulateGoogleSearch(searchWindow, query);

                    if (success) {
                        console.log('[WebSearch] Search submitted, waiting for results...');
                        // Wait for navigation to complete
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    } else {
                        console.log('[WebSearch] Simulation failed, falling back to direct URL');
                        await searchWindow.loadURL(url);
                    }
                }
            } catch (error) {
                console.log('[WebSearch] Failed to load Google homepage:', error);
                // Fallback to direct URL
                await searchWindow.loadURL(url);
            }
        } else {
            // Non-Google: load URL directly
            try {
                await searchWindow.loadURL(url);
                console.log('[WebSearch] URL loaded successfully');
            } catch (error) {
                console.error('[WebSearch] Failed to load URL:', error);
            }
        }

        clearTimeout(loadTimeout);

        // Wait for search results to appear (long timeout to allow CAPTCHA solving)
        if (waitSelector) {
            await waitForSelector(searchWindow, waitSelector, MAX_SERP_SELECTOR_TIMEOUT_MS);
        } else {
            // Default: wait for h3 elements (common for search results)
            await waitForSelector(searchWindow, 'h3', MAX_SERP_SELECTOR_TIMEOUT_MS);
        }

        // Simulate scrolling to load lazy content (like deepchat)
        await simulatePageScrolling(searchWindow);

        // Debug: log page title and URL
        const pageTitle = await searchWindow.webContents.executeJavaScript('document.title');
        const pageUrl = searchWindow.webContents.getURL();
        console.log(`[WebSearch] Page loaded: "${pageTitle}" (${pageUrl})`);

        // Extract results
        const results = await extractSerpResults(searchWindow, extractorSource);

        // If no results, log a snippet of the page content for debugging
        if (results.length === 0) {
            const bodyText = await searchWindow.webContents.executeJavaScript("document.body?.innerText?.slice(0, 500) || ''");
            console.log(`[WebSearch] No results found. Page preview: ${bodyText.slice(0, 200)}...`);
        }

        return results;
    } finally {
        // Clean up
        clearTimeout(loadTimeout);
        if (!searchWindow.isDestroyed()) {
            searchWindow.destroy();
        }
    }
};

const performSearch = async ({ query, allowed_domains, blocked_domains, max_results }: z.infer<typeof webSearchInputSchema>): Promise<EnrichedResult[]> => {
    const normalizedAllowed = new Set((allowed_domains ?? []).map(normalizeDomain).filter(Boolean));
    const normalizedBlocked = new Set([...DEFAULT_SKIPPED_DOMAINS, ...(blocked_domains ?? [])].map(normalizeDomain).filter(Boolean));
    const maxResults = max_results ?? 5;

    // Get search engine from settings
    const searchEngine = getSearchEngineFromSettings();
    console.log(`[WebSearch] Using search engine: ${searchEngine}`);

    let serpResults: BaseResult[];

    if (searchEngine === 'xiaohongshu') {
        const xiaohongshuUrl = buildXiaohongshuSearchUrl(query);
        console.log(`[WebSearch] Search URL: ${xiaohongshuUrl}`);
        console.log(`[WebSearch] User-Agent: ${USER_AGENT}`);

        // Xiaohongshu uses different selectors
        serpResults = await collectSerpResults(xiaohongshuUrl, XIAOHONGSHU_SERP_EXTRACTOR_SOURCE, '.note-item, section.note-item, a.cover');
        console.log(`[WebSearch] Xiaohongshu returned ${serpResults.length} results`);
    } else {
        // Use Google search - simple URL like deepchat to avoid bot detection
        const googleUrl = buildGoogleSearchUrl(query);
        console.log(`[WebSearch] Search URL: ${googleUrl}`);
        console.log(`[WebSearch] User-Agent: ${USER_AGENT}`);

        serpResults = await collectSerpResults(googleUrl, GOOGLE_SERP_EXTRACTOR_SOURCE, '#search .MjjYud');
        console.log(`[WebSearch] Google returned ${serpResults.length} results`);
    }

    const filtered = filterSerpResults(serpResults, normalizedAllowed, normalizedBlocked).slice(0, maxResults);

    // For Xiaohongshu, skip content extraction - just return basic info
    // Content extraction causes errors on XHS pages and isn't needed
    if (searchEngine === 'xiaohongshu') {
        return filtered.map(result => ({
            title: result.title,
            url: result.url,
            snippet: result.snippet,
        }));
    }

    // For other search engines, extract full content
    const enriched = await Promise.all(filtered.map(candidate => visitAndExtract(candidate)));

    return enriched;
};

export const __webSearchTestUtils = {
    googleSerpExtractor,
    bingSerpExtractor,
    braveSerpExtractor,
    duckDuckGoSerpExtractor,
    xiaohongshuSerpExtractor,
    sanitizeSerpResults,
    decodeDuckDuckGoRedirect,
};

export const __webSearchInternal = {
    performSearch,
    __googleExtractorSource: GOOGLE_SERP_EXTRACTOR_SOURCE,
    __bingExtractorSource: BING_SERP_EXTRACTOR_SOURCE,
    __braveExtractorSource: BRAVE_SERP_EXTRACTOR_SOURCE,
    __duckExtractorSource: DUCK_SERP_EXTRACTOR_SOURCE,
    __xiaohongshuExtractorSource: XIAOHONGSHU_SERP_EXTRACTOR_SOURCE,
};

/**
 * Count total WebSearch results from previous messages in the conversation.
 * This allows us to continue citation numbering across multiple WebSearch calls.
 */
const countPreviousWebSearchResults = (messages: Array<{ role: string; content: unknown }>): number => {
    let count = 0;
    for (const message of messages) {
        if (message.role === 'tool' && Array.isArray(message.content)) {
            for (const part of message.content) {
                if (part && typeof part === 'object' && 'type' in part && part.type === 'tool-result') {
                    const toolResult = part as { toolName?: string; output?: { type?: string; value?: { results?: unknown[] } } };
                    // Check if this is a WebSearch tool result
                    if (toolResult.toolName === 'WebSearch' && toolResult.output?.type === 'json' && Array.isArray(toolResult.output.value?.results)) {
                        count += toolResult.output.value.results.length;
                    }
                }
            }
        }
    }
    return count;
};

export const webSearchTool = tool<z.infer<typeof webSearchInputSchema>, z.infer<typeof webSearchOutputSchema>>({
    description: `Search the web and return cleaned content from top results. Each result is numbered [1], [2], etc. When citing information from search results in your response, use these numbers as inline citations like [1], [2], or [1,2] for multiple sources. This helps users identify the source of information.`,
    inputSchema: zodSchema(webSearchInputSchema),
    outputSchema: zodSchema(webSearchOutputSchema),
    execute: async ({ query, allowed_domains, blocked_domains, max_results = 5 }, options) => {
        if (!query.trim()) {
            throw new Error('Search query cannot be empty.');
        }

        // Calculate citation start index from previous WebSearch results in this conversation
        const previousCount = countPreviousWebSearchResults(options.messages as Array<{ role: string; content: unknown }>);
        const citationStartIndex = previousCount + 1;

        console.log(`[WebSearch] Previous results count: ${previousCount}, starting from index: ${citationStartIndex}`);

        const results = await performSearch({
            query,
            allowed_domains,
            blocked_domains,
            max_results,
        });

        // Assign citationIndex starting from calculated index
        const numberedResults = results.map((result, index) => ({
            ...result,
            citationIndex: citationStartIndex + index,
        }));

        return {
            query,
            results: numberedResults,
        };
    },
});
