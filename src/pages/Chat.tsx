import { useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect } from 'react';
import { toast } from 'sonner';
import useSWR, { useSWRConfig } from 'swr';
import { useNavigate, useParams } from 'react-router-dom';
import { useAtom } from 'jotai';
import { newChatThreadManager as chatThreadManager, ChatThreadWithMessages, ChatThread, ChatMessage } from '@/lib/newChatThreads';
import { ConversationTimeline } from '@/components/ConversationTimeline';
import { setVisibleMessageId, useVisibleMessageId } from '@/lib/visibleMessageStore';
import { markPendingReplacement, clearPendingReplacement, dedupeMessagesForRender } from '@/lib/threadStateLedger';
import { VirtualizedMessageList, VirtualizedMessageListHandle } from '@/components/VirtualizedMessageList';
import { apiClient, chatApiClient } from '@/services';
import { BroadcastMessage } from '@/services';
import type {
    ToolAnalysisStage,
    ToolAnalysisProgressData,
    SkillAnalysisStage,
    SkillAnalysisProgressData,
    MemoryRetrievalStage,
    MemoryRetrievalProgressData,
    RetrievedMemory,
    QueuedMessage,
    SkillExtractionStage,
    SkillExtractionProgressData,
    ExtractedSkillInfo,
} from '@/types/chat';
import { useI18n, useSettings, useSkills, useMCPServers, useMCPClientTools, useThreadTodos, usePlanWeave } from '@/hooks';
import { TypingIndicator } from '@/components/TypingIndicator';
import { ImageGenerationPlaceholder } from '@/components/ImageGenerationPlaceholder';
import { TodoListIndicator } from '@/components/TodoListIndicator';
import { PlanWeaveIndicator } from '@/components/PlanWeaveIndicator';
import type { PlanUpdateBroadcast } from '@/services/planApiClient';
import { AlertTriangle, ArrowDown, Pencil, XIcon, Gauge, Clock, Trash2, ArrowUpIcon, GripVertical, CornerDownRight, Loader2 } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { QuoteDisplay } from '@/components/QuoteDisplay';
import { fileQuoteAtom, formatQuoteForSubmission } from '@/atoms/quote';
import { composerPrefillAtom } from '@/atoms/composerPrefill';
import { appshotHiddenContextsAtom, pendingAppshotAtom, serialiseAppshotContexts } from '@/atoms/appshot';
import { pendingElementPickAtom, elementPickHiddenContextsAtom, buildElementPickMessage, serialiseElementPickContexts } from '@/atoms/elementPick';
import { PromptInputTextareaRef } from '@/components/ai-elements/prompt-input';
import { ChatComposer, type SlashPickerConfig } from '@/components/ChatComposer';
import { ModelWithProvider } from '@/services';
import { FileUIPart, TextUIPart, isToolUIPart, ToolUIPart } from 'ai';
import { PendingApprovalCards } from '@/components/PendingApprovalCards';
import { PendingUserQuestionCards } from '@/components/AskUserQuestionCard';

import { Suggestions, Suggestion } from '@/components/ai-elements/suggestion';
import { Button } from '@/components/ui/button';
import { filePartsToAttachments, type AttachmentDraft } from '@/lib/attachmentUtils';
import { AUTO_SKILL_SELECTION, type SkillSelectionMode } from '@/components/SkillSelectorAction';
import { type ReasoningEffort } from '@/components/ReasoningEffortAction';
import { DebugPanelToggle } from '@/components/DebugPanelToggle';
import { DebugPanel } from '@/components/DebugPanel';
import type { ExtendedToolSelectionMode, ToolKey } from '@/constants/tools';
import { sortToolKeys, AUTO_TOOL_SELECTION, ALL_TOOL_KEYS } from '@/constants/tools';
import { useReveal } from '@/contexts/useRevealContext';
import { useArtifactWorkspaceContext } from '@/contexts/useArtifactWorkspaceContext';
import { useChristmas } from '@/contexts/ChristmasContext';
import { CHRISTMAS_MARKER, SnowAccumulation } from '@/components/ChristmasEffects';
import { threadStates } from '@/lib/threadState';
import { cn } from '@/lib/utils';
import type { BuiltInCommand } from '@/components/PromptsPicker';
import { WorkspaceFilesPicker } from '@/components/WorkspaceFilesPicker';
import { useACPCommands } from '@/hooks';
import { PluginStatusBarInline } from '@/components/PluginStatusBar';
import { settingsSyncClient } from '@/lib/settingsSync';
import { pluginsApiClient } from '@/services/pluginsApiClient';
import { formatGenerationErrorForDisplay, type GenerationErrorData } from '@/lib/generationError';

interface ChatProps {
    currentThread?: ChatThreadWithMessages | null;
    models?: Array<ModelWithProvider>;
    selectedModel?: string;
    setSelectedModel?: (model: string) => void;
    isLoading?: boolean;
    setIsLoading?: (loading: boolean) => void;
    loadModels?: () => void;
    onShowShadowChange?: (showShadow: boolean) => void;
    updateThread?: (updater: (thread: ChatThreadWithMessages) => ChatThreadWithMessages) => void;
    deletingMessageIds?: Set<string>;
    subagentMessages?: Map<string, import('@/types/streaming').SubagentMessage>;
}

/** Wrapper for unified debug panel */
function DebugPanelWrapper() {
    return <DebugPanel />;
}

/**
 * Timeline wrapper that reads the current-visible-message highlight from an
 * isolated store (visibleMessageStore). Scrolling updates that highlight ~10×/s;
 * subscribing here means only the timeline re-renders on scroll, not all of Chat
 * (which would otherwise cascade into the composer, prompt picker, etc.).
 */
function ChatTimeline(props: Omit<Parameters<typeof ConversationTimeline>[0], 'currentMessageId'>) {
    const currentMessageId = useVisibleMessageId();
    return <ConversationTimeline {...props} currentMessageId={currentMessageId ?? undefined} />;
}

export function Chat({
    models,
    setSelectedModel,
    currentThread,
    selectedModel = '',
    setIsLoading = () => {},
    onShowShadowChange,
    updateThread,
    deletingMessageIds,
    subagentMessages,
}: ChatProps) {
    const { t } = useI18n();
    const { settings } = useSettings();
    const { mutate: globalMutate } = useSWRConfig();
    const { messagesVisible, inputVisible, fadeDuration, immediate } = useReveal();
    const { mcpServers } = useMCPServers();
    const { mcpTools: allMcpTools } = useMCPClientTools();
    // Get enabled MCP server IDs and tool IDs
    const enabledMCPServerNames = useMemo(() => new Set(mcpServers.filter(s => s.enabled).map(s => s.name)), [mcpServers]);
    const allEnabledMCPServerIds = useMemo(() => mcpServers.filter(s => s.enabled).map(s => s.id), [mcpServers]);
    const enabledMCPToolIds = useMemo(
        () => allMcpTools.filter(t => enabledMCPServerNames.has(t.serverName)).map(t => t.id),
        [allMcpTools, enabledMCPServerNames]
    );
    const {
        updateStreamingFile,
        removeStreamingFile,
        clearStreamingFiles,
        selectFile,
        isOpen: isArtifactSidebarOpen,
        width: artifactSidebarWidth,
        workspaceId,
        fileTree,
        setSendMessage,
        setIsGenerating,
    } = useArtifactWorkspaceContext();

    const { threadId } = useParams<{ threadId: string }>();
    const navigate = useNavigate();
    // Mirror the latest thread into a ref so callbacks handed to memoized message
    // cards (e.g. onBranchRequest) can read it WITHOUT listing currentThread as a
    // dependency. currentThread gets a fresh object reference on every streaming
    // delta (ChatLayout does setCurrentThread({ ...prev, messages })), so a callback
    // that closes over it would be rebuilt every delta — which changes the prop
    // identity on every ChatMessageCard and defeats their react-fast-compare memo,
    // forcing every mounted card to re-render (markdown re-parse) each delta. That
    // is the scroll-during-generation jank / beach-ball. See PM-019 / PM-118.
    const currentThreadRef = useRef(currentThread);
    currentThreadRef.current = currentThread;
    const [input, setInput] = useState('');
    const [localIsLoading, setLocalIsLoading] = useState(false);
    const [generationError, setGenerationError] = useState<GenerationErrorData | null>(null);
    const [attachedFiles, setAttachedFiles] = useState<AttachmentDraft[]>([]);
    const [selectedTools, setSelectedTools] = useState<ExtendedToolSelectionMode>([]);
    const [toolsCompactView, setToolsCompactView] = useState(false);
    const userHasModifiedToolsRef = useRef(false);
    const prevModelSupportedToolsRef = useRef(false);

    // Helper to get default tool selection from settings
    const getDefaultToolSelection = useCallback((): ExtendedToolSelectionMode => {
        const defaultSetting = settings?.chat?.defaultToolSelection ?? 'auto';
        switch (defaultSetting) {
            case 'auto':
                return AUTO_TOOL_SELECTION;
            case 'all':
                // Include all built-in tools and enabled MCP tools
                return [...ALL_TOOL_KEYS, ...enabledMCPToolIds];
            case 'none':
                return [];
            default:
                return AUTO_TOOL_SELECTION;
        }
    }, [settings?.chat?.defaultToolSelection, enabledMCPToolIds]);

    // Helper to get default skill selection from settings
    const getDefaultSkillSelection = useCallback((): SkillSelectionMode => {
        const defaultSetting = settings?.chat?.defaultSkillSelection ?? 'auto';
        switch (defaultSetting) {
            case 'auto':
                return AUTO_SKILL_SELECTION;
            case 'all':
                // Will be handled by returning undefined - let component select all
                return [];
            case 'none':
                return [];
            default:
                return AUTO_SKILL_SELECTION;
        }
    }, [settings?.chat?.defaultSkillSelection]);
    // Snapshot of getDefaultSkillSelection so the WS listener effect can release
    // a skill pin without re-subscribing whenever the setting changes.
    const getDefaultSkillSelectionRef = useRef(getDefaultSkillSelection);
    getDefaultSkillSelectionRef.current = getDefaultSkillSelection;
    // Threads whose manual Skills-toolbar pin should be released back to the
    // default (Auto) selection once their in-flight generation finishes. The
    // pin lives on thread.skillIds and is read server-side at generation start,
    // so we can't clear it at send time (that would race the read and drop the
    // skill for the very turn it was pinned for) — we release it on completion,
    // i.e. only after Alma has actually used the skill.
    const pendingSkillReleaseRef = useRef<Set<string>>(new Set());
    const [selectedMCPServers, setSelectedMCPServers] = useState<string[]>([]);
    const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
    const [editingTargetId, setEditingTargetId] = useState<string | null>(null);
    const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);
    // Queued messages submitted while generation is in progress
    const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
    // Ref to track current queuedMessages for thread switching (avoids dependency cycle in effect)
    const queuedMessagesRef = useRef<QueuedMessage[]>([]);
    queuedMessagesRef.current = queuedMessages;
    // Inline-edit + drag-reorder state for the queued messages panel
    const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
    const [editingQueuedContent, setEditingQueuedContent] = useState('');
    const [dragQueuedId, setDragQueuedId] = useState<string | null>(null);
    const [steeringQueuedId, setSteeringQueuedId] = useState<string | null>(null);
    // File quote for referencing code from file preview
    const [fileQuote, setFileQuote] = useAtom(fileQuoteAtom);
    // Memoize the index of the message being retried to avoid O(n^2) lookups in render
    const retryingMessageIndex = useMemo(() => {
        if (!retryingMessageId || !currentThread?.messages) return -1;
        return currentThread.messages.findIndex(m => m.id === retryingMessageId);
    }, [retryingMessageId, currentThread?.messages]);

    // Memoize visible messages (filtered by retry state) for virtualization
    // Also return empty array when thread ID doesn't match URL to prevent showing stale messages during switch
    const visibleMessages = useMemo(() => {
        // Don't render messages from stale thread data during switch (prevents flicker)
        if (currentThread?.id !== threadId) return [];
        if (!currentThread?.messages) return [];
        const messages = retryingMessageIndex === -1 ? currentThread.messages : currentThread.messages.slice(0, retryingMessageIndex);
        // Never expose duplicate ids or two rows occupying the same active-path
        // depth to Virtuoso. Its item cache can otherwise retain a ghost user
        // card until the list remounts on refresh/thread switch.
        return dedupeMessagesForRender(messages);
    }, [currentThread?.id, currentThread?.messages, retryingMessageIndex, threadId]);

    const [inputHeight, setInputHeight] = useState(0);
    const [toolAnalysisStage, setToolAnalysisStage] = useState<ToolAnalysisStage | null>(null);
    const [toolAnalysisMessage, setToolAnalysisMessage] = useState<string | null>(null);
    const [toolAnalysisSelectedTools, setToolAnalysisSelectedTools] = useState<string[]>([]);
    const [skillAnalysisStage, setSkillAnalysisStage] = useState<SkillAnalysisStage | null>(null);
    const [skillAnalysisMessage, setSkillAnalysisMessage] = useState<string | null>(null);
    const [skillAnalysisSelectedSkills, setSkillAnalysisSelectedSkills] = useState<string[]>([]);
    const [memoryRetrievalStage, setMemoryRetrievalStage] = useState<MemoryRetrievalStage | null>(null);
    const [memoryRetrievalMessage, setMemoryRetrievalMessage] = useState<string | null>(null);
    const [retrievedMemories, setRetrievedMemories] = useState<RetrievedMemory[]>([]);
    // Skill extraction state (auto-extract skills from long tasks)
    const [skillExtractionByMessageId, setSkillExtractionByMessageId] = useState<
        Map<string, { stage: SkillExtractionStage; message: string; extractedSkill?: ExtractedSkillInfo }>
    >(new Map());
    // Image generation placeholder state. Tracks WHICH thread is generating an
    // image (not a bare boolean) so the placeholder never leaks into other
    // threads when switching, and reappears when switching back mid-generation.
    const [imageGeneratingThreadId, setImageGeneratingThreadId] = useState<string | null>(null);
    const isImageGenerating = imageGeneratingThreadId != null && imageGeneratingThreadId === threadId;
    // Context compaction state
    const [isCompacting, setIsCompacting] = useState(false);
    const [compactionInfo, setCompactionInfo] = useState<{ compactedCount: number; savedTokens: number } | null>(null);
    // Context usage state
    const [contextUsage, setContextUsage] = useState<{ usagePercent: number; totalTokens: number; contextWindow: number } | null>(null);
    // Todo list from hook - extracts from message history
    const uiMessages = useMemo(() => currentThread?.messages?.map(m => m.message), [currentThread?.messages]);
    const { todos, updateTodos, clearRealtimeTodos, clearTodos } = useThreadTodos(uiMessages, threadId);
    // Plan Weave — live view of the workspace task-graph plan (driven by `alma plan` CLI)
    const { planSnapshot, handlePlanUpdate } = usePlanWeave(threadId);

    // Quick reply suggestions - only show if the LAST assistant message has suggestions
    const quickReplySuggestions = useMemo(() => {
        if (!visibleMessages.length || localIsLoading) return [];
        // Find the last assistant message
        for (let i = visibleMessages.length - 1; i >= 0; i--) {
            const msg = visibleMessages[i];
            if (msg.message.role === 'assistant') {
                // Return suggestions only if this last assistant message has them
                return msg.metadata?.suggestions?.length ? msg.metadata.suggestions : [];
            }
        }
        return [];
    }, [visibleMessages, localIsLoading]);

    const textAreaRef = useRef<PromptInputTextareaRef>(null);
    const messagesContainerRef = useRef<HTMLDivElement>(null);
    const virtualizedListRef = useRef<VirtualizedMessageListHandle>(null);
    const inputContainerRef = useRef<HTMLDivElement>(null);
    const [followBottom, setFollowBottom] = useState(true);
    const followBottomRef = useRef(followBottom);
    followBottomRef.current = followBottom;
    const lastVirtualizedScrollTopRef = useRef(0);
    const updateFollowBottom = useCallback((next: boolean) => {
        followBottomRef.current = next;
        setFollowBottom(next);
    }, []);

    // Conversation Timeline state. The current-visible-message highlight lives in
    // an isolated store (visibleMessageStore) — NOT here — so scroll-driven updates
    // don't re-render Chat. Only the timeline (via ChatTimeline) subscribes to it.
    const [showTimeline, setShowTimeline] = useState(false);

    // True when this Chat mount is the destination of Main.tsx's new-chat
    // handshake. Detected by looking at the SWR-cached thread for a user
    // message with the `fromNewChatPreview` metadata flag — Main.tsx pre-
    // warms the cache with that flagged optimistic message before navigate.
    // Captured once via lazy init so the value is stable for the lifetime
    // of Chat (the threadId-change useEffect below reuses this captured
    // value rather than re-deriving — re-deriving would be racy since the
    // cache flips to the real message after the swap, and the real message
    // does not carry the flag).
    const { cache: swrCacheForInit } = useSWRConfig();
    const [isNewChatArrival] = useState<boolean>(() => {
        const entry = swrCacheForInit.get(`thread-${threadId}`);
        const cached = (entry as { data?: ChatThreadWithMessages } | undefined)?.data;
        const firstUserMessage = cached?.messages?.find(m => m.message.role === 'user');
        return Boolean(firstUserMessage?.metadata?.fromNewChatPreview);
    });

    // Thread content visibility state - used to hide content during thread switch to prevent flicker.
    // Initialize as false (default) EXCEPT when arriving via the new-chat handshake from
    // src/pages/Main.tsx — in that case the preview already animated into view and the user
    // expects to immediately see the user message slide leftward as the floating artifact bar
    // appears. A fade-in opacity transition would mask that slide.
    const [threadContentReady, setThreadContentReady] = useState<boolean>(isNewChatArrival);
    const [threadContentReadyThreadId, setThreadContentReadyThreadId] = useState<string | undefined>(() => (isNewChatArrival ? threadId : undefined));

    // Stable callback for VirtualizedMessageList — its useLayoutEffect treats this as a
    // dependency, so an inline arrow re-fires the effect on every Chat render.
    const handleInitialScrollComplete = useCallback(() => {
        setThreadContentReady(true);
        setThreadContentReadyThreadId(threadId);
    }, [threadId]);

    // Track whether initial scroll has been done for the current thread
    const hasScrolledRef = useRef(false);

    // Notify plugins when thread is activated
    useEffect(() => {
        if (threadId) {
            chatApiClient.activateThread(threadId).catch(err => {
                console.error('[Chat] Failed to activate thread:', err);
            });
        }
    }, [threadId]);

    // Reset thread content visibility state when switching threads.
    // Gated by `lastResetThreadIdRef` so it runs ONCE per threadId, not on
    // every render: clearRealtimeTodos is a dep but its reference can change
    // when uiMessages updates (e.g., when the user message is added), and a
    // re-fire would flip threadContentReady back to false — making the just-
    // added user message disappear under the opacity-0 state.
    const lastResetThreadIdRef = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        if (lastResetThreadIdRef.current === threadId) return;
        lastResetThreadIdRef.current = threadId;

        // Don't hide content when arriving via the new-chat handshake — the
        // preview already showed the user message and we want the leftward
        // slide animation triggered by the floating artifact bar to be
        // visible (not masked by a fade-in).
        setThreadContentReady(isNewChatArrival);
        setThreadContentReadyThreadId(isNewChatArrival ? threadId : undefined);
        hasScrolledRef.current = isNewChatArrival;
        lastVirtualizedScrollTopRef.current = 0;
        updateFollowBottom(true);
        // Clear tool/skill analysis and memory retrieval state
        setToolAnalysisStage(null);
        setToolAnalysisMessage(null);
        setToolAnalysisSelectedTools([]);
        setSkillAnalysisStage(null);
        setSkillAnalysisMessage(null);
        setSkillAnalysisSelectedSkills([]);
        setMemoryRetrievalStage(null);
        setMemoryRetrievalMessage(null);
        setRetrievedMemories([]);
        // Clear context compaction state
        setIsCompacting(false);
        setCompactionInfo(null);
        // Clear realtime todos to prevent cross-thread leakage
        clearRealtimeTodos();
        // isNewChatArrival is captured via useState lazy init at first render
        // and is stable for the lifetime of this component — intentionally not
        // a dep, so this reset effect runs only on actual threadId changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [threadId, clearRealtimeTodos, updateFollowBottom]);

    // Listen for plugin settings changes and reload the plugin
    useEffect(() => {
        const unsubscribe = settingsSyncClient.addSettingsListener(async message => {
            if (message.type === 'plugin_settings_updated') {
                const { id } = message.data;
                try {
                    // Get plugin info to check if it's enabled
                    const plugin = await pluginsApiClient.getPlugin(id);
                    if (plugin?.enabled) {
                        // Reload plugin by disabling and re-enabling
                        await pluginsApiClient.disablePlugin(id);
                        await pluginsApiClient.enablePlugin(id);
                        // Re-trigger thread.activated hook to update plugin UI (e.g., status bar)
                        if (threadId) {
                            await chatApiClient.activateThread(threadId);
                        }
                    }
                } catch (err) {
                    console.error(`[Chat] Failed to reload plugin ${id}:`, err);
                }
            }
        });

        return unsubscribe;
    }, [threadId]);

    const { enabledSkills } = useSkills();
    const enabledSkillsByName = useMemo(() => {
        const map = new Map<string, { id: string; name: string }>();
        for (const skill of enabledSkills) {
            map.set(skill.name, { id: skill.id, name: skill.name });
        }
        return map;
    }, [enabledSkills]);
    // Ref to store pending prompt content for immediate submission (bypasses async state update)
    const pendingPromptContentRef = useRef<string | null>(null);
    // Same idea for attachments — used by the new-chat hero auto-submit handshake
    const pendingAttachmentsRef = useRef<AttachmentDraft[] | null>(null);
    // Main.tsx owns the optimistic placeholder created during the animated
    // new-chat hand-off. Carry its exact id across the route boundary so this
    // page reuses it even when the current render still has a stale snapshot.
    const pendingOptimisticMessageIdRef = useRef<string | null>(null);
    // Ref to store sendMessage function for stable callback reference
    const sendMessageRef = useRef<() => void>(() => {});
    // React state clears the controlled input asynchronously. Keep a short,
    // synchronous lock around the submit boundary so two submit events in the
    // same interaction cannot both read and send the same stale input value.
    const submitLockRef = useRef(false);
    // Same for stopGeneration — lets the memoized composer keep a stable onStop.
    const stopGenerationRef = useRef<() => void>(() => {});

    // Workspace files picker state
    const [filesPickerOpen, setFilesPickerOpen] = useState(false);
    const [filesSearchValue, setFilesSearchValue] = useState('');

    // Christmas easter egg
    const { enableChristmasForThread, setCurrentThread } = useChristmas();
    const sanitizedGenerationError = useMemo(() => {
        if (!generationError) return null;
        return formatGenerationErrorForDisplay(generationError, t('errors.generationError'));
    }, [generationError, t]);

    // Check if current model supports reasoning
    const selectedModelSupportsReasoning = useMemo(() => {
        if (!selectedModel || !models) return false;
        const model = models.find(m => `${m.providerId}:${m.id}` === selectedModel);
        return model?.capabilities?.reasoning === true;
    }, [selectedModel, models]);

    // Check if current model supports tools (native function calling or via XML middleware)
    const selectedModelSupportsTools = useMemo(() => {
        if (!selectedModel || !models) return false;
        const model = models.find(m => `${m.providerId}:${m.id}` === selectedModel);
        return model?.capabilities?.functionCalling === true || model?.capabilities?.functionCallingViaXml === true;
    }, [selectedModel, models]);

    // Extract provider info from selected model to check if it's ACP
    const selectedProviderInfo = useMemo(() => {
        if (!selectedModel || !models) return { providerId: null, isAcp: false };
        const model = models.find(m => `${m.providerId}:${m.id}` === selectedModel);
        if (!model) return { providerId: null, isAcp: false };
        return {
            providerId: model.providerId,
            isAcp: model.providerType === 'acp',
        };
    }, [selectedModel, models]);

    // Fetch ACP commands if the current provider is ACP
    const { commands: acpCommands } = useACPCommands(threadId ?? null, selectedProviderInfo.providerId, selectedProviderInfo.isAcp);

    // Fetch plugin commands

    // Built-in commands
    // Key on the resolved string, not `t`: react-i18next hands out a new `t`
    // identity every render, which would recreate builtInCommands -> slashPicker ->
    // break ChatComposer's memo. The string is stable across renders (same language).
    const compactCommandDescription = t('chat.compact.commandDescription');
    const builtInCommands = useMemo<BuiltInCommand[]>(() => [{ id: 'compact', description: compactCommandDescription }], [compactCommandDescription]);

    // Memoize model change handler
    const handleModelChange = useCallback(
        (value: string) => {
            setSelectedModel?.(value);
            // Clear any previous generation error when model changes
            setGenerationError(null);
        },
        [setSelectedModel]
    );

    // Stable reference for messages existence check (avoids re-triggering effect on every currentThread change)
    const messagesLength = currentThread?.messages?.length ?? 0;

    // When messages are loaded for the current thread, handle content visibility
    // Note: Scroll to bottom is now handled by VirtualizedMessageList's onInitialScrollComplete callback
    useEffect(() => {
        // Only proceed if we haven't scrolled yet and currentThread matches the URL threadId
        if (!hasScrolledRef.current && currentThread?.id === threadId && currentThread?.messages) {
            hasScrolledRef.current = true;

            // Empty thread - show content immediately (VirtualizedMessageList will handle scroll for non-empty)
            if (currentThread.messages.length === 0) {
                setThreadContentReady(true);
                setThreadContentReadyThreadId(threadId);
            }
            // For non-empty threads, VirtualizedMessageList will call onInitialScrollComplete
        }
        // Use messagesLength instead of currentThread?.messages to avoid unstable array reference dependency
        // threadContentReady is intentionally excluded - this effect sets it, shouldn't re-run when it changes
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [threadId, currentThread?.id, messagesLength]);

    // Christmas easter egg detection - check for marker in assistant messages
    useEffect(() => {
        if (!currentThread?.id || !currentThread?.messages || currentThread.messages.length === 0) return;

        // Check all assistant messages for the Christmas marker
        for (const msg of currentThread.messages) {
            if (msg.message.role !== 'assistant') continue;

            const textContent =
                msg.message.parts
                    ?.filter((part): part is TextUIPart => part.type === 'text')
                    .map(part => part.text)
                    .join('') || '';

            if (textContent.includes(CHRISTMAS_MARKER)) {
                enableChristmasForThread(currentThread.id);
                break;
            }
        }
    }, [currentThread?.id, currentThread?.messages, enableChristmasForThread]);

    // Update current thread in Christmas context when switching threads
    useEffect(() => {
        setCurrentThread(currentThread?.id ?? null);
    }, [currentThread?.id, setCurrentThread]);

    // Get or initialize thread state
    const getThreadState = useCallback((id: string) => {
        if (!threadStates.has(id)) {
            threadStates.set(id, {
                input: '',
                isLoading: false,
                attachedFiles: [],
                selectedTools: undefined, // undefined means user hasn't set tools yet, allowing auto-enable
                selectedMCPServers: [],
                reasoningEffort: 'medium',
                queuedMessages: [],
            });
        }
        return threadStates.get(id)!;
    }, []);

    // Save thread state
    const saveThreadState = useCallback(
        (
            id: string,
            state: Partial<{
                input: string;
                isLoading: boolean;
                attachedFiles: AttachmentDraft[];
                selectedTools: ExtendedToolSelectionMode;
                selectedMCPServers: string[];
                reasoningEffort: ReasoningEffort;
                queuedMessages: QueuedMessage[];
            }>
        ) => {
            const currentState = getThreadState(id);
            threadStates.set(id, { ...currentState, ...state });
        },
        [getThreadState]
    );

    // Track previous threadId to detect actual thread switches
    const prevThreadIdForStateRef = useRef<string | undefined>(undefined);
    const pendingServerLoadingSyncThreadRef = useRef<{ threadId: string } | null>(null);

    // Load thread state when threadId changes
    useEffect(() => {
        const prevThreadId = prevThreadIdForStateRef.current;
        const isThreadSwitch = prevThreadId !== threadId;
        prevThreadIdForStateRef.current = threadId;

        if (threadId) {
            // Save queuedMessages to old thread before switching
            if (isThreadSwitch && prevThreadId) {
                saveThreadState(prevThreadId, { queuedMessages: queuedMessagesRef.current });
            }

            const state = getThreadState(threadId);
            // Check if currentThread has been updated to match the new threadId
            // This is important because currentThread updates asynchronously
            const isCurrentThreadSynced = currentThread?.id === threadId;

            // Check for pending state from QuickChat expand
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const pendingState = (window as any).__pendingThreadState as
                | { threadId: string; selectedMCPServers?: string[]; selectedTools?: string[] | '__auto__' }
                | undefined;
            const hasPendingState = pendingState && pendingState.threadId === threadId;

            // Load tools from persisted thread data if available, otherwise use session state
            const persistedTools = isCurrentThreadSynced ? currentThread?.tools : undefined;
            const persistedToolsCompactView = isCurrentThreadSynced ? currentThread?.toolsCompactView : undefined;

            // Only reset input/loading/files/tools when actually switching threads
            // This prevents refetch-triggered currentThread updates from resetting localIsLoading
            // while user is in the middle of sending a message
            if (isThreadSwitch) {
                // Load reasoningEffort from session state on thread switch
                // (persisted effort from currentThread will be applied by a separate ref-guarded effect)
                setReasoningEffort(state.reasoningEffort ?? 'medium');
                setInput(state.input);
                // Loading-state priority: the SWR snapshot's isGenerating first. It is
                // kept live app-wide — <ThreadGenerationCacheSync /> patches it on every
                // thread_generating event and on the WS connect-time generating_snapshot —
                // unlike threadStates.isLoading, which only updates while a Chat listener
                // is mounted (a completion landing while the user is on the home screen
                // never reaches it). Heal the session record from the snapshot so the two
                // sources can't fight later. Session state is only the fallback when the
                // snapshot hasn't arrived yet (pending sync parks until it does).
                const serverIsGenerating = isCurrentThreadSynced ? currentThread?.isGenerating : undefined;
                pendingServerLoadingSyncThreadRef.current = isCurrentThreadSynced ? null : { threadId };
                setLocalIsLoading(serverIsGenerating ?? state.isLoading);
                if (serverIsGenerating !== undefined && serverIsGenerating !== state.isLoading) {
                    saveThreadState(threadId, { isLoading: serverIsGenerating });
                }
                setAttachedFiles(state.attachedFiles);

                // Apply pending state from QuickChat if available, otherwise use saved/default
                if (hasPendingState) {
                    // Apply MCP servers from QuickChat
                    if (pendingState.selectedMCPServers) {
                        setSelectedMCPServers(pendingState.selectedMCPServers);
                        saveThreadState(threadId, { selectedMCPServers: pendingState.selectedMCPServers });
                    } else {
                        setSelectedMCPServers(state.selectedMCPServers ?? []);
                    }
                    // Apply tools from QuickChat
                    if (pendingState.selectedTools !== undefined) {
                        setSelectedTools(pendingState.selectedTools);
                        saveThreadState(threadId, { selectedTools: pendingState.selectedTools });
                        userHasModifiedToolsRef.current = true;
                    } else {
                        // Prefer persisted tools from database, then session state, then default
                        setSelectedTools(persistedTools ?? state.selectedTools ?? getDefaultToolSelection());
                        userHasModifiedToolsRef.current = persistedTools !== undefined || state.selectedTools !== undefined;
                    }
                    // Clear pending state after applying
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    delete (window as any).__pendingThreadState;
                } else {
                    // Prefer persisted tools from database, then session state, then default from settings
                    setSelectedTools(persistedTools ?? state.selectedTools ?? getDefaultToolSelection());
                    setSelectedMCPServers(state.selectedMCPServers ?? []);
                    // If thread has persisted or saved tools state, mark as user-modified to prevent auto-switch
                    userHasModifiedToolsRef.current = persistedTools !== undefined || state.selectedTools !== undefined;
                }

                // Load tools compact view preference from database
                if (persistedToolsCompactView !== undefined) {
                    setToolsCompactView(persistedToolsCompactView);
                }

                // Restore queuedMessages from new thread's state
                setQueuedMessages(state.queuedMessages ?? []);
            }
        } else {
            // Save queuedMessages to old thread before clearing
            if (isThreadSwitch && prevThreadId) {
                saveThreadState(prevThreadId, { queuedMessages: queuedMessagesRef.current });
            }
            setInput('');
            setLocalIsLoading(false);
            setAttachedFiles([]);
            setSelectedTools(getDefaultToolSelection());
            setToolsCompactView(false);
            setSelectedMCPServers([]);
            userHasModifiedToolsRef.current = false;
            setReasoningEffort('medium');
            setQueuedMessages([]);
            pendingServerLoadingSyncThreadRef.current = null;
        }
    }, [
        threadId,
        getThreadState,
        saveThreadState,
        currentThread?.id,
        currentThread?.messages?.length,
        currentThread?.tools,
        currentThread?.toolsCompactView,
        currentThread?.isGenerating,
        getDefaultToolSelection,
    ]);

    useEffect(() => {
        if (!threadId || currentThread?.id !== threadId) return;
        const pending = pendingServerLoadingSyncThreadRef.current;
        if (pending?.threadId !== threadId) return;

        pendingServerLoadingSyncThreadRef.current = null;
        // Apply the snapshot that wasn't available at switch time. It's trustworthy:
        // <ThreadGenerationCacheSync /> keeps the cached isGenerating flag patched from
        // WS events app-wide, and any live thread_generating event for this thread
        // clears the pending ref before we could overwrite fresher state.
        const serverIsGenerating = currentThread.isGenerating ?? false;
        setLocalIsLoading(serverIsGenerating);
        setIsLoading(serverIsGenerating);
        saveThreadState(threadId, { isLoading: serverIsGenerating });
    }, [threadId, currentThread?.id, currentThread?.isGenerating, setIsLoading, saveThreadState]);

    // Composer prefill from `alma://compose?...` deep links. The atom carries
    // a monotonic token so a fresh signal always re-fires even when the text
    // payload happens to repeat. Declared after the thread-switch effect so
    // it wins the setInput race when both fire in the same commit (e.g. user
    // clicks a link that targets a different thread).
    const [composerPrefill, setComposerPrefill] = useAtom(composerPrefillAtom);
    const consumedPrefillTokenRef = useRef<number | null>(null);
    useEffect(() => {
        if (!composerPrefill) return;
        if (consumedPrefillTokenRef.current === composerPrefill.token) return;
        consumedPrefillTokenRef.current = composerPrefill.token;
        if (composerPrefill.autoSubmit) {
            // Fire the prefilled text straight through sendMessage instead of
            // parking it in the composer. Route via pendingPromptContentRef (the
            // same handshake the new-chat hero uses) so we don't race the input
            // state, and defer so sendMessageRef points at the latest closure.
            pendingPromptContentRef.current = composerPrefill.text;
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    sendMessageRef.current();
                });
            });
        } else {
            setInput(composerPrefill.text);
        }
        setComposerPrefill(null);
    }, [composerPrefill, setComposerPrefill]);

    // Pending Appshot — bound below (after handleFileSelect is in scope).
    const [pendingAppshot, setPendingAppshot] = useAtom(pendingAppshotAtom);
    const [appshotHiddenContexts, setAppshotHiddenContexts] = useAtom(appshotHiddenContextsAtom);
    const consumedAppshotTokenRef = useRef<number | null>(null);

    // Pending element pick from the preview browser — bound below too.
    const [pendingElementPick, setPendingElementPick] = useAtom(pendingElementPickAtom);
    const [elementPickHiddenContexts, setElementPickHiddenContexts] = useAtom(elementPickHiddenContextsAtom);
    const consumedElementPickTokenRef = useRef<number | null>(null);

    // Track if we've already applied persisted reasoning effort / tools for this thread
    const appliedPersistedReasoningForThreadRef = useRef<string | null>(null);
    // Track if we've already applied persisted tools for this thread to avoid re-applying on every currentThread update
    const appliedPersistedToolsForThreadRef = useRef<string | null>(null);

    // Separate effect to apply persisted tools when currentThread loads for the first time
    // This handles the case where currentThread?.tools loads after the initial thread switch
    useEffect(() => {
        // Only apply if:
        // 1. We have a threadId and currentThread is synced
        // 2. We haven't already applied persisted tools for this thread
        // 3. currentThread has tools data or toolsCompactView data
        if (threadId && currentThread?.id === threadId && appliedPersistedToolsForThreadRef.current !== threadId) {
            // Apply tools if available
            if (currentThread?.tools !== undefined && currentThread?.tools !== null) {
                appliedPersistedToolsForThreadRef.current = threadId;
                setSelectedTools(currentThread.tools);
                saveThreadState(threadId, { selectedTools: currentThread.tools });
                userHasModifiedToolsRef.current = true;
            }
            // Apply toolsCompactView if available
            if (currentThread?.toolsCompactView !== undefined && currentThread?.toolsCompactView !== null) {
                appliedPersistedToolsForThreadRef.current = threadId;
                setToolsCompactView(currentThread.toolsCompactView);
            }
        }
    }, [threadId, currentThread?.id, currentThread?.tools, currentThread?.toolsCompactView, saveThreadState]);

    // Separate effect to apply persisted reasoning effort when currentThread loads for the first time
    useEffect(() => {
        if (threadId && currentThread?.id === threadId && appliedPersistedReasoningForThreadRef.current !== threadId) {
            const persistedEffort = currentThread?.reasoningEffort as ReasoningEffort | undefined;
            if (persistedEffort !== undefined && persistedEffort !== null) {
                appliedPersistedReasoningForThreadRef.current = threadId;
                setReasoningEffort(persistedEffort);
                saveThreadState(threadId, { reasoningEffort: persistedEffort });
            }
        }
    }, [threadId, currentThread?.id, currentThread?.reasoningEffort, saveThreadState]);

    // Reset ref guards when switching to a new thread
    useEffect(() => {
        if (threadId !== appliedPersistedToolsForThreadRef.current) {
            appliedPersistedToolsForThreadRef.current = null;
        }
        if (threadId !== appliedPersistedReasoningForThreadRef.current) {
            appliedPersistedReasoningForThreadRef.current = null;
        }
    }, [threadId]);

    useEffect(() => {
        setGenerationError(null);
    }, [threadId]);

    // Fetch context usage when thread changes or model changes
    const hasMessages = (currentThread?.messages?.length ?? 0) > 0;
    const contextUsageKey = useMemo(
        () => (threadId && selectedModel && hasMessages ? ['context-usage', threadId, selectedModel] : null),
        [threadId, selectedModel, hasMessages]
    );

    const { data: contextUsageData } = useSWR<{ usagePercent: number; totalTokens: number; contextWindow: number }>(
        contextUsageKey,
        () => chatApiClient.getThreadContextUsage(threadId!, selectedModel),
        { revalidateOnFocus: false, dedupingInterval: 5000 }
    );

    // Update contextUsage state when SWR data changes
    useEffect(() => {
        if (contextUsageData) {
            setContextUsage({
                usagePercent: contextUsageData.usagePercent,
                totalTokens: contextUsageData.totalTokens,
                contextWindow: contextUsageData.contextWindow,
            });
        } else if (!contextUsageKey) {
            setContextUsage(null);
        }
    }, [contextUsageData, contextUsageKey]);

    // Focus input when component mounts
    useEffect(() => {
        if (textAreaRef.current) {
            textAreaRef.current.focus();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [textAreaRef.current]);

    useEffect(() => {
        // Focus input when currentThread becomes available
        if (currentThread && textAreaRef.current) {
            // Delay focus to wait for thread transition animation to complete
            const timer = setTimeout(() => {
                textAreaRef.current?.focus();
            }, 50);
            return () => clearTimeout(timer);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentThread?.id]);

    // Focus input when fileQuote is set
    useEffect(() => {
        if (fileQuote && textAreaRef.current) {
            textAreaRef.current.focus();
        }
    }, [fileQuote]);

    // Handle input changes and save to thread state
    const handleInputChange = useCallback(
        (value: string) => {
            setInput(value);
            if (threadId) {
                saveThreadState(threadId, { input: value });
            }

            // Detect "@" trigger for workspace files picker
            // Only trigger when "@" is at start or after whitespace, and there's a workspace with files
            const atMatch = value.match(/(?:^|\s)@(\S*)$/);
            if (atMatch && workspaceId && fileTree.length > 0) {
                setFilesSearchValue(atMatch[1] || '');
                setFilesPickerOpen(true);
            } else {
                setFilesPickerOpen(false);
                setFilesSearchValue('');
            }
        },
        [threadId, saveThreadState, workspaceId, fileTree.length]
    );

    const handleSkillsChange = useCallback(
        async (skillIds: SkillSelectionMode) => {
            if (threadId) {
                await chatThreadManager.updateThread(threadId, { skillIds });
            }
        },
        [threadId]
    );

    // Slash-command picker: ChatComposer owns the mechanics (trigger detection,
    // popup, plugin command execution, trigger-text cleanup, skill-token
    // toggling); this config only defines what submit means on the thread page.
    const slashPicker = useMemo<SlashPickerConfig>(
        () => ({
            acpCommands,
            builtInCommands,
            onSubmitContent: content => {
                // Store the content in ref for immediate use by sendMessage,
                // then auto-submit once the UI has the new value
                pendingPromptContentRef.current = content;
                setInput(content);
                setTimeout(() => {
                    const form = document.querySelector('form[data-slot="prompt-input"]');
                    if (form) {
                        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                    }
                }, 50);
            },
        }),
        [acpCommands, builtInCommands]
    );

    // Handle file selection from workspace files picker
    const handleWorkspaceFileSelect = useCallback(
        (filePath: string) => {
            // Remove the "@" trigger text and insert file reference
            const baseInput = input.replace(/(?:^|\s)@\S*$/, '').trim();
            const fileRef = `@${filePath}`;
            const finalContent = baseInput ? `${baseInput} ${fileRef} ` : `${fileRef} `;

            setInput(finalContent);
            setFilesPickerOpen(false);
            setFilesSearchValue('');

            // Save to thread state
            if (threadId) {
                saveThreadState(threadId, { input: finalContent });
            }
        },
        [input, threadId, saveThreadState]
    );

    const handleBranchRequest = useCallback(
        async (messageId: string) => {
            const thread = currentThreadRef.current;
            if (!thread) return;
            try {
                const newThread = await chatThreadManager.branchThreadFromMessage(thread, messageId);
                if (newThread) {
                    navigate(`/chat/${newThread.id}`);
                }
            } catch (error) {
                console.error('Failed to create branch:', error);
            }
        },
        [navigate]
    );

    // Handle rollback request from message menu
    const handleRollbackRequest = useCallback(async (messageId: string, mode: 'files-only' | 'files-and-messages') => {
        try {
            const result = await chatApiClient.rollbackMessage(messageId, mode);
            if (!result.success) {
                console.error('Rollback failed:', result.error);
            }
            // If mode is 'files-and-messages', the messages will be updated via WebSocket broadcast
        } catch (error) {
            console.error('Failed to rollback:', error);
        }
    }, []);

    // Handle file upload
    const handleFileSelect = useCallback(
        (file: File, dataUrl?: string, mediaType?: string, filePath?: string) => {
            const actualMediaType = mediaType || file.type || 'application/octet-stream';
            const newAttachment = { file, dataUrl, mediaType: actualMediaType, filePath };
            setAttachedFiles(prev => {
                const newFiles = [...prev, newAttachment];
                if (threadId) {
                    saveThreadState(threadId, { attachedFiles: newFiles });
                }
                return newFiles;
            });
        },
        [threadId, saveThreadState]
    );

    // Handle image paste from textarea - stable callback to avoid re-renders
    const handleImagePaste = useCallback(
        (file: File, dataUrl: string) => {
            handleFileSelect(file, dataUrl, file.type || 'image/png');
        },
        [handleFileSelect]
    );

    // Pending Appshot: when the user fires the double-modifier hotkey,
    // useAppshotShortcut() pushes the capture into pendingAppshotAtom. We
    // attach the screenshot as a normal composer attachment and stash the
    // AX text in a hidden map keyed by imagePath — the user only ever sees
    // the image chip. At submit time sendMessage() reads the context back
    // and injects it as an <appshot>...</appshot> block, then clears it.
    useEffect(() => {
        if (!pendingAppshot) return;
        if (consumedAppshotTokenRef.current === pendingAppshot.token) return;
        consumedAppshotTokenRef.current = pendingAppshot.token;

        const shot = pendingAppshot;
        (async () => {
            try {
                const fileUrl = 'file://' + shot.imagePath;
                const r = await window.systemFile?.readAsDataUrl?.(fileUrl);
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

                // Stash the context always (icon for badging + axText for
                // the invisible hidden block). axText may be empty if AX
                // didn't yield anything, but we still want the chip badge.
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

    // Pending element pick: the user clicked an element in the preview
    // browser's inspect mode and typed what should change in the in-page
    // panel. Auto-submit their message with the element's location riding
    // invisibly as a <picked-element>...</picked-element> block — no
    // screenshot, and no second trip through the composer.
    useEffect(() => {
        if (!pendingElementPick) return;
        if (consumedElementPickTokenRef.current === pendingElementPick.token) return;
        consumedElementPickTokenRef.current = pendingElementPick.token;

        const pick = pendingElementPick;
        setPendingElementPick(null);

        // `content` = the full submitted message (provenance block + the card
        // marker); `summary` = a plain-text fallback for the no-model case.
        const { content, summary } = buildElementPickMessage(pick.payload);
        if (!content) return;

        // No model selected yet: don't silently drop the edits — surface the
        // requests in the composer so the user can pick a model and send.
        if (!selectedModel) {
            handleInputChange(summary);
            textAreaRef.current?.focus();
            toast.error('Select a model first, then send your edits.');
            return;
        }

        // The user already hit "Send" in the in-page panel, so submit straight
        // away. ChatMessageCard strips the <picked-element> block and renders
        // the card marker as a rich element card in the user bubble.
        pendingPromptContentRef.current = content;
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                sendMessageRef.current();
            });
        });
    }, [pendingElementPick, setPendingElementPick, selectedModel, handleInputChange]);

    // Handle file removal
    const handleRemoveFile = useCallback(
        (index: number) => {
            const removed = attachedFiles[index];
            const newFiles = attachedFiles.filter((_, i) => i !== index);
            setAttachedFiles(newFiles);
            if (threadId) {
                saveThreadState(threadId, { attachedFiles: newFiles });
            }
            // Drop any appshot context bound to that attachment so the next
            // submit doesn't carry a stale AX payload.
            const path = removed?.filePath;
            if (path) {
                setAppshotHiddenContexts(prev => {
                    if (!(path in prev)) return prev;
                    const next = { ...prev };
                    delete next[path];
                    return next;
                });
                setElementPickHiddenContexts(prev => {
                    if (!(path in prev)) return prev;
                    const next = { ...prev };
                    delete next[path];
                    return next;
                });
            }
        },
        [attachedFiles, threadId, saveThreadState, setAppshotHiddenContexts, setElementPickHiddenContexts]
    );

    const handleSelectedToolsChange = useCallback(
        (tools: ExtendedToolSelectionMode) => {
            userHasModifiedToolsRef.current = true;
            // Mark that we've handled tools for this thread to prevent persisted tools from overwriting
            if (threadId) {
                appliedPersistedToolsForThreadRef.current = threadId;
            }
            const toolsToSave =
                tools === AUTO_TOOL_SELECTION
                    ? AUTO_TOOL_SELECTION
                    : (() => {
                          // Sort built-in tools, keep MCP tools at the end
                          const builtInTools = tools.filter(t => !t.includes('__')) as ToolKey[];
                          const mcpTools = tools.filter(t => t.includes('__'));
                          return [...sortToolKeys(builtInTools), ...mcpTools];
                      })();

            setSelectedTools(toolsToSave);
            if (threadId) {
                saveThreadState(threadId, { selectedTools: toolsToSave });
                // Persist to database
                chatThreadManager.updateThread(threadId, { tools: toolsToSave });
                // Update SWR cache to ensure the tools are persisted across thread switches
                globalMutate(
                    `thread-${threadId}`,
                    (currentData: ChatThreadWithMessages | undefined) => {
                        if (!currentData) return currentData;
                        return { ...currentData, tools: toolsToSave };
                    },
                    { revalidate: false }
                );
            }
        },
        [threadId, saveThreadState, globalMutate]
    );

    const handleToolsCompactViewChange = useCallback(
        (value: boolean) => {
            setToolsCompactView(value);
            if (threadId) {
                // Persist to database
                chatThreadManager.updateThread(threadId, { toolsCompactView: value });
                // Update SWR cache
                globalMutate(
                    `thread-${threadId}`,
                    (currentData: ChatThreadWithMessages | undefined) => {
                        if (!currentData) return currentData;
                        return { ...currentData, toolsCompactView: value };
                    },
                    { revalidate: false }
                );
            }
        },
        [threadId, globalMutate]
    );

    const handleSelectedMCPServersChange = useCallback(
        (serverIds: string[]) => {
            setSelectedMCPServers(serverIds);
            if (threadId) {
                saveThreadState(threadId, { selectedMCPServers: serverIds });
            }

            // Clean up selectedTools to remove MCP tools from disabled servers
            if (selectedTools !== AUTO_TOOL_SELECTION && Array.isArray(selectedTools)) {
                const serverIdSet = new Set(serverIds);
                const cleanedTools = selectedTools.filter(tool => {
                    // Keep built-in tools (no __ in the name)
                    if (!tool.includes('__')) return true;
                    // For MCP tools (serverName__toolName), check if server is enabled
                    const serverName = tool.split('__')[0];
                    return serverIdSet.has(serverName);
                });

                if (cleanedTools.length !== selectedTools.length) {
                    setSelectedTools(cleanedTools);
                    if (threadId) {
                        saveThreadState(threadId, { selectedTools: cleanedTools });
                    }
                }
            }
        },
        [threadId, saveThreadState, selectedTools]
    );

    // Auto-enable auto tool selection when switching to a model that supports tools
    // But only if the user's default setting is not 'none'
    useEffect(() => {
        const justGainedToolSupport = selectedModelSupportsTools && !prevModelSupportedToolsRef.current;
        prevModelSupportedToolsRef.current = selectedModelSupportsTools;

        // Skip auto-enable if user's default setting is 'none' (they explicitly want no tools)
        const defaultSetting = settings?.chat?.defaultToolSelection ?? 'auto';
        if (defaultSetting === 'none') {
            return;
        }

        // Auto-enable if: model supports tools AND (user hasn't modified OR just switched from non-tool model)
        // AND current selection is empty array
        if (selectedModelSupportsTools && Array.isArray(selectedTools) && selectedTools.length === 0) {
            if (!userHasModifiedToolsRef.current || justGainedToolSupport) {
                setSelectedTools(AUTO_TOOL_SELECTION);
                if (threadId) {
                    saveThreadState(threadId, { selectedTools: AUTO_TOOL_SELECTION });
                }
            }
        }
    }, [selectedModelSupportsTools, selectedTools, threadId, saveThreadState, settings?.chat?.defaultToolSelection]);

    const handleReasoningEffortChange = useCallback(
        (effort: ReasoningEffort) => {
            setReasoningEffort(effort);
            // Mark as applied so the persisted-effort effect won't override this user choice
            if (threadId) {
                appliedPersistedReasoningForThreadRef.current = threadId;
                saveThreadState(threadId, { reasoningEffort: effort });
                // Persist to database
                chatThreadManager.updateThread(threadId, { reasoningEffort: effort });
            }
        },
        [threadId, saveThreadState]
    );

    const handleIncognitoChange = useCallback(
        async (value: boolean) => {
            if (threadId) {
                await chatThreadManager.updateThread(threadId, { isIncognito: value });
            }
        },
        [threadId]
    );

    const handleArtifactsChange = useCallback(
        async (value: boolean) => {
            if (threadId) {
                await chatThreadManager.updateThread(threadId, { enableArtifacts: value });
            }
        },
        [threadId]
    );

    const handleWorkspaceChange = useCallback(
        async (workspaceId: string | null) => {
            if (threadId) {
                await chatThreadManager.updateThread(threadId, { workspaceId });
            }
        },
        [threadId]
    );

    const handleUseWorktreeChange = useCallback(
        async (value: boolean) => {
            if (threadId) {
                // Server-side updateThread merges metadata, so this won't clobber other keys
                await chatThreadManager.updateThread(threadId, { metadata: { useWorktree: value } });
            }
        },
        [threadId]
    );

    // Handle loading state changes and save to thread state
    const handleIsLoadingChange = useCallback(
        (loading: boolean) => {
            setLocalIsLoading(loading);
            setIsLoading(loading);
            if (threadId) {
                saveThreadState(threadId, { isLoading: loading });
            }
        },
        [threadId, setIsLoading, saveThreadState]
    );

    // Handle edit request from message card
    const handleEditRequest = useCallback(
        ({ text, messageId, fileParts }: { text: string; messageId: string; fileParts?: FileUIPart[] }) => {
            handleInputChange(text);
            setEditingTargetId(messageId);

            const restoredAttachments = filePartsToAttachments(fileParts ?? []);
            setAttachedFiles(restoredAttachments);
            if (threadId) {
                saveThreadState(threadId, { attachedFiles: restoredAttachments });
            }

            // Focus input for editing and adjust height to content
            setTimeout(() => {
                textAreaRef.current?.focus();
                // Move caret to end
                const el = textAreaRef.current;
                if (el) {
                    const len = el.value.length;
                    el.setSelectionRange(len, len);
                    // Adjust height to fit the message content
                    el.adjustToContent?.();
                }
            }, 0);
        },
        [handleInputChange, threadId, saveThreadState]
    );

    // Handle retry start from message card
    const handleRetryStart = useCallback(
        (messageId: string) => {
            // Tell the thread state ledger this message is being regenerated —
            // its upcoming removal (before the replacement broadcasts) is
            // expected, so the VanishGuard must not resurrect it mid-retry.
            if (messageId) {
                markPendingReplacement(messageId);
            }
            setRetryingMessageId(messageId);
            handleIsLoadingChange(true);
        },
        [handleIsLoadingChange]
    );

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const handleViewExtractedSkill = useCallback((_skillId: string) => {
        // Open the settings window to the skills tab
        if (window.settingsWindow) {
            window.settingsWindow.open('skills').catch(console.error);
        }
    }, []);

    useEffect(() => {
        const inputContainer = inputContainerRef.current;
        if (!inputContainer) return;

        const height = inputContainer.getBoundingClientRect().height;
        setInputHeight(height);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inputContainerRef.current]);

    // Monitor input container height
    useEffect(() => {
        const inputContainer = inputContainerRef.current;
        if (!inputContainer) return;

        const resizeObserver = new ResizeObserver(() => {
            // Use getBoundingClientRect for accurate border-box height
            const height = inputContainer.getBoundingClientRect().height;
            setInputHeight(height);
        });

        resizeObserver.observe(inputContainer);
        return () => resizeObserver.disconnect();
    }, []);

    // Handle textarea height changes (from drag resize)
    const handleTextareaHeightChange = useCallback(() => {
        // Defer to next frame to ensure DOM has updated
        requestAnimationFrame(() => {
            const inputContainer = inputContainerRef.current;
            if (inputContainer) {
                setInputHeight(inputContainer.getBoundingClientRect().height);
            }
        });
    }, []);

    // Note: Scroll handling is now done via VirtualizedMessageList's onScroll callback
    // which calls handleVirtualizedScroll

    useEffect(() => {
        if (!threadId) return;

        const unsubscribeThreads = chatThreadManager.addListener((message: BroadcastMessage) => {
            if (message.type === 'thread_generating') {
                const threadData = message.data as ChatThread & { reason?: string };
                // reason:'reset' = a state-sync broadcast (e.g. Stop pressed on an
                // idle thread to unstick a stale button), NOT a turn ending.
                // Completion-type side effects below must skip it — a bare false
                // once cleared the regenerate UI ~50ms after retry start.
                const isTurnTransition = threadData.reason !== 'reset';
                // Always update threadStates for any thread's generation status
                // This ensures we have accurate state when switching back to that thread
                saveThreadState(threadData.id, { isLoading: threadData.isGenerating });
                // Clear the image placeholder for whichever thread finished generating,
                // even if it's not the currently viewed one — otherwise switching away
                // during image generation leaves the placeholder stuck forever.
                if (!threadData.isGenerating && isTurnTransition) {
                    setImageGeneratingThreadId(prev => (prev === threadData.id ? null : prev));
                }

                // Release a one-shot Skills-toolbar pin now that generation has
                // finished — the skill was used this turn, so drop the pin back
                // to the default (Auto) selection instead of keeping it active
                // for every subsequent message. Runs for any finished thread (not
                // just the visible one) so a pin set on a backgrounded thread also
                // releases.
                if (!threadData.isGenerating && isTurnTransition && pendingSkillReleaseRef.current.has(threadData.id)) {
                    pendingSkillReleaseRef.current.delete(threadData.id);
                    const releasedSkillSelection = getDefaultSkillSelectionRef.current();
                    void chatThreadManager.updateThread(threadData.id, { skillIds: releasedSkillSelection });
                    globalMutate(
                        `thread-${threadData.id}`,
                        (currentData: ChatThreadWithMessages | undefined) => (currentData ? { ...currentData, skillIds: releasedSkillSelection } : currentData),
                        { revalidate: false }
                    );
                }

                if (threadData.id !== threadId) return;
                // Live WS truth supersedes any parked SWR-snapshot sync — without this,
                // a stale snapshot arriving later could overwrite the fresh state.
                pendingServerLoadingSyncThreadRef.current = null;
                handleIsLoadingChange(threadData.isGenerating);
                // Clear only stage/message indicators when generation ends
                // Keep selectedTools/selectedSkills and retrievedMemories until metadata is updated
                // (they will be reset when next generation starts via progress events)
                if (!threadData.isGenerating && isTurnTransition) {
                    setToolAnalysisStage(null);
                    setToolAnalysisMessage(null);
                    setSkillAnalysisStage(null);
                    setSkillAnalysisMessage(null);
                    setMemoryRetrievalStage(null);
                    setMemoryRetrievalMessage(null);
                    // Clear retryingMessageId when generation completes.
                    // For streaming chat, the message tree branch mechanism normally removes
                    // the retried message, triggering the useEffect clear. But for non-streaming
                    // flows (e.g., image generation), the message stays in the active path,
                    // so we must clear it here to avoid permanently hiding the new response.
                    setRetryingMessageId(prev => {
                        if (prev) clearPendingReplacement(prev);
                        return null;
                    });
                }
            } else if (message.type === 'generation_error' || message.type === 'error') {
                const errorData = message.data as GenerationErrorData;
                // Always update threadStates for any thread's generation error
                if (errorData.threadId) {
                    // Generation failed → the skill wasn't used, so cancel the
                    // pending release and leave the pin in place for a retry.
                    pendingSkillReleaseRef.current.delete(errorData.threadId);
                    saveThreadState(errorData.threadId, { isLoading: false });
                    // Clear the image placeholder for the failed thread even when
                    // it's not the currently viewed one
                    setImageGeneratingThreadId(prev => (prev === errorData.threadId ? null : prev));
                }
                if (errorData.threadId && errorData.threadId !== threadId) return;
                const errorText = errorData.error?.trim() ? errorData.error : t('errors.generationError');
                console.error('Generation error:', errorText);
                setGenerationError({ ...errorData, error: errorText });
                handleIsLoadingChange(false);
                // Clear retryingMessageId on error to avoid hiding all messages permanently
                // (and re-arm VanishGuard protection for the surviving old version).
                setRetryingMessageId(prev => {
                    if (prev) clearPendingReplacement(prev);
                    return null;
                });
                // Clear tool analysis, skill analysis and memory retrieval state on error
                setToolAnalysisStage(null);
                setToolAnalysisMessage(null);
                setToolAnalysisSelectedTools([]);
                setSkillAnalysisStage(null);
                setSkillAnalysisMessage(null);
                setSkillAnalysisSelectedSkills([]);
                setMemoryRetrievalStage(null);
                setMemoryRetrievalMessage(null);
                setRetrievedMemories([]);
            } else if (message.type === 'generating_snapshot') {
                // Authoritative reconcile pushed by the server on WS (re)connect —
                // thread_generating events broadcast while disconnected (page reload,
                // dropped socket) are lost forever, so trust the snapshot completely.
                const ids = new Set((message.data as { ids?: string[] })?.ids ?? []);
                threadStates.forEach((st, id) => {
                    if (st.isLoading !== ids.has(id)) {
                        saveThreadState(id, { isLoading: ids.has(id) });
                    }
                });
                if (threadId) {
                    pendingServerLoadingSyncThreadRef.current = null;
                    handleIsLoadingChange(ids.has(threadId));
                }
            } else if (message.type === 'image_generating') {
                // Record which thread is generating regardless of the current view,
                // so the placeholder follows the correct thread on switches
                const imgData = message.data as { threadId: string };
                setImageGeneratingThreadId(imgData.threadId);
            } else if (message.type === 'tool_analysis_progress') {
                const progressData = message.data as ToolAnalysisProgressData;
                if (progressData.threadId !== threadId) return;
                setToolAnalysisStage(progressData.stage);
                setToolAnalysisMessage(progressData.message);
                setToolAnalysisSelectedTools(progressData.selectedTools ?? []);
            } else if (message.type === 'skill_analysis_progress') {
                const progressData = message.data as SkillAnalysisProgressData;
                if (progressData.threadId !== threadId) return;
                setSkillAnalysisStage(progressData.stage);
                setSkillAnalysisMessage(progressData.message);
                setSkillAnalysisSelectedSkills(progressData.selectedSkills ?? []);
            } else if (message.type === 'memory_retrieval_progress') {
                const progressData = message.data as MemoryRetrievalProgressData;
                if (progressData.threadId !== threadId) return;
                setMemoryRetrievalStage(progressData.stage);
                setMemoryRetrievalMessage(progressData.message);
                setRetrievedMemories(progressData.retrievedMemories ?? []);
            } else if (message.type === 'skill_extraction_progress') {
                const progressData = message.data as SkillExtractionProgressData;
                if (progressData.threadId !== threadId) return;
                setSkillExtractionByMessageId(prev => {
                    const next = new Map(prev);
                    next.set(progressData.messageId, {
                        stage: progressData.stage,
                        message: progressData.message,
                        extractedSkill: progressData.extractedSkill,
                    });
                    return next;
                });
            } else if (message.type === 'context_compaction_started') {
                // Handle context compaction started
                const startData = message.data as { threadId: string; messageCount: number };
                if (startData.threadId !== threadId) return;
                setIsCompacting(true);
                setCompactionInfo(null);
            } else if (message.type === 'context_compacted') {
                // Handle context compaction completed
                const compactionData = message.data as {
                    threadId: string;
                    originalTokens: number;
                    compactedTokens: number;
                    compactedMessageCount: number;
                    success: boolean;
                };
                if (compactionData.threadId !== threadId) return;
                setIsCompacting(false);
                if (compactionData.success && compactionData.compactedMessageCount > 0) {
                    setCompactionInfo({
                        compactedCount: compactionData.compactedMessageCount,
                        savedTokens: compactionData.originalTokens - compactionData.compactedTokens,
                    });
                    // Refresh context usage to reflect the compaction
                    globalMutate(['context-usage', threadId, selectedModel]);
                    // Auto-hide compaction info after 5 seconds
                    setTimeout(() => setCompactionInfo(null), 5000);
                }
            } else if (message.type === 'context_usage_update') {
                // Handle context usage update
                const usageData = message.data as {
                    threadId: string;
                    usagePercent: number;
                    totalTokens: number;
                    contextWindow: number;
                };
                if (usageData.threadId !== threadId) return;
                setContextUsage({
                    usagePercent: usageData.usagePercent,
                    totalTokens: usageData.totalTokens,
                    contextWindow: usageData.contextWindow,
                });
            } else if (message.type === 'generation_completed') {
                // Safety net: if thread_generating with isGenerating=false was missed,
                // use generation_completed as a fallback to reset loading state
                const completedData = message.data as { threadId: string };
                if (completedData.threadId !== threadId) return;
                // Small delay to let the primary thread_generating event arrive first
                setTimeout(() => {
                    const cachedState = getThreadState(threadId);
                    if (cachedState?.isLoading) {
                        console.warn('[Chat] generation_completed safety net: resetting loading state');
                        handleIsLoadingChange(false);
                        saveThreadState(threadId, { isLoading: false });
                    }
                }, 500);
            } else if (message.type === 'todo_update') {
                // Handle todo list update
                const todoData = message.data as {
                    threadId: string | null;
                    todos: Array<{ content: string; activeForm?: string; status: 'pending' | 'in_progress' | 'completed'; updatedAt: string }>;
                };
                if (todoData.threadId !== threadId) return;
                updateTodos(todoData.todos);
            } else if (message.type === 'plan_update') {
                handlePlanUpdate(message.data as PlanUpdateBroadcast);
            }
        });

        return () => {
            unsubscribeThreads();
        };
    }, [threadId, handleIsLoadingChange, saveThreadState, getThreadState, t, updateTodos, handlePlanUpdate, globalMutate, selectedModel]);

    // Clear retryingMessageId when the message is no longer in the thread (replaced by new response)
    useEffect(() => {
        if (!retryingMessageId || !currentThread) return;
        const messageStillExists = currentThread.messages.some(m => m.id === retryingMessageId);
        if (!messageStillExists) {
            // NOTE: deliberately NOT clearPendingReplacement here — this effect
            // runs in the same commit as (and BEFORE, child-first) ChatLayout's
            // VanishGuard; clearing now would strip the exemption exactly when
            // the guard evaluates this removal. Completion/error handlers clear
            // it once the turn settles, and the ledger entry self-expires.
            setRetryingMessageId(null);
        }
    }, [retryingMessageId, currentThread]);

    // Listen for live coding share code event
    useEffect(() => {
        if (!window.liveCodingWindow?.onShareCodeReceived) return;
        const unsubscribe = window.liveCodingWindow.onShareCodeReceived((code: string) => {
            // Insert the code as a strudel code block
            const codeBlock = '```strudel\n' + code + '\n```';
            setInput(prev => (prev ? prev + '\n\n' + codeBlock : codeBlock));
        });
        return unsubscribe;
    }, []);

    // Track streaming files from Write tool calls during generation
    // This effect watches for Write tool parts with streaming input and updates the artifact workspace
    // Throttled to reduce re-renders during rapid streaming updates
    const lastAutoSelectedFileRef = useRef<string | null>(null);
    const lastStreamingUpdateRef = useRef<{ [toolCallId: string]: { contentLength: number; time: number } }>({});
    const STREAMING_UPDATE_THROTTLE_MS = 50; // Throttle updates to max 20 per second for smooth streaming
    const STREAMING_UPDATE_MIN_CHARS = 30; // Update frequently for real-time feel

    // Reset streaming file tracking when thread changes to prevent stale auto-selection
    useEffect(() => {
        lastAutoSelectedFileRef.current = null;
        lastStreamingUpdateRef.current = {};
    }, [currentThread?.id]);

    useEffect(() => {
        // Enable streaming file detection for any thread with a workspace (artifact or regular)
        if (!workspaceId) {
            return;
        }

        const messages = currentThread?.messages;
        if (!messages || messages.length === 0) {
            return;
        }

        // Get the last assistant message
        const lastAssistantMessage = [...messages].reverse().find(m => m.message.role === 'assistant');
        if (!lastAssistantMessage) {
            return;
        }

        const parts = lastAssistantMessage.message.parts;
        if (!parts) {
            return;
        }

        const now = Date.now();

        // Find Write tool parts
        for (const part of parts) {
            if (!isToolUIPart(part)) continue;

            const toolPart = part as ToolUIPart;
            // Check if this is a Write tool - the type is formatted as 'tool-{toolName}'
            const toolName = toolPart.type.replace(/^tool-/, '');
            if (toolName !== 'Write') continue;

            // Parse the input to get file_path and content
            const input = toolPart.input as { file_path?: string; content?: string } | undefined;
            if (!input || typeof input.file_path !== 'string') continue;

            const filePath = input.file_path;
            const content = typeof input.content === 'string' ? input.content : '';
            const state = toolPart.state;

            // Skip if content is empty - file_path may still be incomplete during streaming
            // (JSON fields stream in order: file_path first, then content)
            if (!content) continue;

            if (state === 'input-streaming' || state === 'input-available') {
                // Auto-select the file being written during active generation, but never auto-open
                // the sidebar — opening is user-driven only.
                if (lastAutoSelectedFileRef.current !== filePath && localIsLoading) {
                    lastAutoSelectedFileRef.current = filePath;
                    selectFile(filePath);
                }

                // Throttle content updates during streaming to reduce re-renders
                const lastUpdate = lastStreamingUpdateRef.current[toolPart.toolCallId];
                const timeSinceLastUpdate = lastUpdate ? now - lastUpdate.time : Infinity;
                const charsSinceLastUpdate = lastUpdate ? content.length - lastUpdate.contentLength : Infinity;

                // Update if: state changed to input-available, OR enough time passed, OR enough chars added
                const shouldUpdate =
                    state === 'input-available' ||
                    timeSinceLastUpdate >= STREAMING_UPDATE_THROTTLE_MS ||
                    charsSinceLastUpdate >= STREAMING_UPDATE_MIN_CHARS ||
                    !lastUpdate;

                if (shouldUpdate) {
                    updateStreamingFile(toolPart.toolCallId, filePath, content, state === 'input-streaming');
                    lastStreamingUpdateRef.current[toolPart.toolCallId] = { contentLength: content.length, time: now };
                }
            } else if (state === 'output-available' || state === 'output-error') {
                // Tool has completed, remove from streaming files
                removeStreamingFile(toolPart.toolCallId);
                delete lastStreamingUpdateRef.current[toolPart.toolCallId];
            }
        }

        // Clear streaming files for tool calls that are no longer in the message
        // This handles cases where the message was replaced
        if (!localIsLoading) {
            clearStreamingFiles();
            lastAutoSelectedFileRef.current = null;
            lastStreamingUpdateRef.current = {};
        }
    }, [currentThread?.messages, workspaceId, localIsLoading, updateStreamingFile, removeStreamingFile, clearStreamingFiles, selectFile]);

    const scrollToBottom = useCallback(() => {
        virtualizedListRef.current?.scrollToBottom();
    }, []);

    // Scroll to a specific message (used by ConversationTimeline)
    const scrollToMessage = useCallback(
        (messageId: string) => {
            virtualizedListRef.current?.scrollToMessage(messageId);
            updateFollowBottom(false); // Disable follow-bottom when user navigates manually
            setVisibleMessageId(messageId); // Immediately highlight the target message
        },
        [updateFollowBottom]
    );

    // Handle virtualized list scroll events — simplified, auto-scroll is now
    // handled inside VirtualizedMessageList (LobeHub-style event-driven approach).
    const handleVirtualizedScroll = useCallback(
        (isNearBottom: boolean, scrollTop: number) => {
            const previousScrollTop = lastVirtualizedScrollTopRef.current;
            lastVirtualizedScrollTopRef.current = scrollTop;

            if (isNearBottom && !followBottomRef.current) {
                // Reached bottom → re-enable follow
                updateFollowBottom(true);
            } else if (!isNearBottom && followBottomRef.current) {
                // Only disable follow when user explicitly scrolled up
                const scrolledUp = scrollTop + 1 < previousScrollTop;
                if (scrolledUp) {
                    updateFollowBottom(false);
                }
            }

            onShowShadowChange?.(scrollTop > 10);
        },
        [onShowShadowChange, updateFollowBottom]
    );

    // Handle visible message change from virtualized list
    const handleVisibleMessageChange = useCallback((messageId: string) => {
        setVisibleMessageId(messageId);
    }, []);

    // Auto-show timeline when there are enough messages
    useEffect(() => {
        // Show timeline when there are more than 5 messages (user or assistant)
        const timelineMessages = visibleMessages.filter(m => m.message.role === 'user' || m.message.role === 'assistant');
        setShowTimeline(timelineMessages.length > 5);
    }, [visibleMessages]);

    // Set (or reset) the initial visible message when the thread changes.
    useEffect(() => {
        const timelineMessages = visibleMessages.filter(m => m.message.role === 'user' || m.message.role === 'assistant');
        setVisibleMessageId(timelineMessages.length > 0 ? timelineMessages[timelineMessages.length - 1].id : null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentThread?.id]); // Only run when thread changes, not when messages update

    // Note: Auto-scroll to bottom on content changes is now handled by VirtualizedMessageList

    // Function to stop the current generation
    const stopCurrentGeneration = async () => {
        if (!currentThread) return;
        try {
            await chatThreadManager.stopGeneration(currentThread.id);
            // Wait a short time to ensure stop completes
            await new Promise(resolve => setTimeout(resolve, 100));
        } catch (error) {
            console.error('Failed to stop generation:', error);
        }
    };

    // Function to remove a queued message
    const removeQueuedMessage = useCallback((id: string) => {
        setQueuedMessages(prev => prev.filter(m => m.id !== id));
    }, []);

    // Function to edit a queued message's content
    const updateQueuedMessageContent = useCallback((id: string, content: string) => {
        setQueuedMessages(prev => prev.map(m => (m.id === id ? { ...m, content } : m)));
    }, []);

    // Explicitly fold one queued item into the running generation. Normal
    // composer submissions remain queued; steering only happens through this
    // per-item action.
    const steerQueuedMessage = useCallback(
        async (message: QueuedMessage) => {
            if (!localIsLoading || !currentThread || !selectedModel || steeringQueuedId) return;

            const contentParts: Array<TextUIPart | FileUIPart> = [];
            if (message.content.trim()) {
                contentParts.push({ type: 'text', text: message.content.trim() });
            }

            for (const attachment of message.attachedFiles) {
                const mediaType = attachment.mediaType || 'application/octet-stream';
                const isImage = mediaType.startsWith('image/');
                if (isImage && attachment.dataUrl) {
                    contentParts.push({
                        type: 'file',
                        mediaType,
                        url: attachment.dataUrl,
                        filename: attachment.file.name,
                    });
                } else if (!isImage && attachment.filePath) {
                    contentParts.push({ type: 'text', text: attachment.filePath });
                } else if (attachment.dataUrl) {
                    contentParts.push({
                        type: 'file',
                        mediaType: mediaType === 'application/json' || mediaType.startsWith('text/') ? 'text/plain' : mediaType,
                        url: attachment.dataUrl,
                        filename: attachment.file.name,
                    });
                }
            }

            if (contentParts.length === 0) return;

            setSteeringQueuedId(message.id);
            try {
                const toolsForApi = selectedTools === AUTO_TOOL_SELECTION ? [AUTO_TOOL_SELECTION] : selectedTools;
                const mcpServerIdsForApi = selectedTools === AUTO_TOOL_SELECTION ? allEnabledMCPServerIds : selectedMCPServers;
                updateFollowBottom(true);
                await chatThreadManager.steerGeneration(
                    currentThread.id,
                    selectedModel,
                    { role: 'user', parts: contentParts },
                    {
                        tools: toolsForApi,
                        reasoningEffort: selectedModelSupportsReasoning ? reasoningEffort : undefined,
                        enabledMCPServerIds: mcpServerIdsForApi,
                    }
                );
                removeQueuedMessage(message.id);
            } catch (error) {
                console.error('Failed to steer queued message:', error);
                toast.error(t('chat.queuedMessages.steerFailed'));
            } finally {
                setSteeringQueuedId(null);
            }
        },
        [
            localIsLoading,
            currentThread,
            selectedModel,
            steeringQueuedId,
            selectedTools,
            allEnabledMCPServerIds,
            selectedMCPServers,
            selectedModelSupportsReasoning,
            reasoningEffort,
            updateFollowBottom,
            removeQueuedMessage,
            t,
        ]
    );

    // Move the dragged queued message (by id) relative to the row it is hovering.
    // `placeAfter` decides whether it lands before or after the hovered row, based on
    // which half of that row the cursor is in. Working off ids inside the functional
    // update keeps it correct regardless of React state lag during a fast drag.
    const moveQueuedMessage = useCallback((dragId: string, overId: string, placeAfter: boolean) => {
        if (dragId === overId) return;
        setQueuedMessages(prev => {
            const from = prev.findIndex(m => m.id === dragId);
            const overIndex = prev.findIndex(m => m.id === overId);
            if (from === -1 || overIndex === -1) return prev;
            let target = placeAfter ? overIndex + 1 : overIndex;
            // Account for the gap left once the dragged item is removed.
            if (from < target) target -= 1;
            if (target === from) return prev;
            const next = [...prev];
            const [moved] = next.splice(from, 1);
            next.splice(target, 0, moved);
            return next;
        });
    }, []);

    // Function to send queued messages (called when generation completes)
    const sendQueuedMessages = useCallback(async () => {
        if (queuedMessages.length === 0 || !currentThread || !selectedModel) return;

        // Get all queued messages and clear the queue
        const messagesToSend = [...queuedMessages];
        setQueuedMessages([]);

        // Combine all queued messages into a single user message
        const combinedContent = messagesToSend
            .map(m => m.content)
            .filter(c => c.trim())
            .join('\n\n');
        const combinedFiles = messagesToSend.flatMap(m => m.attachedFiles);

        // Create content parts for text and files
        const contentParts: Array<TextUIPart | FileUIPart> = [];

        if (combinedContent.trim()) {
            contentParts.push({
                type: 'text',
                text: combinedContent.trim(),
            });
        }

        // Add file parts: images as FileUIPart, non-images with filePath as text
        for (const attachment of combinedFiles) {
            const mt = attachment.mediaType || 'application/octet-stream';
            const isImage = mt.startsWith('image/');

            if (isImage && attachment.dataUrl) {
                // Images: send as FileUIPart with data URL
                const filePart: FileUIPart = {
                    type: 'file',
                    mediaType: mt,
                    url: attachment.dataUrl,
                    filename: attachment.file.name,
                };
                contentParts.push(filePart);
            } else if (!isImage && attachment.filePath) {
                // Non-images with file path: send filepath as text
                contentParts.push({
                    type: 'text',
                    text: attachment.filePath,
                });
            } else if (attachment.dataUrl) {
                // Fallback: send as FileUIPart with data URL
                const filePart: FileUIPart = {
                    type: 'file',
                    mediaType: mt === 'application/json' || mt.startsWith('text/') ? 'text/plain' : mt,
                    url: attachment.dataUrl,
                    filename: attachment.file.name,
                };
                contentParts.push(filePart);
            }
        }

        if (contentParts.length === 0) return;

        const userMessage = {
            role: 'user' as const,
            parts: contentParts,
        };

        handleIsLoadingChange(true);

        // Optimistic UI update
        const optimisticMessageId = `optimistic-${Date.now()}`;
        const optimisticTimestamp = new Date().toISOString();
        const activeThreadId = currentThread.id;

        if (updateThread) {
            updateThread(thread => {
                if (thread.id !== activeThreadId) return thread;
                const lastMetadata = thread.messages.length > 0 ? (thread.messages[thread.messages.length - 1].metadata ?? {}) : {};
                const optimisticUiMessage: ChatMessage['message'] = {
                    id: optimisticMessageId,
                    role: userMessage.role,
                    parts: userMessage.parts,
                };
                const optimisticMessage: ChatMessage = {
                    id: optimisticMessageId,
                    threadId: thread.id,
                    message: optimisticUiMessage,
                    timestamp: optimisticTimestamp,
                    createdAt: optimisticTimestamp,
                    updatedAt: optimisticTimestamp,
                    metadata: {
                        ...lastMetadata,
                        depth: thread.messages.length,
                        slotId: optimisticMessageId,
                        versionIndex: 0,
                        versionCount: 1,
                    },
                };
                return { ...thread, messages: [...thread.messages, optimisticMessage] };
            });
        }

        const rollbackOptimistic = () => {
            if (!updateThread) return;
            updateThread(thread => {
                if (thread.id !== activeThreadId) return thread;
                const remaining = thread.messages.filter(m => m.id !== optimisticMessageId);
                if (remaining.length === thread.messages.length) return thread;
                return { ...thread, messages: remaining };
            });
        };

        try {
            updateFollowBottom(true);
            const toolsForApi = selectedTools === AUTO_TOOL_SELECTION ? [AUTO_TOOL_SELECTION] : selectedTools;
            // In Auto mode, use all enabled MCP servers; otherwise use manually selected ones
            const mcpServerIdsForApi = selectedTools === AUTO_TOOL_SELECTION ? allEnabledMCPServerIds : selectedMCPServers;

            await chatThreadManager.generateResponse(currentThread.id, selectedModel, userMessage, {
                tools: toolsForApi,
                reasoningEffort: selectedModelSupportsReasoning ? reasoningEffort : undefined,
                enabledMCPServerIds: mcpServerIdsForApi,
            });
        } catch (error) {
            console.error('Chat error sending queued messages:', error);
            rollbackOptimistic();
            handleIsLoadingChange(false);
        }
    }, [
        queuedMessages,
        currentThread,
        selectedModel,
        selectedTools,
        selectedModelSupportsReasoning,
        reasoningEffort,
        selectedMCPServers,
        allEnabledMCPServerIds,
        updateThread,
        handleIsLoadingChange,
        updateFollowBottom,
    ]);

    // Track previous loading state to detect when generation completes
    const prevIsLoadingRef = useRef(localIsLoading);
    // Always-current ref to the sender so the flush effect below need NOT depend on
    // sendQueuedMessages' identity (which is rebuilt on every streaming token because its
    // deps include currentThread).
    const sendQueuedMessagesRef = useRef(sendQueuedMessages);
    sendQueuedMessagesRef.current = sendQueuedMessages;

    // Send queued messages when generation completes.
    //
    // Depend ONLY on localIsLoading. Previously this also depended on queuedMessages.length
    // and sendQueuedMessages — both churn during/right after generation (every streaming token
    // rebuilds sendQueuedMessages via currentThread). That made the effect re-run inside the
    // 100ms flush window: the returned cleanup cancelled the pending setTimeout, and because
    // prevIsLoadingRef had already advanced to `false` on the scheduling run, the re-run no
    // longer saw the true→false transition and never rescheduled — so queued messages got stuck
    // "queued" forever (intermittently, depending on the re-render timing). Reading the queue and
    // sender from refs and depending only on the loading flag makes the transition fire exactly
    // once and survive unrelated re-renders.
    useEffect(() => {
        const wasLoading = prevIsLoadingRef.current;
        prevIsLoadingRef.current = localIsLoading;

        // If generation just completed (was loading, now not loading) and we have queued messages
        if (wasLoading && !localIsLoading && queuedMessagesRef.current.length > 0) {
            // Small delay to ensure the UI has updated before sending next message
            const timer = setTimeout(() => {
                void sendQueuedMessagesRef.current();
            }, 100);
            return () => clearTimeout(timer);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [localIsLoading]);

    const sendMessageImpl = async () => {
        if (!currentThread) return;
        setGenerationError(null);

        // Use pending prompt content if available (from prompt picker), otherwise use input state
        const rawMessageContent = pendingPromptContentRef.current ?? input;
        pendingPromptContentRef.current = null; // Clear the ref after use
        // Same handshake for attachments — set by the new-chat hero before
        // calling sendMessageRef so we don't race React state.
        const effectiveAttachments = pendingAttachmentsRef.current ?? attachedFiles;
        pendingAttachmentsRef.current = null;
        const pendingOptimisticMessageId = pendingOptimisticMessageIdRef.current;
        pendingOptimisticMessageIdRef.current = null;

        // Format message content with quote if present
        let messageContent = fileQuote ? formatQuoteForSubmission(fileQuote, rawMessageContent.trim()) : rawMessageContent;

        // Inject any hidden Appshot context blocks tied to the attachments
        // we're about to send. Mirrors Codex: the user only ever sees the
        // image chip in the composer; the AX text outline rides invisibly
        // in the submitted message so the LLM gets the full window context
        // (including scrolled-offscreen content).
        const appshotXml = serialiseAppshotContexts(
            appshotHiddenContexts,
            effectiveAttachments.map(a => a.filePath)
        );
        if (appshotXml) {
            messageContent = appshotXml + (messageContent.trim() ? '\n\n' + messageContent : '');
        }

        // Same for element picks from the preview browser's inspect mode: the
        // user only sees the cropped-element chip; the selector + CSS
        // provenance ride invisibly as a <picked-element> block.
        const elementPickXml = serialiseElementPickContexts(
            elementPickHiddenContexts,
            effectiveAttachments.map(a => a.filePath)
        );
        if (elementPickXml) {
            messageContent = elementPickXml + (messageContent.trim() ? '\n\n' + messageContent : '');
        }

        // Handle /compact command
        if (messageContent.trim().toLowerCase() === '/compact') {
            handleInputChange('');
            if (!threadId) {
                toast.error(t('chat.compact.error'));
                return;
            }
            // Set compacting state immediately for responsive UI
            // WebSocket events will also update the state, and handle the completion
            setIsCompacting(true);
            updateFollowBottom(true);
            // Delay scroll to ensure compacting UI is rendered first
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    scrollToBottom();
                });
            });
            chatApiClient
                .compactThread(threadId)
                .then(result => {
                    if (!result.success) {
                        setIsCompacting(false);
                        toast.error(result.error || t('chat.compact.error'));
                    }
                    // On success, isCompacting will be cleared by WebSocket 'context_compacted' event
                })
                .catch(err => {
                    setIsCompacting(false);
                    console.error('[Chat] /compact error:', err);
                    toast.error(err.message || t('chat.compact.error'));
                });
            return;
        }

        if ((!messageContent.trim() && effectiveAttachments.length === 0 && !fileQuote) || !selectedModel) return;

        // Submitting while a response is running adds the message to the local
        // queue. A queued item only steers the running turn when its explicit
        // Steer action is clicked.
        if (localIsLoading && !editingTargetId) {
            const queuedMessage: QueuedMessage = {
                id: `queued-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
                content: messageContent.trim(),
                attachedFiles: effectiveAttachments.map(attachment => ({
                    file: attachment.file,
                    dataUrl: attachment.dataUrl,
                    mediaType: attachment.mediaType,
                    filePath: attachment.filePath,
                })),
                timestamp: new Date().toISOString(),
            };
            setQueuedMessages(prev => [...prev, queuedMessage]);
            handleInputChange('');
            setAttachedFiles([]);
            setFileQuote(null);
            if (Object.keys(appshotHiddenContexts).length > 0) {
                setAppshotHiddenContexts({});
            }
            if (Object.keys(elementPickHiddenContexts).length > 0) {
                setElementPickHiddenContexts({});
            }
            if (threadId) {
                saveThreadState(threadId, { attachedFiles: [] });
            }
            textAreaRef.current?.resetHeight?.();
            setTimeout(() => textAreaRef.current?.focus(), 0);
            return;
        }

        // Create content parts for text and images
        const contentParts: Array<TextUIPart | FileUIPart> = [];

        if (messageContent.trim()) {
            contentParts.push({
                type: 'text',
                text: messageContent.trim(),
            });
        }

        // Add file parts: images as FileUIPart, non-images with filePath as text
        for (const attachment of effectiveAttachments) {
            const mt = attachment.mediaType || 'application/octet-stream';
            const isImage = mt.startsWith('image/');

            if (isImage && attachment.dataUrl) {
                // Images: send as FileUIPart with data URL
                const filePart: FileUIPart = {
                    type: 'file',
                    mediaType: mt,
                    url: attachment.dataUrl,
                    filename: attachment.file.name,
                };
                contentParts.push(filePart);
            } else if (!isImage && attachment.filePath) {
                // Non-images with file path: send filepath as text
                contentParts.push({
                    type: 'text',
                    text: attachment.filePath,
                });
            } else if (attachment.dataUrl) {
                // Fallback: send as FileUIPart with data URL
                const filePart: FileUIPart = {
                    type: 'file',
                    mediaType: mt === 'application/json' || mt.startsWith('text/') ? 'text/plain' : mt,
                    url: attachment.dataUrl,
                    filename: attachment.file.name,
                };
                contentParts.push(filePart);
            }
        }

        const userMessage = {
            role: 'user' as const,
            parts: contentParts,
        };

        handleInputChange('');
        setAttachedFiles([]);
        // Clear hidden appshot contexts now that they've been injected
        // into the outgoing message — they're one-shot like the input.
        if (Object.keys(appshotHiddenContexts).length > 0) {
            setAppshotHiddenContexts({});
        }
        if (Object.keys(elementPickHiddenContexts).length > 0) {
            setElementPickHiddenContexts({});
        }
        // Strip the injected <appshot> / <picked-element> blocks before they
        // leak into skill token detection — they look like skill tags but
        // aren't, and the slash-skills matcher mustn't pick them up.
        const skillTokenNames = Array.from(
            messageContent
                .replace(/<appshot\b[^>]*>[\s\S]*?<\/appshot>/g, '')
                .replace(/<picked-element\b[^>]*>[\s\S]*?<\/picked-element>/g, '')
                .matchAll(/<([^>\n]+)>/g),
            match => match[1].trim()
        ).filter(Boolean);
        const skillsSnapshot = (() => {
            const nextSkills: Array<{ id: string; name: string }> = [];
            const seenNames = new Set<string>();
            for (const skillName of skillTokenNames) {
                if (seenNames.has(skillName)) continue;
                const matchedSkill = enabledSkillsByName.get(skillName);
                if (!matchedSkill) continue;
                nextSkills.push(matchedSkill);
                seenNames.add(skillName);
            }
            return nextSkills.length > 0 ? nextSkills : undefined;
        })();
        setFileQuote(null); // Clear quote after sending
        if (threadId) {
            saveThreadState(threadId, { attachedFiles: [] });
        }
        handleIsLoadingChange(true);

        // Keep input focused
        setTimeout(() => {
            if (textAreaRef.current) {
                textAreaRef.current.focus();
            }
        }, 0);

        // Optimistically reflect the outgoing message in the UI.
        // For the new-chat handshake from src/pages/Main.tsx, an optimistic
        // user message has already been injected into the per-thread cache —
        // detect it and reuse its id rather than adding a duplicate. That id
        // is then used for the rollback path too, so a failed send removes
        // the right optimistic.
        const wasEditing = Boolean(editingTargetId);
        const editingTargetIdSnapshot = editingTargetId;
        const preexistingOptimistic = !wasEditing
            ? currentThread.messages.find(m => m.id.startsWith('optimistic-') && m.message.role === 'user' && m.metadata?.depth === 0)
            : undefined;
        const optimisticMessageId = editingTargetIdSnapshot ?? pendingOptimisticMessageId ?? preexistingOptimistic?.id ?? `optimistic-${Date.now()}`;
        const optimisticTimestamp = new Date().toISOString();
        const activeThreadId = currentThread.id;
        let rollbackMessage: ChatMessage | undefined;

        if (updateThread) {
            updateThread(thread => {
                if (thread.id !== activeThreadId) return thread;
                if (wasEditing && editingTargetIdSnapshot) {
                    const idx = thread.messages.findIndex(m => m.id === editingTargetIdSnapshot);
                    if (idx === -1) return thread;
                    const targetMessage = thread.messages[idx];
                    rollbackMessage = targetMessage;
                    const updatedMessages = [...thread.messages];
                    updatedMessages[idx] = {
                        ...targetMessage,
                        message: {
                            ...targetMessage.message,
                            role: userMessage.role,
                            parts: userMessage.parts,
                        },
                        timestamp: optimisticTimestamp,
                        updatedAt: optimisticTimestamp,
                    };
                    return { ...thread, messages: updatedMessages };
                }

                if (!wasEditing) {
                    // Skip duplicate add when Main.tsx (new-chat handshake) has
                    // already injected the exact optimistic user message. Check
                    // the updater's live thread rather than only the render-time
                    // closure: cache pre-warm and route effects can update it in
                    // between, which previously left two identical bubbles.
                    if (thread.messages.some(m => m.id === optimisticMessageId)) {
                        return thread;
                    }
                    const lastMetadata = thread.messages.length > 0 ? (thread.messages[thread.messages.length - 1].metadata ?? {}) : {};
                    const optimisticUiMessage: ChatMessage['message'] = {
                        id: optimisticMessageId,
                        role: userMessage.role,
                        parts: userMessage.parts,
                    };
                    const optimisticMessage: ChatMessage = {
                        id: optimisticMessageId,
                        threadId: thread.id,
                        message: optimisticUiMessage,
                        timestamp: optimisticTimestamp,
                        createdAt: optimisticTimestamp,
                        updatedAt: optimisticTimestamp,
                        metadata: {
                            ...lastMetadata,
                            depth: thread.messages.length,
                            slotId: optimisticMessageId,
                            versionIndex: 0,
                            versionCount: 1,
                            ...(skillsSnapshot ? { slashSelectedSkills: skillsSnapshot } : {}),
                        },
                    };
                    return { ...thread, messages: [...thread.messages, optimisticMessage] };
                }

                return thread;
            });
        }

        const rollbackOptimistic = () => {
            if (!updateThread) return;
            updateThread(thread => {
                if (thread.id !== activeThreadId) return thread;
                if (wasEditing && editingTargetIdSnapshot && rollbackMessage) {
                    const idx = thread.messages.findIndex(m => m.id === editingTargetIdSnapshot);
                    if (idx === -1) return thread;
                    const restoredMessages = [...thread.messages];
                    restoredMessages[idx] = rollbackMessage;
                    return { ...thread, messages: restoredMessages };
                }
                if (!wasEditing) {
                    const remaining = thread.messages.filter(m => m.id !== optimisticMessageId);
                    if (remaining.length === thread.messages.length) return thread;
                    return { ...thread, messages: remaining };
                }
                return thread;
            });
        };

        let shouldRollbackOptimistic = true;

        try {
            // Ensure we follow bottom when sending and streaming
            updateFollowBottom(true);

            // Convert ToolSelectionMode to array for API
            const toolsForApi = selectedTools === AUTO_TOOL_SELECTION ? [AUTO_TOOL_SELECTION] : selectedTools;
            // In Auto mode, use all enabled MCP servers; otherwise use manually selected ones
            const mcpServerIdsForApi = selectedTools === AUTO_TOOL_SELECTION ? allEnabledMCPServerIds : selectedMCPServers;

            setEditingTargetId(null);
            // Reset input height if exiting edit mode
            if (wasEditing) {
                textAreaRef.current?.resetHeight?.();
            }

            // Send user message and trigger response generation in a single WebSocket request
            // Backend will save the message and broadcast message_added event
            await chatThreadManager.generateResponse(currentThread.id, selectedModel, userMessage, {
                replaceMessageId: editingTargetIdSnapshot ?? undefined,
                tools: toolsForApi,
                reasoningEffort: selectedModelSupportsReasoning ? reasoningEffort : undefined,
                enabledMCPServerIds: mcpServerIdsForApi,
                ...(skillsSnapshot ? { userMessageMetadata: { slashSelectedSkills: skillsSnapshot } } : {}),
            });

            shouldRollbackOptimistic = false;

            // One-shot Skills pin: if the user pinned specific skills via the
            // Skills toolbar for this turn, mark the thread so the pin is
            // released back to the default selection once generation finishes
            // (see the thread_generating listener). We can't clear it here — the
            // server reads thread.skillIds at generation start.
            if (Array.isArray(currentThread.skillIds) && currentThread.skillIds.length > 0) {
                pendingSkillReleaseRef.current.add(activeThreadId);
            }
        } catch (error) {
            console.error('Chat error:', error);
            if (shouldRollbackOptimistic) {
                rollbackOptimistic();
            }
            handleIsLoadingChange(false);
        }

        // Ensure input is refocused after completion
        setTimeout(() => {
            if (textAreaRef.current) {
                textAreaRef.current.focus();
            }
        }, 100);
    };

    const sendMessage = async () => {
        if (submitLockRef.current) return;
        submitLockRef.current = true;
        try {
            await sendMessageImpl();
        } finally {
            // Keep the guard across the browser's complete click/key event
            // sequence. By the time it releases, the controlled input has
            // committed its cleared value; the repeat-key path is filtered at
            // the textarea as an additional hard stop.
            window.setTimeout(() => {
                submitLockRef.current = false;
            }, 150);
        }
    };

    // Keep sendMessageRef up to date with the latest guarded send function
    sendMessageRef.current = sendMessage;

    // --- Stable props for the memoized ChatComposer ---------------------------
    // ChatComposer is memoized so it does NOT re-render on every streaming delta
    // (currentThread changes each token → Chat re-renders). For memo to bail,
    // every prop must keep a stable identity across deltas: callbacks go through
    // the ref pattern (always call the latest fn, never a stale closure), and the
    // inline JSX props are memoized.
    stopGenerationRef.current = stopCurrentGeneration;
    const handleComposerSubmit = useCallback(() => sendMessageRef.current(), []);
    const handleComposerStop = useCallback(() => stopGenerationRef.current(), []);
    const composerSkillIds = useMemo(() => currentThread?.skillIds ?? getDefaultSkillSelection(), [currentThread?.skillIds, getDefaultSkillSelection]);
    const composerOverlay = useMemo(
        () => (
            <div className="absolute z-50 pointer-events-none" style={{ top: '-14px', left: '-4px', right: '-4px', height: '42px' }}>
                <SnowAccumulation variant="piling-rounded" borderRadius={12} />
            </div>
        ),
        []
    );
    const composerRightExtras = useMemo(() => <DebugPanelToggle />, []);
    const composerFilesPicker = useMemo(
        () => (
            <WorkspaceFilesPicker
                open={filesPickerOpen}
                onOpenChange={setFilesPickerOpen}
                onSelect={handleWorkspaceFileSelect}
                searchValue={filesSearchValue}
                files={fileTree}
            />
        ),
        [filesPickerOpen, handleWorkspaceFileSelect, filesSearchValue, fileTree]
    );
    const composerToolsExtras = useMemo(
        () => (
            <>
                {contextUsage && (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <div
                                className={cn(
                                    'flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium cursor-help transition-colors',
                                    contextUsage.usagePercent < 50 && 'text-muted-foreground/60',
                                    contextUsage.usagePercent >= 50 && contextUsage.usagePercent < 75 && 'text-yellow-600 dark:text-yellow-500',
                                    contextUsage.usagePercent >= 75 && 'text-orange-600 dark:text-orange-500'
                                )}
                            >
                                <Gauge className="size-3" />
                                <span>{Math.round(contextUsage.usagePercent)}%</span>
                            </div>
                        </TooltipTrigger>
                        <TooltipContent side="top">
                            <div className="text-xs">
                                <p className="font-medium">{t('chat.contextUsage.title')}</p>
                                <p className="text-muted-foreground">
                                    {t('chat.contextUsage.tokens', {
                                        used: contextUsage.totalTokens.toLocaleString(),
                                        total: contextUsage.contextWindow.toLocaleString(),
                                    })}
                                </p>
                            </div>
                        </TooltipContent>
                    </Tooltip>
                )}
                <PluginStatusBarInline />
            </>
        ),
        [contextUsage, t]
    );

    // Provide sendMessage to context for child components (e.g., GitPRSection)
    useEffect(() => {
        const contextSendMessage = (message: string) => {
            pendingPromptContentRef.current = message;
            setTimeout(() => {
                sendMessageRef.current();
            }, 0);
        };
        setSendMessage(contextSendMessage);
        return () => {
            setSendMessage(null);
        };
    }, [setSendMessage]);

    // Sync localIsLoading with context's isGenerating
    useEffect(() => {
        setIsGenerating(localIsLoading);
    }, [localIsLoading, setIsGenerating]);

    // Handle quick reply suggestion click
    const handleSuggestionClick = useCallback((suggestion: string) => {
        // Set the suggestion as pending content and trigger send directly
        pendingPromptContentRef.current = suggestion;
        // Use setTimeout to ensure the ref is set before sendMessage reads it
        setTimeout(() => {
            sendMessageRef.current();
        }, 0);
    }, []);

    // Auto-submit handshake from the new-chat hero (src/pages/Main.tsx).
    // Main.tsx creates a thread, stores `{ threadId, content, attachments,
    // reasoningEffort }` on `window.__pendingNewChatSubmit`, then navigates
    // here. We fire sendMessage once the model + thread are ready, then clear
    // the flag.
    const autoSubmittedForThreadRef = useRef<string | null>(null);
    useEffect(() => {
        if (!threadId || !selectedModel || !currentThread || currentThread.id !== threadId) return;
        if (autoSubmittedForThreadRef.current === threadId) return;
        const pending = window.__pendingNewChatSubmit;
        if (!pending || pending.threadId !== threadId || (!pending.content && !pending.attachments?.length)) return;
        autoSubmittedForThreadRef.current = threadId;
        delete window.__pendingNewChatSubmit;
        pendingPromptContentRef.current = pending.content ?? '';
        pendingAttachmentsRef.current = pending.attachments ?? [];
        pendingOptimisticMessageIdRef.current = pending.optimisticMessageId;
        if (pending.reasoningEffort) {
            setReasoningEffort(pending.reasoningEffort);
        }
        // Defer two RAFs so React commits the reasoningEffort state and
        // useCallback re-creates sendMessage with the fresh closure before we
        // fire it via sendMessageRef.
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                sendMessageRef.current();
            });
        });
    }, [threadId, selectedModel, currentThread]);

    // Annotate-to-edit handshake from the image lightbox (Layout.tsx receives the IPC, stashes
    // `window.__pendingEditImageSubmit`, navigates here, and dispatches `alma:edit-image-submit`).
    // Unlike the new-chat path there is NO one-per-thread guard — a user may annotate-edit the
    // same thread's images repeatedly. We fire on thread-ready AND on the event (for the case
    // where the target thread is already open, so no remount happens).
    const tryConsumeEditImageSubmit = useCallback(() => {
        if (!threadId || !selectedModel || !currentThread || currentThread.id !== threadId) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pending = (window as any).__pendingEditImageSubmit as { threadId: string; content?: string; attachments?: AttachmentDraft[] } | undefined;
        if (!pending || pending.threadId !== threadId) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (window as any).__pendingEditImageSubmit;
        pendingPromptContentRef.current = pending.content ?? '';
        pendingAttachmentsRef.current = pending.attachments ?? [];
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                sendMessageRef.current();
            });
        });
    }, [threadId, selectedModel, currentThread]);

    useEffect(() => {
        tryConsumeEditImageSubmit();
    }, [tryConsumeEditImageSubmit]);

    useEffect(() => {
        const handler = () => tryConsumeEditImageSubmit();
        window.addEventListener('alma:edit-image-submit', handler);
        return () => window.removeEventListener('alma:edit-image-submit', handler);
    }, [tryConsumeEditImageSubmit]);

    if (!threadId) {
        return (
            <div className="flex items-center justify-center h-full">
                <div className="text-center text-gray-500">
                    <p className="text-lg mb-2">{t('app.name')}</p>
                    <p className="text-sm">{t('chat.newChat')}</p>
                </div>
            </div>
        );
    }

    if (!currentThread) {
        return (
            <div className="flex items-center justify-center h-full">
                <div className="text-center text-gray-500">
                    <p>{t('common.loading')}</p>
                </div>
            </div>
        );
    }

    const isThreadContentVisible = messagesVisible && threadContentReady && threadContentReadyThreadId === threadId;

    // The floating artifact icon bar (fixed right-3, ~36px wide) only renders while the
    // sidebar is docked-closed; once the sidebar is open it's hidden, so the right-side
    // clearance reserved for it can be reclaimed.
    const artifactSidebarVisiblyOpen = isArtifactSidebarOpen && !!workspaceId;

    return (
        <div className="flex flex-col h-full pl-3 pb-3 pt-0 min-w-0 relative">
            {isThreadContentVisible && (currentThread.messages.length > 0 || currentThread.isGenerating) && (
                // Top breath above the first message (pt-3 + pb-2 = 20px). The Crew pill used to
                // live here, but as a top-right badge it unavoidably either covered the (right-
                // aligned) first user message or reserved a whole empty row for itself — so it now
                // lives in the title bar, out of the message column entirely (see TitleBar.tsx).
                // This stays as a pure spacer: its 20px is the value the submit animation in
                // Main.tsx anchors the first user message to.
                <div className="shrink-0 pb-2 pt-3" aria-hidden />
            )}

            {/* Virtualized message list */}
            <div
                ref={messagesContainerRef}
                className="flex-1 min-w-0 min-h-0"
                style={{
                    opacity: isThreadContentVisible ? 1 : 0,
                    visibility: isThreadContentVisible ? 'visible' : 'hidden',
                    // Collapsed sidebar: 51px clears the floating artifact bar (fixed
                    // right-3, ~36px wide) — the overlay scrollbar pill lands 8px left
                    // of the bar, matching the 8px between user cards and the pill
                    // (pr-[15px] rows in VirtualizedMessageList). Docked sidebar: the
                    // floating bar is hidden, so only the rows' own 15px remains and
                    // cards sit close to the divider, mirroring the left edge (pl-3).
                    // Exception: when the conversation timeline ruler is shown it docks
                    // 12px left of the sidebar (w-8, so it needs ~44px of clearance), so
                    // keep the 51px in that case to stop right-aligned bubbles sliding
                    // under the ruler. padding-right animates with the same 300ms
                    // ease-out as the sidebar width, so open/close tracks smoothly
                    // instead of the instant rightward "jump" a static swap used to
                    // cause on new-chat auto-open.
                    paddingRight: artifactSidebarVisiblyOpen && !showTimeline ? '0px' : '51px',
                    transition: isThreadContentVisible ? 'opacity 120ms cubic-bezier(0.25, 0.1, 0.25, 1), padding-right 300ms ease-out' : 'none',
                }}
            >
                <VirtualizedMessageList
                    ref={virtualizedListRef}
                    messages={visibleMessages}
                    threadId={currentThread.id}
                    threadModel={currentThread.model}
                    enableArtifacts={currentThread.enableArtifacts}
                    isLoading={localIsLoading}
                    selectedModel={selectedModel}
                    selectedTools={selectedTools}
                    selectedMCPServers={selectedMCPServers}
                    reasoningEffort={selectedModelSupportsReasoning ? reasoningEffort : undefined}
                    toolAnalysisSelectedTools={toolAnalysisSelectedTools}
                    skillAnalysisSelectedSkills={skillAnalysisSelectedSkills}
                    retrievedMemories={retrievedMemories}
                    skillExtractionByMessageId={skillExtractionByMessageId}
                    onViewExtractedSkill={handleViewExtractedSkill}
                    subagentMessages={subagentMessages}
                    deletingMessageIds={deletingMessageIds}
                    onEditRequest={handleEditRequest}
                    onBranchRequest={handleBranchRequest}
                    onRetryStart={handleRetryStart}
                    onRollbackRequest={handleRollbackRequest}
                    onScroll={handleVirtualizedScroll}
                    onVisibleMessageChange={handleVisibleMessageChange}
                    scrollKey={threadId}
                    onInitialScrollComplete={handleInitialScrollComplete}
                    footerContent={
                        <>
                            {/* Standalone approval cards for pending approvals without matching tool parts */}
                            <PendingApprovalCards threadId={threadId} messages={visibleMessages} />
                            {/* Interactive AskUserQuestion cards render pinned above the composer (see below),
                                not in the scroll footer, so the form always stays tucked against the input. */}
                            {/* Typing indicator */}
                            {((localIsLoading || retryingMessageId) &&
                                visibleMessages.length > 0 &&
                                (retryingMessageId || visibleMessages[visibleMessages.length - 1].message.role === 'user')) ||
                            isCompacting ||
                            compactionInfo ? (
                                <>
                                    {isImageGenerating && (
                                        <div className="flex items-start justify-start">
                                            <div className="px-4 py-2">
                                                <ImageGenerationPlaceholder className="w-[280px]" />
                                            </div>
                                        </div>
                                    )}
                                    {!isImageGenerating && (
                                        <TypingIndicator
                                            toolAnalysisStage={toolAnalysisStage}
                                            toolAnalysisMessage={toolAnalysisMessage}
                                            selectedTools={toolAnalysisSelectedTools}
                                            skillAnalysisStage={skillAnalysisStage}
                                            skillAnalysisMessage={skillAnalysisMessage}
                                            selectedSkills={skillAnalysisSelectedSkills}
                                            memoryRetrievalStage={memoryRetrievalStage}
                                            memoryRetrievalMessage={memoryRetrievalMessage}
                                            retrievedMemories={retrievedMemories}
                                            isCompacting={isCompacting}
                                            compactionInfo={compactionInfo}
                                        />
                                    )}
                                </>
                            ) : null}
                        </>
                    }
                />
            </div>

            {!followBottom && inputHeight > 0 && (
                <Button
                    onClick={() => {
                        updateFollowBottom(true);
                        scrollToBottom();
                    }}
                    title={t('chat.followBottom')}
                    size="icon"
                    variant="outline"
                    className="scroll-to-bottom-button absolute w-10 h-10 rounded-full left-1/2 -translate-x-1/2 z-10 border border-border/60 bg-background/70 text-foreground/80 shadow-2xl transition-transform duration-200 hover:scale-110 hover:text-foreground supports-[backdrop-filter]:backdrop-blur-lg dark:border-white/10 dark:bg-background/30 dark:text-white/80"
                    style={{ bottom: `${inputHeight + 16 + 10}px` }}
                >
                    <ArrowDown />
                </Button>
            )}

            {/* Share button - temporarily hidden until feature is complete */}
            {/* {currentThread && currentThread.messages.length > 0 && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            onClick={() => {
                                window.ipcRenderer.invoke('share-window-open', {
                                    messages: currentThread.messages,
                                    title: currentThread.title,
                                    threadId: currentThread.id,
                                });
                            }}
                            size="icon"
                            variant="outline"
                            className="absolute w-9 h-9 rounded-full right-4 z-10 border border-border/60 bg-background/70 text-foreground/80 shadow-lg transition-transform duration-200 hover:scale-110 hover:text-foreground supports-[backdrop-filter]:backdrop-blur-lg dark:border-white/10 dark:bg-background/30 dark:text-white/80"
                            style={{ bottom: `${inputHeight + 16 + 10}px` }}
                        >
                            <Share2 className="h-4 w-4" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="left">{t('share.title')}</TooltipContent>
                </Tooltip>
            )} */}

            <div
                ref={inputContainerRef}
                className="relative w-full transition-opacity ease-out pr-2.5"
                style={{
                    opacity: inputVisible ? 1 : 0,
                    transitionDuration: immediate ? '0ms' : `${fadeDuration}ms`,
                }}
            >
                {sanitizedGenerationError && (
                    <div className="mb-4 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                        <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                        <div className="flex-1">
                            <p className="font-medium">{t('errors.generationError')}</p>
                            <p className="text-xs text-destructive/90 whitespace-pre-wrap break-words">{sanitizedGenerationError}</p>
                        </div>
                        <button
                            type="button"
                            aria-label={t('common.close')}
                            className="rounded-full p-1 text-destructive transition-colors hover:bg-destructive/10"
                            onClick={() => setGenerationError(null)}
                        >
                            <XIcon className="h-3.5 w-3.5" />
                        </button>
                    </div>
                )}

                {/* Plan Weave indicator (workspace task-graph plan) */}
                {planSnapshot?.exists && <PlanWeaveIndicator snapshot={planSnapshot} className="mb-2" isGenerating={localIsLoading} />}

                {/* Todo list indicator */}
                {todos.length > 0 && <TodoListIndicator todos={todos} className="mb-2" isGenerating={localIsLoading} onClear={clearTodos} />}

                {/* Edit mode indicator */}
                {editingTargetId && (
                    <div className="mb-2 flex items-center justify-between rounded-lg border border-border/50 bg-muted/30 px-3 py-2">
                        <div className="flex items-center gap-2 text-sm text-foreground">
                            <Pencil className="h-4 w-4" />
                            <span>{t('chat.editMode')}</span>
                        </div>
                        <button
                            type="button"
                            aria-label={t('common.cancel')}
                            className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                            onClick={() => {
                                setEditingTargetId(null);
                                handleInputChange('');
                                setAttachedFiles([]);
                                textAreaRef.current?.resetHeight?.();
                                if (threadId) {
                                    saveThreadState(threadId, { input: '', attachedFiles: [] });
                                }
                            }}
                        >
                            <XIcon className="h-4 w-4" />
                        </button>
                    </div>
                )}

                {/* Queued messages indicator */}
                {queuedMessages.length > 0 && (
                    <div className="mb-2 rounded-lg border border-border/50 bg-muted/30 overflow-hidden">
                        {/* Header */}
                        <div className="flex items-center justify-between px-3 py-2 border-b border-border/30">
                            <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                <Clock className="h-4 w-4" />
                                <span>{t('chat.queuedMessages.count', { count: queuedMessages.length })}</span>
                            </div>
                            <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 rounded-full hover:bg-muted/50"
                                onClick={() => {
                                    // Stop current generation and send queued messages
                                    stopCurrentGeneration().then(() => {
                                        sendQueuedMessages();
                                    });
                                }}
                                title={t('chat.queuedMessages.sendNow')}
                            >
                                <ArrowUpIcon className="h-4 w-4" />
                            </Button>
                        </div>
                        {/* Queued message list — inline-editable + drag-to-reorder */}
                        <div className="max-h-40 overflow-y-auto">
                            {queuedMessages.map((msg, index) => {
                                const isEditing = editingQueuedId === msg.id;
                                const commitEdit = () => {
                                    updateQueuedMessageContent(msg.id, editingQueuedContent.trim());
                                    setEditingQueuedId(null);
                                    setEditingQueuedContent('');
                                };
                                const cancelEdit = () => {
                                    setEditingQueuedId(null);
                                    setEditingQueuedContent('');
                                };
                                return (
                                    <div
                                        key={msg.id}
                                        // Whole row is draggable (disabled while editing so text selection works)
                                        draggable={!isEditing}
                                        onDragStart={e => {
                                            e.dataTransfer.effectAllowed = 'move';
                                            // Firefox requires data to be set for drag to start
                                            e.dataTransfer.setData('text/plain', msg.id);
                                            // The row itself has no background, so the browser's default drag
                                            // snapshot would be transparent. Style the source as an opaque "lifted
                                            // card" synchronously so the snapshot captures it, then revert on the
                                            // next frame (after capture) so the left-behind placeholder looks faded.
                                            const el = e.currentTarget;
                                            el.style.backgroundColor = 'var(--popover)';
                                            el.style.borderRadius = '0.5rem';
                                            el.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.18)';
                                            requestAnimationFrame(() => {
                                                el.style.backgroundColor = '';
                                                el.style.borderRadius = '';
                                                el.style.boxShadow = '';
                                                setDragQueuedId(msg.id);
                                            });
                                        }}
                                        onDragEnd={() => {
                                            setDragQueuedId(null);
                                        }}
                                        onDragOver={e => {
                                            if (dragQueuedId === null) return;
                                            // Always mark this as a valid drop target — otherwise releasing over the
                                            // dragged row's own slot rejects the drop and the browser plays the
                                            // "snap back to origin" animation.
                                            e.preventDefault();
                                            e.dataTransfer.dropEffect = 'move';
                                            if (dragQueuedId === msg.id) return;
                                            // Live-reorder: land before/after this row depending on which half of
                                            // it the cursor is over, so the placeholder tracks the real drop slot.
                                            const rect = e.currentTarget.getBoundingClientRect();
                                            const placeAfter = e.clientY > rect.top + rect.height / 2;
                                            moveQueuedMessage(dragQueuedId, msg.id, placeAfter);
                                        }}
                                        onDrop={e => {
                                            e.preventDefault();
                                            setDragQueuedId(null);
                                        }}
                                        className={cn(
                                            'group flex items-center gap-2 px-3 py-1 transition-colors',
                                            !isEditing && 'cursor-grab active:cursor-grabbing',
                                            index !== queuedMessages.length - 1 && 'border-b border-border/20',
                                            dragQueuedId === msg.id && 'rounded-md border border-dashed border-primary/40 bg-primary/5 opacity-50'
                                        )}
                                    >
                                        {/* Drag handle (visual affordance — whole row is draggable) */}
                                        <span
                                            aria-hidden
                                            title={t('common.dragToReorder')}
                                            className="shrink-0 rounded p-0.5 text-muted-foreground/50 opacity-0 transition-opacity group-hover:opacity-100"
                                        >
                                            <GripVertical className="h-3.5 w-3.5" />
                                        </span>

                                        {/* Content — click to edit */}
                                        {isEditing ? (
                                            <textarea
                                                autoFocus
                                                rows={1}
                                                value={editingQueuedContent}
                                                onChange={e => setEditingQueuedContent(e.target.value)}
                                                onBlur={commitEdit}
                                                onKeyDown={e => {
                                                    if (e.key === 'Enter' && !e.shiftKey) {
                                                        e.preventDefault();
                                                        commitEdit();
                                                    } else if (e.key === 'Escape') {
                                                        e.preventDefault();
                                                        cancelEdit();
                                                    }
                                                }}
                                                className="flex-1 resize-none rounded border border-border/50 bg-background px-2 py-1 text-sm text-foreground outline-none focus:border-primary/50"
                                            />
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setEditingQueuedId(msg.id);
                                                    setEditingQueuedContent(msg.content);
                                                }}
                                                title={t('chat.queuedMessages.clickToEdit')}
                                                className="flex-1 cursor-text text-left text-sm text-foreground line-clamp-2 break-words hover:text-foreground"
                                            >
                                                {msg.content ||
                                                    (msg.attachedFiles.length > 0 ? `[${msg.attachedFiles.length} ${t('chat.queuedMessages.files')}]` : '')}
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            draggable={false}
                                            disabled={!localIsLoading || steeringQueuedId !== null || isEditing}
                                            className="inline-flex h-7 shrink-0 items-center justify-center gap-1 self-center rounded-xl px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                                            onClick={() => void steerQueuedMessage(msg)}
                                            title={t('chat.steerGeneration')}
                                        >
                                            {steeringQueuedId === msg.id ? (
                                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                            ) : (
                                                <CornerDownRight className="h-3.5 w-3.5" />
                                            )}
                                            <span>{t('chat.steer')}</span>
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={t('common.delete')}
                                            className="shrink-0 rounded-full p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                                            onClick={() => removeQueuedMessage(msg.id)}
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {/* Quick reply suggestions */}
                {quickReplySuggestions.length > 0 && !editingTargetId && (settings?.chat?.autoSuggestions?.enabled ?? true) && (
                    <div className="mb-2">
                        <Suggestions className="py-1">
                            {quickReplySuggestions.map((suggestion, index) => (
                                <Suggestion key={index} suggestion={suggestion} onClick={handleSuggestionClick} disabled={localIsLoading} />
                            ))}
                        </Suggestions>
                    </div>
                )}

                {/* Quote display above input */}
                <QuoteDisplay />

                {/* Interactive AskUserQuestion form — pinned directly above the composer so it
                    stays tucked against the input in every thread state (empty, short, scrolled).
                    Once answered, the read-only summary renders in the thread at the tool-call. */}
                <PendingUserQuestionCards threadId={threadId} messages={visibleMessages} />

                <ChatComposer
                    input={input}
                    onInputChange={handleInputChange}
                    slashPicker={slashPicker}
                    attachments={attachedFiles}
                    onFileSelect={handleFileSelect}
                    onImagePaste={handleImagePaste}
                    onRemoveAttachment={handleRemoveFile}
                    selectedModel={selectedModel}
                    onModelChange={handleModelChange}
                    selectedTools={selectedTools}
                    onToolsChange={handleSelectedToolsChange}
                    selectedMCPServers={selectedMCPServers}
                    onMCPServersChange={handleSelectedMCPServersChange}
                    toolsCompactView={toolsCompactView}
                    onToolsCompactViewChange={handleToolsCompactViewChange}
                    selectedSkillIds={composerSkillIds}
                    onSkillsChange={handleSkillsChange}
                    reasoningEffort={reasoningEffort}
                    onReasoningEffortChange={handleReasoningEffortChange}
                    workspaceId={currentThread?.workspaceId}
                    onWorkspaceChange={handleWorkspaceChange}
                    enableArtifacts={currentThread?.enableArtifacts ?? false}
                    onArtifactsChange={handleArtifactsChange}
                    useWorktree={currentThread?.metadata?.useWorktree ?? null}
                    onUseWorktreeChange={handleUseWorktreeChange}
                    isIncognito={currentThread?.isIncognito ?? false}
                    onIncognitoChange={handleIncognitoChange}
                    models={models}
                    threadHasMessages={(currentThread?.messages?.length ?? 0) > 0}
                    onSubmit={handleComposerSubmit}
                    isStreaming={localIsLoading}
                    onStop={handleComposerStop}
                    errorMode={!!generationError}
                    textareaRef={textAreaRef}
                    onTextareaHeightChange={handleTextareaHeightChange}
                    overlay={composerOverlay}
                    toolsExtras={composerToolsExtras}
                    rightExtras={composerRightExtras}
                >
                    {composerFilesPicker}
                </ChatComposer>
            </div>

            {/* Conversation Timeline - pinned to viewport right, vertically
                centered in the space between the floating artifact bar's
                actual rendered bottom and the composer's top. The bar
                publishes its viewport-bottom into --floating-artifact-bar-
                bottom via a ResizeObserver in ArtifactSidebar, so this
                positioning auto-adjusts to badge changes, theme tweaks,
                future tabs, etc. — no magic numbers. When the artifact
                sidebar is open, a plain right-3 would fall inside the
                sidebar's territory, so we shift the ruler left by the
                sidebar's width to keep it just left of the sidebar's
                border instead of hiding it entirely. */}
            {showTimeline && (
                <ChatTimeline
                    messages={visibleMessages}
                    onMessageClick={scrollToMessage}
                    className="fixed -translate-y-1/2 z-30 transition-[right] duration-300 ease-out"
                    style={{
                        right: isArtifactSidebarOpen ? `${artifactSidebarWidth + 12}px` : '12px',
                        top: `calc((var(--floating-artifact-bar-bottom, 256px) + 16px + 100vh - ${inputHeight}px - 12px) / 2)`,
                    }}
                />
            )}

            {/* Unified Debug Panel — portals to document.body */}
            <DebugPanelWrapper />
        </div>
    );
}
