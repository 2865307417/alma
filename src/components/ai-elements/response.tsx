'use client';

import { cn } from '@/lib/utils';
import { type ComponentProps, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Streamdown, defaultRemarkPlugins, defaultRehypePlugins } from 'streamdown';
import { chatSynthManager } from '@/hooks/useChatSynth';
import { useSettings } from '@/hooks/useSettings';
import { ImageContextMenuProvider, useImageContextMenuHandler } from '@/hooks/useImageContextMenu';
import remarkMath from 'remark-math';
import { AsyncCode } from './async-code-block';
import { StreamingContext } from './streaming-context';
import { visit } from 'unist-util-visit';
import type { Root, Element } from 'hast';
import { StreamingErrorBoundary } from '@/components/ErrorBoundary';
import { useDelayedAnimated } from '@/hooks/useDelayedAnimated';
import { useSmoothStreamContent } from '@/hooks/useSmoothStreamContent';
import { updateStreamDebug } from '@/lib/streamDebugStore';
import { fadeComponents } from './fadeText';
import { AlmaLink } from '@/components/AlmaLink';
import { isAlmaUri } from '@/lib/almaUri';

type ResponseProps = ComponentProps<typeof Streamdown> & {
    isStreaming?: boolean;
};

// Special host to mark local file URLs that should bypass rehype-harden
// Using https:// protocol with a special host so rehype-harden allows it
const LOCAL_FILE_HOST = 'alma-local-file.invalid';

// Rehype plugin to convert file:// URLs to a special https format before rehype-harden blocks them
function rehypeLocalFileImages() {
    return (tree: Root) => {
        visit(tree, 'element', (node: Element) => {
            if (node.tagName === 'img' && node.properties?.src) {
                const src = String(node.properties.src);
                // Convert file:// URLs to our special https format
                // file:///W:/path/image.jpg -> https://alma-local-file.invalid/?url=file:///W:/path/image.jpg
                if (src.startsWith('file://')) {
                    node.properties.src = `https://${LOCAL_FILE_HOST}/?url=${encodeURIComponent(src)}`;
                }
            }
        });
    };
}

// Cache for file:// URL to data URL conversions to avoid repeated IPC calls
const fileUrlCache = new Map<string, string>();

// Helper function to extract the original file:// URL from our special format
function extractLocalFileUrl(src: string): string | null {
    try {
        const url = new URL(src);
        if (url.host === LOCAL_FILE_HOST) {
            const fileUrl = url.searchParams.get('url');
            return fileUrl ? decodeURIComponent(fileUrl) : null;
        }
    } catch {
        // Not a valid URL
    }
    return null;
}

// Custom image component that handles local file URLs by converting them to data URLs
const LocalImage = ({ src, alt, className, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) => {
    const [imageSrc, setImageSrc] = useState<string | undefined>(src);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [originalFileUrl, setOriginalFileUrl] = useState<string | null>(null);
    const contextMenu = useImageContextMenuHandler();

    useEffect(() => {
        if (!src) return;

        // Check if it's our special local file format (converted from file://)
        const fileUrl = extractLocalFileUrl(src);
        if (fileUrl) {
            setOriginalFileUrl(fileUrl);

            // Check cache first
            const cached = fileUrlCache.get(fileUrl);
            if (cached) {
                setImageSrc(cached);
                return;
            }

            setIsLoading(true);
            setError(null);

            window.systemFile
                ?.readAsDataUrl(fileUrl)
                .then(result => {
                    if (result.success && result.dataUrl) {
                        fileUrlCache.set(fileUrl, result.dataUrl);
                        setImageSrc(result.dataUrl);
                    } else {
                        setError(result.error || 'Failed to load image');
                        setImageSrc(undefined);
                    }
                })
                .catch(err => {
                    console.error('Failed to load local image:', err);
                    setError(err.message || 'Failed to load image');
                    setImageSrc(undefined);
                })
                .finally(() => {
                    setIsLoading(false);
                });
        } else if (src.startsWith('file://')) {
            // Direct file:// URL (shouldn't happen with rehype plugin, but handle anyway)
            setOriginalFileUrl(src);

            const cached = fileUrlCache.get(src);
            if (cached) {
                setImageSrc(cached);
                return;
            }

            setIsLoading(true);
            setError(null);

            window.systemFile
                ?.readAsDataUrl(src)
                .then(result => {
                    if (result.success && result.dataUrl) {
                        fileUrlCache.set(src, result.dataUrl);
                        setImageSrc(result.dataUrl);
                    } else {
                        setError(result.error || 'Failed to load image');
                        setImageSrc(undefined);
                    }
                })
                .catch(err => {
                    console.error('Failed to load local image:', err);
                    setError(err.message || 'Failed to load image');
                    setImageSrc(undefined);
                })
                .finally(() => {
                    setIsLoading(false);
                });
        } else {
            // For non-file:// URLs, use as-is
            setOriginalFileUrl(null);
            setImageSrc(src);
        }
    }, [src]);

    const handleContextMenu = useCallback(
        (event: React.MouseEvent<HTMLImageElement>) => {
            if (contextMenu && imageSrc) {
                // Extract filename from originalFileUrl or src
                const filename = originalFileUrl ? originalFileUrl.split('/').pop() : src?.split('/').pop();
                contextMenu.handleImageContextMenu(event, imageSrc, filename);
            }
        },
        [contextMenu, imageSrc, originalFileUrl, src]
    );

    if (isLoading) {
        return (
            <span className={cn('inline-block rounded-md bg-muted animate-pulse', className)} style={{ width: 200, height: 150 }}>
                <span className="sr-only">Loading image...</span>
            </span>
        );
    }

    if (error) {
        return (
            <span className={cn('inline-flex items-center gap-1 rounded-md bg-destructive/10 px-2 py-1 text-sm text-destructive', className)}>
                <span>Failed to load: {originalFileUrl || src}</span>
            </span>
        );
    }

    if (!imageSrc) {
        return null;
    }

    return <img src={imageSrc} alt={alt} className={cn('max-w-full h-auto rounded-md', className)} onContextMenu={handleContextMenu} {...props} />;
};

// Custom link component that opens URLs in the default browser
// Preserves streamdown's default link styles: "wrap-anywhere font-medium text-primary underline"
const ExternalLink = ({ href, className, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
    const handleClick = useCallback(
        (e: React.MouseEvent<HTMLAnchorElement>) => {
            if (href && (href.startsWith('http://') || href.startsWith('https://'))) {
                e.preventDefault();
                window.systemFile?.openExternal(href).catch(err => {
                    console.error('Failed to open external URL:', err);
                });
            }
        },
        [href]
    );

    // Internal alma:// deep links render as inline cards that route inside
    // the app instead of opening a new tab.
    if (isAlmaUri(href)) {
        return (
            <AlmaLink href={href!} className={className}>
                {children}
            </AlmaLink>
        );
    }

    const isIncomplete = href === 'streamdown:incomplete-link';

    return (
        <a
            href={href}
            className={cn('wrap-anywhere font-medium text-primary underline', className)}
            data-incomplete={isIncomplete}
            data-streamdown="link"
            rel="noreferrer"
            target="_blank"
            onClick={handleClick}
            {...props}
        >
            {children}
        </a>
    );
};

export const Response = memo(
    ({ className, isStreaming = false, components, ...props }: ResponseProps) => {
        const containerRef = useRef<HTMLDivElement>(null);
        const charCounterRef = useRef(0);
        const { settings } = useSettings();

        // Smoother: feeds chars at controlled rate to mask raw chunk arrivals
        // (LobeHub achieves smoothness purely via per-word CSS fade; we do BOTH
        // because Streamdown's useTransition can defer commits, leaving raw
        // chunks visible as pops when chunks contain many chars).
        // Defense-in-depth: the <alma_notification> overview channel is already
        // stripped server-side (both from streamed deltas and the persisted
        // message), so this normally matches nothing. It's a cheap safety net
        // against any leak — and a dangling unclosed tag mid-stream — so raw XML
        // never reaches the user.
        const rawContent = (typeof props.children === 'string' ? props.children : '')
            .replace(/<alma_notification>[\s\S]*?<\/alma_notification>/g, '')
            .replace(/<alma_notification>[\s\S]*$/, '');
        const { content: displayContent, debug: streamDebug, isAnimating } = useSmoothStreamContent(rawContent, isStreaming);
        const animatedFlag = isStreaming || isAnimating;
        const showStreamingEffects = useDelayedAnimated(animatedFlag);
        const streamdownMode = animatedFlag || showStreamingEffects ? 'streaming' : 'static';

        // Initialize synth with settings
        useEffect(() => {
            const soundConfig = settings?.chat.soundEffects;
            if (soundConfig?.enabled && soundConfig.synthPreset !== 'off') {
                chatSynthManager.initialize();
                chatSynthManager.setVolume(soundConfig.volume);
                chatSynthManager.setPreset(soundConfig.synthPreset);
            }
        }, [settings?.chat.soundEffects]);

        // Track content changes for sound effects.
        // IMPORTANT: This effect must NOT depend on displayContent (which changes every frame
        // from the smoother). Instead it depends on props.children (raw delta arrivals, ~10-20/sec).
        const previousRawContentRef = useRef(rawContent);
        useEffect(() => {
            const currentContent = rawContent;
            const previousContent = previousRawContentRef.current;
            const contentChanged = currentContent !== previousContent;
            const contentIncreased = currentContent.length > previousContent.length;

            if (isStreaming && contentChanged && contentIncreased) {
                const soundConfig = settings?.chat.soundEffects;
                if (soundConfig?.enabled && soundConfig.synthPreset !== 'off') {
                    // Calculate number of new characters
                    const newCharsCount = currentContent.length - previousContent.length;

                    // Play a note every 2 characters (like ryos)
                    for (let i = 0; i < newCharsCount; i++) {
                        charCounterRef.current++;
                        if (charCounterRef.current % 2 === 0) {
                            chatSynthManager.playNote();
                        }
                    }
                }
            }

            // Reset counter when streaming stops
            if (!isStreaming && previousRawContentRef.current !== rawContent) {
                charCounterRef.current = 0;
            }

            previousRawContentRef.current = rawContent;
        }, [isStreaming, rawContent, settings?.chat.soundEffects]);

        // Reset counter on unmount
        useEffect(() => {
            return () => {
                charCounterRef.current = 0;
            };
        }, []);

        // Merge custom components with the ExternalLink component, AsyncCode, and LocalImage
        // AsyncCode uses async highlighting to prevent UI blocking with large code blocks
        // LocalImage handles file:// URLs by converting them to data URLs via IPC
        // Note: isStreaming is passed via StreamingContext to avoid recreating components
        const mergedComponents = useMemo(
            () => ({
                a: ExternalLink,
                code: AsyncCode,
                img: LocalImage,
                // Always include word-fade overrides so the components map
                // reference stays stable. CSS only animates spans inside
                // .streaming-response, so old/completed messages render the
                // spans inert (no animation, no perceptible cost).
                ...fadeComponents,
                ...components,
            }),
            [components]
        );

        // Track singleDollarTextMath with local state to ensure re-render when settings change
        const [singleDollarTextMath, setSingleDollarTextMath] = useState(settings?.chat.singleDollarTextMath ?? false);
        useEffect(() => {
            setSingleDollarTextMath(settings?.chat.singleDollarTextMath ?? false);
        }, [settings?.chat.singleDollarTextMath]);

        // Build remarkPlugins with singleDollarTextMath setting
        const remarkPlugins = useMemo(() => {
            // Replace the default math plugin with our configured version
            return Object.entries(defaultRemarkPlugins).map(([key, plugin]) => {
                if (key === 'math') {
                    return [remarkMath, { singleDollarTextMath }] as const;
                }
                return plugin;
            }) as Parameters<typeof Streamdown>[0]['remarkPlugins'];
        }, [singleDollarTextMath]);

        // Build rehypePlugins ONCE — array reference must stay stable to avoid
        // Streamdown's Block memo re-rendering every block on each render.
        const rehypePlugins = useMemo(
            () => [rehypeLocalFileImages, ...Object.values(defaultRehypePlugins)] as Parameters<typeof Streamdown>[0]['rehypePlugins'],
            []
        );

        // Manually remove streaming-response class when display animation ends
        // This avoids the flicker caused by key change while ensuring cursor is removed
        useEffect(() => {
            if (!showStreamingEffects && containerRef.current) {
                const streamingEl = containerRef.current.querySelector('.streaming-response');
                if (streamingEl) {
                    streamingEl.classList.remove('streaming-response');
                }
            }
        }, [showStreamingEffects]);

        // Mark blocks that were already rendered at mount time so they skip the
        // streaming fade-in. Without this, switching away from a thread mid-
        // generation and back triggers a full remount: every existing markdown
        // block is a fresh DOM node and the streamingTextReveal animation
        // replays from start. Blocks added later (during ongoing streaming)
        // don't carry the marker and still fade in normally.
        useLayoutEffect(() => {
            const streamingEl = containerRef.current?.querySelector('.streaming-response');
            if (!streamingEl) return;
            for (const child of Array.from(streamingEl.children)) {
                (child as HTMLElement).dataset.preMounted = '';
            }
        }, []);

        useEffect(() => {
            updateStreamDebug(streamDebug);
        }, [streamDebug]);

        return (
            <StreamingContext.Provider value={showStreamingEffects}>
                <ImageContextMenuProvider>
                    <div ref={containerRef} className="relative">
                        <StreamingErrorBoundary>
                            <Streamdown
                                key={`streamdown-${singleDollarTextMath}`}
                                className={cn(
                                    'size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
                                    showStreamingEffects && 'streaming-response',
                                    className
                                )}
                                components={mergedComponents}
                                remarkPlugins={remarkPlugins}
                                rehypePlugins={rehypePlugins}
                                // streaming mode: block-level memoization (only last block re-renders)
                                // static mode only for completed history so thread-open
                                // height restore sees real content on the first layout.
                                {...props}
                                mode={streamdownMode}
                                children={displayContent}
                            />
                        </StreamingErrorBoundary>
                    </div>
                </ImageContextMenuProvider>
            </StreamingContext.Provider>
        );
    },
    (prevProps, nextProps) => prevProps.children === nextProps.children && prevProps.isStreaming === nextProps.isStreaming
);

Response.displayName = 'Response';
