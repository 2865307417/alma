'use client';

import { Action } from '@/components/ai-elements/actions';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { VList, VListHandle } from 'virtua';
import { ProviderLogo, type ProviderType } from '@/components/ui/provider-logo';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { useAtomValue } from 'jotai';
import { appshotHiddenContextsAtom } from '@/atoms/appshot';
import type { ChatStatus } from 'ai';
import {
    CheckIcon,
    ChevronDownIcon,
    ImageIcon,
    Loader2Icon,
    PaperclipIcon,
    SendIcon,
    SquareIcon,
    XIcon,
    Eye,
    Wrench,
    Brain,
    Code2,
    AlertCircle,
    SearchIcon,
    Wand2,
} from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import type { ModelCapabilities } from '@/types/api';
import type { ChangeEvent, ComponentProps, ErrorInfo, HTMLAttributes, KeyboardEventHandler, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Children, Component, forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import * as Sentry from '@sentry/electron/renderer';
import { apiClient } from '@/services';

/**
 * Compress an image File via canvas (max 1024x1024, JPEG q=0.8) and upload the
 * resulting binary to the local gallery_cache via /api/attachments/image. Returns
 * the HTTP URL the renderer can drop straight into FileUIPart.url. We deliberately
 * skip canvas.toDataURL so a multi-MB base64 string is never created on the
 * renderer side — it was the dominant source of jank in image-heavy threads.
 */
const compressAndUploadImage = (file: File, maxWidth = 1024, maxHeight = 1024, quality = 0.8): Promise<string> => {
    return new Promise((resolve, reject) => {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        const img = new Image();
        const objectUrl = URL.createObjectURL(file);

        img.onload = () => {
            try {
                let { width, height } = img;
                if (width > maxWidth) {
                    height = (height * maxWidth) / width;
                    width = maxWidth;
                }
                if (height > maxHeight) {
                    width = (width * maxHeight) / height;
                    height = maxHeight;
                }
                canvas.width = width;
                canvas.height = height;
                ctx?.drawImage(img, 0, 0, width, height);

                canvas.toBlob(
                    async blob => {
                        URL.revokeObjectURL(objectUrl);
                        if (!blob) {
                            reject(new Error('canvas.toBlob returned null'));
                            return;
                        }
                        try {
                            const { url } = await apiClient.uploadAttachmentImage(blob);
                            resolve(url);
                        } catch (err) {
                            reject(err);
                        }
                    },
                    'image/jpeg',
                    quality
                );
            } catch (err) {
                URL.revokeObjectURL(objectUrl);
                reject(err);
            }
        };
        img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error('Failed to load image for compression'));
        };
        img.src = objectUrl;
    });
};

export type PromptInputProps = HTMLAttributes<HTMLFormElement> & {
    onFileDrop?: (file: File, dataUrl?: string, mediaType?: string, filePath?: string) => void;
    accept?: string;
    maxSizeInMB?: number;
};

export const PromptInput = ({ className, onFileDrop, accept = '*/*', maxSizeInMB = 10, ...props }: PromptInputProps) => {
    const [isDragging, setIsDragging] = useState(false);
    const dragCounterRef = useRef(0);

    const processFile = useCallback(
        async (file: File) => {
            // Check file type against accept pattern
            if (accept !== '*/*') {
                const acceptedTypes = accept.split(',').map(t => t.trim());
                const isAccepted = acceptedTypes.some(type => {
                    if (type.endsWith('/*')) {
                        return file.type.startsWith(type.replace('/*', '/'));
                    }
                    if (type.startsWith('.')) {
                        return file.name.toLowerCase().endsWith(type.toLowerCase());
                    }
                    return file.type === type;
                });
                if (!isAccepted) {
                    return;
                }
            }

            // Check file size
            const maxSizeInBytes = maxSizeInMB * 1024 * 1024;
            if (file.size > maxSizeInBytes) {
                alert(`File size exceeds ${maxSizeInMB}MB limit`);
                return;
            }

            try {
                let dataUrl: string | undefined;
                const mediaType = file.type || 'application/octet-stream';
                // In Electron, File objects have a path property with the absolute file path
                const filePath = (file as File & { path?: string }).path;

                if (file.type.startsWith('image/')) {
                    // Compress + upload to gallery_cache; we receive back an HTTP URL
                    // and never hold the base64 string in renderer memory.
                    const url = await compressAndUploadImage(file);
                    onFileDrop?.(file, url, 'image/jpeg');
                } else if (filePath) {
                    // For non-image files with a file path (Electron), only send the filepath
                    onFileDrop?.(file, undefined, mediaType, filePath);
                } else {
                    // Fallback for web context without file path: read the content
                    if (
                        file.type.startsWith('text/') ||
                        file.type === 'application/json' ||
                        file.name.match(
                            /\.(md|txt|csv|json|tex|bib|log|xml|yaml|yml|toml|ini|html|css|js|jsx|ts|tsx|py|rb|go|rs|java|c|cc|cpp|h|hpp|sh|zsh|sql)$/i
                        )
                    ) {
                        // For text files, read as text
                        const text = await new Promise<string>((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onload = e => resolve((e.target?.result as string) ?? '');
                            reader.onerror = reject;
                            reader.readAsText(file);
                        });
                        const mt = mediaType.startsWith('text/') || mediaType === 'application/json' ? mediaType : 'text/plain';
                        dataUrl = `data:${mt};charset=utf-8,${encodeURIComponent(text)}`;
                    } else {
                        // For other files, create data URL
                        dataUrl = await new Promise<string>((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onload = e => resolve(e.target?.result as string);
                            reader.onerror = reject;
                            reader.readAsDataURL(file);
                        });
                    }
                    onFileDrop?.(file, dataUrl, mediaType);
                }
            } catch (error) {
                console.error('Error processing dropped file:', error);
                onFileDrop?.(file, undefined, file.type || 'application/octet-stream');
            }
        },
        [accept, maxSizeInMB, onFileDrop]
    );

    const handleDragEnter = useCallback(
        (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            dragCounterRef.current++;
            if (e.dataTransfer.types.includes('Files') && onFileDrop) {
                setIsDragging(true);
            }
        },
        [onFileDrop]
    );

    const handleDragLeave = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        dragCounterRef.current--;
        if (dragCounterRef.current === 0) {
            setIsDragging(false);
        }
    }, []);

    const handleDragOver = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
    }, []);

    const handleDrop = useCallback(
        async (e: React.DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragging(false);
            dragCounterRef.current = 0;

            if (!onFileDrop) return;

            const files = Array.from(e.dataTransfer.files);
            for (const file of files) {
                await processFile(file);
            }
        },
        [onFileDrop, processFile]
    );

    return (
        <form
            className={cn(
                // Concentric with the round 2rem submit button: 1rem button radius
                // + 0.375rem gap to the border (toolbar p-1 + submit cluster pr-0.5
                // horizontally; p-1 + centering inside the h-9 row vertically) + 1px border.
                'relative w-full overflow-hidden rounded-[calc(1.375rem+1px)] border bg-background shadow-sm transition-colors',
                isDragging && 'border-primary border-dashed bg-primary/5',
                className
            )}
            onDragEnter={handleDragEnter}
            onDragLeave={handleDragLeave}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
            {...props}
        >
            {props.children}
            {isDragging && (
                <div className="absolute inset-0 flex items-center justify-center bg-primary/5 backdrop-blur-[1px] pointer-events-none z-10">
                    <div className="flex flex-col items-center gap-2 text-primary">
                        <PaperclipIcon className="size-8" />
                        <span className="text-sm font-medium">Drop files here</span>
                    </div>
                </div>
            )}
        </form>
    );
};

export type SkillToken = { id: string; name: string };

export type PromptInputTextareaProps = ComponentProps<typeof Textarea> & {
    minHeight?: number;
    maxHeight?: number;
    onImagePaste?: (file: File, dataUrl: string) => void;
    resizable?: boolean;
    defaultHeight?: number;
    onHeightChange?: (height: number) => void;
    /** The key binding that triggers form submission (e.g., 'Enter', 'Cmd+Enter'). Defaults to 'Enter'. */
    submitKey?: string;
    /** Use native system caret instead of custom animated caret. Defaults to false. */
    useSystemCaret?: boolean;
    /** Skill tokens to render as inline badges in the textarea overlay */
    skillTokens?: SkillToken[];
};

export type PromptInputTextareaRef = HTMLTextAreaElement & {
    adjustToContent: () => void;
    resetHeight: () => void;
};

const DEFAULT_MIN_HEIGHT = 44;
const DEFAULT_MAX_HEIGHT = 400;
const DEFAULT_HEIGHT = 44;

const PromptInputTextareaInner = forwardRef<PromptInputTextareaRef, PromptInputTextareaProps>(
    (
        {
            onChange,
            className,
            placeholder = 'What would you like to know?',
            onImagePaste,
            resizable = false,
            minHeight = DEFAULT_MIN_HEIGHT,
            maxHeight = DEFAULT_MAX_HEIGHT,
            defaultHeight = DEFAULT_HEIGHT,
            onHeightChange,
            submitKey = 'Enter',
            useSystemCaret = false,
            skillTokens,
            ...props
        },
        ref
    ) => {
        const internalRef = useRef<HTMLTextAreaElement | null>(null);
        const caretRef = useRef<HTMLDivElement>(null);
        const wrapperRef = useRef<HTMLDivElement>(null);
        const caretMirrorRef = useRef<HTMLDivElement | null>(null);
        const [isFocused, setIsFocused] = useState(false);
        // Gates caret visibility until it has been positioned at least once. On a
        // fresh mount the caret element defaults to translate3d(0,0) (the wrapper's
        // top-left corner); focus lands (isFocused → true) a few frames BEFORE the
        // first updateCaretPosition runs, so without this gate the caret paints at
        // the corner and then teleports to the real spot — the "caret jump" after
        // the new-chat → thread hand-off. Resets to false on every (re)mount.
        const [caretPlaced, setCaretPlaced] = useState(false);
        const lastCaretPositionRef = useRef<{ left: number; top: number } | null>(null);
        const caretUpdateRafRef = useRef<number | null>(null);
        const lastTrailAtRef = useRef<number>(0);

        // For input prediction to reduce perceived lag
        const lastInputTimeRef = useRef<number>(0);
        const lastTextLengthRef = useRef<number>(0);
        const lastTextValueRef = useRef<string>('');
        const charWidthCacheRef = useRef<number | null>(null);
        const isPredictingRef = useRef<boolean>(false);

        // Resize state
        const [height, setHeight] = useState<number | null>(null);
        const [isAnimatingReset, setIsAnimatingReset] = useState(false);
        const isDraggingRef = useRef(false);
        const startYRef = useRef(0);
        const startHeightRef = useRef(0);

        // Adjust height to fit content
        const adjustToContent = useCallback(() => {
            const textarea = internalRef.current;
            if (!textarea) return;

            // Temporarily reset height to auto to get accurate scrollHeight
            const originalHeight = textarea.style.height;
            textarea.style.height = 'auto';
            const contentHeight = textarea.scrollHeight;
            textarea.style.height = originalHeight;

            // Clamp to min/max bounds
            const newHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight));
            setHeight(newHeight);
            onHeightChange?.(newHeight);
        }, [minHeight, maxHeight, onHeightChange]);

        // Reset height to default with smooth animation
        const resetHeight = useCallback(() => {
            const textarea = internalRef.current;
            if (!textarea) {
                setHeight(null);
                setIsAnimatingReset(false);
                onHeightChange?.(defaultHeight);
                return;
            }

            // Get current actual height (either from state or from DOM)
            const currentHeight = height ?? textarea.offsetHeight;

            // If already at default height, just reset without animation
            if (currentHeight <= defaultHeight) {
                setHeight(null);
                setIsAnimatingReset(false);
                onHeightChange?.(defaultHeight);
                return;
            }

            // Step 1: Set height to current value (switch from CSS auto to fixed height)
            // Don't enable transition yet
            setHeight(currentHeight);

            // Step 2: In next frame, enable transition and set target height
            requestAnimationFrame(() => {
                setIsAnimatingReset(true);
                // Step 3: Wait another frame for transition class to apply, then animate
                requestAnimationFrame(() => {
                    setHeight(defaultHeight);
                    onHeightChange?.(defaultHeight);
                });
            });
        }, [defaultHeight, height, onHeightChange]);

        // Handle transition end to finalize reset
        const handleTransitionEnd = useCallback(
            (e: React.TransitionEvent) => {
                // Only respond to height transition
                if (e.propertyName === 'height' && isAnimatingReset) {
                    setIsAnimatingReset(false);
                    setHeight(null);
                }
            },
            [isAnimatingReset]
        );

        // Expose methods via ref
        useImperativeHandle(ref, () => {
            const textarea = internalRef.current;
            return Object.assign(textarea ?? ({} as HTMLTextAreaElement), {
                adjustToContent,
                resetHeight,
            });
        }, [adjustToContent, resetHeight]);

        const handleResizePointerDown = useCallback(
            (e: ReactPointerEvent<HTMLDivElement>) => {
                e.preventDefault();
                isDraggingRef.current = true;
                startYRef.current = e.clientY;
                startHeightRef.current = height ?? defaultHeight;

                const target = e.currentTarget;
                target.setPointerCapture(e.pointerId);
                document.body.style.cursor = 'ns-resize';
                document.body.style.userSelect = 'none';
            },
            [height, defaultHeight]
        );

        const handleResizePointerMove = useCallback(
            (e: ReactPointerEvent<HTMLDivElement>) => {
                if (!isDraggingRef.current) return;

                // Dragging up (negative deltaY) increases height
                const deltaY = startYRef.current - e.clientY;
                const newHeight = Math.min(maxHeight, Math.max(minHeight, startHeightRef.current + deltaY));
                setHeight(newHeight);
                onHeightChange?.(newHeight);
            },
            [minHeight, maxHeight, onHeightChange]
        );

        const handleResizePointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
            if (!isDraggingRef.current) return;

            isDraggingRef.current = false;
            const target = e.currentTarget;
            target.releasePointerCapture(e.pointerId);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
        }, []);

        // Set internal ref (external ref is handled by useImperativeHandle)
        const setInternalRef = useCallback((node: HTMLTextAreaElement | null) => {
            internalRef.current = node;
        }, []);

        // Measure average character width for prediction
        const measureCharWidth = useCallback(() => {
            const textarea = internalRef.current;
            if (!textarea || charWidthCacheRef.current !== null) {
                return charWidthCacheRef.current ?? 8; // default fallback
            }

            const style = window.getComputedStyle(textarea);
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            if (ctx) {
                ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
                // Measure a common character set average
                const testString = 'abcdefghijklmnopqrstuvwxyz0123456789';
                const width = ctx.measureText(testString).width / testString.length;
                charWidthCacheRef.current = width;
                return width;
            }
            return 8;
        }, []);

        // Predict caret movement based on input direction and speed
        const predictCaretMove = useCallback(
            (direction: 'forward' | 'backward', charCount: number = 1) => {
                const caret = caretRef.current;
                const lastPos = lastCaretPositionRef.current;
                if (!caret || !lastPos) return;

                const charWidth = measureCharWidth();
                const delta = direction === 'forward' ? charWidth * charCount : -charWidth * charCount;
                const predictedLeft = lastPos.left + delta;

                // Apply predicted position immediately without animation
                isPredictingRef.current = true;
                // Temporarily disable transition for instant movement
                caret.style.transition = 'none';
                caret.style.transform = `translate3d(${predictedLeft}px, ${lastPos.top}px, 0)`;
                // Re-enable transition after a brief moment (for correction animation)
                requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                        if (caret) {
                            caret.style.transition = '';
                        }
                    });
                });
                // Update last position for trail effect
                lastCaretPositionRef.current = { left: predictedLeft, top: lastPos.top };
            },
            [measureCharWidth]
        );

        const createTrailElement = useCallback((fromLeft: number, toLeft: number, top: number) => {
            const wrapper = wrapperRef.current;
            if (!wrapper) return;
            const now = performance.now();
            if (now - lastTrailAtRef.current < 32) return;

            const trail = document.createElement('div');
            const movingRight = toLeft > fromLeft;
            const width = Math.min(Math.abs(toLeft - fromLeft), 96);
            if (width < 2) return;
            lastTrailAtRef.current = now;

            trail.className = `prompt-caret-trail ${movingRight ? 'moving-right' : 'moving-left'}`;
            trail.style.setProperty('--trail-x', `${movingRight ? toLeft - width : toLeft}px`);
            trail.style.setProperty('--trail-y', `${top}px`);
            trail.style.width = `${width}px`;
            wrapper.appendChild(trail);

            // Remove trail element after animation completes
            trail.addEventListener('animationend', () => {
                trail.remove();
            });
        }, []);

        const getCaretMirror = useCallback((textarea: HTMLTextAreaElement) => {
            let mirror = caretMirrorRef.current;
            if (!mirror) {
                mirror = document.createElement('div');
                mirror.contentEditable = 'true';
                mirror.setAttribute('aria-hidden', 'true');
                document.body.appendChild(mirror);
                caretMirrorRef.current = mirror;
            }

            const style = window.getComputedStyle(textarea);
            const lineHeight = style.lineHeight === 'normal' ? `${parseFloat(style.fontSize) * 1.2}px` : style.lineHeight;
            const signature = [
                textarea.clientWidth,
                style.fontFamily,
                style.fontSize,
                style.fontWeight,
                lineHeight,
                style.letterSpacing,
                style.padding,
                style.border,
                style.boxSizing,
            ].join('|');

            if (mirror.dataset.signature !== signature) {
                mirror.style.cssText = `
                    position: fixed;
                    left: -10000px;
                    top: 0;
                    visibility: hidden;
                    contain: layout style paint;
                    white-space: pre-wrap;
                    word-wrap: break-word;
                    overflow-wrap: break-word;
                    width: ${textarea.clientWidth}px;
                    font-family: ${style.fontFamily};
                    font-size: ${style.fontSize};
                    font-weight: ${style.fontWeight};
                    line-height: ${lineHeight};
                    letter-spacing: ${style.letterSpacing};
                    padding: ${style.padding};
                    border: ${style.border};
                    box-sizing: ${style.boxSizing};
                `;
                mirror.dataset.signature = signature;
            }

            return mirror;
        }, []);

        const updateCaretPosition = useCallback(() => {
            const textarea = internalRef.current;
            const caret = caretRef.current;
            const wrapper = wrapperRef.current;
            if (useSystemCaret || !textarea || !caret || !wrapper) return;

            const selectionStart = textarea.selectionStart;
            const selectionEnd = textarea.selectionEnd;

            // Hide caret if there's a selection
            if (selectionStart !== selectionEnd) {
                caret.classList.add('hidden');
                return;
            }
            caret.classList.remove('hidden');

            const style = window.getComputedStyle(textarea);
            const mirror = getCaretMirror(textarea);

            // Set the full text content
            const textContent = textarea.value;
            mirror.textContent = textContent;

            // Create a range at the caret position and use Selection API
            // This correctly handles bidi text because browser applies the same layout
            const range = document.createRange();
            const textNode = mirror.firstChild;

            let left: number;
            let top: number;

            if (textNode && textNode.nodeType === Node.TEXT_NODE) {
                // Set range at the caret position
                const offset = Math.min(selectionStart, textNode.textContent?.length ?? 0);
                range.setStart(textNode, offset);
                range.setEnd(textNode, offset);

                // Get the caret rect - this respects bidi text layout
                let rangeRect = range.getBoundingClientRect();

                // When the caret is at the start of an empty line (e.g., after pressing Shift+Enter),
                // the range rect may have zero dimensions. Insert a temporary marker to get the correct position.
                if (rangeRect.width === 0 && rangeRect.height === 0) {
                    // Insert a temporary span at the caret position to measure
                    const marker = document.createElement('span');
                    marker.textContent = '\u200B'; // Zero-width space
                    range.insertNode(marker);
                    rangeRect = marker.getBoundingClientRect();
                    marker.remove();
                }

                const mirrorRect = mirror.getBoundingClientRect();

                // Calculate position relative to wrapper
                const wrapperRect = wrapper.getBoundingClientRect();
                const textareaRect = textarea.getBoundingClientRect();

                left = textareaRect.left - wrapperRect.left + (rangeRect.left - mirrorRect.left);
                top = textareaRect.top - wrapperRect.top + (rangeRect.top - mirrorRect.top) - textarea.scrollTop;
            } else {
                // Empty text - position at start
                const wrapperRect = wrapper.getBoundingClientRect();
                const textareaRect = textarea.getBoundingClientRect();

                left = textareaRect.left - wrapperRect.left + parseFloat(style.paddingLeft);
                top = textareaRect.top - wrapperRect.top + parseFloat(style.paddingTop) - textarea.scrollTop;
            }

            const lastPos = lastCaretPositionRef.current;

            // If we were predicting, check if line changed (prediction invalid)
            // Only create trail if not predicting or if prediction was on same line
            if (isPredictingRef.current) {
                // Prediction mode: skip trail for smooth correction, just update position
                isPredictingRef.current = false;
            } else {
                // Normal mode: create trail effect if caret moved horizontally on same line
                if (lastPos && Math.abs(lastPos.top - top) < 0.5 && Math.abs(lastPos.left - left) >= 1) {
                    createTrailElement(lastPos.left, left, top);
                }
            }

            // First placement of a freshly-mounted caret (e.g. the composer just
            // re-mounted after the new-chat → thread hand-off) starts at
            // translate3d(0,0) with a 0.12s transform transition, so a normal update
            // would visibly SLIDE it from the wrapper's top-left corner to the real
            // caret spot — the "caret jump" seen right after the landing animation.
            // Place the first one instantly (transition suppressed), then restore the
            // transition next frame so ongoing typing keeps its smooth glide.
            const isFirstPlacement = lastPos === null;

            // Update last position
            lastCaretPositionRef.current = { left, top };

            if (isFirstPlacement) {
                caret.style.transition = 'none';
                caret.style.transform = `translate3d(${left}px, ${top}px, 0)`;
                // Reveal only now that it's correctly positioned (see caretPlaced) —
                // the transform above is applied synchronously before this state
                // change repaints, so the caret first appears already at the target,
                // never at the (0,0) corner. Restore the transition next frame so
                // typing keeps its smooth glide.
                setCaretPlaced(true);
                requestAnimationFrame(() => {
                    if (caretRef.current) caretRef.current.style.transition = '';
                });
            } else {
                caret.style.transform = `translate3d(${left}px, ${top}px, 0)`;
            }
        }, [createTrailElement, getCaretMirror, useSystemCaret]);

        // Throttled caret update - cancels pending update to ensure we get latest position
        const scheduleCaretUpdate = useCallback(() => {
            if (caretUpdateRafRef.current !== null) {
                cancelAnimationFrame(caretUpdateRafRef.current);
            }
            caretUpdateRafRef.current = requestAnimationFrame(() => {
                caretUpdateRafRef.current = null;
                updateCaretPosition();
            });
        }, [updateCaretPosition]);

        // Cleanup RAF on unmount
        useEffect(() => {
            return () => {
                if (caretUpdateRafRef.current !== null) {
                    cancelAnimationFrame(caretUpdateRafRef.current);
                }
                caretMirrorRef.current?.remove();
                caretMirrorRef.current = null;
            };
        }, []);

        useEffect(() => {
            if (isFocused && !useSystemCaret) {
                scheduleCaretUpdate();
            }
        }, [isFocused, scheduleCaretUpdate, props.value, useSystemCaret]);

        // Sync text refs when value changes externally (e.g., clearing input)
        useEffect(() => {
            const value = props.value;
            if (typeof value === 'string') {
                lastTextLengthRef.current = value.length;
                lastTextValueRef.current = value;
            }
        }, [props.value]);

        // Helper to convert key event to key string (matching keybinding format)
        const eventToKeyString = useCallback((e: React.KeyboardEvent): string => {
            const modifiers = [];
            if (e.metaKey) modifiers.push('Cmd');
            if (e.ctrlKey) modifiers.push('Ctrl');
            if (e.altKey) modifiers.push('Alt');
            if (e.shiftKey) modifiers.push('Shift');

            let key = e.key;
            if (key === ' ') key = 'Space';
            else if (key === 'Escape') key = 'Esc';
            else if (key.length === 1) key = key.toUpperCase();

            return modifiers.length > 0 ? `${modifiers.join('+')}+${key}` : key;
        }, []);

        const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = e => {
            // Don't submit if IME composition is in progress
            if (e.nativeEvent.isComposing) {
                if (!useSystemCaret) scheduleCaretUpdate();
                return;
            }

            const keyString = eventToKeyString(e);

            // Check if this key matches the submit key binding
            if (keyString === submitKey) {
                e.preventDefault();
                // Holding the submit key emits repeated keydown events. The
                // first one submits; repeats must not enqueue/send the same
                // controlled input value again before React clears it.
                if (e.repeat) return;
                const form = e.currentTarget.form;
                if (form) {
                    form.requestSubmit();
                }
                return;
            }

            // Allow Shift+Enter for newline when submitKey is 'Enter'
            if (submitKey === 'Enter' && e.key === 'Enter' && e.shiftKey) {
                // Allow newline
                if (!useSystemCaret) scheduleCaretUpdate();
                return;
            }

            // Atomic skill-token deletion: a rendered <skill> badge deletes as
            // one unit — Backspace with the caret right after a badge (or
            // forward Delete right before one) removes the whole token.
            // Implemented by selecting the token and running the native delete
            // command so the browser undo stack stays intact (Cmd+Z restores
            // the badge in one step).
            if ((e.key === 'Backspace' || e.key === 'Delete') && !e.metaKey && !e.ctrlKey && !e.altKey && hasSkillTokens) {
                const textarea = e.currentTarget;
                const { selectionStart, selectionEnd, value } = textarea;
                if (selectionStart === selectionEnd) {
                    const tokenNames = new Set(skillTokens!.map(s => s.name));
                    let deleteFrom = -1;
                    let deleteTo = -1;
                    if (e.key === 'Backspace') {
                        // Swallow the single trailing space the slash picker
                        // auto-inserts after the token, so the common flow
                        // (pick skill → change your mind → Backspace) kills
                        // the chip in ONE press instead of silently eating an
                        // invisible space first.
                        const match = value.slice(0, selectionStart).match(/<([^>\n]+)> ?$/);
                        if (match && tokenNames.has(match[1].trim())) {
                            deleteFrom = selectionStart - match[0].length;
                            deleteTo = selectionStart;
                        }
                    } else {
                        const match = value.slice(selectionEnd).match(/^<([^>\n]+)>/);
                        if (match && tokenNames.has(match[1].trim())) {
                            deleteFrom = selectionEnd;
                            deleteTo = selectionEnd + match[0].length;
                        }
                    }
                    if (deleteFrom >= 0) {
                        e.preventDefault();
                        textarea.setSelectionRange(deleteFrom, deleteTo);
                        if (!document.execCommand('delete')) {
                            // Fallback if execCommand is unavailable: mutate via the
                            // native setter and fire an input event so React's
                            // controlled onChange still runs (loses undo grouping).
                            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
                            setter?.call(textarea, value.slice(0, deleteFrom) + value.slice(deleteTo));
                            textarea.setSelectionRange(deleteFrom, deleteFrom);
                            textarea.dispatchEvent(new Event('input', { bubbles: true }));
                        }
                        if (!useSystemCaret) scheduleCaretUpdate();
                        return;
                    }
                }
            }

            // For arrow keys, use setTimeout to ensure selection has changed before updating
            // This is necessary because onKeyDown fires before the selection changes
            const isArrowKey = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key);
            if (isArrowKey) {
                if (!useSystemCaret) setTimeout(scheduleCaretUpdate, 0);
                return;
            }

            // Update caret position after key press
            if (!useSystemCaret) scheduleCaretUpdate();
        };

        // Listen for app:sendMessage event (from keybinding manager for modifier-based shortcuts)
        useEffect(() => {
            const handleSendMessage = () => {
                const form = internalRef.current?.form;
                if (form && isFocused) {
                    form.requestSubmit();
                }
            };

            window.addEventListener('app:sendMessage', handleSendMessage);
            return () => window.removeEventListener('app:sendMessage', handleSendMessage);
        }, [isFocused]);

        const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
            const items = e.clipboardData?.items;
            if (!items || !onImagePaste) return;

            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                if (item.type.startsWith('image/')) {
                    e.preventDefault();
                    const file = item.getAsFile();
                    if (file) {
                        try {
                            const url = await compressAndUploadImage(file);
                            onImagePaste(file, url);
                        } catch (err) {
                            console.error('Failed to upload pasted image:', err);
                        }
                    }
                    break;
                }
            }
            if (!useSystemCaret) requestAnimationFrame(scheduleCaretUpdate);
        };

        // Keep custom height mode during animation to maintain smooth transition
        const hasCustomHeight = resizable && (height !== null || isAnimatingReset);

        // Build a set of skill token names for fast matching
        const hasSkillTokens = skillTokens && skillTokens.length > 0;

        // Build overlay content that mirrors textarea text but renders skill tokens as badges
        const overlayRef = useRef<HTMLDivElement>(null);

        // Sync overlay scroll with textarea
        const syncOverlayScroll = useCallback(() => {
            const textarea = internalRef.current;
            const overlay = overlayRef.current;
            if (textarea && overlay) {
                overlay.scrollTop = textarea.scrollTop;
                overlay.scrollLeft = textarea.scrollLeft;
            }
        }, []);

        // Parse text into segments, rendering skill tokens as styled badges
        // Compute skillTokenNameSet inline (not via useMemo) to avoid stale cache issues
        // when transitioning from 0 skills to 1 skill
        const renderOverlayContent = (text: string) => {
            if (!skillTokens || skillTokens.length === 0) return text;

            const nameSet = new Set(skillTokens.map(s => s.name));

            // Match <skill-name> patterns
            const parts: Array<{ type: 'text' | 'skill'; content: string }> = [];
            const regex = /<([^>]+)>/g;
            let lastIndex = 0;
            let match;

            while ((match = regex.exec(text)) !== null) {
                const skillName = match[1];
                if (nameSet.has(skillName)) {
                    if (match.index > lastIndex) {
                        parts.push({ type: 'text', content: text.slice(lastIndex, match.index) });
                    }
                    parts.push({ type: 'skill', content: skillName });
                    lastIndex = match.index + match[0].length;
                }
            }
            if (lastIndex < text.length) {
                parts.push({ type: 'text', content: text.slice(lastIndex) });
            }
            if (parts.length === 0) {
                parts.push({ type: 'text', content: text });
            }

            return parts.map((part, i) => {
                if (part.type === 'skill') {
                    // Render skill token as a rich inline badge
                    // Use ring (box-shadow) instead of border to avoid layout shift / cursor misalignment
                    // Angle brackets hidden, wand icon overlaid on '<' position
                    // CRITICAL: the horizontal margins must sum to 0em so the badge
                    // occupies exactly the width of the raw "<name>" text — the
                    // textarea underneath (caret metrics, spellcheck, click
                    // hit-testing) lays out the raw text, and any net width delta
                    // shifts all overlay text after the badge out of alignment.
                    return (
                        <span
                            key={i}
                            className="inline-block align-baseline bg-primary/10 ring-1 ring-primary/25 rounded-[3px]"
                            style={{ boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone' as never }}
                        >
                            <span className="relative inline-block mr-[0.38em]">
                                <span className="text-transparent">{'<'}</span>
                                <Wand2 className="absolute left-[86%] top-1/2 -translate-x-1/2 -translate-y-1/2 size-[0.62em] text-primary/85" />
                            </span>
                            <span className="text-primary">{part.content}</span>
                            <span className="text-transparent -ml-[0.38em]">{'>'}</span>
                        </span>
                    );
                }
                // Preserve whitespace and newlines exactly like textarea
                return <span key={i}>{part.content}</span>;
            });
        };

        return (
            <div ref={wrapperRef} className="relative overflow-hidden">
                {/* Resize handle at the top */}
                {resizable && (
                    <div
                        className="h-1.5 cursor-ns-resize hover:bg-muted-foreground/10 transition-colors duration-150"
                        onPointerDown={handleResizePointerDown}
                        onPointerMove={handleResizePointerMove}
                        onPointerUp={handleResizePointerUp}
                        onPointerCancel={handleResizePointerUp}
                    />
                )}
                <Textarea
                    ref={setInternalRef}
                    className={cn(
                        'w-full resize-none rounded-none border-none p-3 shadow-none outline-none ring-0',
                        !hasCustomHeight && 'field-sizing-content max-h-[6lh]',
                        'bg-transparent dark:bg-transparent',
                        'focus-visible:ring-0',
                        // Hide native caret when using custom caret
                        !useSystemCaret && 'caret-transparent',
                        // Add smooth height transition during reset animation
                        isAnimatingReset && 'transition-[height] duration-200 ease-out',
                        className
                    )}
                    style={{
                        ...(hasCustomHeight ? { height: `${height ?? defaultHeight}px` } : {}),
                        // Make text transparent when overlay is active, keep caret visible
                        ...(hasSkillTokens
                            ? {
                                  color: 'transparent',
                                  WebkitTextFillColor: 'transparent',
                                  caretColor: useSystemCaret ? 'var(--foreground)' : 'transparent',
                              }
                            : {}),
                    }}
                    name="message"
                    onChange={e => {
                        onChange?.(e);
                        if (useSystemCaret) return;

                        // Predictive caret movement for fast typing
                        const now = performance.now();
                        const timeSinceLastInput = now - lastInputTimeRef.current;
                        const currentValue = e.target.value;
                        const currentLength = currentValue.length;
                        const lengthDelta = currentLength - lastTextLengthRef.current;

                        // Fast typing threshold: < 120ms between inputs
                        const isFastTyping = timeSinceLastInput < 120 && timeSinceLastInput > 0;

                        // Check if newline was added (don't predict for line changes)
                        const lastValue = lastTextValueRef.current;
                        const hasNewline =
                            lengthDelta > 0 &&
                            (currentValue.slice(lastValue.length).includes('\n') || currentValue.split('\n').length !== lastValue.split('\n').length);

                        if (isFastTyping && lengthDelta !== 0 && lastCaretPositionRef.current && !hasNewline) {
                            // Predict caret movement based on text length change
                            const direction = lengthDelta > 0 ? 'forward' : 'backward';
                            predictCaretMove(direction, Math.abs(lengthDelta));
                        }

                        lastInputTimeRef.current = now;
                        lastTextLengthRef.current = currentLength;
                        lastTextValueRef.current = currentValue;

                        scheduleCaretUpdate();
                    }}
                    onKeyDown={handleKeyDown}
                    onKeyUp={() => !useSystemCaret && setTimeout(scheduleCaretUpdate, 0)}
                    onMouseUp={() => !useSystemCaret && setTimeout(scheduleCaretUpdate, 0)}
                    onSelect={() => !useSystemCaret && setTimeout(scheduleCaretUpdate, 0)}
                    onScroll={() => {
                        if (!useSystemCaret) scheduleCaretUpdate();
                        syncOverlayScroll();
                    }}
                    onFocus={() => {
                        setIsFocused(true);
                        if (!useSystemCaret) setTimeout(scheduleCaretUpdate, 0);
                    }}
                    onBlur={() => setIsFocused(false)}
                    onPaste={handlePaste}
                    onTransitionEnd={handleTransitionEnd}
                    placeholder={placeholder}
                    {...props}
                />
                {/* Overlay for rendering skill token badges - always rendered to avoid first-skill mount timing issues */}
                <div
                    ref={overlayRef}
                    className={cn(
                        'absolute inset-x-0 z-10 p-3 pointer-events-none overflow-hidden whitespace-pre-wrap break-words text-base text-foreground md:text-sm',
                        !hasSkillTokens && 'invisible'
                    )}
                    style={{
                        // Match textarea top offset: resize handle is h-1.5 (6px)
                        top: resizable ? '6px' : '0',
                        bottom: '0',
                        wordBreak: 'break-word',
                        overflowWrap: 'break-word',
                    }}
                    aria-hidden="true"
                >
                    {hasSkillTokens ? renderOverlayContent((props.value as string) || '') : null}
                </div>
                {!useSystemCaret && (
                    <div ref={caretRef} className={cn('prompt-custom-caret', (!isFocused || !caretPlaced) && 'invisible')} style={{ zIndex: 20 }} />
                )}
            </div>
        );
    }
);

PromptInputTextareaInner.displayName = 'PromptInputTextarea';

export const PromptInputTextarea = memo(PromptInputTextareaInner);

export type PromptInputToolbarProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputToolbar = ({ className, ...props }: PromptInputToolbarProps) => (
    <div className={cn('prompt-toolbar flex items-center justify-between p-1 @container/toolbar', className)} {...props} />
);

export type PromptInputToolsProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTools = ({ className, ...props }: PromptInputToolsProps) => (
    <div className={cn('flex items-center gap-1 min-w-0 p-1 -m-1 overflow-hidden', '[&_button:first-child]:rounded-bl-[1rem]', className)} {...props} />
);

export type PromptInputButtonProps = ComponentProps<typeof Button>;

export const PromptInputButton = ({ variant = 'ghost', className, size, ...props }: PromptInputButtonProps) => {
    const newSize = size ?? (Children.count(props.children) > 1 ? 'default' : 'icon');

    return (
        <Button
            className={cn(
                'shrink-0 gap-1.5 rounded-lg',
                variant === 'ghost' && 'text-muted-foreground',
                newSize === 'icon' && 'h-9 w-9 p-1.5',
                newSize === 'default' && 'px-3',
                className
            )}
            size={newSize}
            type="button"
            variant={variant}
            {...props}
        />
    );
};

export type PromptInputSubmitProps = ComponentProps<typeof Button> & {
    status?: ChatStatus;
};

export const PromptInputSubmit = forwardRef<HTMLButtonElement, PromptInputSubmitProps>(({ className, size = 'icon', status, children, ...props }, ref) => {
    const isStreaming = status === 'streaming';
    const isSubmitted = status === 'submitted';
    const isError = status === 'error';

    return (
        <Button
            ref={ref}
            className={cn(
                'prompt-submit-btn relative gap-1.5 overflow-hidden !rounded-full',
                'transition-colors duration-150',
                // The one color on the row: a flat solid disc when a message is ready
                'bg-primary hover:!bg-primary/85',
                // Disabled: a mute disc, no ghosting
                'disabled:bg-muted disabled:opacity-100',
                // Streaming/stop and error: flat destructive tint
                isStreaming && '!bg-destructive/10 hover:!bg-destructive/20',
                isError && '!bg-destructive/10 hover:!bg-destructive/20',
                className
            )}
            size={size}
            type="submit"
            variant="ghost"
            {...props}
        >
            {children ?? (
                <span
                    className={cn(
                        'relative z-10 flex items-center justify-center',
                        'text-primary-foreground',
                        (isStreaming || isError) && 'text-destructive',
                        props.disabled && 'text-muted-foreground/60'
                    )}
                >
                    {isSubmitted ? (
                        <Loader2Icon className="size-4 animate-spin" />
                    ) : isStreaming ? (
                        <SquareIcon className="size-3.5 fill-current" />
                    ) : isError ? (
                        <XIcon className="size-4" />
                    ) : (
                        <SendIcon className="size-4" />
                    )}
                </span>
            )}
        </Button>
    );
});

PromptInputSubmit.displayName = 'PromptInputSubmit';

export type PromptInputModelSelectProps = ComponentProps<typeof Select>;

export const PromptInputModelSelect = (props: PromptInputModelSelectProps) => <Select {...props} />;

export type PromptInputModelSelectTriggerProps = ComponentProps<typeof SelectTrigger>;

export const PromptInputModelSelectTrigger = ({ className, size = 'sm', ...props }: PromptInputModelSelectTriggerProps) => (
    <SelectTrigger
        size={size}
        className={cn(
            'border-none !bg-transparent font-medium !text-muted-foreground shadow-none transition-colors dark:text-foreground',
            'hover:!bg-muted/50 hover:!text-foreground dark:hover:text-foreground',
            '!px-2.5 !py-0.25 !text-xs',
            className
        )}
        {...props}
    />
);

export type PromptInputModelSelectContentProps = ComponentProps<typeof SelectContent>;

export const PromptInputModelSelectContent = ({ className, ...props }: PromptInputModelSelectContentProps) => (
    <SelectContent className={cn(className)} {...props} />
);

export type PromptInputModelSelectItemProps = ComponentProps<typeof SelectItem>;

export const PromptInputModelSelectItem = ({ className, ...props }: PromptInputModelSelectItemProps) => <SelectItem className={cn(className)} {...props} />;

export type PromptInputModelSelectValueProps = ComponentProps<typeof SelectValue>;

export const PromptInputModelSelectValue = ({ className, ...props }: PromptInputModelSelectValueProps) => <SelectValue className={cn(className)} {...props} />;

// Model Combobox - searchable model selector
export type { ProviderType };

export type ModelOption = {
    value: string;
    label: string;
    modelId?: string;
    /** Optional description/subtitle shown under the label in the picker (e.g. ACP models). */
    description?: string;
    providerName?: string;
    providerType?: ProviderType;
    /** Custom provider icon: an @lobehub/icons brand id (custom providers only). */
    providerIcon?: string | null;
    capabilities?: ModelCapabilities;
};

// Helper function to get capability badges for display in model selector
function getModelCapabilityIcons(capabilities: ModelCapabilities | undefined) {
    if (!capabilities) return [];

    const icons: Array<{ key: string; icon: React.ReactNode; tooltip: string }> = [];

    if (capabilities.vision) {
        icons.push({
            key: 'vision',
            icon: <Eye className="h-2.5 w-2.5 opacity-50" />,
            tooltip: 'Vision',
        });
    }

    if (capabilities.functionCalling) {
        icons.push({
            key: 'tools',
            icon: <Wrench className="h-2.5 w-2.5 opacity-50" />,
            tooltip: 'Tools',
        });
    } else if (capabilities.functionCallingViaXml) {
        icons.push({
            key: 'tools-xml',
            icon: <Code2 className="h-2.5 w-2.5 opacity-50" />,
            tooltip: 'Tools (via XML)',
        });
    }

    if (capabilities.reasoning) {
        icons.push({
            key: 'reasoning',
            icon: <Brain className="h-2.5 w-2.5 opacity-50" />,
            tooltip: 'Reasoning',
        });
    }

    if (capabilities.contextWindow) {
        const ctxLabel =
            capabilities.contextWindow >= 1000000
                ? `${Math.round(capabilities.contextWindow / 1000000)}M`
                : `${Math.round(capabilities.contextWindow / 1000)}K`;
        icons.push({
            key: 'context',
            icon: <span className="text-[9px] font-medium opacity-50">{ctxLabel}</span>,
            tooltip: `${capabilities.contextWindow.toLocaleString()} tokens`,
        });
    }

    return icons;
}

export type PromptInputModelComboboxProps = {
    value?: string;
    onValueChange?: (value: string) => void;
    models: ModelOption[];
    placeholder?: string;
    searchPlaceholder?: string;
    emptyText?: string;
    className?: string;
    disabled?: boolean;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Always show label/chevron (for use outside toolbar context) */
    showLabel?: boolean;
};

// Flat list item type for virtualization
type ModelListItem =
    | { type: 'header'; providerName: string; providerType?: ProviderType; providerIcon?: string | null }
    | { type: 'model'; model: ModelOption; isSelected: boolean; capabilityIcons: Array<{ key: string; icon: React.ReactNode; tooltip: string }> };

export const PromptInputModelCombobox = memo(function PromptInputModelCombobox({
    value,
    onValueChange,
    models,
    placeholder = 'Select model...',
    searchPlaceholder = 'Search models...',
    emptyText = 'No model found.',
    className,
    disabled,
    open: controlledOpen,
    onOpenChange,
    showLabel = false,
}: PromptInputModelComboboxProps) {
    const [internalOpen, setInternalOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [highlightedIndex, setHighlightedIndex] = useState(0);

    const vlistRef = useRef<VListHandle>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const isKeyboardNavRef = useRef(false);

    const isControlled = controlledOpen !== undefined;
    const open = isControlled ? controlledOpen : internalOpen;
    const setOpen = useCallback(
        (newOpen: boolean) => {
            if (!isControlled) {
                setInternalOpen(newOpen);
            }
            onOpenChange?.(newOpen);
        },
        [isControlled, onOpenChange]
    );

    const selectedModel = models.find(model => model.value === value);

    // Flatten models into virtualized list with headers
    const flatItems = useMemo(() => {
        const searchLower = search.toLowerCase().trim();
        const selectedProviderName = selectedModel?.providerName;

        // Filter models by search
        const filteredModels = searchLower
            ? models.filter(
                  m =>
                      m.label.toLowerCase().includes(searchLower) ||
                      m.providerName?.toLowerCase().includes(searchLower) ||
                      m.modelId?.toLowerCase().includes(searchLower)
              )
            : models;

        // Group by provider
        const groups: Map<string, { providerType?: ProviderType; providerIcon?: string | null; models: ModelOption[] }> = new Map();
        for (const model of filteredModels) {
            const providerKey = model.providerName || 'Unknown';
            if (!groups.has(providerKey)) {
                groups.set(providerKey, { providerType: model.providerType, providerIcon: model.providerIcon, models: [] });
            }
            groups.get(providerKey)!.models.push(model);
        }

        // Sort groups: selected provider first
        const sortedGroups = Array.from(groups.entries()).sort(([a], [b]) => {
            if (a === selectedProviderName) return -1;
            if (b === selectedProviderName) return 1;
            return 0;
        });

        // Sort models within each group: selected model first
        for (const [, group] of sortedGroups) {
            group.models.sort((a, b) => {
                if (a.value === value) return -1;
                if (b.value === value) return 1;
                return 0;
            });
        }

        // Flatten to list items
        const items: ModelListItem[] = [];
        for (const [providerName, group] of sortedGroups) {
            items.push({ type: 'header', providerName, providerType: group.providerType, providerIcon: group.providerIcon });
            for (const model of group.models) {
                items.push({
                    type: 'model',
                    model,
                    isSelected: value === model.value,
                    capabilityIcons: getModelCapabilityIcons(model.capabilities),
                });
            }
        }

        return items;
    }, [models, search, selectedModel?.providerName, value]);

    // Get selectable items for keyboard navigation (only models, not headers)
    const selectableIndices = useMemo(() => {
        return flatItems.map((item, index) => (item.type === 'model' ? index : -1)).filter(i => i !== -1);
    }, [flatItems]);

    // Reset highlight when search changes
    useEffect(() => {
        setHighlightedIndex(0);
    }, [search]);

    // Reset search and highlight when popup opens
    useEffect(() => {
        if (open) {
            setSearch('');
            setHighlightedIndex(0);
            setTimeout(() => {
                inputRef.current?.focus();
            }, 0);
        }
    }, [open]);

    // Scroll highlighted item into view (only for keyboard navigation)
    useEffect(() => {
        if (isKeyboardNavRef.current && selectableIndices.length > 0 && highlightedIndex < selectableIndices.length) {
            vlistRef.current?.scrollToIndex(selectableIndices[highlightedIndex], { align: 'center', smooth: true });
        }
        isKeyboardNavRef.current = false;
    }, [highlightedIndex, selectableIndices]);

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (selectableIndices.length === 0) return;

        switch (e.key) {
            case 'ArrowDown':
                e.preventDefault();
                isKeyboardNavRef.current = true;
                setHighlightedIndex(prev => Math.min(prev + 1, selectableIndices.length - 1));
                break;
            case 'ArrowUp':
                e.preventDefault();
                isKeyboardNavRef.current = true;
                setHighlightedIndex(prev => Math.max(prev - 1, 0));
                break;
            case 'Enter':
                e.preventDefault();
                if (highlightedIndex < selectableIndices.length) {
                    const item = flatItems[selectableIndices[highlightedIndex]];
                    if (item.type === 'model') {
                        onValueChange?.(item.model.value);
                        setOpen(false);
                    }
                }
                break;
            case 'Escape':
                e.preventDefault();
                setOpen(false);
                break;
        }
    };

    const renderItem = useCallback(
        (item: ModelListItem, index: number) => {
            const isHighlighted = selectableIndices[highlightedIndex] === index;

            if (item.type === 'header') {
                return (
                    <div key={`header-${item.providerName}`} className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5 -ml-0.5">
                            <ProviderLogo providerType={item.providerType} icon={item.providerIcon} className="size-4" />
                            <span>{item.providerName}</span>
                        </span>
                    </div>
                );
            }

            return (
                <div
                    key={item.model.value}
                    className="py-px cursor-pointer select-none"
                    onClick={() => {
                        onValueChange?.(item.model.value);
                        setOpen(false);
                    }}
                    onMouseEnter={() => {
                        const idx = selectableIndices.indexOf(index);
                        if (idx !== -1) setHighlightedIndex(idx);
                    }}
                >
                    <div
                        className={cn(
                            'flex items-start gap-2 px-2 py-1.5 text-sm rounded-sm',
                            isHighlighted && 'bg-muted/50',
                            item.isSelected && !isHighlighted && 'bg-muted/60'
                        )}
                    >
                        <CheckIcon className={cn('h-4 w-4 shrink-0 mt-0.5', item.isSelected ? 'opacity-100' : 'opacity-0')} />
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                            <span className="truncate">{item.model.label}</span>
                            {item.model.description && <span className="truncate text-xs text-muted-foreground/80">{item.model.description}</span>}
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2 text-muted-foreground/80 scale-[0.75] origin-left">
                                    {item.capabilityIcons.map(({ key, icon, tooltip }) => (
                                        <Tooltip key={key}>
                                            <TooltipTrigger asChild>
                                                <span className="inline-flex items-center justify-center">{icon}</span>
                                            </TooltipTrigger>
                                            <TooltipContent side="bottom" className="text-xs">
                                                {tooltip}
                                            </TooltipContent>
                                        </Tooltip>
                                    ))}
                                </div>
                                {item.model.modelId && <span className="text-muted-foreground/50 font-mono text-[10px]">{item.model.modelId}</span>}
                            </div>
                        </div>
                    </div>
                </div>
            );
        },
        [highlightedIndex, onValueChange, selectableIndices, setOpen]
    );

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button
                    variant="ghost"
                    role="combobox"
                    aria-expanded={open}
                    disabled={disabled}
                    className={cn(
                        'composer-action !h-9 rounded-md border-none shadow-none transition-colors',
                        '!text-xs font-medium !text-foreground/80 hover:!bg-muted/50 hover:!text-foreground',
                        'justify-between !gap-1.5',
                        className
                    )}
                >
                    <ProviderLogo providerType={selectedModel?.providerType} icon={selectedModel?.providerIcon} />
                    <span className={cn('truncate max-w-[200px]', showLabel ? 'inline' : 'hidden @xl/toolbar:inline')}>
                        {selectedModel?.label || placeholder}
                    </span>
                    <ChevronDownIcon className={cn('h-3 w-3 shrink-0 opacity-40', showLabel ? 'inline' : 'hidden @xl/toolbar:inline')} />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[300px] p-0" align="start" collisionPadding={16} avoidCollisions onKeyDown={handleKeyDown}>
                <div className="flex items-center border-b px-3">
                    <SearchIcon className="mr-2 h-4 w-4 shrink-0 opacity-50" />
                    <input
                        ref={inputRef}
                        type="text"
                        placeholder={searchPlaceholder}
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        className="flex h-10 w-full rounded-md bg-transparent py-3 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    />
                </div>
                {flatItems.length === 0 ? (
                    <div className="py-6 text-center text-sm text-muted-foreground">{emptyText}</div>
                ) : (
                    <TooltipProvider delayDuration={200}>
                        <VList ref={vlistRef} style={{ height: Math.min(flatItems.length * 45, 300) }} className="p-1">
                            {flatItems.map((item, index) => renderItem(item, index))}
                        </VList>
                    </TooltipProvider>
                )}
            </PopoverContent>
        </Popover>
    );
});

/**
 * Sanitize model data for Sentry reporting.
 * Removes any potentially sensitive information and extracts only structural data.
 */
function sanitizeModelsForSentry(models: ModelOption[]): Array<{
    valueType: string;
    labelType: string;
    modelIdType: string;
    providerNameType: string;
    providerTypeType: string;
    hasCapabilities: boolean;
    // Include raw values for debugging object-as-string issues
    rawValueSample?: unknown;
    rawLabelSample?: unknown;
    rawModelIdSample?: unknown;
    rawProviderNameSample?: unknown;
}> {
    return models.slice(0, 5).map(model => ({
        valueType: typeof model.value,
        labelType: typeof model.label,
        modelIdType: typeof model.modelId,
        providerNameType: typeof model.providerName,
        providerTypeType: typeof model.providerType,
        hasCapabilities: !!model.capabilities,
        // Include raw values to debug object-as-string issues (first 3 models only)
        rawValueSample: model.value && typeof model.value === 'object' ? JSON.stringify(model.value).slice(0, 100) : undefined,
        rawLabelSample: model.label && typeof model.label === 'object' ? JSON.stringify(model.label).slice(0, 100) : undefined,
        rawModelIdSample: model.modelId && typeof model.modelId === 'object' ? JSON.stringify(model.modelId).slice(0, 100) : undefined,
        rawProviderNameSample: model.providerName && typeof model.providerName === 'object' ? JSON.stringify(model.providerName).slice(0, 100) : undefined,
    }));
}

/**
 * Error boundary specifically for the ModelCombobox.
 * Catches render errors and reports model data structure to Sentry for debugging.
 */
class ModelComboboxErrorBoundary extends Component<{ children: ReactNode; models: ModelOption[]; value?: string }, { hasError: boolean; error: Error | null }> {
    constructor(props: { children: ReactNode; models: ModelOption[]; value?: string }) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error: Error): { hasError: boolean; error: Error } {
        return { hasError: true, error };
    }

    componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
        console.error('ModelComboboxErrorBoundary caught an error:', error, errorInfo);

        // Report to Sentry with sanitized model data
        Sentry.withScope(scope => {
            scope.setTag('component', 'ModelCombobox');
            scope.setExtra('modelsCount', this.props.models.length);
            scope.setExtra('currentValue', this.props.value);
            scope.setExtra('modelDataStructure', sanitizeModelsForSentry(this.props.models));
            scope.setExtra('componentStack', errorInfo.componentStack);
            Sentry.captureException(error);
        });
    }

    handleRetry = (): void => {
        this.setState({ hasError: false, error: null });
    };

    render(): ReactNode {
        if (this.state.hasError) {
            return (
                <Button
                    variant="ghost"
                    disabled
                    className={cn('border-none !bg-transparent font-medium !text-muted-foreground shadow-none', '!px-2.5 !text-xs !h-9 justify-between gap-2')}
                    onClick={this.handleRetry}
                >
                    <AlertCircle className="h-3 w-3 text-destructive" />
                    <span className="text-destructive text-xs">Model selector error</span>
                </Button>
            );
        }

        return this.props.children;
    }
}

/**
 * Safe wrapper around PromptInputModelCombobox with error boundary.
 * Use this instead of PromptInputModelCombobox directly to prevent app crashes.
 */
export const SafePromptInputModelCombobox = memo(function SafePromptInputModelCombobox(props: PromptInputModelComboboxProps) {
    return (
        <ModelComboboxErrorBoundary models={props.models} value={props.value}>
            <PromptInputModelCombobox {...props} />
        </ModelComboboxErrorBoundary>
    );
});

export type PromptInputFileUploadProps = {
    onFileSelect?: (file: File, dataUrl?: string, mediaType?: string, filePath?: string) => void;
    className?: string;
    disabled?: boolean;
    accept?: string;
    maxSizeInMB?: number;
    multiple?: boolean;
};

// Attachment preview inside input
export type AttachmentPreviewItem = {
    file: File;
    dataUrl?: string;
    mediaType?: string;
    filePath?: string;
};

export type PromptInputAttachmentsProps = {
    attachments: AttachmentPreviewItem[];
    onRemove: (index: number) => void;
    className?: string;
};

function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Individual attachment item to manage blob URL lifecycle
const AttachmentItem = ({ attachment, index, onRemove }: { attachment: AttachmentPreviewItem; index: number; onRemove: (index: number) => void }) => {
    const isImage = attachment.mediaType?.startsWith('image/');
    // Check if file has real content (size > 0) - placeholder files from edit mode have size 0
    const hasRealFile = attachment.file.size > 0;

    // Start with dataUrl if available (instant display), then switch to blob URL after preload
    const [blobUrl, setBlobUrl] = useState<string | null>(null);
    const [blobReady, setBlobReady] = useState(false);

    // Create blob URL in background and preload it before switching
    useEffect(() => {
        if (!isImage || !hasRealFile) return;

        let url: string | null = null;
        let cancelled = false;

        try {
            url = URL.createObjectURL(attachment.file);
        } catch {
            return;
        }

        // Preload the image to ensure it can be displayed
        const img = new Image();
        img.onload = () => {
            if (!cancelled) {
                setBlobUrl(url);
                setBlobReady(true);
            }
        };
        img.onerror = () => {
            // Blob URL failed, clean up and stick with dataUrl
            if (url) {
                URL.revokeObjectURL(url);
            }
        };
        img.src = url;

        return () => {
            cancelled = true;
            if (url && !blobReady) {
                URL.revokeObjectURL(url);
            }
        };
    }, [attachment.file, isImage, hasRealFile, blobReady]);

    // Clean up blob URL on unmount
    useEffect(() => {
        return () => {
            if (blobUrl) {
                URL.revokeObjectURL(blobUrl);
            }
        };
    }, [blobUrl]);

    // Use dataUrl initially (instant), switch to blob URL once ready (better performance for re-renders)
    const thumbnailUrl = isImage ? (blobReady && blobUrl ? blobUrl : attachment.dataUrl) : null;

    // If this attachment was added via an Appshot, the hidden contexts map
    // knows which source app it came from. We badge the chip with that
    // app's icon so the user can see at a glance which window each shot
    // belongs to — same idea as Codex's persistent badge.
    const appshotContexts = useAtomValue(appshotHiddenContextsAtom);
    const appshotInfo = attachment.filePath ? appshotContexts[attachment.filePath] : undefined;
    const appIconUrl = appshotInfo?.iconDataUrl ?? null;
    const appLabel = appshotInfo?.appName ?? null;

    return (
        <div className="group/attachment relative flex items-center gap-2 rounded-xl bg-muted/60 border border-border/50 pl-2 pr-8 py-1.5 max-w-[200px]">
            <div className="relative flex-shrink-0">
                {thumbnailUrl ? (
                    <img src={thumbnailUrl} alt={attachment.file.name} className="size-10 rounded-lg object-cover" />
                ) : (
                    <div className="size-10 rounded-lg bg-pink-500 flex items-center justify-center">
                        <svg className="size-5 text-white" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 2l5 5h-5V4zM6 20V4h5v7h7v9H6z" />
                        </svg>
                    </div>
                )}
                {appIconUrl && (
                    <img
                        src={appIconUrl}
                        alt={appLabel ?? 'appshot source app icon'}
                        title={appLabel ?? undefined}
                        className="absolute -bottom-1 -right-1 size-5 rounded-full ring-2 ring-background object-cover bg-background shadow-sm"
                    />
                )}
            </div>
            <div className="flex flex-col min-w-0 flex-1">
                <span className="text-sm font-medium truncate">{attachment.file.name}</span>
                {hasRealFile && <span className="text-xs text-muted-foreground">{formatFileSize(attachment.file.size)}</span>}
            </div>
            <button
                type="button"
                onClick={() => onRemove(index)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-full hover:bg-muted-foreground/20 text-muted-foreground hover:text-foreground transition-colors"
            >
                <XIcon className="size-4" />
            </button>
        </div>
    );
};

export const PromptInputAttachments = ({ attachments, onRemove, className }: PromptInputAttachmentsProps) => {
    if (attachments.length === 0) return null;

    return (
        <div className={cn('flex flex-wrap gap-2 px-3 pt-3', className)}>
            {attachments.map((attachment, index) => (
                <AttachmentItem key={index} attachment={attachment} index={index} onRemove={onRemove} />
            ))}
        </div>
    );
};

// Inline skill badges for slash-command selected skills
export type PromptInputSkillsProps = {
    skills: Array<{ id: string; name: string }>;
    onRemove: (id: string) => void;
    className?: string;
};

export const PromptInputSkills = ({ skills, onRemove, className }: PromptInputSkillsProps) => {
    if (skills.length === 0) return null;

    return (
        <div className={cn('flex flex-wrap gap-1.5 px-3 pt-3', className)}>
            {skills.map(skill => (
                <span
                    key={skill.id}
                    className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                >
                    <Wand2 className="size-3" />
                    {skill.name}
                    <button
                        type="button"
                        onClick={e => {
                            e.preventDefault();
                            e.stopPropagation();
                            onRemove(skill.id);
                        }}
                        className="ml-0.5 rounded-full p-0.5 hover:bg-primary/20 transition-colors"
                    >
                        <XIcon className="size-3" />
                    </button>
                </span>
            ))}
        </div>
    );
};

// Legacy alias for backward compatibility
export type PromptInputImageUploadProps = {
    onImageSelect?: (file: File, dataUrl: string) => void;
    className?: string;
    disabled?: boolean;
};

// General file upload component
export const PromptInputFileUpload = ({ onFileSelect, className, disabled, accept = '*/*', maxSizeInMB = 10, multiple = true }: PromptInputFileUploadProps) => {
    const fileInputRef = useRef<HTMLInputElement>(null);

    const readFileAsDataUrl = (file: File): Promise<string> => {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = e => resolve(e.target?.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    };

    const readFileAsText = (file: File): Promise<string> => {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = e => resolve((e.target?.result as string) ?? '');
            reader.onerror = reject;
            reader.readAsText(file);
        });
    };

    const getFileMediaType = (file: File): string => {
        // Return the actual MIME type for AI SDK compatibility
        if (file.type) {
            return file.type;
        }

        // Fallback based on file extension
        const ext = file.name.toLowerCase().split('.').pop();
        switch (ext) {
            case 'txt':
                return 'text/plain';
            case 'md':
                return 'text/markdown';
            case 'json':
                return 'application/json';
            case 'csv':
                return 'text/csv';
            case 'pdf':
                return 'application/pdf';
            case 'doc':
                return 'application/msword';
            case 'docx':
                return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
            default:
                return 'application/octet-stream';
        }
    };

    const processFile = async (file: File) => {
        // Check file size
        const maxSizeInBytes = maxSizeInMB * 1024 * 1024;
        if (file.size > maxSizeInBytes) {
            alert(`File "${file.name}" exceeds ${maxSizeInMB}MB limit`);
            return;
        }

        try {
            let dataUrl: string | undefined;
            const mediaType = getFileMediaType(file);
            // In Electron, File objects have a path property with the absolute file path
            const filePath = (file as File & { path?: string }).path;

            if (file.type.startsWith('image/')) {
                // Compress + upload; the returned URL points at gallery_cache, so
                // FileUIPart.url is a small HTTP string instead of a multi-MB blob.
                const uploadedUrl = await compressAndUploadImage(file);
                onFileSelect?.(file, uploadedUrl, 'image/jpeg');
            } else if (filePath) {
                // For non-image files with a file path (Electron), only send the filepath
                onFileSelect?.(file, undefined, mediaType, filePath);
            } else {
                // Fallback for web context without file path: read the content
                if (file.type.startsWith('text/') || file.type === 'application/json' || file.name.match(/\.(md|txt|csv|json)$/i)) {
                    // For text files, read as text and create percent-encoded data URL (not base64)
                    const text = await readFileAsText(file);
                    const mt = mediaType.startsWith('text/') || mediaType === 'application/json' ? mediaType : 'text/plain';
                    dataUrl = `data:${mt};charset=utf-8,${encodeURIComponent(text)}`;
                } else {
                    // For other files (PDF, etc.), create data URL
                    dataUrl = await readFileAsDataUrl(file);
                }
                onFileSelect?.(file, dataUrl, mediaType);
            }
        } catch (error) {
            console.error('Error processing file:', error);
            // Fallback without data URL
            onFileSelect?.(file, undefined, getFileMediaType(file));
        }
    };

    const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) return;

        // Process all selected files
        for (const file of Array.from(files)) {
            await processFile(file);
        }

        // Reset the input so the same file can be selected again
        event.target.value = '';
    };

    const handleClick = () => {
        fileInputRef.current?.click();
    };

    const isImageOnly = accept === 'image/*';
    const tooltipLabel = isImageOnly ? 'Upload Image' : 'Upload File';

    return (
        <>
            <input ref={fileInputRef} type="file" accept={accept} multiple={multiple} onChange={handleFileChange} className="hidden" />
            <Action
                onClick={handleClick}
                disabled={disabled}
                className={cn('composer-action text-muted-foreground hover:text-foreground', className)}
                tooltip={tooltipLabel}
                label={tooltipLabel}
            >
                {isImageOnly ? <ImageIcon className="size-4" /> : <PaperclipIcon className="size-4" />}
            </Action>
        </>
    );
};

// Legacy component for backward compatibility
export const PromptInputImageUpload = ({ onImageSelect, className, disabled }: PromptInputImageUploadProps) => {
    return (
        <PromptInputFileUpload
            onFileSelect={(file, dataUrl) => {
                if (file.type.startsWith('image/') && dataUrl) {
                    onImageSelect?.(file, dataUrl);
                }
            }}
            className={className}
            disabled={disabled}
            accept="image/*"
            maxSizeInMB={10}
        />
    );
};
