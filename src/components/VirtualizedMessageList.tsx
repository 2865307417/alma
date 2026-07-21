import {
    memo,
    forwardRef,
    useRef,
    useImperativeHandle,
    useCallback,
    useEffect,
    useMemo,
    useState,
    ReactNode,
    type PointerEvent as ReactPointerEvent,
    type WheelEvent as ReactWheelEvent,
} from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { cn } from '@/lib/utils';
import { FileUIPart } from 'ai';
import { ChatMessageCard } from './ChatMessageCard';
import type { ChatMessage, RetrievedMemory, SkillExtractionStage, ExtractedSkillInfo } from '@/types/chat';
import type { SubagentMessage } from '@/types/streaming';
import type { ExtendedToolSelectionMode } from '@/constants/tools';
import type { ReasoningEffort } from '@/components/ReasoningEffortAction';
import { updateScrollMetrics } from '@/lib/scrollDebugLog';
import { useStreamPhase } from '@/lib/streamDebugStore';

export interface VirtualizedMessageListProps {
    messages: ChatMessage[];
    threadId: string;
    threadModel?: string;
    enableArtifacts?: boolean;
    isLoading: boolean;
    selectedModel?: string;
    selectedTools?: ExtendedToolSelectionMode;
    selectedMCPServers?: string[];
    reasoningEffort?: ReasoningEffort;
    toolAnalysisSelectedTools: string[];
    skillAnalysisSelectedSkills: string[];
    retrievedMemories: RetrievedMemory[];
    skillExtractionByMessageId?: Map<string, { stage: SkillExtractionStage; message: string; extractedSkill?: ExtractedSkillInfo }>;
    onViewExtractedSkill?: (skillId: string) => void;
    subagentMessages?: Map<string, SubagentMessage>;
    deletingMessageIds?: Set<string>;
    onEditRequest?: (payload: { text: string; messageId: string; fileParts: FileUIPart[] }) => void;
    onBranchRequest?: (messageId: string) => Promise<void> | void;
    onRetryStart?: (messageId: string) => void;
    onRollbackRequest?: (messageId: string, mode: 'files-only' | 'files-and-messages') => Promise<void> | void;
    onScroll?: (isNearBottom: boolean, scrollTop: number) => void;
    onVisibleMessageChange?: (messageId: string) => void;
    /** Footer content to render after the message list (e.g., standalone permission requests) */
    footerContent?: ReactNode;
    className?: string;
    /** Unique key to trigger initial scroll (e.g., threadId) */
    scrollKey?: string;
    /** Callback when initial scroll is complete */
    onInitialScrollComplete?: () => void;
}

export interface VirtualizedMessageListHandle {
    scrollToBottom: (immediate?: boolean) => void;
    scrollToMessage: (messageId: string) => void;
    scrollToOffset: (offset: number) => void;
    /** Get whether the list is currently scrolled near the bottom */
    isAtBottom: () => boolean;
}

// Distance from the bottom (px) still considered "at bottom" — drives both
// follow-to-bottom re-engagement and the scroll-to-bottom button in Chat.
const AT_BOTTOM_THRESHOLD_PX = 120;
// Throttle interval for notifying the timeline which message is centered.
const VISIBLE_MESSAGE_NOTIFY_INTERVAL_MS = 96;
// Overscan (px above/below the viewport) — keeps a modest buffer so scrolling
// doesn't reveal blank space, without mounting a tall stack of heavy cards.
const OVERSCAN_PX = 600;

/**
 * Virtualized chat message list built on react-virtuoso.
 *
 * Virtuoso natively owns virtualization + stick-to-bottom (`followOutput`) + a
 * debounced "am I at the bottom?" signal (`atBottomStateChange`) + resize-driven
 * re-measurement. That replaces the previous hand-rolled state machine (RAF
 * spring follow-loop, three time-window guards, a separate AutoScroll child, and
 * wheel/touch/keyboard intent handlers) — which derived that boolean from a
 * fluctuating scrollSize and produced the scroll jitter + scroll-to-bottom button
 * flicker. The public props/handle are unchanged so Chat.tsx is untouched.
 */
export const VirtualizedMessageList = memo(
    forwardRef<VirtualizedMessageListHandle, VirtualizedMessageListProps>(
        (
            {
                messages,
                threadId,
                threadModel,
                enableArtifacts,
                isLoading,
                selectedModel,
                selectedTools,
                selectedMCPServers,
                reasoningEffort,
                toolAnalysisSelectedTools,
                skillAnalysisSelectedSkills,
                retrievedMemories,
                skillExtractionByMessageId,
                onViewExtractedSkill,
                subagentMessages,
                deletingMessageIds,
                onEditRequest,
                onBranchRequest,
                onRetryStart,
                onRollbackRequest,
                onScroll,
                onVisibleMessageChange,
                footerContent,
                className,
                scrollKey,
                onInitialScrollComplete,
            },
            ref
        ) => {
            const virtuosoRef = useRef<VirtuosoHandle>(null);
            const scrollerElRef = useRef<HTMLElement | Window | null>(null);
            const isAtBottomRef = useRef(true);
            // Custom overlay scrollbar (the app hides the native one). Driven straight
            // to the DOM off the scroller's native scroll metrics — no React state, so
            // scrolling never re-renders the list.
            const scrollbarTrackRef = useRef<HTMLDivElement | null>(null);
            const scrollbarThumbRef = useRef<HTMLDivElement | null>(null);
            const scrollbarTrackHeightRef = useRef(0);
            const scrollbarHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
            const scrollbarDragRef = useRef<{ grabOffsetY: number; scrollPerPx: number; trackTop: number } | null>(null);
            // Low-pass state for the thumb — absorbs the virtualized scroller's
            // scrollHeight/scrollTop jitter (heights re-measured as cards mount).
            const scrollbarSmoothTopRef = useRef(0);
            const scrollbarSmoothHeightRef = useRef(0);
            const scrollbarSmoothInitRef = useRef(false);
            const scrollbarSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
            const streamPhase = useStreamPhase();
            const isFollowingGeneratedContent = isLoading || streamPhase === 'flushing';

            // message id -> index, for scrollToMessage and visible-message notify.
            const messageIndexMap = useMemo(() => {
                const map = new Map<string, number>();
                messages.forEach((m, i) => map.set(m.id, i));
                return map;
            }, [messages]);

            // Map a user message to the assistant reply that follows it (used by
            // ChatMessageCard to render inline branch/next affordances).
            const nextAssistantByUserId = useMemo(() => {
                const map = new Map<string, ChatMessage>();
                let pendingUserId: string | null = null;
                for (const message of messages) {
                    if (message.message.role === 'user') {
                        pendingUserId = message.id;
                    } else if (message.message.role === 'assistant' && pendingUserId) {
                        map.set(pendingUserId, message);
                        pendingUserId = null;
                    }
                }
                return map;
            }, [messages]);

            // Content-length signal for the last message — used to keep the view
            // pinned to the bottom while the final assistant message streams (its
            // height grows without the item count changing, so followOutput alone
            // won't fire).
            const lastMessageContentLength = (() => {
                const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
                if (!lastMsg?.message?.parts) return 0;
                let len = 0;
                for (const part of lastMsg.message.parts) {
                    if (part.type === 'text' && 'text' in part) {
                        len += (part as { text: string }).text.length;
                    }
                }
                return len;
            })();

            // --- visible-message notify (timeline highlight), throttled ---------
            const lastVisibleIdRef = useRef<string | null>(null);
            const visibleNotifyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
            const pendingVisibleIdRef = useRef<string | null>(null);
            const lastNotifyAtRef = useRef(0);
            const flushVisible = useCallback(() => {
                visibleNotifyTimerRef.current = null;
                const id = pendingVisibleIdRef.current;
                pendingVisibleIdRef.current = null;
                if (!id || id === lastVisibleIdRef.current) return;
                lastVisibleIdRef.current = id;
                lastNotifyAtRef.current = performance.now();
                onVisibleMessageChange?.(id);
            }, [onVisibleMessageChange]);
            const scheduleVisible = useCallback(
                (id: string) => {
                    if (!onVisibleMessageChange || id === lastVisibleIdRef.current) return;
                    pendingVisibleIdRef.current = id;
                    if (visibleNotifyTimerRef.current) return;
                    const elapsed = performance.now() - lastNotifyAtRef.current;
                    visibleNotifyTimerRef.current = setTimeout(flushVisible, Math.max(0, VISIBLE_MESSAGE_NOTIFY_INTERVAL_MS - elapsed));
                },
                [flushVisible, onVisibleMessageChange]
            );
            useEffect(() => {
                // reset on thread switch
                lastVisibleIdRef.current = null;
                pendingVisibleIdRef.current = null;
                lastNotifyAtRef.current = 0;
                if (visibleNotifyTimerRef.current) {
                    clearTimeout(visibleNotifyTimerRef.current);
                    visibleNotifyTimerRef.current = null;
                }
            }, [scrollKey]);
            useEffect(
                () => () => {
                    if (visibleNotifyTimerRef.current) clearTimeout(visibleNotifyTimerRef.current);
                },
                []
            );

            const readScrollTop = useCallback(() => {
                const el = scrollerElRef.current;
                if (!el || el instanceof Window) return 0;
                return el.scrollTop;
            }, []);

            // --- overlay scrollbar (synced to the native scroller, DOM-only) --------
            // `snap` jumps straight to the target (drag + scroll-idle settle);
            // otherwise the thumb is low-passed toward the target so the scroller's
            // scrollHeight/scrollTop jitter (from re-measuring off-screen cards on
            // first scroll-through) doesn't make it lurch or tick backwards.
            const updateScrollbarGeometry = useCallback((snap = false) => {
                const scroller = scrollerElRef.current;
                const track = scrollbarTrackRef.current;
                const thumb = scrollbarThumbRef.current;
                if (!scroller || scroller instanceof Window || !track || !thumb) return;
                const scrollSize = scroller.scrollHeight;
                const viewportSize = scroller.clientHeight;
                const scrollable = scrollSize > viewportSize + 1;
                track.dataset.scrollable = scrollable ? 'true' : 'false';
                if (!scrollable) return;
                // Reading clientHeight forces layout; cache it, invalidated on resize.
                let trackHeight = scrollbarTrackHeightRef.current;
                if (!trackHeight) {
                    trackHeight = track.clientHeight;
                    scrollbarTrackHeightRef.current = trackHeight;
                }
                const MIN_THUMB_PX = 48;
                const targetHeight = Math.min(trackHeight, Math.max(MIN_THUMB_PX, (viewportSize / scrollSize) * trackHeight));
                const maxTop = trackHeight - targetHeight;
                const progress = Math.min(1, Math.max(0, scroller.scrollTop / (scrollSize - viewportSize)));
                const targetTop = progress * maxTop;
                const immediate = snap || !!scrollbarDragRef.current || !scrollbarSmoothInitRef.current;
                if (immediate) {
                    scrollbarSmoothTopRef.current = targetTop;
                    scrollbarSmoothHeightRef.current = targetHeight;
                    scrollbarSmoothInitRef.current = true;
                } else {
                    const A = 0.28;
                    scrollbarSmoothTopRef.current += (targetTop - scrollbarSmoothTopRef.current) * A;
                    scrollbarSmoothHeightRef.current += (targetHeight - scrollbarSmoothHeightRef.current) * A;
                }
                thumb.style.height = `${scrollbarSmoothHeightRef.current}px`;
                thumb.style.transform = `translateY(${scrollbarSmoothTopRef.current}px)`;
            }, []);

            const showScrollbar = useCallback(() => {
                const track = scrollbarTrackRef.current;
                if (!track) return;
                track.dataset.visible = 'true';
                if (scrollbarHideTimerRef.current) clearTimeout(scrollbarHideTimerRef.current);
                scrollbarHideTimerRef.current = setTimeout(() => {
                    if (scrollbarTrackRef.current) scrollbarTrackRef.current.dataset.visible = 'false';
                }, 1000);
            }, []);

            const setScrollerScrollTop = useCallback((top: number) => {
                const scroller = scrollerElRef.current;
                if (scroller && !(scroller instanceof Window)) scroller.scrollTop = top;
            }, []);

            const handleScrollbarPointerDown = useCallback(
                (e: ReactPointerEvent<HTMLDivElement>) => {
                    const scroller = scrollerElRef.current;
                    const track = scrollbarTrackRef.current;
                    const thumb = scrollbarThumbRef.current;
                    if (!scroller || scroller instanceof Window || !track || !thumb) return;
                    // Grabbing the scrollbar is explicit navigation intent —
                    // disengage pinning (re-engages at bottom, see onNativeScroll).
                    pinDisengagedRef.current = true;
                    const scrollSize = scroller.scrollHeight;
                    const viewportSize = scroller.clientHeight;
                    if (scrollSize <= viewportSize + 1) return;
                    const trackRect = track.getBoundingClientRect();
                    const thumbRect = thumb.getBoundingClientRect();
                    const maxTop = trackRect.height - thumbRect.height;
                    if (maxTop <= 0) return;
                    const scrollPerPx = (scrollSize - viewportSize) / maxTop;
                    let grabOffsetY: number;
                    if (e.clientY >= thumbRect.top && e.clientY <= thumbRect.bottom) {
                        grabOffsetY = e.clientY - thumbRect.top;
                    } else {
                        // Track press: center the thumb on the pointer, then drag.
                        grabOffsetY = thumbRect.height / 2;
                        setScrollerScrollTop(Math.min(maxTop, Math.max(0, e.clientY - trackRect.top - grabOffsetY)) * scrollPerPx);
                    }
                    scrollbarDragRef.current = { grabOffsetY, scrollPerPx, trackTop: trackRect.top };
                    track.dataset.dragging = 'true';
                    track.setPointerCapture(e.pointerId);
                    e.preventDefault();
                },
                [setScrollerScrollTop]
            );
            const handleScrollbarPointerMove = useCallback(
                (e: ReactPointerEvent<HTMLDivElement>) => {
                    const drag = scrollbarDragRef.current;
                    if (!drag) return;
                    setScrollerScrollTop(Math.max(0, (e.clientY - drag.trackTop - drag.grabOffsetY) * drag.scrollPerPx));
                },
                [setScrollerScrollTop]
            );
            const handleScrollbarPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
                if (!scrollbarDragRef.current) return;
                scrollbarDragRef.current = null;
                const track = scrollbarTrackRef.current;
                if (track) {
                    delete track.dataset.dragging;
                    if (track.hasPointerCapture(e.pointerId)) track.releasePointerCapture(e.pointerId);
                }
                // Releasing the thumb at the bottom is a deliberate return — re-engage.
                const scroller = scrollerElRef.current;
                if (scroller && !(scroller instanceof Window) && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4) {
                    pinDisengagedRef.current = false;
                }
            }, []);
            // The track overlays the scroller, so wheel over it would dead-zone —
            // forward the delta to the scroller.
            const handleScrollbarWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
                const scroller = scrollerElRef.current;
                if (scroller && !(scroller instanceof Window)) scroller.scrollTop += e.deltaY;
            }, []);

            // Virtuoso's debounced at-bottom signal is the single source of truth.
            // Virtuoso can fire this synchronously during its own render/commit, so
            // defer the parent-notifying work (Chat setState + store notify) to a
            // microtask to avoid "setState while rendering a different component".
            const handleAtBottomStateChange = useCallback(
                (atBottom: boolean) => {
                    isAtBottomRef.current = atBottom;
                    queueMicrotask(() => {
                        const scrollTop = readScrollTop();
                        updateScrollMetrics({
                            scrollOffset: scrollTop,
                            scrollSize: 0,
                            viewportSize: 0,
                            isAtBottom: atBottom,
                            isScrolling: false,
                            isGenerating: isLoading,
                        });
                        onScroll?.(atBottom, scrollTop);
                    });
                },
                [onScroll, readScrollTop, isLoading]
            );

            // Native scroll listener on Virtuoso's scroller — feeds Chat's shadow
            // (scrollTop) which atBottomStateChange (edge-triggered) doesn't cover.
            // Keep the bottom pinned when scrollable content grows while the user
            // is following the stream. Virtuoso's followOutput only reacts to DATA
            // changes; the footer (typing/status indicators, approval cards)
            // mounting or growing — and Virtuoso's own ASYNC spacer-height updates
            // that fold the footer into scrollHeight a frame or two later — never
            // trigger it, so right after a submit the indicator row painted below
            // the fold and then visibly "jumped" into view once something else
            // re-pinned. Observing the scroller's CONTENT element catches every
            // total-height change at ResizeObserver timing (after layout, BEFORE
            // paint), so the pin lands in the same frame and the indicator appears
            // already at the bottom — no clipped first frame, no jump.
            const contentHeightRef = useRef(0);
            const contentObserverRef = useRef<ResizeObserver | null>(null);
            // USER INTENT gate for every pin mechanism below. Position alone
            // cannot distinguish "content grew under me" from "I am scrolling
            // up through the near-bottom zone": wheel ticks are 20–60px while
            // the at-bottom threshold is 120px, so a position-only pin snaps
            // the user back before they can ever escape the zone (reported as
            // "scrolling up during thinking keeps getting dragged back down").
            // Any upward gesture disengages pinning entirely; reaching the
            // bottom again (scroll-to-bottom button or manual) re-engages it.
            const pinDisengagedRef = useRef(false);
            // Timestamp of the user's last downward gesture (wheel down / scrollbar
            // drag) — reaching the bottom only re-engages pinning within a short
            // window after one of these, so programmatic pull-backs never re-arm
            // the machinery against the user.
            const lastDownwardIntentAtRef = useRef(0);
            const pinScrollerToBottom = useCallback(() => {
                if (pinDisengagedRef.current) return;
                const scroller = scrollerElRef.current;
                if (!scroller || scroller instanceof Window) return;
                scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'auto' });
            }, []);
            const observeScrollerContent = useCallback(
                (scroller: HTMLElement | null) => {
                    contentObserverRef.current?.disconnect();
                    contentObserverRef.current = null;
                    contentHeightRef.current = 0;
                    if (!scroller) return;
                    // Virtuoso DOM: scroller > viewport (height:100%, NEVER resizes)
                    // > [item-list, footer-container]. The scrollable height is the
                    // sum of those two — observe both; the viewport/scroller
                    // themselves are useless as resize targets.
                    const attach = () => {
                        const itemList = scroller.querySelector('[data-testid="virtuoso-item-list"]');
                        if (!itemList) return false;
                        const targets: Element[] = [itemList];
                        for (const sibling of itemList.parentElement?.children ?? []) {
                            if (sibling !== itemList) targets.push(sibling);
                        }
                        const totalHeight = () => targets.reduce((sum, el) => sum + (el as HTMLElement).offsetHeight, 0);
                        contentHeightRef.current = totalHeight();
                        let prevClientHeight = scroller.clientHeight;
                        const observer = new ResizeObserver(() => {
                            const height = totalHeight();
                            const contentGrowth = height - contentHeightRef.current;
                            contentHeightRef.current = height;
                            // A shrinking viewport (composer grew taller, window got
                            // shorter) pushes the bottom of the content below the
                            // fold exactly like content growth does — fold it into
                            // the same decision.
                            const clientShrink = prevClientHeight - scroller.clientHeight;
                            prevClientHeight = scroller.clientHeight;
                            const effectiveGrowth = Math.max(0, contentGrowth) + Math.max(0, clientShrink);
                            if (effectiveGrowth <= 0) return;
                            // Distance-based decision, computed synchronously right
                            // here: was the view at/near the bottom BEFORE this
                            // growth? Deliberately NOT isAtBottomRef — Virtuoso's
                            // atBottom signal is async/debounced, reads false during
                            // the mount dance, and flips false whenever the footer
                            // stack alone exceeds the threshold — all of which
                            // wedged the pin exactly when it was needed most.
                            const gapBefore = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight - effectiveGrowth;
                            if (gapBefore <= AT_BOTTOM_THRESHOLD_PX) {
                                pinScrollerToBottom();
                            }
                        });
                        for (const el of targets) observer.observe(el);
                        observer.observe(scroller);
                        contentObserverRef.current = observer;
                        return true;
                    };
                    // The inner nodes usually exist by ref time; if not, retry on
                    // the next frame (still before anything user-visible streams).
                    if (!attach()) requestAnimationFrame(() => void attach());
                },
                [pinScrollerToBottom]
            );
            useEffect(() => () => contentObserverRef.current?.disconnect(), []);

            // Belt-and-suspenders for the loading/streaming phase: whatever the
            // cause (paths the observers can't see — style/transform reflows,
            // late Virtuoso spacer settles, ...), if the view has drifted a small
            // distance off the bottom while a turn is in flight, snap it back on
            // the next frame. Bounded by the at-bottom threshold so a user who
            // deliberately scrolled up is never fought, and a 4px deadband avoids
            // pin churn.
            useEffect(() => {
                if (!isFollowingGeneratedContent) return;
                let raf = 0;
                const tick = () => {
                    const scroller = scrollerElRef.current;
                    if (!pinDisengagedRef.current && scroller && !(scroller instanceof Window)) {
                        const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
                        if (gap > 4 && gap <= AT_BOTTOM_THRESHOLD_PX) {
                            scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'auto' });
                        }
                    }
                    raf = requestAnimationFrame(tick);
                };
                raf = requestAnimationFrame(tick);
                return () => cancelAnimationFrame(raf);
            }, [isFollowingGeneratedContent]);

            const handleScrollerRef = useCallback(
                (el: HTMLElement | Window | null) => {
                    // Guard: only react when the node actually changed. Virtuoso may
                    // invoke scrollerRef repeatedly with the same element; bumping
                    // state unconditionally here would form a render loop
                    // (setState → render → scrollerRef → setState …) that starves
                    // the list of ever rendering its rows.
                    if (scrollerElRef.current === el) return;
                    scrollerElRef.current = el;
                    observeScrollerContent(el instanceof Window ? null : el);
                    // Re-run the listener effect below for the NEW node. Without
                    // this, a transient empty-messages render (thread switch)
                    // made that effect fire while the ref was still null — it
                    // bailed, its deps never changed again, and the wheel/scroll
                    // listeners were never attached for the whole session: user
                    // scroll intent went undetected while the (ref-reading) pin
                    // machinery kept dragging the view to the bottom.
                    setScrollerEpoch(e => e + 1);
                },
                [observeScrollerContent]
            );
            const [scrollerEpoch, setScrollerEpoch] = useState(0);
            useEffect(() => {
                const el = scrollerElRef.current;
                if (!el || el instanceof Window) return;
                let raf = 0;
                const onNativeScroll = () => {
                    // Re-engage pinning only when the user DELIBERATELY returned to
                    // the bottom (a recent downward wheel landing there). A bare
                    // "gap ≤ 4" check also matched PROGRAMMATIC pull-backs, which
                    // reset the gate and made the pin machinery self-sustaining:
                    // wheel up → some writer pulls back → gate resets → repeat —
                    // the user could never escape.
                    if (
                        pinDisengagedRef.current &&
                        el.scrollHeight - el.scrollTop - el.clientHeight <= 4 &&
                        performance.now() - lastDownwardIntentAtRef.current < 300
                    ) {
                        pinDisengagedRef.current = false;
                    }
                    updateScrollbarGeometry();
                    showScrollbar();
                    // Snap the smoothed thumb to the exact position once scrolling
                    // settles, so the low-pass leaves no residual offset at rest.
                    if (scrollbarSettleTimerRef.current) clearTimeout(scrollbarSettleTimerRef.current);
                    scrollbarSettleTimerRef.current = setTimeout(() => updateScrollbarGeometry(true), 90);
                    if (!onScroll) return;
                    if (raf) return;
                    raf = requestAnimationFrame(() => {
                        raf = 0;
                        onScroll(isAtBottomRef.current, el.scrollTop);
                    });
                };
                el.addEventListener('scroll', onNativeScroll, { passive: true });
                // Any upward wheel gesture is explicit "let me read back" intent —
                // disengage every pin mechanism until the user returns to bottom.
                // Downward wheels stamp a timestamp so onNativeScroll can tell a
                // user-driven return-to-bottom from a programmatic one.
                const onWheelIntent = (e: WheelEvent) => {
                    if (e.deltaY < 0) pinDisengagedRef.current = true;
                    else if (e.deltaY > 0) lastDownwardIntentAtRef.current = performance.now();
                };
                el.addEventListener('wheel', onWheelIntent, { passive: true });
                // Content growth (streaming) / width resize changes the geometry
                // without a scroll — invalidate the cached track height and re-sync.
                let ro: ResizeObserver | null = null;
                if (typeof ResizeObserver !== 'undefined') {
                    ro = new ResizeObserver(() => {
                        scrollbarTrackHeightRef.current = 0;
                        updateScrollbarGeometry();
                    });
                    ro.observe(el);
                }
                updateScrollbarGeometry();
                return () => {
                    el.removeEventListener('wheel', onWheelIntent);
                    el.removeEventListener('scroll', onNativeScroll);
                    if (raf) cancelAnimationFrame(raf);
                    ro?.disconnect();
                };
                // eslint-disable-next-line react-hooks/exhaustive-deps
            }, [onScroll, scrollKey, updateScrollbarGeometry, showScrollbar, scrollerEpoch]);

            useEffect(
                () => () => {
                    if (scrollbarHideTimerRef.current) clearTimeout(scrollbarHideTimerRef.current);
                    if (scrollbarSettleTimerRef.current) clearTimeout(scrollbarSettleTimerRef.current);
                },
                []
            );

            // Notify the timeline which message sits ~25% down the viewport.
            const handleRangeChanged = useCallback(
                (range: { startIndex: number; endIndex: number }) => {
                    if (!onVisibleMessageChange) return;
                    const target = Math.min(range.endIndex, range.startIndex + Math.floor((range.endIndex - range.startIndex) * 0.25));
                    const msg = messages[target];
                    if (msg) scheduleVisible(msg.id);
                },
                [messages, onVisibleMessageChange, scheduleVisible]
            );

            // Keep the bottom pinned while the last message streams (height grows
            // without an item-count change, which followOutput reacts to).
            // pinDisengagedRef gate: isAtBottomRef alone is debounced AND true
            // anywhere within the 120px threshold, so during rapid reasoning
            // deltas this effect re-fired faster than a gentle wheel-up could
            // escape the zone — the user was dragged back on every delta.
            useEffect(() => {
                if (pinDisengagedRef.current || !isFollowingGeneratedContent || !isAtBottomRef.current || messages.length === 0) return;
                virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
            }, [isFollowingGeneratedContent, lastMessageContentLength, messages.length]);

            // Initial scroll settles synchronously via initialTopMostItemIndex, so
            // reveal the content on the next frame (no visible scroll jump).
            useEffect(() => {
                const raf = requestAnimationFrame(() => onInitialScrollComplete?.());
                return () => cancelAnimationFrame(raf);
                // eslint-disable-next-line react-hooks/exhaustive-deps
            }, [scrollKey]);

            useImperativeHandle(
                ref,
                () => ({
                    scrollToBottom: (immediate = false) => {
                        if (messages.length === 0) return;
                        // Explicit "take me to the bottom" (scroll-to-bottom button,
                        // submit) — re-engage the pin machinery.
                        pinDisengagedRef.current = false;
                        virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: immediate ? 'auto' : 'smooth' });
                        isAtBottomRef.current = true;
                    },
                    scrollToMessage: (messageId: string) => {
                        const index = messageIndexMap.get(messageId);
                        if (index === undefined) return;
                        virtuosoRef.current?.scrollToIndex({ index, align: 'start', behavior: 'smooth' });
                        isAtBottomRef.current = false;
                        onVisibleMessageChange?.(messageId);
                    },
                    scrollToOffset: (offset: number) => {
                        virtuosoRef.current?.scrollTo({ top: offset });
                    },
                    isAtBottom: () => isAtBottomRef.current,
                }),
                [messageIndexMap, messages.length, onVisibleMessageChange]
            );

            const itemContent = useCallback(
                (index: number, message: ChatMessage) => {
                    const isLastMessage = index === messages.length - 1;
                    const isLastAssistant = isLastMessage && message.message.role === 'assistant';
                    const showAutoTools = isLastAssistant && toolAnalysisSelectedTools.length > 0;
                    const showAutoSkills = isLastAssistant && skillAnalysisSelectedSkills.length > 0;
                    const showRetrievedMemories = isLastAssistant && retrievedMemories.length > 0;
                    const nextAssistantMessage = message.message.role === 'user' ? nextAssistantByUserId.get(message.id) : undefined;
                    // Only the last assistant card cares about isLoading (streaming
                    // cursor + smooth-stream); pass false to the rest so memo() bails.
                    const messageIsLoading = isLastAssistant ? isLoading : false;

                    // pr-[15px] keeps right-aligned user cards clear of the scrollbar,
                    // matching the previous inset; the inset lives on each row.
                    return (
                        <div data-message-id={message.id} className="pb-2 pr-[15px]">
                            <ChatMessageCard
                                threadId={threadId}
                                threadModel={threadModel}
                                enableArtifacts={enableArtifacts}
                                isLastMessage={isLastMessage}
                                nextAssistantMessage={nextAssistantMessage}
                                message={message}
                                isLoading={messageIsLoading}
                                selectedModel={selectedModel}
                                selectedTools={selectedTools}
                                selectedMCPServers={selectedMCPServers}
                                reasoningEffort={reasoningEffort}
                                autoSelectedTools={showAutoTools ? toolAnalysisSelectedTools : undefined}
                                autoSelectedSkills={showAutoSkills ? skillAnalysisSelectedSkills : undefined}
                                retrievedMemories={showRetrievedMemories ? retrievedMemories : undefined}
                                skillExtraction={
                                    skillExtractionByMessageId?.get(message.id) ??
                                    (message.metadata?.extractedSkill
                                        ? { stage: 'done' as const, message: '', extractedSkill: message.metadata.extractedSkill }
                                        : undefined)
                                }
                                onViewExtractedSkill={onViewExtractedSkill}
                                subagentMessages={subagentMessages}
                                isDeleting={Boolean(deletingMessageIds?.has(message.id))}
                                onEditRequest={onEditRequest}
                                onBranchRequest={onBranchRequest}
                                onRetryStart={onRetryStart}
                                onRollbackRequest={onRollbackRequest}
                            />
                        </div>
                    );
                },
                [
                    messages.length,
                    nextAssistantByUserId,
                    threadId,
                    threadModel,
                    enableArtifacts,
                    isLoading,
                    selectedModel,
                    selectedTools,
                    selectedMCPServers,
                    reasoningEffort,
                    toolAnalysisSelectedTools,
                    skillAnalysisSelectedSkills,
                    retrievedMemories,
                    skillExtractionByMessageId,
                    onViewExtractedSkill,
                    subagentMessages,
                    deletingMessageIds,
                    onEditRequest,
                    onBranchRequest,
                    onRetryStart,
                    onRollbackRequest,
                ]
            );

            // Stable per-item key. mergeMessageIntoThread preserves the optimistic
            // slotId on the real server row, so the hand-off keeps React identity
            // without making every user row at a given depth share a collision-prone
            // synthetic key. A duplicate depth must never poison Virtuoso's cache.
            const computeItemKey = useCallback((_index: number, message: ChatMessage) => {
                return message.metadata?.slotId || message.id;
            }, []);

            // Stick to bottom when new content arrives AND the user was already at
            // the bottom; if they've scrolled up, don't yank them back. Use instant
            // ('auto') scrolling while generating — a smooth animation can't keep up
            // with fast token streaming and falls behind, disengaging the follow.
            const followOutput = useCallback(
                (atBottom: boolean) =>
                    atBottom && !pinDisengagedRef.current ? (isFollowingGeneratedContent ? ('auto' as const) : ('smooth' as const)) : false,
                [isFollowingGeneratedContent]
            );

            const Footer = useCallback(() => (footerContent ? <div className="pb-2 pr-[15px]">{footerContent}</div> : null), [footerContent]);

            if (messages.length === 0) {
                return footerContent ? <div className={className}>{footerContent}</div> : null;
            }

            return (
                <div style={{ height: '100%', position: 'relative' }}>
                    <Virtuoso
                        // Remount per thread so initialTopMostItemIndex re-applies and
                        // the new thread opens scrolled to the bottom.
                        key={scrollKey}
                        ref={virtuosoRef}
                        className={cn('chat-scroll-area', className)}
                        style={{ height: '100%' }}
                        data={messages}
                        computeItemKey={computeItemKey}
                        itemContent={itemContent}
                        followOutput={followOutput}
                        atBottomThreshold={AT_BOTTOM_THRESHOLD_PX}
                        atBottomStateChange={handleAtBottomStateChange}
                        rangeChanged={handleRangeChanged}
                        scrollerRef={handleScrollerRef}
                        // Single-message mounts (the new-chat handshake) skip the
                        // initial-location scroll and render the row synchronously
                        // (SSR path). Virtuoso's normal mount otherwise runs a
                        // measure dance that unmounts and remounts the rows a few
                        // frames later — invisible behind the thread-switch fade,
                        // but the handshake keeps content visible to show the
                        // composer→thread slide, so the just-landed user message
                        // visibly blinked out and back (PM: new-chat message
                        // flicker). Scrolling to the end is a no-op for one message,
                        // so nothing is lost by skipping it.
                        initialTopMostItemIndex={messages.length === 1 ? undefined : { index: messages.length - 1, align: 'end' }}
                        initialItemCount={messages.length === 1 ? 1 : undefined}
                        increaseViewportBy={OVERSCAN_PX}
                        components={{ Footer }}
                    />
                    {/* Overlay scrollbar (native one is hidden via CSS). Synced to the
                        scroller in the scroll/resize effect above; DOM-only, no state. */}
                    <div
                        ref={scrollbarTrackRef}
                        className="chat-overlay-scrollbar"
                        data-visible="false"
                        onPointerDown={handleScrollbarPointerDown}
                        onPointerMove={handleScrollbarPointerMove}
                        onPointerUp={handleScrollbarPointerUp}
                        onPointerCancel={handleScrollbarPointerUp}
                        onWheel={handleScrollbarWheel}
                    >
                        <div ref={scrollbarThumbRef} className="chat-overlay-scrollbar-thumb" />
                    </div>
                </div>
            );
        }
    )
);

VirtualizedMessageList.displayName = 'VirtualizedMessageList';
