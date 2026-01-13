import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { toast } from 'sonner';
import useSWR, { useSWRConfig } from 'swr';
import { useNavigate, useParams } from 'react-router-dom';
import { useAtom } from 'jotai';
import { newChatThreadManager as chatThreadManager, ChatThreadWithMessages, ChatThread, ChatMessage } from '@/lib/newChatThreads';
import { ConversationTimeline } from '@/components/ConversationTimeline';
import { chatApiClient } from '@/services';
import { BroadcastMessage } from '@/services';
import type {
    ToolAnalysisStage,
    ToolAnalysisProgressData,
    SkillAnalysisStage,
    SkillAnalysisProgressData,
    MemoryRetrievalStage,
    MemoryRetrievalProgressData,
    RetrievedMemory,
    PermissionDecisionAction,
    ToolPermissionRequest,
    QueuedMessage,
} from '@/types/chat';
import { useI18n, useSettings, usePrompts, useMCPServers, useMCPClientTools, useThreadTodos } from '@/hooks';
import { ChatMessageCard } from '@/components/ChatMessageCard';
import { TypingIndicator } from '@/components/TypingIndicator';
import { TodoListIndicator } from '@/components/TodoListIndicator';
import { AlertTriangle, ArrowDown, Pencil, XIcon, Gauge, Clock, Trash2, ArrowUpIcon } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { QuoteDisplay } from '@/components/QuoteDisplay';
import { fileQuoteAtom, formatQuoteForSubmission } from '@/atoms/quote';
import {
    PromptInput,
    PromptInputAttachments,
    PromptInputFileUpload,
    PromptInputModelCombobox,
    PromptInputSubmit,
    PromptInputTextarea,
    PromptInputTextareaRef,
    PromptInputToolbar,
    PromptInputTools,
} from '@/components/ai-elements/prompt-input';
import { ModelWithProvider } from '@/services';
import { FileUIPart, TextUIPart, isToolUIPart, ToolUIPart } from 'ai';
import { ToolPermission } from '@/components/ai-elements/tool-permission';
import { Tool as ToolCollapsible, ToolContent, ToolHeader } from '@/components/ai-elements/tool';
import { Button } from '@/components/ui/button';
import { filePartsToAttachments, type AttachmentDraft } from '@/lib/attachmentUtils';
import { ToolSelectorAction } from '@/components/ToolSelectorAction';
import { SkillSelectorAction, AUTO_SKILL_SELECTION, type SkillSelectionMode } from '@/components/SkillSelectorAction';
import { ReasoningEffortAction, type ReasoningEffort } from '@/components/ReasoningEffortAction';
import { IncognitoAction } from '@/components/IncognitoAction';
import { SpeechInputAction } from '@/components/SpeechInputAction';
import { WorkspaceSelectorAction } from '@/components/WorkspaceSelectorAction';
import type { ExtendedToolSelectionMode, ToolKey } from '@/constants/tools';
import { sortToolKeys, AUTO_TOOL_SELECTION, ALL_TOOL_KEYS } from '@/constants/tools';
import { useReveal } from '@/contexts/useRevealContext';
import { useArtifactWorkspaceContext } from '@/contexts/useArtifactWorkspaceContext';
import { useChristmas } from '@/contexts/ChristmasContext';
import { CHRISTMAS_MARKER, SnowAccumulation } from '@/components/ChristmasEffects';
import { threadStates } from '@/lib/threadState';
import { cn } from '@/lib/utils';
import { PromptsPicker, type PickerSelectResult, type BuiltInCommand } from '@/components/PromptsPicker';
import { WorkspaceFilesPicker } from '@/components/WorkspaceFilesPicker';
import { useACPCommands, usePluginCommands } from '@/hooks';
import { PluginStatusBarInline } from '@/components/PluginStatusBar';
import { settingsSyncClient } from '@/lib/settingsSync';
import { pluginsApiClient } from '@/services/pluginsApiClient';

const extractResponseBodyError = (responseBodyJson: string): string | null => {
    // Fix invalid JSON escape sequences (e.g., \` which is not valid in JSON)
    // JSON only allows: \", \\, \/, \b, \f, \n, \r, \t, \uXXXX
    const fixedJson = responseBodyJson.replace(/\\([^"\\/bfnrtu])/g, '$1');

    try {
        const parsed = JSON.parse(fixedJson);
        if (parsed?.error?.message) {
            const msg = parsed.error.message;
            const metadata = parsed.error.metadata;
            if (metadata?.raw) {
                // Try to parse the nested raw JSON as well
                try {
                    const rawParsed = JSON.parse(metadata.raw.replace(/\\([^"\\/bfnrtu])/g, '$1'));
                    if (rawParsed?.error?.message) {
                        return `${msg}\n${rawParsed.error.message}`;
                    }
                } catch {
                    // If nested parse fails, just return the raw string
                    return `${msg}\n${metadata.raw}`;
                }
                return `${msg}\n${metadata.raw}`;
            }
            return msg;
        }
        if (parsed?.error && typeof parsed.error === 'string') {
            return parsed.error;
        }
        if (parsed?.message) {
            return parsed.message;
        }
    } catch {
        // Not valid JSON, return null
    }
    return null;
};

const sanitizeGenerationError = (rawError: string, fallback: string): string => {
    if (!rawError) return fallback;

    // Try to extract meaningful error from responseBody first
    const responseBodyMatch = rawError.match(/responseBody:\s*'([^']+)'/);
    if (responseBodyMatch) {
        const extracted = extractResponseBodyError(responseBodyMatch[1]);
        if (extracted) {
            return extracted;
        }
    }

    // Also try responseBody with double quotes or as raw JSON
    const responseBodyMatch2 = rawError.match(/responseBody:\s*"([^"]+)"/);
    if (responseBodyMatch2) {
        const extracted = extractResponseBodyError(responseBodyMatch2[1].replace(/\\"/g, '"'));
        if (extracted) {
            return extracted;
        }
    }

    const lines = rawError.split('\n');
    const sanitized: string[] = [];
    const seen = new Set<string>();

    for (const line of lines) {
        const trimmed = line.trimEnd();
        const compact = trimmed.trim();
        if (/^(at\s|file:\/\/|node:)/.test(compact)) {
            break;
        }

        if (!compact) {
            if (sanitized.length > 0 && sanitized[sanitized.length - 1].trim() === '') {
                continue;
            }
            sanitized.push('');
            continue;
        }

        const normalized = compact.toLowerCase();
        if (seen.has(normalized)) {
            continue;
        }

        seen.add(normalized);
        sanitized.push(compact);
    }

    const joined = sanitized.join('\n').trim();
    return joined.length > 0 ? joined : fallback;
};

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
        setIsOpen,
        setActiveTab,
        isOpen: isArtifactSidebarOpen,
        workspaceId,
        fileTree,
    } = useArtifactWorkspaceContext();

    // Show floating artifact bar offset when workspace exists and sidebar is closed
    // This matches the condition in ArtifactSidebar.tsx that shows the floating icons
    const showFloatingArtifactBar = workspaceId && !isArtifactSidebarOpen;

    const { threadId } = useParams<{ threadId: string }>();
    const navigate = useNavigate();
    const [input, setInput] = useState('');
    const [localIsLoading, setLocalIsLoading] = useState(false);
    const [generationError, setGenerationError] = useState<string | null>(null);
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
    const [selectedMCPServers, setSelectedMCPServers] = useState<string[]>([]);
    const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
    const [editingTargetId, setEditingTargetId] = useState<string | null>(null);
    const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);
    // Queued messages submitted while generation is in progress
    const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
    // Ref to track current queuedMessages for thread switching (avoids dependency cycle in effect)
    const queuedMessagesRef = useRef<QueuedMessage[]>([]);
    queuedMessagesRef.current = queuedMessages;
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
        if (retryingMessageIndex === -1) return currentThread.messages;
        return currentThread.messages.slice(0, retryingMessageIndex);
    }, [currentThread?.id, currentThread?.messages, retryingMessageIndex, threadId]);

    const [inputHeight, setInputHeight] = useState(0);
    const [toolAnalysisStage, setToolAnalysisStage] = useState<ToolAnalysisStage | null>(null);
    const [toolAnalysisMessage, setToolAnalysisMessage] = useState<string | null>(null);
    const [toolAnalysisSelectedTools, setToolAnalysisSelectedTools] = useState<string[]>([]);
    const [skillAnalysisStage, setSkillAnalysisStage] = useState<SkillAnalysisStage | null>(null);
    const [skillAnalysisMessage, setSkillAnalysisMessage] = useState<string | null>(null);
    const [skillAnalysisSelectedSkills, setSkillAnalysisSelectedSkills] = useState<string[]>([]);
    const [memoryRetrievalStage, setMemoryRetrievalStage] = useState<MemoryRetrievalStage | null>(null);
    // Map of toolCallId -> ToolPermissionRequest for pending permission requests (stores ALL threads)
    const [pendingPermissionRequests, setPendingPermissionRequests] = useState<Map<string, ToolPermissionRequest>>(new Map());
    // Filtered permission requests for current thread only
    const currentThreadPermissionRequests = useMemo(() => {
        const filtered = new Map<string, ToolPermissionRequest>();
        for (const [toolCallId, request] of pendingPermissionRequests) {
            if (request.threadId === threadId) {
                filtered.set(toolCallId, request);
            }
        }
        return filtered;
    }, [pendingPermissionRequests, threadId]);
    const [memoryRetrievalMessage, setMemoryRetrievalMessage] = useState<string | null>(null);
    const [retrievedMemories, setRetrievedMemories] = useState<RetrievedMemory[]>([]);
    // Context compaction state
    const [isCompacting, setIsCompacting] = useState(false);
    const [compactionInfo, setCompactionInfo] = useState<{ compactedCount: number; savedTokens: number } | null>(null);
    // Context usage state
    const [contextUsage, setContextUsage] = useState<{ usagePercent: number; totalTokens: number; contextWindow: number } | null>(null);
    // Todo list from hook - extracts from message history
    const uiMessages = useMemo(() => currentThread?.messages?.map(m => m.message), [currentThread?.messages]);
    const { todos, updateTodos, clearRealtimeTodos, clearTodos } = useThreadTodos(uiMessages, threadId);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const messagesContentRef = useRef<HTMLDivElement>(null);
    const textAreaRef = useRef<PromptInputTextareaRef>(null);
    const messagesContainerRef = useRef<HTMLDivElement>(null);
    const inputContainerRef = useRef<HTMLDivElement>(null);
    const [followBottom, setFollowBottom] = useState(true);
    const followBottomRef = useRef(followBottom);
    followBottomRef.current = followBottom;

    // Conversation Timeline state
    const [showTimeline, setShowTimeline] = useState(false);
    const [currentVisibleMessageId, setCurrentVisibleMessageId] = useState<string | null>(null);
    const messageRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());

    // Thread content visibility state - used to hide content during thread switch to prevent flicker
    // Initialize as false so content is hidden until scroll completes
    const [threadContentReady, setThreadContentReady] = useState(false);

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

    // Reset thread content visibility state when switching threads
    // This ensures content is hidden during thread switch to prevent flicker
    // Also clear thread-specific state to prevent cross-thread leakage
    // Note: pendingPermissionRequests is NOT cleared here - it stores requests for ALL threads
    // and is filtered by threadId when rendering
    useEffect(() => {
        console.log('[Chat] Thread switch effect triggered, new threadId:', threadId);
        setThreadContentReady(false);
        hasScrolledRef.current = false;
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
    }, [threadId, clearRealtimeTodos]);

    // Listen for plugin settings changes and reload the plugin
    useEffect(() => {
        const unsubscribe = settingsSyncClient.addSettingsListener(async message => {
            if (message.type === 'plugin_settings_updated') {
                const { id } = message.data;
                console.log(`[Chat] Plugin settings updated: ${id}, reloading plugin...`);
                try {
                    // Get plugin info to check if it's enabled
                    const plugin = await pluginsApiClient.getPlugin(id);
                    if (plugin?.enabled) {
                        // Reload plugin by disabling and re-enabling
                        await pluginsApiClient.disablePlugin(id);
                        await pluginsApiClient.enablePlugin(id);
                        console.log(`[Chat] Plugin ${id} reloaded successfully`);

                        // Re-trigger thread.activated hook to update plugin UI (e.g., status bar)
                        if (threadId) {
                            await chatApiClient.activateThread(threadId);
                            console.log(`[Chat] Re-activated thread ${threadId} to refresh plugin state`);
                        }
                    }
                } catch (err) {
                    console.error(`[Chat] Failed to reload plugin ${id}:`, err);
                }
            }
        });

        return unsubscribe;
    }, [threadId]);

    // Prompts picker state
    const [promptsPickerOpen, setPromptsPickerOpen] = useState(false);
    const [promptsSearchValue, setPromptsSearchValue] = useState('');
    const { prompts } = usePrompts();
    // Ref to store pending prompt content for immediate submission (bypasses async state update)
    const pendingPromptContentRef = useRef<string | null>(null);

    // Workspace files picker state
    const [filesPickerOpen, setFilesPickerOpen] = useState(false);
    const [filesSearchValue, setFilesSearchValue] = useState('');

    // Christmas easter egg
    const { enableChristmasForThread, setCurrentThread } = useChristmas();
    const sanitizedGenerationError = useMemo(() => {
        if (!generationError) return null;
        return sanitizeGenerationError(generationError, t('errors.generationError'));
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
    const { commands: pluginCommands, executeCommand: executePluginCommand } = usePluginCommands();

    // Built-in commands
    const builtInCommands = useMemo<BuiltInCommand[]>(() => [{ id: 'compact', description: t('chat.compact.commandDescription') }], [t]);

    // Memoize model options for the combobox to prevent re-renders during streaming
    const modelOptions = useMemo(
        () =>
            models?.map(model => ({
                value: `${model.providerId}:${model.id}`,
                label: model.name && model.name !== model.id ? model.name : model.id,
                modelId: model.id,
                providerName: model.providerName,
                providerType: model.providerType,
                capabilities: model.capabilities,
            })) ?? [],
        [models]
    );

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

    // When messages are loaded for the current thread, scroll to bottom and show content
    useEffect(() => {
        // Only proceed if we haven't scrolled yet and currentThread matches the URL threadId
        if (!hasScrolledRef.current && currentThread?.id === threadId && currentThread?.messages) {
            hasScrolledRef.current = true;

            if (currentThread.messages.length > 0) {
                // Use requestAnimationFrame to ensure DOM is updated, then scroll
                requestAnimationFrame(() => {
                    // Use scrollTop for more reliable synchronous scrolling
                    const container = messagesContainerRef.current;
                    if (container) {
                        container.scrollTop = container.scrollHeight;
                    }
                    // Wait a bit longer to ensure scroll is painted before showing
                    setTimeout(() => {
                        setThreadContentReady(true);
                    }, 100);
                });
            } else {
                // Empty thread - just show content immediately
                setThreadContentReady(true);
            }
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

            // Load reasoningEffort from persisted thread data if available, otherwise use session state
            const persistedEffort = isCurrentThreadSynced ? (currentThread?.reasoningEffort as ReasoningEffort | undefined) : undefined;
            setReasoningEffort(persistedEffort ?? state.reasoningEffort ?? 'medium');

            // Load tools from persisted thread data if available, otherwise use session state
            const persistedTools = isCurrentThreadSynced ? currentThread?.tools : undefined;
            const persistedToolsCompactView = isCurrentThreadSynced ? currentThread?.toolsCompactView : undefined;

            // Only reset input/loading/files/tools when actually switching threads
            // This prevents refetch-triggered currentThread updates from resetting localIsLoading
            // while user is in the middle of sending a message
            if (isThreadSwitch) {
                setInput(state.input);
                // Use server-side isGenerating state only if currentThread matches the new threadId
                // Otherwise use cached state (defaults to false for new threads)
                const serverIsGenerating = isCurrentThreadSynced ? currentThread?.isGenerating : undefined;
                setLocalIsLoading(serverIsGenerating ?? state.isLoading);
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
        }
    }, [
        threadId,
        getThreadState,
        saveThreadState,
        currentThread?.id,
        currentThread?.reasoningEffort,
        currentThread?.tools,
        currentThread?.toolsCompactView,
        currentThread?.isGenerating,
        getDefaultToolSelection,
    ]);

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

    // Reset appliedPersistedToolsForThreadRef when switching to a new thread
    useEffect(() => {
        if (threadId !== appliedPersistedToolsForThreadRef.current) {
            appliedPersistedToolsForThreadRef.current = null;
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

            // Detect "/" trigger for prompts picker
            // Only trigger when "/" is at start or after whitespace, and there are prompts, plugin commands, or built-in commands available
            const match = value.match(/(?:^|\s)\/(\S*)$/);
            if (match && (prompts.length > 0 || pluginCommands.length > 0 || builtInCommands.length > 0)) {
                setPromptsSearchValue(match[1] || '');
                setPromptsPickerOpen(true);
            } else {
                setPromptsPickerOpen(false);
                setPromptsSearchValue('');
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
        [threadId, saveThreadState, prompts.length, pluginCommands.length, builtInCommands.length, workspaceId, fileTree.length]
    );

    // Stable callback for textarea onChange to avoid unnecessary re-renders
    const handleTextareaChange = useCallback(
        (e: React.ChangeEvent<HTMLTextAreaElement>) => {
            handleInputChange(e.target.value);
        },
        [handleInputChange]
    );

    // Handle prompt/command selection from picker
    const handlePromptSelect = useCallback(
        (result: PickerSelectResult) => {
            // Remove the "/" trigger text
            const baseInput = input.replace(/(?:^|\s)\/\S*$/, '').trim();

            if (result.type === 'prompt') {
                // For prompts: replace with content and auto-submit
                const prompt = result.prompt;
                const finalContent = baseInput ? `${baseInput} ${prompt.content}` : prompt.content;

                // Store the content in ref for immediate use by sendMessage
                pendingPromptContentRef.current = finalContent;
                setInput(finalContent);
                setPromptsPickerOpen(false);
                setPromptsSearchValue('');

                // Auto-submit after a short delay to ensure UI updates
                setTimeout(() => {
                    const form = document.querySelector('form[data-slot="prompt-input"]');
                    if (form) {
                        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                    }
                }, 50);
            } else if (result.type === 'acp-command') {
                // For ACP commands: insert command text
                const command = result.command;
                const commandText = `/${command.name}`;

                // If command expects input, add trailing space and don't auto-submit
                // If command has no input, auto-submit immediately
                const hasInputHint = Boolean(command.input?.hint);
                const finalContent = baseInput ? `${baseInput} ${commandText}${hasInputHint ? ' ' : ''}` : `${commandText}${hasInputHint ? ' ' : ''}`;

                setInput(finalContent);
                setPromptsPickerOpen(false);
                setPromptsSearchValue('');

                if (!hasInputHint) {
                    // Auto-submit commands that don't require input
                    pendingPromptContentRef.current = finalContent;
                    setTimeout(() => {
                        const form = document.querySelector('form[data-slot="prompt-input"]');
                        if (form) {
                            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                        }
                    }, 50);
                }
                // If has input hint, user will type the input and submit manually
            } else if (result.type === 'plugin-command') {
                // For plugin commands: execute immediately
                const command = result.command;
                setInput(baseInput); // Clear the /command text
                setPromptsPickerOpen(false);
                setPromptsSearchValue('');

                // Execute the plugin command silently (no loading toast for interactive commands)
                const commandName = command.title || command.id;
                executePluginCommand(command.id).catch(err => {
                    toast.error(`${commandName} failed: ${err?.message || 'Unknown error'}`);
                });
            } else if (result.type === 'built-in-command') {
                // For built-in commands: insert command text and auto-submit
                const command = result.command;
                const commandText = `/${command.id}`;
                const finalContent = baseInput ? `${baseInput} ${commandText}` : commandText;

                pendingPromptContentRef.current = finalContent;
                setInput(finalContent);
                setPromptsPickerOpen(false);
                setPromptsSearchValue('');

                // Auto-submit after a short delay
                setTimeout(() => {
                    const form = document.querySelector('form[data-slot="prompt-input"]');
                    if (form) {
                        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                    }
                }, 50);
            }
        },
        [input, executePluginCommand]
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
            if (!currentThread) return;
            try {
                const newThread = await chatThreadManager.branchThreadFromMessage(currentThread, messageId);
                if (newThread) {
                    navigate(`/chat/${newThread.id}`);
                }
            } catch (error) {
                console.error('Failed to create branch:', error);
            }
        },
        [currentThread, navigate]
    );

    // Handle tool permission decision with optimistic update
    const handlePermissionDecision = useCallback(async (toolCallId: string, decision: PermissionDecisionAction, reason?: string) => {
        // Optimistic update: immediately update UI before API call completes
        setPendingPermissionRequests(prev => {
            const next = new Map(prev);
            if (decision === 'approved_all') {
                // For "approved_all", update all pending requests in this thread
                next.forEach((request, key) => {
                    if (request.decision === 'pending') {
                        next.set(key, {
                            ...request,
                            decision: 'approved_all',
                            decidedAt: new Date().toISOString(),
                        });
                    }
                });
            } else {
                const existingRequest = next.get(toolCallId);
                if (existingRequest) {
                    next.set(toolCallId, {
                        ...existingRequest,
                        decision,
                        denialReason: reason,
                        decidedAt: new Date().toISOString(),
                    });
                }
            }
            return next;
        });

        try {
            await chatThreadManager.submitToolPermissionDecision(toolCallId, decision, reason);
        } catch (error) {
            console.error('Failed to submit permission decision:', error);
            // Rollback on error: revert to pending state
            setPendingPermissionRequests(prev => {
                const next = new Map(prev);
                if (decision === 'approved_all') {
                    next.forEach((request, key) => {
                        if (request.decision === 'approved_all') {
                            next.set(key, { ...request, decision: 'pending', decidedAt: undefined });
                        }
                    });
                } else {
                    const existingRequest = next.get(toolCallId);
                    if (existingRequest) {
                        next.set(toolCallId, { ...existingRequest, decision: 'pending', denialReason: undefined, decidedAt: undefined });
                    }
                }
                return next;
            });
        }
    }, []);

    // Handle file upload
    const handleFileSelect = useCallback(
        (file: File, dataUrl?: string, mediaType?: string) => {
            const actualMediaType = mediaType || file.type || 'application/octet-stream';
            const newAttachment = { file, dataUrl, mediaType: actualMediaType };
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

    // Handle file removal
    const handleRemoveFile = useCallback(
        (index: number) => {
            const newFiles = attachedFiles.filter((_, i) => i !== index);
            setAttachedFiles(newFiles);
            if (threadId) {
                saveThreadState(threadId, { attachedFiles: newFiles });
            }
        },
        [attachedFiles, threadId, saveThreadState]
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
            if (threadId) {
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

    const handleSkillsChange = useCallback(
        async (skillIds: SkillSelectionMode) => {
            if (threadId) {
                await chatThreadManager.updateThread(threadId, { skillIds });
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
            setRetryingMessageId(messageId);
            handleIsLoadingChange(true);
        },
        [handleIsLoadingChange]
    );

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

    // Listen to message container scroll
    useEffect(() => {
        const messagesContainer = messagesContainerRef.current;
        if (!messagesContainer) return;

        const handleScroll = () => {
            // Auto-follow only when user is near the bottom
            const isNearBottom = messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight <= 50;
            setFollowBottom(isNearBottom);
            const shouldShowShadow = messagesContainer.scrollTop > 10;
            onShowShadowChange?.(shouldShowShadow);
        };

        messagesContainer.addEventListener('scroll', handleScroll, { passive: true });
        return () => messagesContainer.removeEventListener('scroll', handleScroll);
    }, [onShowShadowChange, currentThread?.id]);

    useEffect(() => {
        if (!threadId) return;

        const unsubscribeThreads = chatThreadManager.addListener((message: BroadcastMessage) => {
            if (message.type === 'thread_generating') {
                const threadData = message.data as ChatThread;
                // Always update threadStates for any thread's generation status
                // This ensures we have accurate state when switching back to that thread
                saveThreadState(threadData.id, { isLoading: threadData.isGenerating });

                if (threadData.id !== threadId) return;
                handleIsLoadingChange(threadData.isGenerating);
                // Clear only stage/message indicators when generation ends
                // Keep selectedTools/selectedSkills and retrievedMemories until metadata is updated
                // (they will be reset when next generation starts via progress events)
                if (!threadData.isGenerating) {
                    setToolAnalysisStage(null);
                    setToolAnalysisMessage(null);
                    setSkillAnalysisStage(null);
                    setSkillAnalysisMessage(null);
                    setMemoryRetrievalStage(null);
                    setMemoryRetrievalMessage(null);
                }
                // Don't clear retryingMessageId here - let it clear when message is no longer in the list
            } else if (message.type === 'generation_error') {
                const errorData = message.data as { threadId?: string; error: string };
                // Always update threadStates for any thread's generation error
                if (errorData.threadId) {
                    saveThreadState(errorData.threadId, { isLoading: false });
                }
                if (errorData.threadId && errorData.threadId !== threadId) return;
                const errorText = errorData.error?.trim() ? errorData.error : t('errors.generationError');
                console.error('Generation error:', errorText);
                setGenerationError(errorText);
                handleIsLoadingChange(false);
                // Don't clear retryingMessageId here - let the useEffect handle it when the message
                // is replaced. This prevents the old message from flickering back during retry errors.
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
            } else if (message.type === 'permission_request') {
                // Handle new permission request
                // Always store the request regardless of current thread - it will be filtered when rendering
                const request = message.data as ToolPermissionRequest;
                console.log('[Chat] Received permission_request:', {
                    requestThreadId: request.threadId,
                    currentThreadId: threadId,
                    toolCallId: request.toolCallId,
                    toolName: request.toolName,
                });
                setPendingPermissionRequests(prev => {
                    console.log('[Chat] Adding permission request to state, previous count:', prev.size);
                    const next = new Map(prev);
                    next.set(request.toolCallId, request);
                    return next;
                });
            } else if (message.type === 'permission_decision') {
                // Handle permission decision (update or remove from pending)
                // Always update the request regardless of current thread - it will be filtered when rendering
                const request = message.data as ToolPermissionRequest;
                console.log('[Chat] Received permission_decision:', request);
                setPendingPermissionRequests(prev => {
                    const next = new Map(prev);
                    if (request.decision === 'pending') {
                        next.set(request.toolCallId, request);
                    } else {
                        // Keep the decided request in the map so UI can show the decision status
                        next.set(request.toolCallId, request);
                    }
                    return next;
                });
            } else if (message.type === 'message_deleted') {
                // Handle message deletion - clean up associated permission requests
                const data = message.data as { id: string; threadId?: string };
                const deletedMessageId = data.id;
                setPendingPermissionRequests(prev => {
                    // Find and remove any permission requests associated with the deleted message
                    const next = new Map(prev);
                    let hasChanges = false;
                    for (const [toolCallId, request] of prev) {
                        if (request.messageId === deletedMessageId) {
                            next.delete(toolCallId);
                            hasChanges = true;
                        }
                    }
                    return hasChanges ? next : prev;
                });
            } else if (message.type === 'context_compaction_started') {
                // Handle context compaction started
                const startData = message.data as { threadId: string; messageCount: number };
                if (startData.threadId !== threadId) return;
                console.log(`[Chat] Context compaction started for ${startData.messageCount} messages`);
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
                console.log(
                    `[Chat] Context compacted: ${compactionData.compactedMessageCount} messages, ` +
                        `${compactionData.originalTokens} -> ${compactionData.compactedTokens} tokens`
                );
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
            } else if (message.type === 'todo_update') {
                // Handle todo list update
                const todoData = message.data as {
                    threadId: string | null;
                    todos: Array<{ content: string; activeForm?: string; status: 'pending' | 'in_progress' | 'completed'; updatedAt: string }>;
                };
                if (todoData.threadId !== threadId) return;
                updateTodos(todoData.todos);
            }
        });

        return () => {
            unsubscribeThreads();
        };
    }, [threadId, handleIsLoadingChange, saveThreadState, t, updateTodos, globalMutate, selectedModel]);

    // Clear retryingMessageId when the message is no longer in the thread (replaced by new response)
    useEffect(() => {
        if (!retryingMessageId || !currentThread) return;
        const messageStillExists = currentThread.messages.some(m => m.id === retryingMessageId);
        if (!messageStillExists) {
            setRetryingMessageId(null);
        }
    }, [retryingMessageId, currentThread]);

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
                // Auto-select this file and open sidebar during active generation
                // Only triggers when localIsLoading is true to prevent opening on thread switch
                if (lastAutoSelectedFileRef.current !== filePath && localIsLoading) {
                    lastAutoSelectedFileRef.current = filePath;
                    selectFile(filePath);
                    setIsOpen(true);
                    setActiveTab('files');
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
    }, [
        currentThread?.messages,
        workspaceId,
        localIsLoading,
        updateStreamingFile,
        removeStreamingFile,
        clearStreamingFiles,
        selectFile,
        setIsOpen,
        setActiveTab,
    ]);

    const scrollToBottom = useCallback(() => {
        const container = messagesContainerRef.current;
        if (!container) return;
        // Only scroll if not already at bottom (within 5px tolerance)
        // This prevents unnecessary scroll adjustments that cause flickering
        const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distanceFromBottom > 5) {
            container.scrollTop = container.scrollHeight;
        }
    }, []);

    // Scroll to a specific message (used by ConversationTimeline)
    const scrollToMessage = useCallback((messageId: string) => {
        const element = messageRefsMap.current.get(messageId);
        if (element) {
            element.scrollIntoView({ behavior: 'smooth', block: 'start' });
            setFollowBottom(false); // Disable follow-bottom when user navigates manually
            setCurrentVisibleMessageId(messageId); // Immediately highlight the target message
        }
    }, []);

    // Register message element ref (used by ChatMessageCard wrapper)
    const registerMessageRef = useCallback((messageId: string, element: HTMLDivElement | null) => {
        if (element) {
            messageRefsMap.current.set(messageId, element);
        } else {
            messageRefsMap.current.delete(messageId);
        }
    }, []);

    // Auto-show timeline when content exceeds viewport
    useEffect(() => {
        const container = messagesContainerRef.current;
        const content = messagesContentRef.current;
        if (!container) return;

        const checkOverflow = () => {
            const hasOverflow = container.scrollHeight > container.clientHeight + 100; // Add buffer
            setShowTimeline(hasOverflow);
        };

        // Check on resize and content changes
        const resizeObserver = new ResizeObserver(checkOverflow);
        resizeObserver.observe(container);
        // Also observe content element for height changes (when messages are added/rendered)
        if (content) {
            resizeObserver.observe(content);
        }

        // Initial check
        checkOverflow();

        return () => resizeObserver.disconnect();
    }, [currentThread?.id]); // Re-run when thread changes

    // Track current visible message for timeline highlighting using IntersectionObserver
    useEffect(() => {
        const container = messagesContainerRef.current;
        if (!container || visibleMessages.length === 0) return;

        // Filter to get only user/assistant messages for timeline
        const timelineMessages = visibleMessages.filter(m => m.message.role === 'user' || m.message.role === 'assistant');
        if (timelineMessages.length === 0) return;

        const observerCallback: IntersectionObserverCallback = entries => {
            // Find the most visible entry that is intersecting
            let bestEntry: IntersectionObserverEntry | null = null;
            let bestRatio = 0;

            for (const entry of entries) {
                if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
                    bestRatio = entry.intersectionRatio;
                    bestEntry = entry;
                }
            }

            if (bestEntry) {
                const messageId = (bestEntry.target as HTMLElement).dataset.messageId;
                if (messageId) {
                    setCurrentVisibleMessageId(messageId);
                }
            }
        };

        const observer = new IntersectionObserver(observerCallback, {
            root: container,
            rootMargin: '-20% 0px -60% 0px', // Favor items in upper portion of viewport
            threshold: [0, 0.25, 0.5, 0.75, 1],
        });

        // Observe all message elements
        messageRefsMap.current.forEach(element => {
            observer.observe(element);
        });

        // Handle edge cases: scrolled to top or bottom
        const handleScroll = () => {
            if (container.scrollTop <= 10) {
                // At the top, highlight first message
                setCurrentVisibleMessageId(timelineMessages[0].id);
            } else if (container.scrollTop + container.clientHeight >= container.scrollHeight - 10) {
                // At the bottom, highlight last message
                setCurrentVisibleMessageId(timelineMessages[timelineMessages.length - 1].id);
            }
        };

        container.addEventListener('scroll', handleScroll);

        // Initial check
        handleScroll();

        return () => {
            observer.disconnect();
            container.removeEventListener('scroll', handleScroll);
        };
    }, [visibleMessages, currentThread?.id]);

    // Monitor messages container height changes (for Markdown rendering completion)
    // Observe content height changes (e.g., streaming tokens, images loading)
    // Use ref to always read the latest followBottom value without recreating the observer
    // Re-run when currentThread?.id changes to ensure we observe the correct DOM element
    // (messagesContentRef DOM element only exists when currentThread is not null)
    useEffect(() => {
        const contentEl = messagesContentRef.current;
        if (!contentEl) return;

        // Throttle scroll using requestAnimationFrame to avoid excessive reflows
        let rafId: number | null = null;
        const resizeObserver = new ResizeObserver(() => {
            if (followBottomRef.current && rafId === null) {
                rafId = requestAnimationFrame(() => {
                    rafId = null;
                    scrollToBottom();
                });
            }
        });

        resizeObserver.observe(contentEl);
        return () => {
            resizeObserver.disconnect();
            if (rafId !== null) cancelAnimationFrame(rafId);
        };
    }, [currentThread?.id, scrollToBottom]);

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

        // Add file parts
        for (const attachment of combinedFiles) {
            if (!attachment.dataUrl) continue;
            const mt = attachment.mediaType || 'application/octet-stream';
            const filePart: FileUIPart = {
                type: 'file',
                mediaType: mt === 'application/json' || mt.startsWith('text/') ? 'text/plain' : mt,
                url: attachment.dataUrl,
                filename: attachment.file.name,
            };
            contentParts.push(filePart);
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
            setFollowBottom(true);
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
    ]);

    // Track previous loading state to detect when generation completes
    const prevIsLoadingRef = useRef(localIsLoading);

    // Send queued messages when generation completes
    useEffect(() => {
        const wasLoading = prevIsLoadingRef.current;
        prevIsLoadingRef.current = localIsLoading;

        // If generation just completed (was loading, now not loading) and we have queued messages
        if (wasLoading && !localIsLoading && queuedMessages.length > 0) {
            // Small delay to ensure the UI has updated before sending next message
            const timer = setTimeout(() => {
                sendQueuedMessages();
            }, 100);
            return () => clearTimeout(timer);
        }
    }, [localIsLoading, queuedMessages.length, sendQueuedMessages]);

    const sendMessage = async () => {
        if (!currentThread) return;

        setGenerationError(null);

        // Use pending prompt content if available (from prompt picker), otherwise use input state
        const rawMessageContent = pendingPromptContentRef.current ?? input;
        pendingPromptContentRef.current = null; // Clear the ref after use

        // Format message content with quote if present
        const messageContent = fileQuote ? formatQuoteForSubmission(fileQuote, rawMessageContent.trim()) : rawMessageContent;

        // Handle /compact command
        if (messageContent.trim().toLowerCase() === '/compact') {
            handleInputChange('');
            if (!threadId) {
                toast.error(t('chat.compact.error'));
                return;
            }
            // Set compacting state immediately for responsive UI
            // WebSocket events will also update the state, and handle the completion
            console.log('[Chat] Starting manual compact for thread:', threadId);
            setIsCompacting(true);
            setFollowBottom(true);
            // Delay scroll to ensure compacting UI is rendered first
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    scrollToBottom();
                });
            });
            chatApiClient
                .compactThread(threadId)
                .then(result => {
                    console.log('[Chat] /compact result:', result);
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

        if ((!messageContent.trim() && attachedFiles.length === 0 && !fileQuote) || !selectedModel) return;

        // If currently generating, queue the message instead of sending
        if (localIsLoading && !editingTargetId) {
            const queuedMessage: QueuedMessage = {
                id: `queued-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
                content: messageContent.trim(),
                attachedFiles: attachedFiles.map(f => ({
                    file: f.file,
                    dataUrl: f.dataUrl,
                    mediaType: f.mediaType,
                })),
                timestamp: new Date().toISOString(),
            };
            setQueuedMessages(prev => [...prev, queuedMessage]);
            handleInputChange('');
            setAttachedFiles([]);
            if (threadId) {
                saveThreadState(threadId, { attachedFiles: [] });
            }
            // Keep input focused
            setTimeout(() => {
                if (textAreaRef.current) {
                    textAreaRef.current.focus();
                }
            }, 0);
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

        // Add file parts as FileUIPart (do not flatten)
        for (const attachment of attachedFiles) {
            if (!attachment.dataUrl) continue;
            const mt = attachment.mediaType || 'application/octet-stream';
            const filePart: FileUIPart = {
                type: 'file',
                mediaType: mt === 'application/json' || mt.startsWith('text/') ? 'text/plain' : mt,
                url: attachment.dataUrl,
                filename: attachment.file.name,
            };
            contentParts.push(filePart);
        }

        const userMessage = {
            role: 'user' as const,
            parts: contentParts,
        };

        handleInputChange('');
        setAttachedFiles([]);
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

        // Optimistically reflect the outgoing message in the UI
        const wasEditing = Boolean(editingTargetId);
        const editingTargetIdSnapshot = editingTargetId;
        const optimisticMessageId = editingTargetIdSnapshot ?? `optimistic-${Date.now()}`;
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
            setFollowBottom(true);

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
            });

            shouldRollbackOptimistic = false;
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

    return (
        <div className="flex flex-col h-full pl-3 pb-3 pt-0 min-w-0 relative">
            <div
                ref={messagesContainerRef}
                className={cn(
                    'flex-1 overflow-y-auto overflow-x-hidden min-w-0 transition-[margin,padding] duration-300',
                    showFloatingArtifactBar ? 'pr-14' : 'pr-3'
                )}
                style={{
                    opacity: messagesVisible && threadContentReady ? 1 : 0,
                    transition: threadContentReady ? 'opacity 500ms cubic-bezier(0.25, 0.1, 0.25, 1)' : 'none',
                    overflowAnchor: 'none', // Disable scroll anchoring to prevent flickering when TypingIndicator is removed
                }}
            >
                {/* Message list */}
                <div ref={messagesContentRef} className="space-y-4 pb-4">
                    {visibleMessages.map((message, index) => {
                        // Pass autoSelectedTools, autoSelectedSkills, and retrievedMemories to the last assistant message
                        const isLastMessage = index === visibleMessages.length - 1;
                        const isLastAssistant = isLastMessage && message.message.role === 'assistant';
                        const showAutoTools = isLastAssistant && toolAnalysisSelectedTools.length > 0;
                        const showAutoSkills = isLastAssistant && skillAnalysisSelectedSkills.length > 0;
                        const showRetrievedMemories = isLastAssistant && retrievedMemories.length > 0;

                        return (
                            <div key={message.metadata?.slotId || message.id} ref={el => registerMessageRef(message.id, el)} data-message-id={message.id}>
                                <ChatMessageCard
                                    currentThread={currentThread}
                                    message={message}
                                    isLoading={localIsLoading}
                                    selectedModel={selectedModel}
                                    selectedTools={selectedTools}
                                    selectedMCPServers={selectedMCPServers}
                                    reasoningEffort={selectedModelSupportsReasoning ? reasoningEffort : undefined}
                                    autoSelectedTools={showAutoTools ? toolAnalysisSelectedTools : undefined}
                                    autoSelectedSkills={showAutoSkills ? skillAnalysisSelectedSkills : undefined}
                                    retrievedMemories={showRetrievedMemories ? retrievedMemories : undefined}
                                    pendingPermissionRequests={currentThreadPermissionRequests}
                                    subagentMessages={subagentMessages}
                                    isDeleting={Boolean(deletingMessageIds?.has(message.id))}
                                    onEditRequest={handleEditRequest}
                                    onBranchRequest={handleBranchRequest}
                                    onRetryStart={handleRetryStart}
                                    onPermissionDecision={handlePermissionDecision}
                                />
                            </div>
                        );
                    })}
                    {/* Standalone permission requests - those without a corresponding tool part */}
                    {/* For ACP providers, permission_request may arrive before or instead of tool_call */}
                    {/* We show these standalone and keep them visible even after approval */}
                    {(() => {
                        // Collect all toolCallIds from message parts
                        const existingToolCallIds = new Set<string>();
                        for (const { message } of visibleMessages) {
                            if (message.role === 'assistant' && message.parts) {
                                for (const part of message.parts) {
                                    if (
                                        part &&
                                        typeof part === 'object' &&
                                        'toolCallId' in part &&
                                        typeof (part as { toolCallId: unknown }).toolCallId === 'string'
                                    ) {
                                        existingToolCallIds.add((part as { toolCallId: string }).toolCallId);
                                    }
                                }
                            }
                        }
                        // Find standalone permission requests (those without a corresponding tool part)
                        // Include both pending and decided ones for ACP providers
                        // currentThreadPermissionRequests is already filtered by threadId
                        const standaloneRequests: ToolPermissionRequest[] = [];
                        for (const [toolCallId, request] of currentThreadPermissionRequests) {
                            if (!existingToolCallIds.has(toolCallId)) {
                                standaloneRequests.push(request);
                            }
                        }
                        if (standaloneRequests.length === 0) return null;

                        // Helper to get tool state based on decision
                        const getToolState = (decision: string): 'permission-requested' | 'input-available' | 'permission-denied' => {
                            if (decision === 'pending') return 'permission-requested';
                            if (decision === 'denied') return 'permission-denied';
                            return 'input-available'; // approved or approved_all -> show as running
                        };

                        return (
                            <div className="space-y-3 pb-4">
                                {standaloneRequests.map(request => (
                                    <div key={request.id} className="space-y-2">
                                        <ToolCollapsible defaultOpen>
                                            <ToolHeader type={request.toolName} state={getToolState(request.decision)} />
                                            <ToolContent>
                                                {request.input != null && (
                                                    <div className="px-4 pb-2">
                                                        <pre className="text-xs text-muted-foreground overflow-auto max-h-32">
                                                            {typeof request.input === 'string' ? request.input : JSON.stringify(request.input, null, 2)}
                                                        </pre>
                                                    </div>
                                                )}
                                            </ToolContent>
                                        </ToolCollapsible>
                                        <ToolPermission permissionRequest={request} toolCallId={request.toolCallId} onDecision={handlePermissionDecision} />
                                    </div>
                                ))}
                            </div>
                        );
                    })()}
                    <div ref={messagesEndRef} />
                </div>
                {/* Typing indicator - show when loading/retrying with user message last, OR when compacting, OR when showing compaction result */}
                {((localIsLoading || retryingMessageId) &&
                    visibleMessages.length > 0 &&
                    (retryingMessageId || visibleMessages[visibleMessages.length - 1].message.role === 'user')) ||
                isCompacting ||
                compactionInfo ? (
                    <div className="pb-4">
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
                    </div>
                ) : null}
            </div>

            {!followBottom && (
                <Button
                    onClick={() => {
                        setFollowBottom(true);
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

                {/* Todo list indicator */}
                {todos.length > 0 && <TodoListIndicator todos={todos} className="mb-2" onClear={clearTodos} />}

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
                                className="h-7 w-7 rounded-full hover:bg-primary/10"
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
                        {/* Queued message list */}
                        <div className="max-h-32 overflow-y-auto">
                            {queuedMessages.map((msg, index) => (
                                <div
                                    key={msg.id}
                                    className={cn(
                                        'flex items-start justify-between gap-2 px-3 py-2',
                                        index !== queuedMessages.length - 1 && 'border-b border-border/20'
                                    )}
                                >
                                    <p className="flex-1 text-sm text-foreground line-clamp-2 break-words">
                                        {msg.content || (msg.attachedFiles.length > 0 ? `[${msg.attachedFiles.length} ${t('chat.queuedMessages.files')}]` : '')}
                                    </p>
                                    <button
                                        type="button"
                                        aria-label={t('common.delete')}
                                        className="shrink-0 rounded-full p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                                        onClick={() => removeQueuedMessage(msg.id)}
                                    >
                                        <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* Quote display above input */}
                <QuoteDisplay />

                <div className="relative">
                    {/* Christmas snow accumulation on input area - wraps around top and sides */}
                    <div className="absolute z-50 pointer-events-none" style={{ top: '-14px', left: '-4px', right: '-4px', height: '42px' }}>
                        <SnowAccumulation variant="piling-rounded" borderRadius={12} />
                    </div>
                    <PromptInput
                        onSubmit={e => {
                            e.preventDefault();
                            sendMessage();
                        }}
                        onFileDrop={handleFileSelect}
                        accept="image/*,.pdf,.doc,.docx,.txt,.md,.json,.csv"
                        maxSizeInMB={10}
                        className="relative bg-transparent"
                    >
                        <PromptInputAttachments attachments={attachedFiles} onRemove={handleRemoveFile} />
                        <PromptInputTextarea
                            ref={textAreaRef}
                            value={input}
                            onChange={handleTextareaChange}
                            onImagePaste={handleImagePaste}
                            placeholder={t('chat.typing')}
                            disabled={!selectedModel}
                            resizable
                            onHeightChange={handleTextareaHeightChange}
                            submitKey={settings?.keybindings?.sendMessage}
                            useSystemCaret={settings?.ui?.useSystemCaret}
                        />
                        <PromptInputToolbar>
                            <PromptInputTools>
                                <PromptInputFileUpload
                                    onFileSelect={handleFileSelect}
                                    disabled={!selectedModel || localIsLoading}
                                    accept="image/*,.pdf,.doc,.docx,.txt,.md,.json,.csv"
                                    maxSizeInMB={10}
                                />
                                {selectedModelSupportsTools && (
                                    <WorkspaceSelectorAction
                                        currentWorkspaceId={currentThread?.workspaceId}
                                        threadHasMessages={(currentThread?.messages?.length ?? 0) > 0}
                                        onWorkspaceChange={handleWorkspaceChange}
                                        disabled={localIsLoading}
                                        enableArtifacts={currentThread?.enableArtifacts ?? false}
                                        onArtifactsChange={handleArtifactsChange}
                                    />
                                )}
                                {selectedModelSupportsTools && (
                                    <ToolSelectorAction
                                        selectedTools={selectedTools}
                                        onChange={handleSelectedToolsChange}
                                        selectedMCPServers={selectedMCPServers}
                                        onMCPServersChange={handleSelectedMCPServersChange}
                                        isCompactView={toolsCompactView}
                                        onCompactViewChange={handleToolsCompactViewChange}
                                    />
                                )}
                                {selectedModelSupportsTools && (
                                    <SkillSelectorAction
                                        selectedSkillIds={currentThread?.skillIds ?? getDefaultSkillSelection()}
                                        onChange={handleSkillsChange}
                                        disabled={localIsLoading}
                                    />
                                )}
                                {selectedModelSupportsReasoning && (
                                    <ReasoningEffortAction value={reasoningEffort} onChange={handleReasoningEffortChange} disabled={localIsLoading} />
                                )}
                                <PromptInputModelCombobox value={selectedModel} onValueChange={handleModelChange} models={modelOptions} />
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
                                {/* Plugin status bar items */}
                                <PluginStatusBarInline />
                            </PromptInputTools>
                            <div className="flex items-center gap-1 shrink-0 ml-auto pr-0.5">
                                <IncognitoAction value={currentThread?.isIncognito ?? false} onChange={handleIncognitoChange} disabled={localIsLoading} />
                                <SpeechInputAction
                                    onTranscript={text => {
                                        // Append transcribed text to input
                                        setInput(prev => (prev ? `${prev} ${text}` : text));
                                    }}
                                    disabled={localIsLoading}
                                />
                                {/* Stop button when generating, otherwise show submit button */}
                                {localIsLoading ? (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <PromptInputSubmit
                                                className="prompt-submit-button"
                                                status="streaming"
                                                type="button"
                                                onClick={stopCurrentGeneration}
                                            />
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                            <span>{t('chat.stopGeneration')}</span>
                                        </TooltipContent>
                                    </Tooltip>
                                ) : (
                                    <PromptInputSubmit
                                        className="prompt-submit-button"
                                        status={generationError ? 'error' : 'ready'}
                                        disabled={!selectedModel || (!input.trim() && attachedFiles.length === 0)}
                                    />
                                )}
                            </div>
                        </PromptInputToolbar>
                        {/* Prompts Picker */}
                        <PromptsPicker
                            open={promptsPickerOpen}
                            onOpenChange={setPromptsPickerOpen}
                            onSelect={handlePromptSelect}
                            searchValue={promptsSearchValue}
                            acpCommands={acpCommands}
                            pluginCommands={pluginCommands}
                            builtInCommands={builtInCommands}
                        />
                        {/* Workspace Files Picker */}
                        <WorkspaceFilesPicker
                            open={filesPickerOpen}
                            onOpenChange={setFilesPickerOpen}
                            onSelect={handleWorkspaceFileSelect}
                            searchValue={filesSearchValue}
                            files={fileTree}
                        />
                    </PromptInput>
                </div>
            </div>

            {/* Conversation Timeline - absolutely positioned on the right, vertically centered in messages area */}
            {showTimeline && (
                <ConversationTimeline
                    messages={visibleMessages}
                    currentMessageId={currentVisibleMessageId ?? undefined}
                    onMessageClick={scrollToMessage}
                    className="absolute right-3 -translate-y-1/2"
                    style={{ top: `calc(50% - ${inputHeight / 2}px)` }}
                />
            )}
        </div>
    );
}
