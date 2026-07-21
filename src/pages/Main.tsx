import { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSWRConfig } from 'swr';
import { useAtom, useSetAtom } from 'jotai';
import { motion, useMotionValue, animate } from 'framer-motion';
import { Wand2 } from 'lucide-react';
import type { TextUIPart, FileUIPart } from 'ai';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { ChatComposer } from '@/components/ChatComposer';
import type { PromptInputTextareaRef } from '@/components/ai-elements/prompt-input';
import { AUTO_SKILL_SELECTION, type SkillSelectionMode } from '@/components/SkillSelectorAction';
import type { ReasoningEffort } from '@/components/ReasoningEffortAction';
import { newChatThreadManager as chatThreadManager, ChatThread, ChatMessage, ChatThreadWithMessages } from '@/lib/newChatThreads';
import type { AttachmentDraft } from '@/lib/attachmentUtils';
import { useI18n, useProviders, useActivitySuggestions, useSettings, useModelsWithSync, useMCPServers, useMCPClientTools, useSkills } from '@/hooks';
import type { SlashPickerConfig } from '@/components/ChatComposer';
import { ALL_TOOL_KEYS, AUTO_TOOL_SELECTION, type ExtendedToolSelectionMode } from '@/constants/tools';
import { apiClient } from '@/services';
import { composerPrefillAtom } from '@/atoms/composerPrefill';
import { appshotHiddenContextsAtom, pendingAppshotAtom } from '@/atoms/appshot';
import almaLogo from '@/../public/AppIcons/alma.png';

interface PendingNewChatSubmit {
    threadId: string;
    content: string;
    attachments?: AttachmentDraft[];
    reasoningEffort?: ReasoningEffort;
    optimisticMessageId: string;
}

declare global {
    interface Window {
        __pendingNewChatSubmit?: PendingNewChatSubmit;
        __pendingThreadState?: {
            threadId: string;
            selectedMCPServers?: string[];
            selectedTools?: ExtendedToolSelectionMode;
        };
    }
}

export function Main() {
    const { t } = useI18n();
    const navigate = useNavigate();
    const { mutate } = useSWRConfig();
    const { settings, updateSettings } = useSettings();
    const { providers, isLoading: isLoadingProviders } = useProviders();
    const { suggestions, isLoading: isLoadingSuggestions } = useActivitySuggestions();
    const { models } = useModelsWithSync();
    const { mcpServers } = useMCPServers();
    const { mcpTools: allMcpTools } = useMCPClientTools();
    const hasNoProviders = !isLoadingProviders && providers.length === 0;
    // Phone empty-state points at Connection (providers live on the desktop).
    const isPhone = typeof document !== 'undefined' && document.body.dataset.platform === 'ios';

    const enabledMCPToolIds = useMemo(() => {
        const enabledNames = new Set(mcpServers.filter(s => s.enabled).map(s => s.name));
        return allMcpTools.filter(t => enabledNames.has(t.serverName)).map(t => t.id);
    }, [allMcpTools, mcpServers]);

    const getDefaultToolSelection = useCallback((): ExtendedToolSelectionMode => {
        const defaultSetting = settings?.chat?.defaultToolSelection ?? 'auto';
        switch (defaultSetting) {
            case 'all':
                return [...ALL_TOOL_KEYS, ...enabledMCPToolIds];
            case 'none':
                return [];
            case 'auto':
            default:
                return AUTO_TOOL_SELECTION;
        }
    }, [settings?.chat?.defaultToolSelection, enabledMCPToolIds]);

    const getDefaultSkillSelection = useCallback((): SkillSelectionMode => {
        const defaultSetting = settings?.chat?.defaultSkillSelection ?? 'auto';
        switch (defaultSetting) {
            case 'all':
                return [];
            case 'none':
                return [];
            case 'auto':
            default:
                return AUTO_SKILL_SELECTION;
        }
    }, [settings?.chat?.defaultSkillSelection]);

    const [input, setInput] = useState('');
    const [attachedFiles, setAttachedFiles] = useState<AttachmentDraft[]>([]);
    const [isSubmitting, setIsSubmitting] = useState(false);
    // setIsSubmitting is asynchronous, so it cannot by itself stop two submit
    // events from the same interaction. This ref closes that same-tick gap.
    const submitLockRef = useRef(false);
    const textAreaRef = useRef<PromptInputTextareaRef>(null);

    // Enabled-skill lookup for the submit-time skills snapshot and the
    // preview bubble's inline badges. The composer itself owns the in-input
    // badge rendering (derived from the input text).
    const { enabledSkills } = useSkills();
    const enabledSkillsByName = useMemo(() => {
        const map = new Map<string, { id: string; name: string }>();
        for (const skill of enabledSkills) {
            map.set(skill.name, { id: skill.id, name: skill.name });
        }
        return map;
    }, [enabledSkills]);

    const [selectedModel, setSelectedModel] = useState<string>('');
    const [selectedTools, setSelectedTools] = useState<ExtendedToolSelectionMode>(AUTO_TOOL_SELECTION);
    const [toolsCompactView, setToolsCompactView] = useState(false);
    const [selectedMCPServers, setSelectedMCPServers] = useState<string[]>([]);
    const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
    const [selectedSkillIds, setSelectedSkillIds] = useState<SkillSelectionMode>(AUTO_SKILL_SELECTION);
    const [workspaceId, setWorkspaceId] = useState<string | null>(null);
    // null = follow the workspace's autoWorktree setting; true/false = explicit choice for this chat
    const [useWorktree, setUseWorktree] = useState<boolean | null>(null);
    const [enableArtifacts, setEnableArtifacts] = useState(false);
    const [isIncognito, setIsIncognito] = useState(false);

    const handleWorkspaceChange = useCallback((id: string | null) => {
        setWorkspaceId(id);
        // The worktree choice is per-workspace; a new workspace starts from its own default
        setUseWorktree(null);
    }, []);

    useEffect(() => {
        if (selectedModel) return;
        const def = settings?.chat?.defaultModel;
        if (def) {
            setSelectedModel(def);
        } else if (models && models.length > 0) {
            setSelectedModel(`${models[0].providerId}:${models[0].id}`);
        }
    }, [settings?.chat?.defaultModel, models, selectedModel]);

    // Composer prefill from `alma://compose?...` deep links. Mirrors Chat.tsx
    // so the hero composer at '/' (the real new-chat landing) also picks up
    // drafts when a link targets thread=new or no thread.
    const [composerPrefill, setComposerPrefill] = useAtom(composerPrefillAtom);
    const consumedPrefillTokenRef = useRef<number | null>(null);
    useEffect(() => {
        if (!composerPrefill) return;
        if (consumedPrefillTokenRef.current === composerPrefill.token) return;
        consumedPrefillTokenRef.current = composerPrefill.token;
        setInput(composerPrefill.text);
        setComposerPrefill(null);
    }, [composerPrefill, setComposerPrefill]);

    useEffect(() => {
        setSelectedTools(getDefaultToolSelection());
    }, [getDefaultToolSelection]);

    useEffect(() => {
        setSelectedSkillIds(getDefaultSkillSelection());
    }, [getDefaultSkillSelection]);

    useEffect(() => {
        const def = settings?.general?.defaultWorkspaceId;
        if (def !== undefined) setWorkspaceId(def ?? null);
    }, [settings?.general?.defaultWorkspaceId]);

    const handleFileSelect = useCallback((file: File, dataUrl?: string, mediaType?: string, filePath?: string) => {
        setAttachedFiles(prev => [...prev, { file, dataUrl, mediaType, filePath }]);
    }, []);

    const handleImagePaste = useCallback((file: File, dataUrl: string) => {
        setAttachedFiles(prev => [...prev, { file, dataUrl, mediaType: file.type || 'image/png' }]);
    }, []);

    const setAppshotHiddenContexts = useSetAtom(appshotHiddenContextsAtom);

    const handleRemoveAttachment = useCallback(
        (index: number) => {
            setAttachedFiles(prev => {
                const removed = prev[index];
                const next = prev.filter((_, i) => i !== index);
                const path = removed?.filePath;
                if (path) {
                    setAppshotHiddenContexts(prevCtx => {
                        if (!(path in prevCtx)) return prevCtx;
                        const out = { ...prevCtx };
                        delete out[path];
                        return out;
                    });
                }
                return next;
            });
        },
        [setAppshotHiddenContexts]
    );

    // Pending Appshot — same flow as Chat.tsx. When the new-chat hero is
    // visible and the user fires the double-modifier hotkey, we attach the
    // screenshot and stash the AX text in appshotHiddenContextsAtom. The
    // input field stays clean; the XML is injected at submit time.
    const [pendingAppshot, setPendingAppshot] = useAtom(pendingAppshotAtom);
    const consumedAppshotTokenRef = useRef<number | null>(null);
    useEffect(() => {
        if (!pendingAppshot) return;
        if (consumedAppshotTokenRef.current === pendingAppshot.token) return;
        consumedAppshotTokenRef.current = pendingAppshot.token;
        const shot = pendingAppshot;
        (async () => {
            try {
                const r = await window.systemFile?.readAsDataUrl?.('file://' + shot.imagePath);
                if (!r?.success || !r.dataUrl) return;
                const safeApp = (shot.app.name || 'app').replace(/[^A-Za-z0-9_-]+/g, '_');
                const fname = `appshot-${safeApp}-${shot.requestId}.jpg`;
                let file = new File([], fname, { type: 'image/jpeg' });
                // Upload to gallery_cache so the attachment carries a small HTTP
                // URL — embedding the multi-MB base64 screenshot in the message
                // payload froze the whole app at submit time.
                let attachmentUrl = r.dataUrl;
                try {
                    const bytes = await (await fetch(r.dataUrl)).blob();
                    file = new File([bytes], fname, { type: 'image/jpeg' });
                    const { url } = await apiClient.uploadAttachmentImage(bytes);
                    attachmentUrl = url;
                } catch {
                    // Fall back to the data URL attachment
                }
                handleFileSelect(file, attachmentUrl, 'image/jpeg', shot.imagePath);
                // Focus the composer so the user can start typing the
                // prompt immediately as the shot lands — saves a click.
                textAreaRef.current?.focus();

                // Stash context always — chip wants the icon badge even
                // when axText is empty.
                setAppshotHiddenContexts(prev => ({
                    ...prev,
                    [shot.imagePath]: {
                        requestId: shot.requestId,
                        axText: shot.axText,
                        appName: shot.app.name,
                        bundleId: shot.app.bundleIdentifier,
                        windowTitle: shot.app.windowTitle,
                        iconDataUrl: shot.app.iconDataURL ?? null,
                    },
                }));
            } finally {
                setPendingAppshot(null);
            }
        })();
    }, [pendingAppshot, setPendingAppshot, handleFileSelect, setAppshotHiddenContexts]);

    // Spring-glide the composer from the centered hero down to the chat-page
    // composer slot. We animate translateY (slide down) AND width (narrow →
    // wide) simultaneously. The Main hero composer is constrained to
    // max-w-2xl (608px effective), the Chat composer fills the page minus
    // pl-3 + pr-2.5 (~938px). Since both centers align (Main hero is
    // mx-auto inside pageContainer; Chat container also spans pageContainer
    // with negligible pl-3/pr-2.5 asymmetry), animating width on a parent
    // with `items-center` makes the composer expand symmetrically from both
    // edges. We deliberately do not translate X — the parent's items-center
    // handles horizontal centering automatically as width grows past the
    // max-w-2xl bound (overflow:visible by default lets it extend).
    const pageContainerRef = useRef<HTMLDivElement>(null);
    const composerWrapperRef = useRef<HTMLDivElement>(null);
    const composerY = useMotionValue(0);
    const composerWidth = useMotionValue<number | string>('100%');
    const [willLeave, setWillLeave] = useState(false);
    // Captured at submit-time so the preview bubble shows the user's text and
    // animates from the composer's current (centered) Y up to the top of the
    // chat content area — where Chat.tsx will render the first user message.
    // - finalTop: viewport-relative top the preview lands at (top of messages
    //   area in the chat layout, with a small offset for AgentCrewPanel/breath).
    // - slideUpDistance: composer's current top minus finalTop, so the preview
    //   visibly rises from "where the user typed" to "where the chat shows it".
    const [submittedPreview, setSubmittedPreview] = useState<{
        text: string;
        finalTop: number;
        slideUpDistance: number;
        // Matches Chat.tsx's messagesContainer right padding (pr-16 = 64px)
        // so the preview-to-real handoff doesn't snap horizontally. The
        // floating artifact bar is always rendered, so Chat reserves pr-16
        // on first paint regardless of workspace state.
        rightOffset: number;
        maxWidth: number;
    } | null>(null);

    const animateComposerToBottom = useCallback(
        (previewText: string) =>
            new Promise<void>(resolve => {
                const composerNode = composerWrapperRef.current;
                const pageNode = pageContainerRef.current;
                if (!composerNode || !pageNode) {
                    resolve();
                    return;
                }
                requestAnimationFrame(() => {
                    const composerRect = composerNode.getBoundingClientRect();
                    const pageRect = pageNode.getBoundingClientRect();
                    // Land EXACTLY on Chat.tsx's resting slot so the composer doesn't
                    // snap after the animation ends. Chat wraps the composer in
                    // `.flex.flex-col.h-full pl-3 pb-3` (outer) + the input container's
                    // `pr-2.5` — all rem-based, so at the app's variable root font size
                    // the real insets are NOT the old hardcoded 12/10/12 px (e.g. at the
                    // 13px default they're 9.75/8.125/9.75, which left the landing ~2px
                    // high and ~4px narrow → the visible downward/outward snap). Derive
                    // them from the live root font size so the hand-off stays pixel-exact
                    // at any UI scale. pl-3/pb-3 = 0.75rem, pr-2.5 = 0.625rem.
                    const rootFontPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
                    const leftPad = 0.75 * rootFontPx; // Chat outer pl-3
                    const rightPad = 0.625 * rootFontPx; // Chat input container pr-2.5
                    const bottomPad = 0.75 * rootFontPx; // Chat outer pb-3
                    const targetTop = pageRect.bottom - bottomPad - composerRect.height;
                    const targetWidth = pageRect.width - leftPad - rightPad;
                    const currentY = composerY.get();
                    const deltaY = targetTop - composerRect.top + currentY;
                    // Anchor the preview at the top of the chat content area
                    // (where Chat.tsx will render the first user message).
                    // The slide-up distance is `composer_current_top -
                    // preview_final_top` — so the preview starts visually at
                    // the composer's current top edge (where the textarea is)
                    // and rises to the top of the page. Composer simultaneously
                    // slides down. Together they read as a single coordinated
                    // exchange: user's typed text "lifts" out of the composer
                    // and into the chat as the composer settles to its slot.
                    if (previewText) {
                        // The vertical anchor matches Chat.tsx's first-user-message
                        // top edge: the top spacer above the message list renders
                        // (because messages.length > 0 with our optimistic message)
                        // and contributes pt-3 + pb-2 = 1.25rem of padding.
                        // messagesContainer has no top padding, and the user message
                        // bubble sits at the very top of the messages list. rem-scale
                        // the spacer from the live root font size — the old hardcoded
                        // 20px is only correct at a 16px root; at the app's 13px
                        // default the real spacer is 16.25px, so the real message
                        // rendered ~4px above the preview and the bubble visibly
                        // hopped UP at the handoff (right as the floating artifact
                        // rail appeared, which made the hop read as rail-related).
                        const previewFinalTop = pageRect.top + 1.25 * rootFontPx;
                        const previewSlideUpDistance = composerRect.top - previewFinalTop;
                        // Match Chat.tsx's content constraints, not the full viewport.
                        // The persistent sidebar lives outside pageRect; sizing the
                        // preview as `80vw` lets long prompts cover the sidebar for a
                        // frame before Chat.tsx renders the real constrained bubble.
                        //
                        // Horizontal insets mirror the real layout exactly: left is
                        // the outer pl-3 (rem-scaled, computed above); right is the
                        // messagesContainer's 51px floating-rail clearance, plus the
                        // rows' pr-[15px], plus 1px for the closed artifact dock —
                        // its width-0 container keeps a border-l, and border-box
                        // can't shrink below the border, so it narrows the chat
                        // column by 1px relative to Main's pageRect (measured live).
                        // All fixed pixel values, 67px total. The old hardcoded 64
                        // landed the preview right of the real bubble, adding a
                        // small leftward hop to the handoff.
                        const chatLeftPadding = leftPad;
                        const chatRightPadding = 51 + 15 + 1;
                        const previewRightOffset = Math.max(0, window.innerWidth - pageRect.right) + chatRightPadding;
                        const previewMaxWidth = Math.max(0, (pageRect.width - chatLeftPadding - chatRightPadding) * 0.8);
                        setSubmittedPreview({
                            text: previewText,
                            finalTop: previewFinalTop,
                            slideUpDistance: previewSlideUpDistance,
                            rightOffset: previewRightOffset,
                            maxWidth: previewMaxWidth,
                        });
                    }
                    // Pin width to the current pixel value before animating
                    // so the tween starts from the visible width (not from
                    // the initial '100%' string).
                    composerWidth.set(composerRect.width);
                    // Tween, not spring: a spring (even critically damped)
                    // can overshoot the target width before settling, which
                    // reads as "first wider, then narrower" — exactly what
                    // we don't want. A monotonic ease-out is strictly
                    // increasing toward the target and lands precisely on it.
                    const tween = {
                        type: 'tween' as const,
                        duration: 0.5,
                        ease: [0.32, 0.72, 0, 1] as [number, number, number, number],
                    };
                    animate(composerWidth, targetWidth, tween);
                    animate(composerY, deltaY, {
                        ...tween,
                        onComplete: () => resolve(),
                    });
                });
            }),
        [composerWidth, composerY]
    );

    const submit = useCallback(
        async (text: string, options?: { attachments?: AttachmentDraft[] }) => {
            const trimmed = text.trim();
            const attachments = options?.attachments ?? attachedFiles;
            if ((!trimmed && attachments.length === 0) || isSubmitting || submitLockRef.current) return;
            submitLockRef.current = true;
            // Snapshot slash-selected skills from the content so the optimistic
            // message renders the same inline badges Chat.tsx will produce —
            // no raw "<skill>" text flashing across the preview→real handoff.
            const skillsSnapshot: Array<{ id: string; name: string }> = [];
            {
                const seenNames = new Set<string>();
                for (const match of trimmed.matchAll(/<([^>\n]+)>/g)) {
                    const name = match[1].trim();
                    if (!name || seenNames.has(name)) continue;
                    const matchedSkill = enabledSkillsByName.get(name);
                    if (!matchedSkill) continue;
                    skillsSnapshot.push(matchedSkill);
                    seenNames.add(name);
                }
            }
            setIsSubmitting(true);
            setWillLeave(true);
            // Clear the textarea immediately so the typed text vanishes at
            // the moment of submit — the preview bubble already carries it
            // up to chat. Restored in the catch block if the submit fails.
            setInput('');

            // Persist the chosen model as the default for the next New Chat,
            // fire-and-forget so it doesn't block submit. Skip when unchanged.
            if (selectedModel && settings && settings.chat?.defaultModel !== selectedModel) {
                updateSettings({
                    chat: { ...settings.chat, defaultModel: selectedModel },
                }).catch(err => console.error('Failed to persist default model:', err));
            }

            const prefersReducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

            // Run network work in parallel with the spring so total time is
            // max(spring, network) instead of spring + network.
            const networkWork = (async () => {
                const newThread = await chatThreadManager.createThread(undefined, selectedModel || undefined, enableArtifacts);
                // Only include workspaceId when the user explicitly picked one.
                // Otherwise the server-assigned temporary workspace (created in
                // POST /api/threads when no workspaceId is provided) would be
                // clobbered to null, leaving the thread without a workspace and
                // suppressing the floating artifact bar.
                const updatePayload: Parameters<typeof chatThreadManager.updateThread>[1] = {
                    isIncognito,
                    skillIds: selectedSkillIds,
                    tools: selectedTools,
                    toolsCompactView,
                };
                if (workspaceId) {
                    updatePayload.workspaceId = workspaceId;
                }
                if (useWorktree !== null) {
                    updatePayload.metadata = { useWorktree };
                }
                const updated = await chatThreadManager.updateThread(newThread.id, updatePayload);
                return updated ?? newThread;
            })();

            try {
                if (!prefersReducedMotion) {
                    // Cap the spring wait: rAF stalls completely in a hidden/occluded
                    // window, and an uncapped await left the submit wedged forever
                    // (isSubmitting stuck true, message never sent) when the user
                    // switched away right after hitting enter.
                    const animationCap = new Promise<void>(resolve => setTimeout(resolve, 2000));
                    await Promise.all([Promise.race([animateComposerToBottom(trimmed), animationCap]), networkWork]);
                }
                const finalThread = await networkWork;

                window.__pendingThreadState = {
                    threadId: finalThread.id,
                    selectedMCPServers,
                    selectedTools,
                };
                // The same id is handed to Chat.tsx so the route hand-off has one
                // authoritative optimistic placeholder. Looking it up later from
                // React state is racy: the SWR cache can already contain this row
                // while Chat's render closure still sees the pre-warm snapshot.
                const optimisticId = `optimistic-${Date.now()}`;
                window.__pendingNewChatSubmit = {
                    threadId: finalThread.id,
                    content: trimmed,
                    attachments: attachments.length > 0 ? attachments : undefined,
                    reasoningEffort,
                    optimisticMessageId: optimisticId,
                };

                await mutate(
                    'threads',
                    (currentThreads: ChatThread[] | undefined) => {
                        if (!currentThreads) return [finalThread];
                        if (currentThreads.some(t => t.id === finalThread.id)) {
                            return [finalThread, ...currentThreads.filter(t => t.id !== finalThread.id)];
                        }
                        return [finalThread, ...currentThreads];
                    },
                    { revalidate: false }
                );

                // Pre-warm the per-thread SWR cache so ChatLayout's useState
                // initializer (which reads from cache) populates currentThread
                // synchronously on first render — and also so the optimistic
                // user message we add below is rendered by Chat.tsx on its
                // very first paint.
                let baseThread: ChatThreadWithMessages | undefined;
                try {
                    baseThread = await chatThreadManager.getThread(finalThread.id);
                    if (baseThread) {
                        await mutate(`thread-${finalThread.id}`, baseThread, { revalidate: false });
                    }
                } catch {
                    // Best-effort; ChatLayout's own SWR will still load it.
                }

                // Build an optimistic user message and inject it into the
                // per-thread cache BEFORE navigate, so Chat.tsx renders the
                // message on first paint (right where the preview lands) and
                // the preview→real handoff is seamless. Without this, the
                // message is added later (after auto-submit fires
                // `generateResponse`), and the user briefly sees an empty
                // chat between the preview fading and the real message
                // appearing. The optimistic message uses the same
                // `optimistic-` id prefix and depth=0 metadata that
                // Chat.tsx's sendMessage uses, so it's reconcilable by the
                // existing `message_added` WebSocket handler in
                // ChatLayout.tsx (line ~589).
                const optimisticParts: Array<TextUIPart | FileUIPart> = [];
                if (trimmed) {
                    optimisticParts.push({ type: 'text', text: trimmed });
                }
                for (const attachment of attachments) {
                    const mt = attachment.mediaType || 'application/octet-stream';
                    const isImage = mt.startsWith('image/');
                    if (isImage && attachment.dataUrl) {
                        optimisticParts.push({
                            type: 'file',
                            mediaType: mt,
                            url: attachment.dataUrl,
                            filename: attachment.file.name,
                        });
                    } else if (!isImage && attachment.filePath) {
                        optimisticParts.push({ type: 'text', text: attachment.filePath });
                    } else if (attachment.dataUrl) {
                        optimisticParts.push({
                            type: 'file',
                            mediaType: mt === 'application/json' || mt.startsWith('text/') ? 'text/plain' : mt,
                            url: attachment.dataUrl,
                            filename: attachment.file.name,
                        });
                    }
                }
                const optimisticTimestamp = new Date().toISOString();
                const optimisticMessage: ChatMessage = {
                    id: optimisticId,
                    threadId: finalThread.id,
                    message: { id: optimisticId, role: 'user', parts: optimisticParts },
                    timestamp: optimisticTimestamp,
                    createdAt: optimisticTimestamp,
                    updatedAt: optimisticTimestamp,
                    metadata: {
                        depth: 0,
                        slotId: optimisticId,
                        versionIndex: 0,
                        versionCount: 1,
                        fromNewChatPreview: true,
                        ...(skillsSnapshot.length > 0 ? { slashSelectedSkills: skillsSnapshot } : {}),
                    },
                };
                await mutate(
                    `thread-${finalThread.id}`,
                    (current: ChatThreadWithMessages | undefined) => {
                        const base: ChatThreadWithMessages = current ??
                            baseThread ?? {
                                ...finalThread,
                                messages: [],
                            };
                        return {
                            ...base,
                            messages: [...(base.messages ?? []), optimisticMessage],
                        };
                    },
                    { revalidate: false }
                );

                // The `fromNewChatPreview` flag on metadata signals to
                // ChatMessageCard that the preview bubble already animated
                // this user message into place — the chat-side card should
                // sweep the sheen and skip floatIn.
                // VirtualizedMessageList's user-d{depth} keying preserves
                // React identity across the optimistic→real swap, so that
                // first-mount decision sticks for the lifetime of the card.
                navigate(`/chat/${finalThread.id}`);
                setTimeout(() => {
                    chatThreadManager.focusThread(finalThread.id);
                }, 100);
            } catch (error) {
                console.error('Failed to create thread:', error);
                submitLockRef.current = false;
                delete window.__pendingNewChatSubmit;
                delete window.__pendingThreadState;
                setIsSubmitting(false);
                setWillLeave(false);
                setSubmittedPreview(null);
                setInput(text);
                composerY.set(0);
                composerWidth.set('100%');
            }
        },
        [
            animateComposerToBottom,
            attachedFiles,
            composerWidth,
            composerY,
            enableArtifacts,
            enabledSkillsByName,
            isIncognito,
            isSubmitting,
            mutate,
            navigate,
            reasoningEffort,
            selectedMCPServers,
            selectedModel,
            selectedSkillIds,
            selectedTools,
            settings,
            toolsCompactView,
            updateSettings,
            useWorktree,
            workspaceId,
        ]
    );

    const handleComposerSubmit = useCallback(() => {
        submit(input);
    }, [input, submit]);

    // Slash-command picker: the composer owns the mechanics (trigger detection,
    // popup, plugin command execution); we only define what submit/skill mean
    // on the new-chat page.
    const slashPicker = useMemo<SlashPickerConfig>(
        () => ({
            onSubmitContent: content => {
                setInput(content);
                submit(content);
            },
        }),
        [submit]
    );

    const handlePillClick = (text: string) => {
        submit(text, { attachments: [] });
    };

    // Auto-focus the textarea on mount. Two gotchas:
    //   1. PromptInputTextarea's ref attaches via useImperativeHandle, which
    //      can land one render tick after our effect runs.
    //   2. The textarea is `disabled={!selectedModel}` inside ChatComposer,
    //      and selectedModel is initialized async from settings — focus()
    //      silently no-ops on a disabled element. So we also poll until the
    //      element is enabled.
    // We poll on rAF for up to 2s, focus once when we get a chance, then stop.
    const hasFocusedRef = useRef(false);
    useEffect(() => {
        const focus = () => {
            hasFocusedRef.current = false;
            const start = performance.now();
            const attempt = () => {
                if (hasFocusedRef.current) return;
                const node = textAreaRef.current;
                if (node && !node.disabled) {
                    node.focus();
                    if (document.activeElement === node) {
                        hasFocusedRef.current = true;
                        return;
                    }
                }
                if (performance.now() - start < 2000) {
                    requestAnimationFrame(attempt);
                }
            };
            requestAnimationFrame(attempt);
        };
        focus();
        window.addEventListener('app:focusNewChatHero', focus);
        return () => window.removeEventListener('app:focusNewChatHero', focus);
    }, []);

    // When selectedModel becomes available for the first time, the textarea
    // unfreezes — kick the focus loop again in case the initial mount missed.
    useEffect(() => {
        if (!selectedModel || hasFocusedRef.current) return;
        const node = textAreaRef.current;
        if (node && !node.disabled && document.activeElement !== node) {
            node.focus();
            if (document.activeElement === node) hasFocusedRef.current = true;
        }
    }, [selectedModel]);

    const heroDelays = useMemo(
        () => ({
            instant: '0ms',
            pillsBase: 220,
            pillsStep: 70,
        }),
        []
    );

    const showSuggestionsRow = suggestions.length > 0 || isLoadingSuggestions;

    // Track the natural height of the suggestions row's content so the
    // wrapper can interpolate to it via framer-motion. The parent of the
    // composer column is `flex h-full items-center justify-center`, so any
    // height change in the column re-centers it on the next frame; if the
    // height jumps in one paint, the hero + composer snap upward. By driving
    // the wrapper's height via an animated motion value that follows a
    // measured contentRef, three classes of layout change all become smooth:
    //   1) Row first appears (showSuggestionsRow false → true) — content
    //      mounts, ResizeObserver reports its natural height, motion tweens
    //      from 0 to that height.
    //   2) Skeleton swaps for pills (height differs because pills wrap
    //      differently than 4 fixed-width skeletons) — observer fires
    //      again, motion tweens between the two heights.
    //   3) Row hides (rare) — motion tweens back to 0.
    // Without this, even the previous AnimatePresence + height:'auto'
    // version snapped on (1) because SWR returns isLoading=true on the very
    // first sync render (initial={false} suppressed the entry), and snapped
    // on (2) because CSS height:auto reflows instantly when content size
    // changes mid-animate-state.
    const suggestionsContentRef = useRef<HTMLDivElement>(null);
    const [suggestionsContentHeight, setSuggestionsContentHeight] = useState(0);
    useLayoutEffect(() => {
        const node = suggestionsContentRef.current;
        if (!node) return;
        const measure = () => setSuggestionsContentHeight(node.offsetHeight);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
    }, []);

    // Render the preview bubble's text with inline skill badges (same badge
    // style ChatMessageCard uses for user messages) so the preview→real
    // handoff doesn't flash raw "<skill>" text.
    const renderPreviewText = (text: string) => {
        if (!text.includes('<')) return text;
        const parts: Array<{ type: 'text' | 'skill'; content: string }> = [];
        const regex = /<([^>\n]+)>/g;
        let lastIndex = 0;
        let match;
        while ((match = regex.exec(text)) !== null) {
            const skillName = match[1].trim();
            if (!enabledSkillsByName.has(skillName)) continue;
            if (match.index > lastIndex) {
                parts.push({ type: 'text', content: text.slice(lastIndex, match.index) });
            }
            parts.push({ type: 'skill', content: skillName });
            lastIndex = match.index + match[0].length;
        }
        if (parts.length === 0) return text;
        if (lastIndex < text.length) {
            parts.push({ type: 'text', content: text.slice(lastIndex) });
        }
        return parts.map((part, i) =>
            part.type === 'skill' ? (
                <span
                    key={i}
                    className="inline-flex items-center gap-0.5 rounded border border-current/30 bg-current/10 px-1 py-px text-xs font-medium text-current align-baseline"
                >
                    <Wand2 className="size-3" />
                    {part.content}
                </span>
            ) : (
                <span key={i}>{part.content}</span>
            )
        );
    };

    return (
        <div ref={pageContainerRef} className="flex h-full items-center justify-center overflow-y-auto">
            {/* User-message preview that slides up while the composer slides
                down. position:fixed so its bottom anchors to where the chat
                composer lands (bottomPad + composerHeight + gap), independent
                of the centered hero column above. Mirrors Chat's user bubble
                styling (rounded-[24px_4px_24px_24px], chat-user vars). */}
            {submittedPreview && (
                <motion.div
                    initial={{ opacity: 0, y: submittedPreview.slideUpDistance }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.5, ease: [0.32, 0.72, 0, 1] }}
                    style={{
                        position: 'fixed',
                        top: submittedPreview.finalTop,
                        right: submittedPreview.rightOffset,
                        maxWidth: submittedPreview.maxWidth,
                        overflowWrap: 'anywhere',
                        zIndex: 40,
                    }}
                    className="min-w-0 overflow-hidden rounded-[24px_4px_24px_24px] bg-[var(--chat-user-bg)] px-4 py-3 text-ui-base whitespace-pre-wrap break-words text-[var(--chat-user-foreground)] shadow-sm"
                >
                    {renderPreviewText(submittedPreview.text)}
                </motion.div>
            )}
            <div className="mx-auto flex w-full max-w-2xl flex-col items-center px-8 py-12">
                <div className={cn('flex w-full flex-col items-center transition-opacity duration-200 ease-out', willLeave && 'pointer-events-none opacity-0')}>
                    <img
                        src={almaLogo}
                        alt="Alma"
                        draggable={false}
                        className="hero-fade mb-6 size-24 select-none"
                        style={{ ['--hero-delay' as string]: heroDelays.instant }}
                    />
                    <h1
                        className="hero-fade mb-3 text-center text-4xl font-semibold tracking-tight text-foreground"
                        style={{ ['--hero-delay' as string]: heroDelays.instant, fontFamily: '"Slabo 27px", serif' }}
                    >
                        {t('main.heroTitle')}
                    </h1>
                    <p className="hero-fade mb-8 max-w-md text-center text-sm text-muted-foreground" style={{ ['--hero-delay' as string]: heroDelays.instant }}>
                        {t('main.heroSubtitle')}
                    </p>
                </div>

                <motion.div
                    ref={composerWrapperRef}
                    style={{
                        y: composerY,
                        width: composerWidth,
                        ['--hero-delay' as string]: heroDelays.instant,
                    }}
                    className="hero-fade max-w-none will-change-transform"
                >
                    <ChatComposer
                        input={input}
                        onInputChange={setInput}
                        slashPicker={slashPicker}
                        attachments={attachedFiles}
                        onFileSelect={handleFileSelect}
                        onImagePaste={handleImagePaste}
                        onRemoveAttachment={handleRemoveAttachment}
                        selectedModel={selectedModel}
                        onModelChange={setSelectedModel}
                        selectedTools={selectedTools}
                        onToolsChange={setSelectedTools}
                        selectedMCPServers={selectedMCPServers}
                        onMCPServersChange={setSelectedMCPServers}
                        toolsCompactView={toolsCompactView}
                        onToolsCompactViewChange={setToolsCompactView}
                        selectedSkillIds={selectedSkillIds}
                        onSkillsChange={setSelectedSkillIds}
                        reasoningEffort={reasoningEffort}
                        onReasoningEffortChange={setReasoningEffort}
                        workspaceId={workspaceId}
                        onWorkspaceChange={handleWorkspaceChange}
                        enableArtifacts={enableArtifacts}
                        onArtifactsChange={setEnableArtifacts}
                        useWorktree={useWorktree}
                        onUseWorktreeChange={setUseWorktree}
                        isIncognito={isIncognito}
                        onIncognitoChange={setIsIncognito}
                        models={models}
                        threadHasMessages={false}
                        onSubmit={handleComposerSubmit}
                        isSubmitting={isSubmitting}
                        textareaPlaceholder={t('main.inputPlaceholder')}
                        textareaAutoFocus
                        textareaRef={textAreaRef}
                        className={cn(
                            // Radius must match PromptInput's rounded-[calc(1.375rem+1px)]
                            // exactly — the form is bg-transparent, so this wrapper's
                            // fill is the visible composer background; a smaller radius
                            // here pokes out past the form's border at the corners.
                            'rounded-[calc(1.375rem+1px)] transition-colors duration-300 ease-out',
                            // Fade the hero-only muted wrapper to transparent
                            // during the slide so the landing styling matches
                            // Chat.tsx's composer (no muted backdrop). Without
                            // this the swap on navigate flashes.
                            !willLeave && 'bg-muted/40'
                        )}
                    />
                </motion.div>

                <motion.div
                    animate={{ height: showSuggestionsRow ? suggestionsContentHeight : 0, opacity: willLeave ? 0 : 1 }}
                    initial={false}
                    transition={{ duration: 0.45, ease: [0.32, 0.72, 0, 1] }}
                    style={{ overflow: 'hidden' }}
                    className={cn('w-full', willLeave && 'pointer-events-none')}
                >
                    {/* Always rendered so ResizeObserver has a stable target;
                        its measured offsetHeight (which includes the pt-6
                        padding when the row is on) becomes the wrapper's
                        animated target height. pt-6 lives inside the
                        measured node so the gap above the row is part of
                        the same animation as the row body — no separate
                        margin that would jump in/out. */}
                    <div ref={suggestionsContentRef} className={showSuggestionsRow ? 'w-full pt-6' : 'w-full'}>
                        {showSuggestionsRow &&
                            (isLoadingSuggestions && suggestions.length === 0 ? (
                                <div className="flex flex-wrap justify-center gap-1.5">
                                    {[0, 1, 2, 3].map(i => (
                                        <div
                                            key={i}
                                            className="hero-pop"
                                            style={{
                                                ['--hero-delay' as string]: `${heroDelays.pillsBase + i * heroDelays.pillsStep}ms`,
                                            }}
                                        >
                                            <div className="h-7 w-28 animate-pulse rounded-full bg-muted/50" />
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div className="flex flex-wrap items-center justify-center gap-1.5">
                                    {suggestions.map((s, i) => (
                                        <button
                                            key={`${i}-${s}`}
                                            type="button"
                                            onClick={() => handlePillClick(s)}
                                            disabled={isSubmitting}
                                            className="hero-pop inline-flex max-w-full items-center justify-center truncate whitespace-nowrap rounded-full border border-border/40 bg-muted/40 px-3 py-1 text-xs font-medium text-foreground/80 transition-all duration-200 ease-out hover:-translate-y-px hover:border-border/70 hover:bg-muted hover:text-foreground hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-0 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50"
                                            style={{ ['--hero-delay' as string]: `${heroDelays.pillsBase + i * heroDelays.pillsStep}ms` }}
                                            title={s}
                                        >
                                            {s}
                                        </button>
                                    ))}
                                </div>
                            ))}
                    </div>
                </motion.div>

                {hasNoProviders && (
                    <div
                        className={cn(
                            'mt-8 flex flex-col items-center gap-3 transition-opacity duration-200 ease-out',
                            willLeave && 'pointer-events-none opacity-0'
                        )}
                    >
                        {/* On the phone the primary path is connecting to your
                            Mac (providers live on the desktop backend), so the
                            empty state points at Connection, not at configuring
                            API keys on the device. */}
                        {isPhone ? (
                            <>
                                <p className="px-8 text-center text-xs text-muted-foreground">
                                    {t('main.connectToStartIOS', 'Connect to your Mac — or configure a provider — to start chatting')}
                                </p>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                        window.settingsWindow?.open('ios-connection').catch(console.error);
                                    }}
                                >
                                    {t('main.openConnection', 'Set up Connection')}
                                </Button>
                            </>
                        ) : (
                            <>
                                <p className="text-xs text-muted-foreground">{t('main.configureProvider')}</p>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                        if (window.settingsWindow) {
                                            window.settingsWindow.open('providers').catch(console.error);
                                        }
                                    }}
                                >
                                    {t('providers.configure') || 'Configure Providers'}
                                </Button>
                            </>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
