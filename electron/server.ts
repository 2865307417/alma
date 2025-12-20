/* eslint-disable @typescript-eslint/no-explicit-any */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import cors from 'cors';
import mammoth from 'mammoth';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAihubmix } from '@aihubmix/ai-sdk-provider';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createAzure } from '@ai-sdk/azure';
import { createACPProvider } from '@mcpc-tech/acp-ai-provider';
import {
    streamText,
    generateText,
    UIMessage,
    convertToModelMessages,
    readUIMessageStream,
    ModelMessage,
    FilePart,
    TextPart,
    UserContent,
    stepCountIs,
    isToolUIPart,
    LanguageModelUsage,
    wrapLanguageModel,
    LanguageModel,
    type TextStreamPart,
    type ToolSet,
} from 'ai';
import { hermesToolMiddleware } from '@ai-sdk-tool/parser';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import net from 'net';
import { handleResponsesApiRequest } from './responses-api';
import { databaseService, type Provider, type ThreadSearchResult } from './database-sqlite';
import type { StoredProviderModel, ChatThreadWithMessages, ChatMessage } from './database-schema';
import {
    memoryService,
    type EmbeddingProvider,
    formatMemoriesForContext,
    MEMORY_SUMMARIZATION_PROMPT,
    TEMPORARY_MEMORY_CLEANUP_PROMPT,
    type ParsedMemory,
} from './memory-service';
import type { MemoryMetadata, MemoryDurability, MCPServerConfigData } from './database-schema';
import { isMCPStdioConfig, isMCPRemoteConfig } from './database-schema';
import { builtInTools, type BuiltInToolSet } from './tools/builtInTools';
import { toolPermissionManager, type ToolPermissionRequest } from './tools/permissionManager';
import { runWithWorkspaceAsync } from './tools/utils';
import { ARTIFACTS_SYSTEM_PROMPT } from './artifacts-prompt';
import { performance } from 'node:perf_hooks';
import fontList from 'font-list';
import { parse as bestEffortJsonParse } from 'best-effort-json-parser';
import { networkFetch, invalidateNetworkSettingsCache, testProxyConnection, normalizeProxySettings } from './network';
import {
    getModelCapabilitiesForApi,
    supportsImageOutput,
    supportsReasoning,
    supportsFunctionCalling,
    initializeCapabilitiesCache,
    type ModelCapabilities,
} from './model-capabilities';
import { getEffectiveToolModel, getMemoryToolModel } from './tool-model';
import { parseModelString, extractModelId } from './model-utils';
import { analyzeToolsForMessage, type ToolAnalysisProgress, type ContextMessage, type AnalyzableToolKey, ALL_ANALYZABLE_TOOL_KEYS } from './tool-analysis';
import { mcpClientManager, toDnsFormat } from './mcp-client';
import { skillsManager, type Skill } from './skills/skillsManager';
import { copilotService, COPILOT_REQUEST_HEADERS } from './copilot-service';
import { workspaceFileWatcher, buildFileTree, getFileContent, type FileChangeEvent } from './fileWatcher';
import { terminalManager } from './terminalManager';
import { previewServerManager } from './previewServerManager';
import { bunRuntime } from './bunRuntime';
import { acpSessionManager, type ACPSessionConfig } from './acp-session-manager';
import { bunSandbox, type BunExecutionConfig } from './bunSandbox';

const AUTO_TOOL_SELECTION = '__auto__';

const MAX_AUTONOMOUS_TOOL_STEPS = 100;

// Model info with capabilities for API response
interface ModelWithCapabilities {
    id: string;
    name: string;
    capabilities: ModelCapabilities;
}

type ToolCallTimingTracker = {
    startTimes: Map<string, number>;
    startTimestamps: Map<string, number>; // Wall-clock timestamps for persistence across reconnects
    durations: Map<string, number>;
};

type UIPart = NonNullable<UIMessage['parts']>[number];

type UsageField = keyof Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens' | 'totalTokens' | 'reasoningTokens' | 'cachedInputTokens'>;

const USAGE_FIELDS: UsageField[] = ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cachedInputTokens'];

const normalizeUsageValue = (value?: number): number | undefined => {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

const sumUsageFieldValues = (first?: number, second?: number): number | undefined => {
    const normalizedFirst = normalizeUsageValue(first);
    const normalizedSecond = normalizeUsageValue(second);
    if (normalizedFirst == null && normalizedSecond == null) {
        return undefined;
    }
    return (normalizedFirst ?? 0) + (normalizedSecond ?? 0);
};

const mergeUsageMetrics = (base?: LanguageModelUsage, addition?: LanguageModelUsage): LanguageModelUsage | undefined => {
    if (!base && !addition) {
        return undefined;
    }

    const merged: Partial<LanguageModelUsage> = {};
    let hasValue = false;

    for (const field of USAGE_FIELDS) {
        const value = sumUsageFieldValues(base?.[field], addition?.[field]);
        if (typeof value === 'number') {
            merged[field] = value;
            hasValue = true;
        }
    }

    return hasValue ? (merged as LanguageModelUsage) : undefined;
};

const aggregateUsageFromSteps = (steps: Array<{ usage?: LanguageModelUsage }>): LanguageModelUsage | undefined => {
    return steps.reduce<LanguageModelUsage | undefined>((acc, step) => mergeUsageMetrics(acc, step.usage), undefined);
};

/**
 * Race a promise against a timeout. Returns undefined if timeout expires.
 */
const withTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> => {
    return Promise.race([promise, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), timeoutMs))]);
};

/**
 * Normalizes UIMessage tool parts for conversion to model messages.
 * The AI SDK's convertToModelMessages doesn't support 'input-streaming' or 'input-available' states.
 * These states occur when tool input is incomplete or ready but the tool hasn't executed yet.
 * This function converts such tool parts to 'output-error' state to indicate interrupted execution.
 */
const normalizeMessagesForConversion = (messages: UIMessage[]): UIMessage[] => {
    return messages.map(message => {
        if (!message.parts || message.role !== 'assistant') {
            return message;
        }

        const normalizedParts = message.parts.map(part => {
            // Check if this is a tool part that needs normalization
            if (isToolUIPart(part)) {
                const toolPart = part as any;
                const state = toolPart.state;

                // Convert incomplete tool states to output-error
                if (state === 'input-streaming' || state === 'input-available') {
                    return {
                        ...toolPart,
                        state: 'output-error',
                        errorText: 'Tool execution was interrupted',
                    };
                }
            }
            return part;
        });

        return {
            ...message,
            parts: normalizedParts,
        };
    });
};

/**
 * Custom stream processor for ACP providers.
 * The AI SDK's readUIMessageStream has a bug where it merges all text into a single part,
 * ignoring tool call boundaries. This causes text after tool calls to be merged into text
 * before tool calls, making tools appear at the end of the message.
 *
 * This processor correctly maintains separate text parts before and after tool calls.
 */
async function* processACPFullStream(
    fullStream: AsyncIterable<TextStreamPart<ToolSet>>,
    options?: { onError?: (error: unknown) => void }
): AsyncGenerator<UIMessage> {
    const parts: UIPart[] = [];
    let currentTextId: string | null = null;
    let currentTextContent = '';
    let currentReasoningId: string | null = null;
    let currentReasoningContent = '';

    // Track tool calls by id
    const toolCalls = new Map<
        string,
        {
            type: string;
            toolCallId: string;
            toolName: string;
            args: any;
            state: 'input-streaming' | 'input-available' | 'output-available' | 'output-error';
            output?: any;
            error?: string;
            partIndex: number;
            providerExecuted?: boolean;
        }
    >();

    // Helper to flush current text to parts
    const flushCurrentText = () => {
        if (currentTextId && currentTextContent) {
            parts.push({
                type: 'text',
                text: currentTextContent,
                state: 'done',
            } as UIPart);
            currentTextId = null;
            currentTextContent = '';
        }
    };

    // Helper to flush current reasoning to parts
    const flushCurrentReasoning = () => {
        if (currentReasoningId && currentReasoningContent) {
            parts.push({
                type: 'reasoning',
                text: currentReasoningContent,
                state: 'done',
            } as UIPart);
            currentReasoningId = null;
            currentReasoningContent = '';
        }
    };

    // Helper to build current UIMessage
    const buildUIMessage = (): UIMessage => {
        const messageParts: UIPart[] = [...parts];

        // Add current streaming text if any
        if (currentTextId) {
            messageParts.push({
                type: 'text',
                text: currentTextContent,
                state: 'streaming',
            } as UIPart);
        }

        // Add current streaming reasoning if any
        if (currentReasoningId) {
            messageParts.push({
                type: 'reasoning',
                text: currentReasoningContent,
                state: 'streaming',
            } as UIPart);
        }

        // Update tool parts in place
        for (const [, tool] of toolCalls) {
            const existingIndex = messageParts.findIndex(
                p => (p as any).toolCallId === tool.toolCallId && (p.type.startsWith('tool-') || p.type === 'dynamic-tool')
            );
            const toolPart = {
                type: `tool-${tool.toolName}`,
                toolCallId: tool.toolCallId,
                toolName: tool.toolName,
                input: tool.args,
                state: tool.state,
                ...(tool.output !== undefined ? { output: tool.output } : {}),
                ...(tool.error !== undefined ? { errorText: tool.error } : {}),
                ...(tool.providerExecuted !== undefined ? { providerExecuted: tool.providerExecuted } : {}),
            } as unknown as UIPart;

            if (existingIndex >= 0) {
                messageParts[existingIndex] = toolPart;
            }
        }

        return {
            role: 'assistant',
            parts: messageParts,
        } as UIMessage;
    };

    try {
        for await (const part of fullStream) {
            switch (part.type) {
                case 'start-step':
                    // Add step-start part
                    parts.push({ type: 'step-start' } as UIPart);
                    yield buildUIMessage();
                    break;

                case 'text-start':
                    // Flush any previous text and start new text segment
                    flushCurrentText();
                    currentTextId = part.id;
                    currentTextContent = '';
                    break;

                case 'text-delta':
                    // Handle id mismatch - ACP provider may send text-delta with different id
                    if (currentTextId !== part.id) {
                        // Flush any existing text and start new segment with this id
                        flushCurrentText();
                        currentTextId = part.id;
                        currentTextContent = '';
                    }
                    currentTextContent += part.text;
                    yield buildUIMessage();
                    break;

                case 'text-end':
                    if (currentTextId === part.id) {
                        // Finalize current text part
                        if (currentTextContent) {
                            parts.push({
                                type: 'text',
                                text: currentTextContent,
                                state: 'done',
                            } as UIPart);
                        }
                        currentTextId = null;
                        currentTextContent = '';
                        yield buildUIMessage();
                    }
                    break;

                case 'reasoning-start':
                    flushCurrentReasoning();
                    currentReasoningId = part.id;
                    currentReasoningContent = '';
                    break;

                case 'reasoning-delta':
                    if (currentReasoningId === part.id) {
                        currentReasoningContent += part.text;
                        yield buildUIMessage();
                    }
                    break;

                case 'reasoning-end':
                    if (currentReasoningId === part.id) {
                        if (currentReasoningContent) {
                            parts.push({
                                type: 'reasoning',
                                text: currentReasoningContent,
                                state: 'done',
                            } as UIPart);
                        }
                        currentReasoningId = null;
                        currentReasoningContent = '';
                        yield buildUIMessage();
                    }
                    break;

                case 'tool-input-start': {
                    // Flush current text before tool - this ensures text before tool is finalized
                    flushCurrentText();

                    const toolPartIndex = parts.length;
                    parts.push({
                        type: `tool-${part.toolName}`,
                        toolCallId: part.id,
                        toolName: part.toolName,
                        input: {},
                        state: 'input-streaming',
                        ...(part.providerExecuted !== undefined ? { providerExecuted: part.providerExecuted } : {}),
                    } as unknown as UIPart);

                    toolCalls.set(part.id, {
                        type: `tool-${part.toolName}`,
                        toolCallId: part.id,
                        toolName: part.toolName,
                        args: {},
                        state: 'input-streaming',
                        partIndex: toolPartIndex,
                        providerExecuted: part.providerExecuted,
                    });
                    yield buildUIMessage();
                    break;
                }

                case 'tool-input-delta': {
                    const tool = toolCalls.get(part.id);
                    if (tool) {
                        tool.state = 'input-streaming';
                        // Parse delta as JSON and merge with existing args
                        try {
                            // Tool input comes as JSON string chunks, we need to accumulate
                            // For now, just update state
                        } catch {
                            // Ignore parse errors during streaming
                        }
                        // Update the part in parts array
                        if (parts[tool.partIndex]) {
                            (parts[tool.partIndex] as any).state = 'input-streaming';
                        }
                        yield buildUIMessage();
                    }
                    break;
                }

                case 'tool-input-end': {
                    const tool = toolCalls.get(part.id);
                    if (tool) {
                        tool.state = 'input-available';
                        if (parts[tool.partIndex]) {
                            (parts[tool.partIndex] as any).state = 'input-available';
                        }
                        yield buildUIMessage();
                    }
                    break;
                }

                case 'tool-call': {
                    const tool = toolCalls.get(part.toolCallId);
                    if (tool) {
                        // AI SDK uses 'input' for tool arguments
                        const toolInput = (part as any).input ?? (part as any).args ?? {};
                        tool.args = toolInput;
                        tool.state = 'input-available';
                        if (parts[tool.partIndex]) {
                            (parts[tool.partIndex] as any).input = toolInput;
                            (parts[tool.partIndex] as any).state = 'input-available';
                        }
                        yield buildUIMessage();
                    }
                    break;
                }

                case 'tool-result': {
                    const tool = toolCalls.get(part.toolCallId);
                    if (tool) {
                        // AI SDK uses 'output' for tool results
                        const toolOutput = (part as any).output ?? (part as any).result;
                        tool.output = toolOutput;
                        tool.state = 'output-available';
                        if (parts[tool.partIndex]) {
                            (parts[tool.partIndex] as any).output = toolOutput;
                            (parts[tool.partIndex] as any).state = 'output-available';
                        }
                        yield buildUIMessage();
                    }
                    break;
                }

                case 'tool-error': {
                    const tool = toolCalls.get(part.toolCallId);
                    if (tool) {
                        const errorText = typeof part.error === 'string' ? part.error : String(part.error);
                        tool.error = errorText;
                        tool.state = 'output-error';
                        if (parts[tool.partIndex]) {
                            (parts[tool.partIndex] as any).errorText = errorText;
                            (parts[tool.partIndex] as any).state = 'output-error';
                        }
                        yield buildUIMessage();
                    }
                    break;
                }

                case 'file': {
                    // File parts need url property - construct from base64 if available
                    const fileData = part.file as any;
                    parts.push({
                        type: 'file',
                        url: fileData.url || (fileData.base64 ? `data:${fileData.mediaType};base64,${fileData.base64}` : ''),
                        mediaType: fileData.mediaType,
                    } as unknown as UIPart);
                    yield buildUIMessage();
                    break;
                }

                case 'source':
                    // Handle source parts if needed
                    break;

                case 'finish-step':
                case 'finish':
                    // Flush any remaining text/reasoning
                    flushCurrentText();
                    flushCurrentReasoning();
                    yield buildUIMessage();
                    break;

                case 'error':
                    options?.onError?.(part.error);
                    break;

                case 'abort':
                    return;
            }
        }

        // Final flush
        flushCurrentText();
        flushCurrentReasoning();
        yield buildUIMessage();
    } catch (error) {
        options?.onError?.(error);
        throw error;
    }
}

// Import delta types
import type {
    MessageDelta,
    MessageDeltaPayload,
    StreamingState,
    TextAppendDelta,
    TextDoneDelta,
    PartAddDelta,
    ToolInputAppendDelta,
    ToolOutputSetDelta,
} from './streaming-delta-types';

/**
 * StreamingDeltaTracker computes deltas between consecutive streaming updates.
 * Instead of sending full messages, we send only the changes (deltas).
 */
class StreamingDeltaTracker {
    private states = new Map<string, StreamingState>();
    private syncInterval: number;

    constructor(syncInterval = 20) {
        this.syncInterval = syncInterval;
    }

    /**
     * Initialize tracking for a new message
     */
    initMessage(messageId: string, threadId: string): void {
        this.states.set(messageId, {
            messageId,
            threadId,
            lastSeq: 0,
            lastParts: [],
            lastPartsJson: [],
        });
    }

    /**
     * Check if a message is being tracked
     */
    hasMessage(messageId: string): boolean {
        return this.states.has(messageId);
    }

    /**
     * Check if we should send a full sync (for recovery)
     */
    shouldSync(messageId: string): boolean {
        const state = this.states.get(messageId);
        return state ? state.lastSeq > 0 && state.lastSeq % this.syncInterval === 0 : false;
    }

    /**
     * Get current sequence number for a message
     */
    getSeq(messageId: string): number {
        return this.states.get(messageId)?.lastSeq ?? 0;
    }

    /**
     * Compute deltas between the current parts and the last known state
     * @param messageId - Internal tracking ID (uiMessageId)
     * @param threadId - Thread ID
     * @param currentParts - Current message parts
     * @param broadcastMessageId - ID to use in delta objects (defaults to messageId)
     */
    computeDeltas(messageId: string, threadId: string, currentParts: UIPart[], broadcastMessageId?: string): MessageDelta[] {
        const deltaMessageId = broadcastMessageId ?? messageId;
        const state = this.states.get(messageId);
        if (!state) {
            // Not tracking this message, init and return empty (will send full message)
            this.initMessage(messageId, threadId);
            const newState = this.states.get(messageId)!;
            newState.lastParts = this.cloneParts(currentParts);
            newState.lastPartsJson = currentParts.map(p => JSON.stringify(p));
            return [];
        }

        const deltas: MessageDelta[] = [];
        const prevParts = state.lastParts;
        const prevPartsJson = state.lastPartsJson;

        // Detect new parts added
        for (let i = prevParts.length; i < currentParts.length; i++) {
            state.lastSeq++;
            deltas.push({
                type: 'part_add',
                messageId: deltaMessageId,
                threadId,
                seq: state.lastSeq,
                part: currentParts[i],
            } as PartAddDelta);
        }

        // Detect changes in existing parts
        const minLen = Math.min(prevParts.length, currentParts.length);
        for (let i = 0; i < minLen; i++) {
            const prev = prevParts[i] as any;
            const curr = currentParts[i] as any;
            const currJson = JSON.stringify(curr);

            // Skip if unchanged
            if (prevPartsJson[i] === currJson) continue;

            // Text or reasoning append
            if ((curr.type === 'text' || curr.type === 'reasoning') && prev.type === curr.type) {
                const prevText = prev.text || '';
                const currText = curr.text || '';

                if (currText.length > prevText.length) {
                    const appendedText = currText.slice(prevText.length);
                    state.lastSeq++;
                    deltas.push({
                        type: 'text_append',
                        messageId: deltaMessageId,
                        threadId,
                        seq: state.lastSeq,
                        partIndex: i,
                        partType: curr.type,
                        text: appendedText,
                    } as TextAppendDelta);
                }

                // Check for state transition (streaming -> done)
                if (prev.state === 'streaming' && curr.state !== 'streaming') {
                    state.lastSeq++;
                    deltas.push({
                        type: 'text_done',
                        messageId: deltaMessageId,
                        threadId,
                        seq: state.lastSeq,
                        partIndex: i,
                        partType: curr.type,
                    } as TextDoneDelta);
                }
            }

            // Tool input streaming
            if (curr.type?.startsWith?.('tool-') && prev.type === curr.type) {
                const prevInput = prev.input || {};
                const currInput = curr.input || {};

                // Check each input key for appended content
                for (const key of Object.keys(currInput)) {
                    const prevVal = typeof prevInput[key] === 'string' ? prevInput[key] : '';
                    const currVal = typeof currInput[key] === 'string' ? currInput[key] : '';

                    if (currVal.length > prevVal.length) {
                        const appendedText = currVal.slice(prevVal.length);
                        state.lastSeq++;
                        deltas.push({
                            type: 'tool_input_append',
                            messageId: deltaMessageId,
                            threadId,
                            seq: state.lastSeq,
                            partIndex: i,
                            inputKey: key,
                            text: appendedText,
                        } as ToolInputAppendDelta);
                    }
                }

                // Tool output/state changes
                const prevOutput = JSON.stringify(prev.output);
                const currOutput = JSON.stringify(curr.output);
                if ((prev.state !== curr.state || prevOutput !== currOutput) && curr.output !== undefined) {
                    state.lastSeq++;
                    deltas.push({
                        type: 'tool_output_set',
                        messageId: deltaMessageId,
                        threadId,
                        seq: state.lastSeq,
                        partIndex: i,
                        output: curr.output,
                        state: curr.state,
                        errorText: curr.errorText,
                    } as ToolOutputSetDelta);
                }
            }
        }

        // Update state
        state.lastParts = this.cloneParts(currentParts);
        state.lastPartsJson = currentParts.map(p => JSON.stringify(p));

        return deltas;
    }

    /**
     * Clean up tracking for a completed message
     */
    cleanup(messageId: string): void {
        this.states.delete(messageId);
    }

    private cloneParts(parts: UIPart[]): UIPart[] {
        return parts.map(p => JSON.parse(JSON.stringify(p)));
    }
}

// Global delta tracker instance
const streamingDeltaTracker = new StreamingDeltaTracker();

export class APIServer {
    private app: express.Application;
    private server: import('http').Server | null = null;
    private port: number;
    private wss: WebSocketServer | null = null;
    private threadSyncClients = new Set<WebSocket>();
    private settingsSyncClients = new Set<WebSocket>();
    private providerSyncClients = new Set<WebSocket>();
    private memorySyncClients = new Set<WebSocket>();
    private activeGenerations = new Map<string, AbortController>();
    private galleryCacheDir: string;
    private whisperModelsDir: string;
    private whisperDownloads = new Map<
        string,
        {
            progress: number;
            abortController: AbortController;
            downloadedBytes: number;
            totalBytes: number;
            startTime: number;
            speed: number; // bytes per second
        }
    >();

    constructor(port: number = 23001) {
        this.port = port;
        this.app = express();
        const userDataPath = app?.getPath ? app.getPath('userData') : process.cwd();
        this.galleryCacheDir = path.join(userDataPath, 'gallery_cache');
        this.whisperModelsDir = path.join(userDataPath, 'whisper_models');
        // Ensure whisper models directory exists
        if (!fs.existsSync(this.whisperModelsDir)) {
            fs.mkdirSync(this.whisperModelsDir, { recursive: true });
        }
        this.setupMiddleware();
        this.setupRoutes();
        this.setupPermissionManager();
    }

    /**
     * Initialize the default workspace on startup
     */
    private initializeDefaultWorkspace(): void {
        try {
            const defaultWorkspace = databaseService.getOrCreateDefaultWorkspace();
            console.log(`[Workspace] Default workspace initialized: ${defaultWorkspace.path}`);
        } catch (error) {
            console.error('[Workspace] Failed to initialize default workspace:', error);
        }
    }

    /**
     * Setup the permission manager callbacks to broadcast permission requests via WebSocket.
     */
    private setupPermissionManager(): void {
        // When a new permission request is created, broadcast it to clients
        toolPermissionManager.setOnRequestCallback((request: ToolPermissionRequest) => {
            this.broadcastThreadSync('permission_request', request);
        });

        // When a permission decision is made, broadcast the update
        toolPermissionManager.setOnDecisionCallback((request: ToolPermissionRequest) => {
            this.broadcastThreadSync('permission_decision', request);
        });
    }

    // Compute and attach version metadata for a single message so UI can show 1/3 toggles during streaming
    private enrichMessageForBroadcast(message: import('./database-sqlite').ChatMessage): import('./database-sqlite').ChatMessage {
        try {
            // Use lightweight query - only fetches id, slotId, createdAt (no message content/images)
            const versionInfo = databaseService.getMessageVersionInfoByThreadId(message.threadId);
            const slot = message.slotId || message.id;
            const siblings = versionInfo.filter(m => (m.slotId || m.id) === slot).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
            const idx = siblings.findIndex(s => s.id === message.id);
            const meta = (message.metadata || {}) as any;
            message.metadata = {
                ...meta,
                slotId: slot,
                depth: typeof message.depth === 'number' ? message.depth : 0,
                versionIndex: idx === -1 ? 0 : idx,
                versionCount: siblings.length,
            };
        } catch (e) {
            // Ignore enrichment errors; send original message
        }
        return message;
    }

    /**
     * Extract and persist base64 image data from message parts.
     * Returns a new message with base64 URLs replaced by HTTP URLs.
     * This reduces WebSocket payload size during streaming by ~10MB per image.
     */
    private extractAndPersistImages(message: import('./database-sqlite').ChatMessage): import('./database-sqlite').ChatMessage {
        const parts = message.message?.parts;
        if (!parts) return message;

        let modified = false;
        const newParts = parts.map(part => {
            if (part.type === 'file') {
                const filePart = part as { type: 'file'; url?: string; mediaType?: string };
                if (filePart.url?.startsWith('data:') && filePart.mediaType?.includes('image')) {
                    // Extract base64 data
                    const base64Match = filePart.url.match(/^data:[^;]+;base64,(.+)$/);
                    if (base64Match) {
                        const base64Data = base64Match[1];
                        const ext = filePart.mediaType.split('/')[1] || 'png';
                        const filename = `stream-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
                        const filePath = path.join(this.galleryCacheDir, filename);

                        // Write synchronously to ensure file exists before broadcast
                        fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));

                        modified = true;
                        return {
                            ...filePart,
                            url: `http://localhost:${this.port}/api/gallery/cache/${filename}`,
                        };
                    }
                }
            }
            return part;
        });

        if (!modified) return message;

        return {
            ...message,
            message: {
                ...message.message,
                parts: newParts as typeof parts,
            },
        };
    }

    private formatGenerationError(error: unknown): string {
        if (error instanceof Error) {
            const details: string[] = [];
            const base = error.toString();
            if (base) {
                details.push(base);
            }
            if (error.stack) {
                details.push(error.stack);
            }

            const enriched = error as Error & {
                responseBody?: unknown;
                statusCode?: unknown;
                data?: unknown;
                cause?: unknown;
                url?: string;
                requestBodyValues?: unknown;
                lastError?: unknown;
                errors?: unknown[];
            };

            if (typeof enriched.statusCode === 'number') {
                details.push(`statusCode: ${enriched.statusCode}`);
            }

            if (typeof enriched.url === 'string') {
                details.push(`url: ${enriched.url}`);
            }

            if (enriched.requestBodyValues !== undefined) {
                try {
                    details.push(`requestBody: ${JSON.stringify(enriched.requestBodyValues)}`);
                } catch {
                    details.push(`requestBody: ${String(enriched.requestBodyValues)}`);
                }
            }

            if (typeof enriched.responseBody === 'string' && enriched.responseBody.trim().length > 0) {
                details.push(`responseBody: '${enriched.responseBody}'`);
            }

            if (enriched.data !== undefined) {
                try {
                    details.push(`data: ${JSON.stringify(enriched.data)}`);
                } catch {
                    details.push(`data: ${String(enriched.data)}`);
                }
            }

            if (enriched.cause) {
                details.push(`cause: ${this.formatGenerationError(enriched.cause)}`);
            }

            // Handle AI_RetryError which has lastError containing the detailed error info
            if (enriched.lastError) {
                details.push(`lastError: ${this.formatGenerationError(enriched.lastError)}`);
            }

            return details.join('\n');
        }

        if (typeof error === 'string') {
            return error;
        }

        try {
            return JSON.stringify(error, null, 2);
        } catch {
            return String(error);
        }
    }

    private setupMiddleware() {
        this.app.use(cors());
        // Increase payload size limit for image uploads (50MB)
        this.app.use(express.json({ limit: '50mb' }));
        this.app.use(express.urlencoded({ limit: '50mb', extended: true }));
        // Serve persisted gallery binaries
        fs.mkdirSync(this.galleryCacheDir, { recursive: true });
        this.app.use('/api/gallery/cache', express.static(this.galleryCacheDir));
        this.app.use((req, _res, next) => {
            console.log(`${new Date().toISOString()} ${req.method} ${req.path}`);
            next();
        });
    }

    private setupRoutes() {
        // Provider configuration routes
        this.app.get('/api/providers', this.getProviders.bind(this));
        this.app.post('/api/providers', this.createProvider.bind(this));
        this.app.put('/api/providers/:id', this.updateProvider.bind(this));
        this.app.delete('/api/providers/:id', this.deleteProvider.bind(this));
        this.app.post('/api/providers/:id/test', this.testProvider.bind(this));

        // Chat thread routes
        this.app.get('/api/threads', this.getThreads.bind(this));
        this.app.get('/api/threads/:id', this.getThread.bind(this));
        this.app.post('/api/threads', this.createThread.bind(this));
        this.app.put('/api/threads/:id', this.updateThread.bind(this));
        this.app.delete('/api/threads/:id', this.deleteThread.bind(this));
        this.app.post('/api/threads/:id/branch', this.branchThread.bind(this));

        // Chat message routes
        this.app.get('/api/threads/:threadId/messages', this.getMessages.bind(this));
        this.app.post('/api/messages/:messageId/switch-version', this.switchMessageVersion.bind(this));
        this.app.delete('/api/messages/:messageId', this.deleteMessage.bind(this));

        // Tool permission routes
        this.app.post('/api/tools/:toolCallId/permission', this.handleToolPermissionDecision.bind(this));

        // Search routes
        this.app.get('/api/search/threads', this.searchThreads.bind(this));

        // Settings routes
        this.app.get('/api/settings', this.getSettings.bind(this));
        this.app.put('/api/settings', this.updateSettings.bind(this));
        this.app.post('/api/settings/reset', this.resetSettings.bind(this));
        this.app.post('/api/settings/test-proxy', this.testProxy.bind(this));

        // Tool model routes
        this.app.get('/api/tool-model', this.getToolModel.bind(this));
        this.app.get('/api/tool-model/memory', this.getMemoryToolModelEndpoint.bind(this));
        this.app.post('/api/tool-model/test', this.testToolModel.bind(this));

        // Health check
        this.app.get('/api/health', (_req, res) => {
            res.json({ status: 'ok', timestamp: new Date().toISOString() });
        });

        // System fonts endpoint
        this.app.get('/api/system/fonts', async (_req, res) => {
            try {
                const fonts = await fontList.getFonts();
                // Remove quotes from font names and sort alphabetically
                const cleanedFonts = fonts.map(font => font.replace(/^["']|["']$/g, '')).sort((a, b) => a.localeCompare(b));
                res.json({ fonts: cleanedFonts });
            } catch (error) {
                console.error('Error getting system fonts:', error);
                res.status(500).json({ error: 'Failed to get system fonts' });
            }
        });

        // Models endpoint
        this.app.get('/api/models', this.getModels.bind(this));
        this.app.get('/api/providers/:id/models', this.getProviderModels.bind(this));
        this.app.post('/api/providers/:id/models/fetch', this.fetchProviderModels.bind(this));
        this.app.put('/api/providers/:id/models', this.updateProviderModels.bind(this));

        // ACP commands endpoint
        this.app.get('/api/threads/:threadId/providers/:providerId/acp-commands', this.getACPCommands.bind(this));

        // Chat completions endpoint
        this.app.post('/api/chat/completions', this.chatCompletions.bind(this));

        // OpenAI Responses API proxy endpoint (converts to Chat Completions API)
        // Path-based routing: /proxy/:providerId/v1/responses or /proxy/:providerId/responses
        this.app.post('/proxy/:providerId/v1/responses', this.handleResponsesApi.bind(this));
        this.app.post('/proxy/:providerId/responses', this.handleResponsesApi.bind(this));

        // Memory routes
        this.app.get('/api/memories', this.getMemories.bind(this));
        this.app.get('/api/memories/status', this.getMemoryServiceStatus.bind(this));
        this.app.get('/api/memories/stats', this.getMemoryStats.bind(this));
        this.app.get('/api/memories/embedding-model', this.getStoredEmbeddingModel.bind(this));
        this.app.get('/api/memories/rebuild-progress', this.getRebuildProgress.bind(this));
        this.app.get('/api/memories/:id', this.getMemory.bind(this));
        this.app.post('/api/memories', this.createMemory.bind(this));
        this.app.post('/api/memories/search', this.searchMemories.bind(this));
        this.app.post('/api/memories/rebuild', this.rebuildMemoryEmbeddings.bind(this));
        this.app.post('/api/memories/cancel-rebuild', this.cancelRebuild.bind(this));
        this.app.put('/api/memories/:id', this.updateMemory.bind(this));
        this.app.delete('/api/memories/:id', this.deleteMemory_.bind(this));
        this.app.delete('/api/memories', this.clearMemories.bind(this));

        // Gallery routes
        this.app.get('/api/gallery/images', this.getGalleryImages.bind(this));
        this.app.get('/api/gallery/images/:id', this.getGalleryImageById.bind(this));

        // Prompt Apps routes
        this.app.get('/api/prompt-apps', this.getPromptApps.bind(this));
        this.app.post('/api/prompt-apps', this.createPromptApp.bind(this));
        this.app.put('/api/prompt-apps/reorder', this.reorderPromptApps.bind(this)); // Must be before :id routes
        this.app.get('/api/prompt-apps/:id', this.getPromptApp.bind(this));
        this.app.put('/api/prompt-apps/:id', this.updatePromptApp.bind(this));
        this.app.delete('/api/prompt-apps/:id', this.deletePromptApp.bind(this));

        // Prompt App Executions routes
        this.app.get('/api/prompt-apps/:id/executions', this.getPromptAppExecutions.bind(this));
        this.app.post('/api/prompt-apps/:id/execute', this.executePromptApp.bind(this));

        // Quick Prompts routes
        this.app.get('/api/prompts', this.getPrompts.bind(this));
        this.app.post('/api/prompts', this.createPrompt.bind(this));
        this.app.put('/api/prompts/reorder', this.reorderPrompts.bind(this)); // Must be before :id routes
        this.app.get('/api/prompts/:id', this.getPrompt.bind(this));
        this.app.put('/api/prompts/:id', this.updatePrompt.bind(this));
        this.app.delete('/api/prompts/:id', this.deletePrompt.bind(this));
        this.app.get('/api/prompt-app-executions/:id', this.getPromptAppExecution.bind(this));
        this.app.delete('/api/prompt-app-executions/:id', this.deletePromptAppExecution.bind(this));

        // MCP Server routes
        this.app.get('/api/mcp-servers', this.getMCPServers.bind(this));
        this.app.get('/api/mcp-servers/:id', this.getMCPServer.bind(this));
        this.app.post('/api/mcp-servers', this.createMCPServer.bind(this));
        this.app.put('/api/mcp-servers/:id', this.updateMCPServer.bind(this));
        this.app.delete('/api/mcp-servers/:id', this.deleteMCPServer.bind(this));
        this.app.get('/api/mcp-marketplace', this.getMCPMarketplace.bind(this));

        // MCP Client routes (live server connections)
        this.app.get('/api/mcp-client/status', this.getMCPClientStatus.bind(this));
        this.app.get('/api/mcp-client/tools', this.getMCPClientTools.bind(this));
        this.app.post('/api/mcp-client/refresh', this.refreshMCPClient.bind(this));
        this.app.post('/api/mcp-client/reconnect/:name', this.reconnectMCPServer.bind(this));

        // Skills routes
        this.app.get('/api/skills', this.getSkills.bind(this));
        this.app.get('/api/skills/:id', this.getSkill.bind(this));
        this.app.put('/api/skills/:id', this.updateSkill.bind(this));
        this.app.delete('/api/skills/:id', this.deleteSkill.bind(this));
        this.app.post('/api/skills/refresh', this.refreshSkills.bind(this));
        this.app.get('/api/skills-path', this.getSkillsPath.bind(this));

        // Workspace routes - IMPORTANT: Put specific routes before generic :id routes
        this.app.get('/api/workspaces', this.getWorkspaces.bind(this));
        this.app.post('/api/workspaces', this.createWorkspace.bind(this));

        // Workspace file routes (for artifact sidebar) - must come before /api/workspaces/:id
        console.log('[Routes] Registering /api/workspaces/:id/files');
        this.app.get('/api/workspaces/:id/files', this.getWorkspaceFiles.bind(this));
        this.app.get('/api/workspaces/:id/files/{*filePath}', this.getWorkspaceFileContent.bind(this));

        // Debug test route
        this.app.get('/api/test-workspace-route', (_req, res) => {
            res.json({ message: 'Workspace routes are working' });
        });

        // Preview server routes - must come before /api/workspaces/:id
        this.app.post('/api/workspaces/:id/preview/start', this.startPreviewServer.bind(this));
        this.app.post('/api/workspaces/:id/preview/stop', this.stopPreviewServer.bind(this));
        this.app.get('/api/workspaces/:id/preview/status', this.getPreviewServerStatus.bind(this));
        this.app.get('/api/workspaces/:id/preview/detect', this.detectProjectType.bind(this));

        // Generic workspace CRUD routes - must come after specific routes
        this.app.get('/api/workspaces/:id', this.getWorkspace.bind(this));
        this.app.put('/api/workspaces/:id', this.updateWorkspace.bind(this));
        this.app.delete('/api/workspaces/:id', this.deleteWorkspace.bind(this));

        // Terminal routes
        this.app.post('/api/terminal/create', this.createTerminal.bind(this));
        this.app.delete('/api/terminal/:id', this.killTerminal.bind(this));
        this.app.get('/api/terminal/sessions', this.getTerminalSessions.bind(this));

        // Whisper model routes
        this.app.get('/api/whisper/models', this.getWhisperModels.bind(this));
        this.app.post('/api/whisper/models/:modelId/download', this.downloadWhisperModel.bind(this));
        this.app.delete('/api/whisper/models/:modelId', this.deleteWhisperModel.bind(this));

        // Bun sandbox routes
        this.app.get('/api/bun/status', this.getBunStatus.bind(this));
        this.app.post('/api/bun/install', this.installBun.bind(this));
        this.app.post('/api/bun/execute', this.executeBunCode.bind(this));
        this.app.get('/api/bun/executions/:id', this.getBunExecution.bind(this));
        this.app.delete('/api/bun/executions/:id', this.cancelBunExecution.bind(this));

        // 404 catch-all for unmatched routes (must be last)
        this.app.use('/api/{*path}', (req, res) => {
            console.log(`[404] Unmatched route: ${req.method} ${req.originalUrl}`);
            res.status(404).json({ error: 'Route not found', path: req.originalUrl });
        });

        console.log('[Routes] All routes registered');
    }

    private async searchThreads(req: express.Request, res: express.Response) {
        try {
            const coerceQueryParam = (value: unknown): string => {
                if (Array.isArray(value)) {
                    const first = value[0];
                    return typeof first === 'string' ? first : '';
                }
                return typeof value === 'string' ? value : '';
            };

            const queryValue: string = coerceQueryParam(req.query.q);
            const trimmed = queryValue.trim();

            if (!trimmed) {
                return res.status(400).json({ error: 'Query parameter "q" is required' });
            }

            const limitValue: string = coerceQueryParam(req.query.limit);
            const parsedLimit = limitValue ? Number.parseInt(limitValue, 10) : undefined;
            const safeLimit = typeof parsedLimit === 'number' && Number.isFinite(parsedLimit) ? parsedLimit : undefined;

            const results: ThreadSearchResult[] = databaseService.searchThreads(trimmed, {
                limit: safeLimit,
            });

            res.json(results);
        } catch (error) {
            console.error('Error searching threads:', error);
            res.status(500).json({ error: 'Failed to search threads' });
        }
    }

    private async getProviders(_req: express.Request, res: express.Response) {
        try {
            const providers = databaseService.getAllProviders();
            res.json(providers);
        } catch (error) {
            console.error('Error loading providers:', error);
            res.status(500).json({ error: 'Failed to load providers' });
        }
    }

    private async createProvider(req: express.Request, res: express.Response) {
        try {
            const { id, name, type, apiKey, baseURL } = req.body;

            if (!name || !type) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            const newProvider = databaseService.createProvider(name, type, apiKey || '', baseURL, id);

            // Broadcast provider creation to all connected clients
            this.broadcastProviderSync('provider_created', newProvider);

            res.status(201).json(newProvider);
        } catch (error) {
            console.error('Error creating provider:', error);
            res.status(500).json({ error: 'Failed to create provider' });
        }
    }

    private async updateProvider(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            // Check if baseURL is changing - if so, we need to clear the models cache
            const oldProvider = databaseService.getProviderById(id);
            const baseURLChanging = oldProvider && 'baseURL' in updates && oldProvider.baseURL !== updates.baseURL;

            const updatedProvider = databaseService.updateProvider(id, updates);

            if (!updatedProvider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // Clear availableModels if baseURL changed (since models will be different)
            if (baseURLChanging) {
                databaseService.updateProviderAvailableModels(id, []);
            }

            // Broadcast provider update to all connected clients
            this.broadcastProviderSync('provider_updated', updatedProvider);

            res.json(updatedProvider);
        } catch (error) {
            console.error('Error updating provider:', error);
            res.status(500).json({ error: 'Failed to update provider' });
        }
    }

    private async deleteProvider(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deleteProvider(id);

            if (!success) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // Broadcast provider deletion to all connected clients
            this.broadcastProviderSync('provider_deleted', { id });

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting provider:', error);
            res.status(500).json({ error: 'Failed to delete provider' });
        }
    }

    // Test provider connection by making a simple API call
    private async testProvider(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;
            const provider = databaseService.getProviderById(providerId);

            if (!provider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // ACP providers don't need API keys, they need acpCommand
            if (provider.type === 'acp') {
                if (!provider.acpCommand) {
                    return res.status(400).json({ error: 'ACP command is required' });
                }
            } else if (!provider.apiKey) {
                return res.status(400).json({ error: 'API key is required' });
            }

            const startTime = Date.now();
            let testResult: { success: boolean; error?: string; latencyMs?: number } = { success: false };

            switch (provider.type) {
                case 'openai':
                case 'deepseek':
                case 'moonshot':
                case 'openrouter':
                case 'custom': {
                    const baseURL =
                        provider.baseURL ||
                        (provider.type === 'openai'
                            ? 'https://api.openai.com/v1'
                            : provider.type === 'deepseek'
                              ? 'https://api.deepseek.com'
                              : provider.type === 'moonshot'
                                ? 'https://api.moonshot.cn/v1'
                                : provider.type === 'openrouter'
                                  ? 'https://openrouter.ai/api/v1'
                                  : '');

                    if (!baseURL) {
                        return res.status(400).json({ error: 'Base URL is required for custom providers' });
                    }

                    try {
                        const response = await networkFetch(`${baseURL}/models`, {
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            testResult = { success: true, latencyMs: Date.now() - startTime };
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            testResult = {
                                success: false,
                                error: `HTTP ${response.status}: ${errorText}`,
                                latencyMs: Date.now() - startTime,
                            };
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Connection failed',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                case 'aihubmix': {
                    // AiHubMix's /models endpoint doesn't require authentication,
                    // so we need to make a chat completion request to verify the API key
                    const baseURL = provider.baseURL || 'https://aihubmix.com/v1';
                    try {
                        const response = await networkFetch(`${baseURL}/chat/completions`, {
                            method: 'POST',
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                                'APP-Code': 'OJQA1051',
                            },
                            body: JSON.stringify({
                                model: 'gpt-4o-mini',
                                messages: [{ role: 'user', content: 'hi' }],
                                max_tokens: 1,
                            }),
                        });

                        if (response.ok) {
                            testResult = { success: true, latencyMs: Date.now() - startTime };
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            testResult = {
                                success: false,
                                error: `HTTP ${response.status}: ${errorText}`,
                                latencyMs: Date.now() - startTime,
                            };
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Connection failed',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                case 'anthropic': {
                    const baseURL = provider.baseURL || 'https://api.anthropic.com/v1';
                    try {
                        const response = await networkFetch(`${baseURL}/models`, {
                            headers: {
                                'x-api-key': provider.apiKey,
                                'anthropic-version': '2023-06-01',
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            testResult = { success: true, latencyMs: Date.now() - startTime };
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            testResult = {
                                success: false,
                                error: `HTTP ${response.status}: ${errorText}`,
                                latencyMs: Date.now() - startTime,
                            };
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Connection failed',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                case 'google': {
                    const baseURL = provider.baseURL || 'https://generativelanguage.googleapis.com/v1beta';
                    try {
                        const response = await networkFetch(`${baseURL}/models?key=${provider.apiKey}`);

                        if (response.ok) {
                            testResult = { success: true, latencyMs: Date.now() - startTime };
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            testResult = {
                                success: false,
                                error: `HTTP ${response.status}: ${errorText}`,
                                latencyMs: Date.now() - startTime,
                            };
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Connection failed',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                case 'azure': {
                    if (!provider.baseURL) {
                        return res.status(400).json({ error: 'API Host is required for Azure OpenAI' });
                    }

                    // Get configured deployments from availableModels or models
                    const deployments = provider.availableModels?.length ? provider.availableModels : provider.models?.length ? provider.models : null;

                    if (!deployments || deployments.length === 0) {
                        return res.status(400).json({
                            error: 'Please add at least one deployment to test the connection',
                        });
                    }

                    // Helper to check if a model is an image-only generation model (not chat-capable)
                    const isImageOnlyModel = (modelId: string): boolean => {
                        const lowerModelId = modelId.toLowerCase();
                        return lowerModelId.includes('gpt-image') || lowerModelId.includes('dall-e') || lowerModelId === 'dalle';
                    };

                    // Helper to check if a model is an embedding model
                    const isEmbeddingModel = (modelId: string): boolean => {
                        const lowerModelId = modelId.toLowerCase();
                        return lowerModelId.includes('embedding') || lowerModelId.includes('text-embedding');
                    };

                    // Find a chat-capable model for testing (prefer non-image, non-embedding models)
                    const chatCapableDeployment = deployments.find(d => !isImageOnlyModel(d.id) && !isEmbeddingModel(d.id));
                    const embeddingDeployment = deployments.find(d => isEmbeddingModel(d.id));
                    const imageDeployment = deployments.find(d => isImageOnlyModel(d.id));

                    // Prefer chat model, fall back to embedding, then image
                    const testDeployment = chatCapableDeployment || embeddingDeployment || imageDeployment;

                    if (!testDeployment) {
                        return res.status(400).json({
                            error: 'No suitable deployment found for testing',
                        });
                    }

                    const deploymentName = testDeployment.id;

                    try {
                        let testUrl: string;
                        let testBody: object;

                        if (provider.isResponseAPI) {
                            // Test using Azure OpenAI Responses API
                            testUrl = `${provider.baseURL}/openai/v1/responses`;
                            testBody = {
                                model: deploymentName,
                                input: 'Hi',
                                max_output_tokens: 16,
                            };
                        } else if (isEmbeddingModel(deploymentName)) {
                            // Test using Azure OpenAI Embeddings API
                            const apiVersion = provider.apiVersion || '2024-08-01-preview';
                            testUrl = `${provider.baseURL}/openai/deployments/${deploymentName}/embeddings?api-version=${apiVersion}`;
                            testBody = {
                                input: 'Hi',
                            };
                        } else if (isImageOnlyModel(deploymentName)) {
                            // Test using Azure OpenAI Images API
                            const apiVersion = provider.apiVersion || '2024-08-01-preview';
                            testUrl = `${provider.baseURL}/openai/deployments/${deploymentName}/images/generations?api-version=${apiVersion}`;
                            testBody = {
                                prompt: 'A red dot',
                                n: 1,
                                size: '1024x1024',
                            };
                        } else {
                            // Test using Azure OpenAI Chat Completions API
                            const apiVersion = provider.apiVersion || '2024-08-01-preview';
                            testUrl = `${provider.baseURL}/openai/deployments/${deploymentName}/chat/completions?api-version=${apiVersion}`;
                            testBody = {
                                messages: [{ role: 'user', content: 'Hi' }],
                                // Use max_completion_tokens for newer models (gpt-5.2 family, o-series)
                                // Older models also support this parameter in newer API versions
                                max_completion_tokens: 1,
                            };
                        }

                        const response = await networkFetch(testUrl, {
                            method: 'POST',
                            headers: {
                                'api-key': provider.apiKey,
                                'Content-Type': 'application/json',
                            },
                            body: JSON.stringify(testBody),
                        });

                        if (response.ok) {
                            testResult = { success: true, latencyMs: Date.now() - startTime };
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            // Parse error to get a cleaner message
                            let errorMessage = `HTTP ${response.status}`;
                            try {
                                const errorJson = JSON.parse(errorText);
                                errorMessage = errorJson.error?.message || errorMessage;
                            } catch {
                                errorMessage = errorText || errorMessage;
                            }
                            testResult = {
                                success: false,
                                error: errorMessage,
                                latencyMs: Date.now() - startTime,
                            };
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Connection failed',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                case 'copilot': {
                    // For GitHub Copilot, we need to get the real token from copilotService
                    try {
                        const copilotToken = await copilotService.getToken();
                        const response = await networkFetch('https://api.githubcopilot.com/models', {
                            headers: {
                                ...COPILOT_REQUEST_HEADERS,
                                Authorization: `Bearer ${copilotToken.token}`,
                            },
                        });

                        if (response.ok) {
                            testResult = { success: true, latencyMs: Date.now() - startTime };
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            testResult = {
                                success: false,
                                error: `HTTP ${response.status}: ${errorText}`,
                                latencyMs: Date.now() - startTime,
                            };
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Connection failed',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                case 'acp': {
                    // Test ACP provider by trying to initialize a session
                    try {
                        console.log(`[ACP] Testing provider ${provider.name} (command: ${provider.acpCommand})`);
                        const acpOptions: Parameters<typeof createACPProvider>[0] = {
                            command: provider.acpCommand!,
                            args: provider.acpArgs || [],
                            session: { cwd: process.cwd(), mcpServers: [] },
                        };
                        // Claude Code ACP handles auth externally - don't pass authMethodId
                        if (provider.acpAuthMethodId && provider.acpCommand !== 'claude-code-acp') {
                            (acpOptions as unknown as Record<string, unknown>).authMethodId = provider.acpAuthMethodId;
                        }
                        const tempProvider = createACPProvider(acpOptions);

                        try {
                            const session = await tempProvider.initSession();
                            const modelCount = session.models?.availableModels?.length || 0;
                            testResult = {
                                success: true,
                                latencyMs: Date.now() - startTime,
                                error: modelCount > 0 ? undefined : 'No models discovered',
                            };
                        } finally {
                            tempProvider.cleanup();
                        }
                    } catch (error) {
                        testResult = {
                            success: false,
                            error: error instanceof Error ? error.message : 'Failed to initialize ACP session',
                            latencyMs: Date.now() - startTime,
                        };
                    }
                    break;
                }

                default:
                    return res.status(400).json({ error: `Unknown provider type: ${provider.type}` });
            }

            res.json(testResult);
        } catch (error) {
            console.error('Error testing provider:', error);
            res.status(500).json({ error: 'Failed to test provider connection' });
        }
    }

    private async getModels(_req: express.Request, res: express.Response) {
        try {
            const providersWithModels = databaseService.getAllProviders().filter(provider => provider.enabled);

            const models = await Promise.all(
                providersWithModels.flatMap(provider => {
                    // Build a map of model id to display name from availableModels
                    const availableModels = (provider.availableModels || []) as StoredProviderModel[];
                    const modelNameMap = new Map<string, string>();
                    for (const m of availableModels) {
                        if (m.name && m.name !== m.id) {
                            modelNameMap.set(m.id, m.name);
                        }
                    }

                    return provider.models.map(async model => {
                        // Prefer display name from availableModels, then from model itself, fallback to id
                        const displayName = modelNameMap.get(model.id) || (model.name !== model.id ? model.name : model.id);
                        return {
                            providerId: provider.id,
                            providerName: provider.name,
                            providerType: provider.type,
                            id: model.id,
                            name: displayName,
                            capabilities: await getModelCapabilitiesForApi(model.id, provider.type),
                        };
                    });
                })
            );

            res.json({ data: models });
        } catch (error) {
            console.error('Error getting models:', error);
            res.status(500).json({ error: 'Failed to get models' });
        }
    }

    // Returns only the stored availableModels from database
    private async getProviderModels(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;
            const provider = databaseService.getProviderById(providerId);

            if (!provider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // Return stored availableModels from database
            const availableModels = (provider.availableModels || []) as StoredProviderModel[];
            const modelsWithCapabilities: ModelWithCapabilities[] = availableModels.map(m => ({
                id: m.id,
                name: m.name,
                capabilities: m.capabilities || {},
                isManual: m.isManual,
            }));

            res.json({
                data: modelsWithCapabilities.map(m => m.id),
                models: modelsWithCapabilities,
            });
        } catch (error) {
            console.error('Error getting provider models:', error);
            res.status(500).json({ error: 'Failed to get provider models' });
        }
    }

    /**
     * Get ACP available commands for a thread/provider session
     * Creates and initializes the session if it doesn't exist yet
     */
    private async getACPCommands(req: express.Request, res: express.Response) {
        try {
            const { threadId, providerId } = req.params;

            // Check if the provider exists and is an ACP provider
            const provider = databaseService.getProviderById(providerId);
            if (!provider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            if (provider.type !== 'acp') {
                return res.status(400).json({ error: 'Provider is not an ACP provider' });
            }

            if (!provider.acpCommand) {
                return res.status(400).json({ error: 'ACP command is not configured' });
            }

            // Check if session exists, if not create and initialize it
            const needsInit = !acpSessionManager.hasSession(threadId, providerId);

            if (needsInit) {
                console.log(`[ACP] Creating session for commands request: thread=${threadId}, provider=${providerId}`);

                // Get the thread's workspace for ACP session context
                const thread = databaseService.getThreadById(threadId);
                let workspacePath: string | null = null;

                // If artifacts mode is enabled, use the artifact workspace
                if (thread?.enableArtifacts && thread?.artifactWorkspaceId) {
                    const artifactWorkspace = databaseService.getWorkspaceById(thread.artifactWorkspaceId);
                    workspacePath = artifactWorkspace?.path || null;
                    console.log(`[ACP] Using artifact workspace for thread ${threadId}: ${workspacePath}`);
                } else if (thread?.workspaceId) {
                    const workspace = databaseService.getWorkspaceById(thread.workspaceId);
                    workspacePath = workspace?.path || null;
                }

                // Get MCP servers for this ACP provider
                const mcpServers = provider.acpMcpServerIds?.length
                    ? provider.acpMcpServerIds.map(id => databaseService.getMCPServerById(id)).filter((s): s is NonNullable<typeof s> => s !== null)
                    : [];

                // Claude Code ACP handles auth externally via `claude /login` - don't pass authMethodId
                const shouldSkipAuth = provider.acpCommand === 'claude-code-acp';
                const acpConfig: ACPSessionConfig = {
                    command: provider.acpCommand,
                    args: provider.acpArgs || [],
                    cwd: workspacePath || process.cwd(),
                    mcpServers,
                    authMethodId: shouldSkipAuth ? undefined : provider.acpAuthMethodId || undefined,
                };

                const acpProvider = await acpSessionManager.getOrCreateSession(threadId, providerId, acpConfig);

                // Clean up other ACP sessions for this thread to free resources
                await acpSessionManager.cleanupOtherProvidersForThread(threadId, providerId);

                // Initialize the session to establish connection and trigger available_commands_update
                try {
                    const session = await acpProvider.initSession();
                    console.log(`[ACP] Session initialized for commands request. Session keys:`, Object.keys(session || {}));

                    // Check if session object contains available commands directly

                    const sessionAny = session as any;
                    if (sessionAny?.availableCommands?.length > 0) {
                        console.log(`[ACP] Found commands in session object:`, sessionAny.availableCommands.length);
                        // Store these commands in the session manager
                        const acpSession = acpSessionManager.getSession(threadId, providerId);
                        if (acpSession) {
                            acpSession.availableCommands = sessionAny.availableCommands;
                        }
                    }

                    // Set up the session update handler to capture future available commands
                    acpSessionManager.setupSessionUpdateHandler(threadId, providerId);
                } catch (initError) {
                    console.error('[ACP] Error initializing session for commands:', initError);
                    // Continue anyway - might get commands later
                }
            }

            // Get or wait for available commands
            // Commands are sent asynchronously via session/update notification AFTER a message is sent
            let commands = acpSessionManager.getAvailableCommands(threadId, providerId);

            // Only trigger command discovery for newly initialized sessions
            // Don't send trigger messages for existing sessions to avoid polluting session history
            // which can cause issues like auto-starting new Agent loops
            if (commands.length === 0 && needsInit) {
                console.log(`[ACP] No commands yet for new session, triggering command discovery...`);

                // Set up subscription before sending trigger message
                const commandPromise = new Promise<typeof commands>(resolve => {
                    const maxWaitTime = 10000; // 10 seconds max
                    const checkInterval = 100;
                    let elapsed = 0;
                    let resolved = false;

                    const unsubscribe = acpSessionManager.subscribeToCommandUpdates(threadId, providerId, newCommands => {
                        if (!resolved) {
                            resolved = true;
                            console.log(`[ACP] Commands received via subscription: ${newCommands.length}`);
                            unsubscribe();
                            resolve(newCommands);
                        }
                    });

                    // Also poll in case commands were already received
                    const interval = setInterval(() => {
                        if (resolved) {
                            clearInterval(interval);
                            return;
                        }
                        elapsed += checkInterval;
                        const currentCommands = acpSessionManager.getAvailableCommands(threadId, providerId);
                        if (currentCommands.length > 0) {
                            resolved = true;
                            clearInterval(interval);
                            unsubscribe();
                            resolve(currentCommands);
                        } else if (elapsed >= maxWaitTime) {
                            resolved = true;
                            clearInterval(interval);
                            unsubscribe();
                            console.log(`[ACP] Timeout waiting for commands`);
                            resolve([]);
                        }
                    }, checkInterval);
                });

                // Send a minimal trigger message to the agent to get available_commands_update
                // We use streamText with a simple message - the available_commands_update is sent early in the stream
                // We don't wait for the stream to complete, just for the commands to arrive
                const acpSession = acpSessionManager.getSession(threadId, providerId);
                if (acpSession) {
                    const model = acpSession.provider.languageModel();

                    // Start the stream in background - don't await it
                    // The stream triggers available_commands_update which resolves commandPromise
                    // We send a minimal message just to trigger the session - the actual response is ignored
                    const { textStream } = streamText({
                        model,
                        messages: [
                            {
                                role: 'user',
                                content: 'hi',
                            },
                        ],
                    });

                    // Consume stream in background to keep it running, but don't block
                    void (async () => {
                        try {
                            // eslint-disable-next-line @typescript-eslint/no-unused-vars
                            for await (const _ of textStream) {
                                // Just consume to keep the stream alive
                            }
                        } catch {
                            // Ignore errors - we only care about getting commands
                        }
                    })();
                }

                // Wait for commands to arrive (will resolve as soon as available_commands_update is received)
                commands = await commandPromise;
            } else if (commands.length === 0) {
                // Session already exists but no commands - just return empty, commands will arrive naturally
                console.log(`[ACP] Existing session has no commands yet, returning empty (commands will arrive after first message)`);
            }

            res.json({
                commands,
                threadId,
                providerId,
            });
        } catch (error) {
            console.error('Error getting ACP commands:', error);
            res.status(500).json({ error: 'Failed to get ACP commands' });
        }
    }

    // Fetches models from provider API and stores them in database
    private async fetchProviderModels(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;
            const provider = databaseService.getProviderById(providerId);

            if (!provider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            let modelsWithCapabilities: ModelWithCapabilities[] = [];

            switch (provider.type) {
                case 'openai': {
                    const baseURL = provider.baseURL || 'https://api.openai.com/v1';
                    const isCustomBaseURL = !!provider.baseURL;
                    try {
                        const response = await networkFetch(`${baseURL}/models`, {
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            const data = await response.json();
                            const modelIds = data.data?.map((model: { id: string }) => model.id) || [];
                            modelsWithCapabilities = await Promise.all(
                                modelIds.map(async (id: string) => ({
                                    id,
                                    name: id,
                                    capabilities: await getModelCapabilitiesForApi(id, 'openai'),
                                }))
                            );
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            // If using custom base URL, return error instead of fallback
                            if (isCustomBaseURL) {
                                return res.status(response.status).json({
                                    error: `Failed to fetch models: ${response.status} ${response.statusText}`,
                                    details: errorText,
                                });
                            }
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching OpenAI models:', error);
                        // If using custom base URL, return error instead of fallback
                        if (isCustomBaseURL) {
                            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                            return res.status(500).json({
                                error: `Failed to connect to provider: ${errorMessage}`,
                            });
                        }
                        const fallbackModels = ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-3.5-turbo'];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'openai'),
                            }))
                        );
                    }
                    break;
                }
                case 'anthropic': {
                    const anthropicBaseURL = provider.baseURL || 'https://api.anthropic.com/v1';
                    const isCustomBaseURL = !!provider.baseURL;
                    try {
                        const response = await networkFetch(`${anthropicBaseURL}/models`, {
                            headers: {
                                'x-api-key': provider.apiKey,
                                'anthropic-version': '2023-06-01',
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            const data = await response.json();
                            const modelIds = data.data?.map((model: { id: string }) => model.id) || [];
                            modelsWithCapabilities = await Promise.all(
                                modelIds.map(async (id: string) => ({
                                    id,
                                    name: id,
                                    capabilities: await getModelCapabilitiesForApi(id, 'anthropic'),
                                }))
                            );
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            // If using custom base URL, return error instead of fallback
                            if (isCustomBaseURL) {
                                return res.status(response.status).json({
                                    error: `Failed to fetch models: ${response.status} ${response.statusText}`,
                                    details: errorText,
                                });
                            }
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching Anthropic models:', error);
                        // If using custom base URL, return error instead of fallback
                        if (isCustomBaseURL) {
                            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                            return res.status(500).json({
                                error: `Failed to connect to provider: ${errorMessage}`,
                            });
                        }
                        // Fallback to known models if API call fails
                        const fallbackModels = [
                            // Claude 4 models (latest generation)
                            'claude-opus-4-1-20250805',
                            'claude-opus-4-20250514',
                            'claude-sonnet-4-20250514',
                            // Claude 3.7 models
                            'claude-3-7-sonnet-20250219',
                            // Claude 3.5 models
                            'claude-3-5-haiku-20241022',
                            // Claude 3 models
                            'claude-3-haiku-20240307',
                            // Model aliases (for convenience)
                            'claude-opus-4-1',
                            'claude-opus-4-0',
                            'claude-sonnet-4-0',
                            'claude-3-7-sonnet-latest',
                            'claude-3-5-haiku-latest',
                        ];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'anthropic'),
                            }))
                        );
                    }
                    break;
                }
                case 'google': {
                    const googleBaseURL = provider.baseURL || 'https://generativelanguage.googleapis.com/v1beta';
                    const isCustomBaseURL = !!provider.baseURL;
                    try {
                        const response = await networkFetch(`${googleBaseURL}/models?key=${provider.apiKey}`);
                        if (response.ok) {
                            const data = await response.json();
                            // Google API returns more detailed model info
                            interface GoogleModel {
                                name: string;
                                displayName?: string;
                                supportedGenerationMethods?: string[];
                            }
                            modelsWithCapabilities = await Promise.all(
                                (data.models || []).map(async (model: GoogleModel) => {
                                    const id = model.name.replace('models/', '');
                                    const baseCapabilities = await getModelCapabilitiesForApi(id, 'google');
                                    // Enhance capabilities from Google API response if available
                                    const apiCapabilities: Partial<ModelCapabilities> = {};
                                    if (model.supportedGenerationMethods) {
                                        if (model.supportedGenerationMethods.includes('generateContent')) {
                                            apiCapabilities.streaming = true;
                                        }
                                    }
                                    return {
                                        id,
                                        name: model.displayName || id,
                                        capabilities: { ...baseCapabilities, ...apiCapabilities },
                                    };
                                })
                            );
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            // If using custom base URL, return error instead of fallback
                            if (isCustomBaseURL) {
                                return res.status(response.status).json({
                                    error: `Failed to fetch models: ${response.status} ${response.statusText}`,
                                    details: errorText,
                                });
                            }
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching Google models:', error);
                        // If using custom base URL, return error instead of fallback
                        if (isCustomBaseURL) {
                            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                            return res.status(500).json({
                                error: `Failed to connect to provider: ${errorMessage}`,
                            });
                        }
                        const fallbackModels = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash', 'gemini-1.0-pro'];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'google'),
                            }))
                        );
                    }
                    break;
                }
                case 'aihubmix': {
                    try {
                        const aihubmixBaseURL = provider.baseURL || 'https://aihubmix.com/v1';
                        const response = await networkFetch(`${aihubmixBaseURL}/models`, {
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                                'APP-Code': 'OJQA1051',
                            },
                        });

                        if (response.ok) {
                            const data = await response.json();
                            // AiHubMix uses OpenAI-compatible format
                            interface AiHubMixModel {
                                id: string;
                                owned_by?: string;
                            }
                            modelsWithCapabilities = await Promise.all(
                                (data.data || []).map(async (model: AiHubMixModel) => ({
                                    id: model.id,
                                    name: model.id,
                                    capabilities: await getModelCapabilitiesForApi(model.id, 'aihubmix'),
                                }))
                            );
                        } else {
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching AiHubMix models:', error);
                        const fallbackModels = ['gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet-20241022', 'gemini-1.5-pro', 'deepseek-chat'];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'aihubmix'),
                            }))
                        );
                    }
                    break;
                }
                case 'openrouter': {
                    try {
                        const openrouterBaseURL = provider.baseURL || 'https://openrouter.ai/api/v1';
                        const response = await networkFetch(`${openrouterBaseURL}/models`, {
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            const data = await response.json();
                            // OpenRouter returns detailed model info
                            interface OpenRouterModel {
                                id: string;
                                name?: string;
                                context_length?: number;
                                architecture?: {
                                    modality?: string;
                                    input_modalities?: string[];
                                    output_modalities?: string[];
                                };
                            }
                            modelsWithCapabilities = await Promise.all(
                                (data.data || []).map(async (model: OpenRouterModel) => {
                                    const baseCapabilities = await getModelCapabilitiesForApi(model.id, 'openrouter');
                                    // Enhance with OpenRouter API data
                                    const apiCapabilities: Partial<ModelCapabilities> = {};
                                    if (model.context_length) {
                                        apiCapabilities.contextWindow = model.context_length;
                                    }
                                    if (model.architecture) {
                                        if (model.architecture.input_modalities?.includes('image')) {
                                            apiCapabilities.vision = true;
                                        }
                                        if (model.architecture.output_modalities?.includes('image')) {
                                            apiCapabilities.imageOutput = true;
                                        }
                                    }
                                    return {
                                        id: model.id,
                                        name: model.name || model.id,
                                        capabilities: { ...baseCapabilities, ...apiCapabilities },
                                    };
                                })
                            );
                        } else {
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching OpenRouter models:', error);
                        const fallbackModels = ['openai/gpt-4o', 'openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'google/gemini-pro-1.5'];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'openrouter'),
                            }))
                        );
                    }
                    break;
                }
                case 'deepseek': {
                    try {
                        const baseURL = provider.baseURL || 'https://api.deepseek.com';
                        const response = await networkFetch(`${baseURL}/models`, {
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            const data = await response.json();
                            const modelIds = data.data?.map((model: { id: string }) => model.id) || [];
                            modelsWithCapabilities = await Promise.all(
                                modelIds.map(async (id: string) => ({
                                    id,
                                    name: id,
                                    capabilities: await getModelCapabilitiesForApi(id, 'deepseek'),
                                }))
                            );
                        } else {
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching DeepSeek models:', error);
                        // Fallback to known models if API call fails
                        const fallbackModels = ['deepseek-chat', 'deepseek-reasoner'];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'deepseek'),
                            }))
                        );
                    }
                    break;
                }
                case 'moonshot': {
                    const baseURL = provider.baseURL || 'https://api.moonshot.cn/v1';
                    const response = await networkFetch(`${baseURL}/models`, {
                        headers: {
                            Authorization: `Bearer ${provider.apiKey}`,
                            'Content-Type': 'application/json',
                        },
                    });

                    if (response.ok) {
                        const data = await response.json();
                        const modelIds = data.data?.map((model: { id: string }) => model.id) || [];
                        modelsWithCapabilities = await Promise.all(
                            modelIds.map(async (id: string) => ({
                                id,
                                name: id,
                                capabilities: await getModelCapabilitiesForApi(id, 'moonshot'),
                            }))
                        );
                    } else {
                        const errorText = await response.text().catch(() => response.statusText);
                        return res.status(response.status).json({
                            error: `Failed to fetch models: ${response.status} ${response.statusText}`,
                            details: errorText,
                        });
                    }
                    break;
                }
                case 'copilot': {
                    // GitHub Copilot - dynamically fetch models from API
                    const copilotModels = await copilotService.getModels();
                    modelsWithCapabilities = await Promise.all(
                        copilotModels.map(async model => ({
                            id: model.id,
                            name: model.name,
                            capabilities: await getModelCapabilitiesForApi(model.id, 'copilot'),
                        }))
                    );
                    break;
                }
                case 'azure': {
                    // Azure OpenAI uses deployment names which are custom per resource
                    // We provide common deployment name suggestions, users should add their actual deployment names
                    const azureModels = [
                        { id: 'gpt-4o', name: 'GPT-4o' },
                        { id: 'gpt-4o-mini', name: 'GPT-4o Mini' },
                        { id: 'gpt-4', name: 'GPT-4' },
                        { id: 'gpt-4-turbo', name: 'GPT-4 Turbo' },
                        { id: 'gpt-35-turbo', name: 'GPT-3.5 Turbo' },
                        { id: 'o1-preview', name: 'o1 Preview' },
                        { id: 'o1-mini', name: 'o1 Mini' },
                    ];
                    modelsWithCapabilities = await Promise.all(
                        azureModels.map(async model => ({
                            id: model.id,
                            name: model.name,
                            capabilities: await getModelCapabilitiesForApi(model.id, 'azure'),
                        }))
                    );
                    break;
                }
                case 'custom': {
                    if (!provider.baseURL) {
                        return res.status(400).json({ error: 'Base URL is required for custom providers' });
                    }
                    try {
                        const response = await networkFetch(`${provider.baseURL}/models`, {
                            headers: {
                                Authorization: `Bearer ${provider.apiKey}`,
                                'Content-Type': 'application/json',
                            },
                        });

                        if (response.ok) {
                            const data = await response.json();
                            const modelIds = data.data?.map((model: { id: string }) => model.id) || [];
                            modelsWithCapabilities = await Promise.all(
                                modelIds.map(async (id: string) => ({
                                    id,
                                    name: id,
                                    capabilities: await getModelCapabilitiesForApi(id, 'custom'),
                                }))
                            );
                        } else {
                            const errorText = await response.text().catch(() => response.statusText);
                            return res.status(response.status).json({
                                error: `Failed to fetch models: ${response.status} ${response.statusText}`,
                                details: errorText,
                            });
                        }
                    } catch (error) {
                        console.error('Error fetching custom provider models:', error);
                        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                        return res.status(500).json({
                            error: `Failed to connect to provider: ${errorMessage}`,
                        });
                    }
                    break;
                }
                case 'acp': {
                    // ACP providers discover models via initSession()
                    if (!provider.acpCommand) {
                        return res.status(400).json({ error: 'ACP command is required for ACP providers' });
                    }

                    console.log(
                        `[ACP] Fetching models for provider: ${provider.name}, acpCommand: ${provider.acpCommand}, acpApiProviderId: ${provider.acpApiProviderId || 'none'}`
                    );

                    // If an external API provider is configured, fetch models from that provider instead
                    if (provider.acpApiProviderId) {
                        const linkedProvider = databaseService.getProviderById(provider.acpApiProviderId);
                        if (linkedProvider && linkedProvider.apiKey) {
                            console.log(`[ACP] Fetching models from linked provider: ${linkedProvider.name} (${linkedProvider.type})`);

                            // Determine how to fetch models based on ACP command type
                            if (provider.acpCommand === 'claude-code-acp') {
                                // Claude Code ACP uses Anthropic-compatible API
                                // For model listing, use the appropriate API based on provider type
                                let modelsApiURL: string;
                                let headers: Record<string, string>;

                                switch (linkedProvider.type) {
                                    case 'anthropic':
                                        // Anthropic has a models endpoint
                                        modelsApiURL = (linkedProvider.baseURL || 'https://api.anthropic.com') + '/v1/models';
                                        headers = {
                                            'x-api-key': linkedProvider.apiKey,
                                            'anthropic-version': '2023-06-01',
                                        };
                                        break;
                                    case 'openrouter':
                                        // OpenRouter uses OpenAI-compatible models endpoint
                                        modelsApiURL = 'https://openrouter.ai/api/v1/models';
                                        headers = {
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        };
                                        break;
                                    case 'moonshot': {
                                        // Moonshot uses OpenAI-compatible API for model listing
                                        // baseURL is typically https://api.moonshot.cn/v1 or https://api.moonshot.ai/v1
                                        const moonshotBaseURL = linkedProvider.baseURL || 'https://api.moonshot.ai/v1';
                                        // Ensure we append /models correctly (baseURL may or may not end with /v1)
                                        modelsApiURL = moonshotBaseURL.endsWith('/v1') ? `${moonshotBaseURL}/models` : `${moonshotBaseURL}/v1/models`;
                                        headers = {
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        };
                                        break;
                                    }
                                    case 'aihubmix':
                                        // AiHubMix uses OpenAI-compatible API for model listing
                                        modelsApiURL = (linkedProvider.baseURL || 'https://aihubmix.com/v1') + '/models';
                                        headers = {
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        };
                                        break;
                                    default:
                                        modelsApiURL = (linkedProvider.baseURL || 'https://api.anthropic.com') + '/v1/models';
                                        headers = {
                                            'x-api-key': linkedProvider.apiKey,
                                            'anthropic-version': '2023-06-01',
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        };
                                }

                                console.log(`[ACP] Fetching models from: ${modelsApiURL}`);
                                try {
                                    const response = await networkFetch(modelsApiURL, { headers });

                                    if (response.ok) {
                                        const data = await response.json();
                                        const models = data.data || data.models || [];
                                        modelsWithCapabilities = models.map((m: any) => ({
                                            id: m.id || m.name,
                                            name: m.display_name || m.name || m.id,
                                            capabilities: {
                                                vision: m.id?.includes('vision') || false,
                                                streaming: true,
                                                functionCalling: true,
                                            },
                                        }));
                                        console.log(`[ACP] Fetched ${modelsWithCapabilities.length} models from ${linkedProvider.name}`);
                                        break;
                                    } else {
                                        const errorText = await response.text().catch(() => 'Unknown error');
                                        console.warn(
                                            `[ACP] Failed to fetch models from ${linkedProvider.name} (${response.status}): ${errorText}, falling back to ACP discovery`
                                        );
                                    }
                                } catch (fetchError) {
                                    console.warn(`[ACP] Error fetching models from ${linkedProvider.name}:`, fetchError);
                                }
                            } else if (provider.acpCommand === 'codex-acp') {
                                // Codex ACP uses OpenAI-compatible API
                                let openaiBaseURL: string;
                                switch (linkedProvider.type) {
                                    case 'openai':
                                        openaiBaseURL = linkedProvider.baseURL || 'https://api.openai.com/v1';
                                        break;
                                    case 'openrouter':
                                        openaiBaseURL = linkedProvider.baseURL || 'https://openrouter.ai/api/v1';
                                        break;
                                    case 'aihubmix':
                                        openaiBaseURL = linkedProvider.baseURL || 'https://aihubmix.com/v1';
                                        break;
                                    case 'deepseek':
                                        openaiBaseURL = linkedProvider.baseURL || 'https://api.deepseek.com';
                                        break;
                                    case 'azure':
                                        openaiBaseURL = linkedProvider.baseURL || '';
                                        break;
                                    case 'moonshot':
                                        openaiBaseURL = linkedProvider.baseURL || 'https://api.moonshot.cn/v1';
                                        break;
                                    case 'custom':
                                        openaiBaseURL = linkedProvider.baseURL || '';
                                        break;
                                    default:
                                        openaiBaseURL = linkedProvider.baseURL || 'https://api.openai.com/v1';
                                }

                                try {
                                    const response = await networkFetch(`${openaiBaseURL}/models`, {
                                        headers: {
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        },
                                    });

                                    if (response.ok) {
                                        const data = await response.json();
                                        const models = data.data || data.models || [];
                                        modelsWithCapabilities = models.map((m: any) => ({
                                            id: m.id || m.name,
                                            name: m.id || m.name,
                                            capabilities: {
                                                streaming: true,
                                                functionCalling: true,
                                            },
                                        }));
                                        console.log(`[ACP] Fetched ${modelsWithCapabilities.length} models from ${linkedProvider.name}`);
                                        break;
                                    } else {
                                        console.warn(`[ACP] Failed to fetch models from ${linkedProvider.name}, falling back to ACP discovery`);
                                    }
                                } catch (fetchError) {
                                    console.warn(`[ACP] Error fetching models from ${linkedProvider.name}:`, fetchError);
                                }
                            }
                        }
                    }

                    try {
                        console.log(`[ACP] Discovering models for provider ${provider.name} (command: ${provider.acpCommand})`);
                        // Create a temporary provider to discover models
                        const acpDiscoverOptions: Parameters<typeof createACPProvider>[0] = {
                            command: provider.acpCommand,
                            args: provider.acpArgs || [],
                            session: { cwd: process.cwd(), mcpServers: [] },
                        };
                        // Claude Code ACP handles auth externally - don't pass authMethodId
                        if (provider.acpAuthMethodId && provider.acpCommand !== 'claude-code-acp') {
                            (acpDiscoverOptions as unknown as Record<string, unknown>).authMethodId = provider.acpAuthMethodId;
                        }
                        const tempProvider = createACPProvider(acpDiscoverOptions);

                        // Helper to add timeout to promise
                        const withTimeout = <T>(promise: Promise<T>, timeoutMs: number, errorMessage: string): Promise<T> => {
                            return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(errorMessage)), timeoutMs))]);
                        };

                        try {
                            const session = await withTimeout(
                                tempProvider.initSession(),
                                10000, // 10 second timeout
                                `Timeout: "${provider.acpCommand}" did not respond. Make sure it is installed and working.`
                            );
                            const availableModels = session.models?.availableModels || [];
                            console.log(`[ACP] Discovered ${availableModels.length} models:`, JSON.stringify(availableModels, null, 2));

                            // Helper to normalize model ID from display name to actual ID
                            // e.g., "Default (recommended)" -> "default", "Opus" -> "opus"
                            const normalizeModelId = (displayName: string): string => {
                                // Extract the first word and lowercase it
                                return displayName.split(/[\s(]/)[0].toLowerCase();
                            };

                            modelsWithCapabilities = availableModels.map((m: any, index: number) => {
                                // Handle different formats:
                                // - string: "model-name"
                                // - { modelId, name }: Codex CLI format
                                // - { id, name }: other ACP format
                                let modelId: string;
                                let modelName: string;

                                if (typeof m === 'string') {
                                    // If string looks like a display name, normalize it
                                    modelId = m.includes(' ') || /^[A-Z]/.test(m) ? normalizeModelId(m) : m;
                                    modelName = m;
                                } else if (m.modelId) {
                                    // Codex CLI format: use modelId directly (e.g., "gpt-5-codex-low")
                                    modelId = m.modelId;
                                    modelName = m.name || m.modelId;
                                } else {
                                    // Other format: may need normalization if display name used as id
                                    const rawId = m.id || m.name || `model-${index}`;
                                    modelId = rawId.includes(' ') || /^[A-Z]/.test(rawId) ? normalizeModelId(rawId) : rawId;
                                    modelName = m.name || m.id || `Model ${index + 1}`;
                                }

                                console.log(`[ACP] Model ${index}: id="${modelId}", name="${modelName}", raw=`, m);
                                return {
                                    id: modelId,
                                    name: modelName,
                                    capabilities: { streaming: true, functionCalling: true },
                                };
                            });

                            // If no models discovered, add a "default" fallback model so users can still use the provider
                            if (modelsWithCapabilities.length === 0) {
                                console.log('[ACP] No models discovered, adding default fallback model');
                                modelsWithCapabilities = [
                                    {
                                        id: 'default',
                                        name: 'Default',
                                        capabilities: { streaming: true, functionCalling: true },
                                    },
                                ];
                            }
                        } finally {
                            tempProvider.cleanup();
                        }
                    } catch (error) {
                        console.error('Error discovering ACP models:', error);
                        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                        const errorCode = (error as NodeJS.ErrnoException)?.code || '';
                        const errorName = (error as Error)?.name || '';

                        const isCommandNotFound =
                            errorMessage.includes('ENOENT') ||
                            errorMessage.includes('not found') ||
                            errorMessage.includes('AbortError') ||
                            errorMessage.includes('operation was aborted') ||
                            errorMessage.includes('Timeout:') ||
                            errorMessage.includes('did not respond') ||
                            errorCode === 'ENOENT' ||
                            errorCode === 'ABORT_ERR' ||
                            errorCode === 'ERR_STREAM_PREMATURE_CLOSE' ||
                            errorName === 'AbortError';

                        const installInstructions = {
                            'claude-code-acp': 'npm install -g @zed-industries/claude-code-acp',
                            gemini: 'npm install -g @google/gemini-cli',
                            'codex-acp': 'npm install -g @zed-industries/codex-acp',
                        };

                        const command = provider.acpCommand || '';
                        const installCmd = installInstructions[command as keyof typeof installInstructions] || `Install the "${command}" CLI`;

                        const isTimeout = errorMessage.includes('Timeout:') || errorMessage.includes('did not respond');

                        return res.status(500).json({
                            error: isTimeout
                                ? errorMessage
                                : isCommandNotFound
                                  ? `Command "${provider.acpCommand}" not found. Please install it first.`
                                  : `Failed to discover ACP models: ${errorMessage}`,
                            details:
                                isCommandNotFound || isTimeout ? `Run: ${installCmd}` : 'Make sure the ACP command is installed and accessible in your PATH',
                        });
                    }
                    break;
                }
                default:
                    return res.status(400).json({ error: 'Unsupported provider type' });
            }

            // Get existing manual models from database (they should not be overwritten)
            const existingAvailableModels = (provider.availableModels || []) as StoredProviderModel[];
            const manualModels = existingAvailableModels.filter(m => m.isManual);

            // Merge fetched models with manual models
            const fetchedModelIds = new Set(modelsWithCapabilities.map(m => m.id));
            const modelsToStore: StoredProviderModel[] = [
                // Fetched models (without isManual flag)
                ...modelsWithCapabilities.map(m => ({
                    id: m.id,
                    name: m.name,
                    capabilities: m.capabilities,
                })),
                // Manual models that are not in fetched results
                ...manualModels.filter(m => !fetchedModelIds.has(m.id)),
            ];

            // Store in provider's availableModels field
            const updatedProvider = databaseService.updateProviderAvailableModels(providerId, modelsToStore);

            if (!updatedProvider) {
                return res.status(500).json({ error: 'Failed to update provider models' });
            }

            // Broadcast provider update
            this.broadcastProviderSync('provider_updated', updatedProvider);

            // Return the updated models
            res.json({
                data: modelsToStore.map(m => m.id),
                models: modelsToStore.map(m => ({
                    id: m.id,
                    name: m.name,
                    capabilities: m.capabilities || {},
                    isManual: m.isManual,
                })),
            });
        } catch (error) {
            console.error('Error fetching provider models:', error);
            res.status(500).json({ error: 'Failed to fetch provider models' });
        }
    }

    private async updateProviderModels(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;
            const { models } = req.body;

            if (!models || !Array.isArray(models)) {
                return res.status(400).json({ error: 'Models array is required' });
            }

            // Update provider models in database
            const updatedProvider = databaseService.updateProviderModels(providerId, models);

            if (!updatedProvider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // Broadcast provider update to all connected clients
            this.broadcastProviderSync('provider_updated', updatedProvider);

            res.json(updatedProvider);
        } catch (error) {
            console.error('Error updating provider models:', error);
            res.status(500).json({ error: 'Failed to update provider models' });
        }
    }

    private async getAIModel(
        provider: Provider,
        modelId: string,
        options?: {
            parallelToolCalls?: boolean;
            withTools?: boolean;
            // ACP-specific options
            threadId?: string;
            workspacePath?: string;
        }
    ): Promise<LanguageModel> {
        let model: LanguageModel;

        switch (provider.type) {
            case 'openai': {
                const openai = createOpenAI({
                    apiKey: provider.apiKey,
                    baseURL: provider.baseURL || undefined,
                    fetch: networkFetch,
                });
                model = openai(modelId);
                break;
            }
            case 'anthropic': {
                const anthropic = createAnthropic({
                    apiKey: provider.apiKey,
                    baseURL: provider.baseURL || undefined,
                    fetch: networkFetch,
                });
                model = anthropic(modelId);
                break;
            }
            case 'google': {
                const google = createGoogleGenerativeAI({
                    apiKey: provider.apiKey,
                    baseURL: provider.baseURL || undefined,
                    fetch: networkFetch,
                });
                model = google(modelId);
                break;
            }
            case 'aihubmix': {
                // Custom fetch wrapper to add APP-Code header
                const aihubmixFetch: typeof fetch = (input, init) => {
                    const headers = new Headers(init?.headers);
                    headers.set('APP-Code', 'OJQA1051');
                    return networkFetch(input, { ...init, headers });
                };
                const aihubmix = createAihubmix({
                    apiKey: provider.apiKey,
                    fetch: aihubmixFetch,
                });
                model = aihubmix(modelId);
                break;
            }
            case 'openrouter': {
                const openrouter = createOpenRouter({
                    apiKey: provider.apiKey,
                    baseURL: provider.baseURL || undefined,
                    fetch: networkFetch,
                });
                model = openrouter(modelId, {
                    parallelToolCalls: options?.parallelToolCalls,
                });
                break;
            }
            case 'deepseek': {
                const deepseek = createDeepSeek({
                    apiKey: provider.apiKey,
                    baseURL: provider.baseURL || undefined,
                    fetch: networkFetch,
                });
                model = deepseek(modelId);
                break;
            }
            case 'moonshot': {
                // Moonshot uses OpenAI-compatible API
                const moonshotBaseURL = provider.baseURL || 'https://api.moonshot.cn/v1';
                console.log(`[Moonshot] Using baseURL: ${moonshotBaseURL}, model: ${modelId}`);
                const moonshot = createOpenAICompatible({
                    name: 'moonshot',
                    apiKey: provider.apiKey,
                    baseURL: moonshotBaseURL,
                    fetch: networkFetch,
                });
                model = moonshot(modelId);
                break;
            }
            case 'copilot': {
                // GitHub Copilot uses OpenAI-compatible API with dynamic token
                // The token is fetched from the copilotService which handles OAuth
                const copilotToken = await copilotService.getToken();
                const copilot = createOpenAICompatible({
                    name: 'github-copilot',
                    apiKey: copilotToken.token,
                    baseURL: 'https://api.githubcopilot.com',
                    headers: COPILOT_REQUEST_HEADERS,
                    fetch: networkFetch,
                });
                model = copilot(modelId);
                break;
            }
            case 'azure': {
                // Azure OpenAI requires resource name from baseURL and API key
                // baseURL should be like: https://<resource-name>.openai.azure.com
                if (!provider.baseURL) {
                    throw new Error('Base URL (Azure resource endpoint) is required for Azure provider');
                }
                const azure = createAzure({
                    resourceName: provider.baseURL.replace(/^https?:\/\//, '').replace(/\.openai\.azure\.com.*$/, ''),
                    apiKey: provider.apiKey,
                    // Default to a stable API version if not specified (only used for non-responses API)
                    apiVersion: provider.isResponseAPI ? undefined : provider.apiVersion || '2024-08-01-preview',
                    // Use deployment-based URLs: {baseURL}/openai/deployments/{modelId}{path}?api-version={apiVersion}
                    useDeploymentBasedUrls: !provider.isResponseAPI,
                    fetch: networkFetch,
                });
                // Use responses API or chat completions API based on provider setting
                model = provider.isResponseAPI ? azure.responses(modelId) : azure(modelId);
                break;
            }
            case 'custom': {
                // For custom providers, assume OpenAI-compatible API
                const openai = createOpenAICompatible({
                    name: provider.name,
                    apiKey: provider.apiKey,
                    baseURL: provider.baseURL!,
                    fetch: networkFetch,
                });
                model = openai(modelId);
                break;
            }
            case 'acp': {
                // ACP (Agent Communication Protocol) provider - spawns AI agents as child processes
                if (!provider.acpCommand) {
                    throw new Error('ACP command is required for ACP provider');
                }
                if (!options?.threadId) {
                    throw new Error('Thread ID is required for ACP provider');
                }

                // Get MCP servers for this ACP provider
                const mcpServers = provider.acpMcpServerIds?.length
                    ? provider.acpMcpServerIds.map(id => databaseService.getMCPServerById(id)).filter((s): s is NonNullable<typeof s> => s !== null)
                    : [];

                // Build apiProviderEnv if an external API provider is configured
                let apiProviderEnv: ACPSessionConfig['apiProviderEnv'] | undefined;
                let codexLinkedProviderId: string | undefined;
                if (provider.acpApiProviderId) {
                    const linkedProvider = databaseService.getProviderById(provider.acpApiProviderId);
                    if (linkedProvider && linkedProvider.apiKey) {
                        // Determine environment variables based on ACP command type
                        if (provider.acpCommand === 'claude-code-acp') {
                            // Claude Code ACP uses Anthropic-compatible API
                            let baseURL: string;
                            switch (linkedProvider.type) {
                                case 'anthropic':
                                    baseURL = linkedProvider.baseURL || 'https://api.anthropic.com';
                                    break;
                                case 'openrouter':
                                    // OpenRouter's Anthropic-compatible endpoint
                                    baseURL = 'https://openrouter.ai/api';
                                    break;
                                case 'moonshot': {
                                    // Moonshot's Anthropic-compatible endpoint
                                    // Determine region based on configured baseURL
                                    const isChina = linkedProvider.baseURL?.includes('moonshot.cn');
                                    baseURL = isChina ? 'https://api.moonshot.cn/anthropic' : 'https://api.moonshot.ai/anthropic';
                                    break;
                                }
                                case 'aihubmix':
                                    // AiHubMix's Anthropic-compatible endpoint
                                    baseURL = 'https://aihubmix.com';
                                    break;
                                default:
                                    baseURL = linkedProvider.baseURL || 'https://api.anthropic.com';
                            }
                            // For third-party providers, set model mapping env vars from config
                            // so Claude Code uses the correct model names
                            const needsModelMapping = linkedProvider.type !== 'anthropic';
                            const modelMapping = provider.acpModelMapping;
                            apiProviderEnv = {
                                ANTHROPIC_BASE_URL: baseURL,
                                ANTHROPIC_AUTH_TOKEN: linkedProvider.apiKey,
                                // Note: Do NOT set ANTHROPIC_API_KEY - it causes auth conflict with ANTHROPIC_AUTH_TOKEN
                                // Use configured model mapping, fallback to selected modelId
                                ...(needsModelMapping && {
                                    ANTHROPIC_MODEL: modelMapping?.defaultModel || modelId,
                                    ANTHROPIC_DEFAULT_OPUS_MODEL: modelMapping?.opusModel || modelMapping?.defaultModel || modelId,
                                    ANTHROPIC_DEFAULT_SONNET_MODEL: modelMapping?.sonnetModel || modelMapping?.defaultModel || modelId,
                                    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelMapping?.haikuModel || modelMapping?.defaultModel || modelId,
                                    CLAUDE_CODE_SUBAGENT_MODEL: modelMapping?.subagentModel || modelMapping?.defaultModel || modelId,
                                }),
                            };
                            console.log(`[ACP] Using linked Anthropic-compatible provider: ${linkedProvider.name} (${linkedProvider.type})`);
                            console.log(`[ACP] ANTHROPIC_BASE_URL: ${baseURL}`);
                            if (needsModelMapping) {
                                console.log(`[ACP] Model mapping configured:`, modelMapping || `fallback to ${modelId}`);
                            }
                        } else if (provider.acpCommand === 'codex-acp') {
                            // Codex ACP uses OpenAI-compatible API
                            let baseURL: string;
                            switch (linkedProvider.type) {
                                case 'openai':
                                    baseURL = linkedProvider.baseURL || 'https://api.openai.com/v1';
                                    break;
                                case 'openrouter':
                                    baseURL = linkedProvider.baseURL || 'https://openrouter.ai/api/v1';
                                    break;
                                case 'aihubmix':
                                    baseURL = linkedProvider.baseURL || 'https://aihubmix.com/v1';
                                    break;
                                case 'deepseek':
                                    baseURL = linkedProvider.baseURL || 'https://api.deepseek.com';
                                    break;
                                case 'azure':
                                    baseURL = linkedProvider.baseURL || '';
                                    break;
                                case 'moonshot':
                                    baseURL = linkedProvider.baseURL || 'https://api.moonshot.cn/v1';
                                    break;
                                case 'custom':
                                    // Custom providers must have baseURL configured
                                    baseURL = linkedProvider.baseURL || '';
                                    break;
                                default:
                                    baseURL = linkedProvider.baseURL || 'https://api.openai.com/v1';
                            }
                            // Point Codex to our local Responses API proxy
                            // The proxy will convert Responses API → Chat Completions API
                            // Path-based routing: /proxy/{providerId}/v1/responses
                            apiProviderEnv = {
                                OPENAI_BASE_URL: `http://localhost:${this.port}/proxy/${linkedProvider.id}`,
                                OPENAI_API_KEY: linkedProvider.apiKey,
                            };
                            // Store linkedProviderId for model mapping in Responses API proxy
                            codexLinkedProviderId = linkedProvider.id;
                            console.log(`[ACP] Using Responses API proxy for provider: ${linkedProvider.name} (${linkedProvider.type})`);
                            console.log(`[ACP] Target base URL: ${baseURL}`);
                            console.log(`[ACP] Proxy URL: http://localhost:${this.port}/proxy/${linkedProvider.id}/v1/responses`);
                            console.log(`[ACP] Target model: ${modelId}`);
                        }
                    }
                }

                // Determine authMethodId based on provider type and external API configuration
                let authMethodId: string | undefined;
                if (apiProviderEnv) {
                    // When using external API providers:
                    // - Claude Code ACP: skip authMethodId (uses ANTHROPIC_AUTH_TOKEN directly via env)
                    // - Codex ACP: set authMethodId to "openai-api-key" to use OPENAI_API_KEY env var
                    authMethodId = provider.acpCommand === 'codex-acp' ? 'openai-api-key' : undefined;
                } else {
                    // Use the configured auth method
                    authMethodId = provider.acpAuthMethodId || undefined;
                }

                const acpConfig: ACPSessionConfig = {
                    command: provider.acpCommand,
                    args: provider.acpArgs || [],
                    cwd: options.workspacePath || process.cwd(),
                    mcpServers,
                    authMethodId,
                    apiProviderEnv,
                    // For Codex ACP: store linked provider ID and target model for Responses API proxy
                    linkedProviderId: codexLinkedProviderId,
                    targetModelId: codexLinkedProviderId ? modelId : undefined,
                };

                const acpProvider = await acpSessionManager.getOrCreateSession(options.threadId, provider.id, acpConfig);

                // Clean up other ACP sessions for this thread to free resources
                await acpSessionManager.cleanupOtherProvidersForThread(options.threadId, provider.id);

                // Initialize the session explicitly to ensure the connection is established
                // This also allows us to set up the command handler after the client is ready
                try {
                    await acpProvider.initSession();
                    // Set up the session update handler to capture available commands
                    acpSessionManager.setupSessionUpdateHandler(options.threadId, provider.id);
                } catch (initError) {
                    console.error('[ACP] Error initializing session:', initError);
                    // Continue anyway - the session might still work
                }

                // Normalize model ID - handle cases where display name was used instead of actual ID
                // e.g., "Default (recommended)" -> "default", "Opus" -> "opus"
                let normalizedModelId = modelId;
                if (modelId.includes('(') || /^[A-Z]/.test(modelId)) {
                    // Extract the first word and lowercase it
                    normalizedModelId = modelId.split(/[\s(]/)[0].toLowerCase();
                    console.log(`[ACP] Normalized model ID: "${modelId}" -> "${normalizedModelId}"`);
                }

                // If model ID is "default", don't pass it to languageModel() - use the agent's default
                // Some ACP agents don't support session/set_model method
                let acpModel: LanguageModel;
                if (normalizedModelId === 'default') {
                    console.log('[ACP] Using default model (no model ID passed)');
                    acpModel = acpProvider.languageModel();
                } else {
                    acpModel = acpProvider.languageModel(normalizedModelId);
                }

                model = acpModel;
                break;
            }
            default:
                throw new Error(`Unsupported provider type: ${provider.type}`);
        }

        // If tools are being used but model doesn't support function calling natively,
        // wrap it with tool call middleware to enable tool support
        if (options?.withTools) {
            const hasFunctionCalling = await supportsFunctionCalling(modelId, provider.type);
            if (!hasFunctionCalling) {
                console.log(`[Server] Model ${modelId} doesn't support function calling natively, wrapping with tool middleware`);
                model = wrapLanguageModel({
                    model,
                    middleware: hermesToolMiddleware,
                });
            }
        }

        return model;
    }

    // Provider-agnostic improvement for text files and documents:
    // - Text files (text/*, application/json): decode and convert to TextPart
    // - DOCX files: extract text using mammoth and convert to TextPart
    // This ensures providers receive content in a format they can process correctly.
    // AI SDK's FilePart.data expects base64/Buffer/URL, not plain text strings.
    private async processFilePartsToText(modelMessages: ModelMessage[]): Promise<ModelMessage[]> {
        const decodeDataUrl = (dataUrl: string): { data: Buffer; isBase64: boolean } | undefined => {
            try {
                if (!dataUrl.startsWith('data:')) return undefined;
                const comma = dataUrl.indexOf(',');
                if (comma < 0) return undefined;
                const header = dataUrl.slice(0, comma);
                const payload = dataUrl.slice(comma + 1);
                const isBase64 = /;base64/i.test(header);
                const data = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf-8');
                return { data, isBase64 };
            } catch {
                return undefined;
            }
        };

        const isTextLike = (mt?: string) => !!mt && (mt === 'application/json' || mt.startsWith('text/') || /\+json$/.test(mt));
        const isDocx = (mt?: string) => mt === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

        const processedMessages: ModelMessage[] = [];

        for (const mm of modelMessages) {
            if (!mm || !Array.isArray(mm.content) || mm.role !== 'user') {
                processedMessages.push(mm);
                continue;
            }

            const newContent: UserContent = [];

            for (const part of mm.content) {
                if (typeof part === 'string') {
                    newContent.push(part);
                    continue;
                }
                if (part.type !== 'file') {
                    newContent.push(part);
                    continue;
                }

                const filePart = part as FilePart & { filename?: string };
                const filename = filePart.filename;

                // Handle text-like files
                if (isTextLike(filePart.mediaType) && typeof filePart.data === 'string' && filePart.data.startsWith('data:')) {
                    const decoded = decodeDataUrl(filePart.data);
                    if (decoded) {
                        const text = decoded.data.toString('utf-8');
                        const prefix = filename ? `[File: ${filename}]\n` : '';
                        newContent.push({ type: 'text', text: prefix + text } as TextPart);
                        continue;
                    }
                }

                // Handle DOCX files
                if (isDocx(filePart.mediaType) && typeof filePart.data === 'string' && filePart.data.startsWith('data:')) {
                    const decoded = decodeDataUrl(filePart.data);
                    if (decoded) {
                        try {
                            const result = await mammoth.extractRawText({ buffer: decoded.data });
                            const prefix = filename ? `[File: ${filename}]\n` : '';
                            newContent.push({ type: 'text', text: prefix + result.value } as TextPart);
                            continue;
                        } catch (e) {
                            console.error('Failed to extract text from DOCX:', e);
                            // Fall through to keep original part
                        }
                    }
                }

                // Keep original part for other file types (images, PDFs, etc.)
                newContent.push(part);
            }

            processedMessages.push({ ...mm, content: newContent });
        }

        return processedMessages;
    }

    // Removed provider-specific patching; normalization above is provider-agnostic.

    private resolveToolSelection(toolKeys?: string[] | null, threadId?: string): Record<string, any> | undefined {
        console.log('[Tools] resolveToolSelection called with toolKeys:', toolKeys);

        if (!Array.isArray(toolKeys) || toolKeys.length === 0) {
            console.log('[Tools] No tool keys provided, returning undefined');
            return undefined;
        }

        // Separate built-in tools from MCP tools (MCP tools use serverName__toolName format)
        const builtInToolKeys: (keyof BuiltInToolSet)[] = [];
        const mcpToolKeys: string[] = [];

        for (const key of toolKeys) {
            if (typeof key !== 'string') continue;
            if (key.includes('__')) {
                // MCP tool format: serverName__toolName
                mcpToolKeys.push(key);
            } else if (key in builtInTools) {
                builtInToolKeys.push(key as keyof BuiltInToolSet);
            }
        }

        console.log('[Tools] Built-in tool keys:', builtInToolKeys);
        console.log('[Tools] MCP tool keys:', mcpToolKeys);

        // Build tool entries
        const toolEntries: [string, any][] = [];

        // Add built-in tools
        for (const key of builtInToolKeys) {
            toolEntries.push([key, builtInTools[key]]);
        }

        // Add MCP tools
        const mcpToolSet = mcpClientManager.getMCPToolSet();
        console.log('[Tools] Available MCP tools from mcpClientManager:', Object.keys(mcpToolSet));

        for (const key of mcpToolKeys) {
            if (mcpToolSet[key]) {
                toolEntries.push([key, mcpToolSet[key]]);
                console.log('[Tools] Added MCP tool:', key);
            } else {
                console.log('[Tools] MCP tool not found:', key);
            }
        }

        if (toolEntries.length === 0) {
            console.log('[Tools] No tools resolved, returning undefined');
            return undefined;
        }

        // Auto-inject Recall tool if:
        // 1. Tools are enabled (toolEntries.length > 0)
        // 2. Memory feature is enabled
        // 3. Not in incognito mode (if threadId is provided)
        // 4. Recall is not already in the list
        const memorySettings = this.getMemorySettings();
        const isIncognito = threadId ? databaseService.getThreadById(threadId)?.isIncognito : false;
        if (memorySettings.enabled && !isIncognito && !toolKeys.includes('Recall')) {
            toolEntries.push(['Recall', builtInTools.Recall]);
        }

        const finalTools = Object.fromEntries(toolEntries);
        console.log('[Tools] Final tools being passed to LLM:', Object.keys(finalTools));
        return finalTools;
    }

    private async chatCompletions(req: express.Request, res: express.Response) {
        try {
            const { messages, model, stream = true, tools: requestedToolKeys } = req.body;

            if (!messages || !Array.isArray(messages)) {
                return res.status(400).json({ error: 'Messages array is required' });
            }

            if (!model) {
                return res.status(400).json({ error: 'Model is required' });
            }

            // Parse model string to get provider ID and model name
            const parsedModel = parseModelString(model);
            if (!parsedModel) {
                return res.status(400).json({ error: 'Invalid model format. Expected format: providerId:modelName' });
            }
            const { providerId, modelId } = parsedModel;

            // Load provider configuration
            const provider = databaseService.getProviderById(providerId);

            if (!provider || !provider.enabled) {
                return res.status(404).json({ error: 'Provider not found or disabled' });
            }

            // Verify the model is enabled for this provider
            const enabledModel = provider.models.find(m => m.id === modelId);
            if (!enabledModel) {
                return res.status(400).json({ error: 'Model not found or not enabled for this provider' });
            }

            // Get AI model instance
            const selectedTools = this.resolveToolSelection(requestedToolKeys);
            const aiModel = await this.getAIModel(provider, modelId, {
                withTools: !!selectedTools && Object.keys(selectedTools).length > 0,
            });

            if (stream) {
                // Set headers for SSE
                res.writeHead(200, {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    Connection: 'keep-alive',
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Headers': 'Cache-Control',
                });

                try {
                    const normalizedMessages = normalizeMessagesForConversion(messages);
                    let convertedMessages = convertToModelMessages(normalizedMessages, selectedTools ? { tools: selectedTools } : undefined);
                    convertedMessages = await this.processFilePartsToText(convertedMessages);

                    // Use AI SDK to generate streaming response
                    const result = streamText({
                        model: aiModel,
                        messages: convertedMessages,
                        tools: selectedTools,
                    });

                    const completionId = `chatcmpl-${Date.now()}`;
                    const choice_index = 0;

                    // Send initial chunk
                    const initialChunk = {
                        id: completionId,
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: modelId,
                        choices: [
                            {
                                index: choice_index,
                                delta: { role: 'assistant', content: '' },
                                finish_reason: null,
                            },
                        ],
                    };
                    res.write(`data: ${JSON.stringify(initialChunk)}\n\n`);

                    // Stream the text chunks
                    for await (const textPart of result.textStream) {
                        const responseChunk = {
                            id: completionId,
                            object: 'chat.completion.chunk',
                            created: Math.floor(Date.now() / 1000),
                            model: modelId,
                            choices: [
                                {
                                    index: choice_index,
                                    delta: { content: textPart },
                                    finish_reason: null,
                                },
                            ],
                        };
                        res.write(`data: ${JSON.stringify(responseChunk)}\n\n`);
                    }

                    // Send final chunk
                    const finalChunk = {
                        id: completionId,
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: modelId,
                        choices: [
                            {
                                index: choice_index,
                                delta: {},
                                finish_reason: 'stop',
                            },
                        ],
                    };
                    res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
                    res.write('data: [DONE]\n\n');
                    res.end();
                } catch (streamError) {
                    console.error('Streaming error:', streamError);
                    const errorChunk = {
                        error: {
                            message: streamError instanceof Error ? streamError.message : 'Streaming failed',
                            type: 'api_error',
                        },
                    };
                    res.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
                    res.end();
                }
            } else {
                // Non-streaming response
                try {
                    // Convert messages to ensure image support
                    const normalizedMessages = normalizeMessagesForConversion(messages);
                    let convertedMessages = convertToModelMessages(normalizedMessages, selectedTools ? { tools: selectedTools } : undefined);
                    convertedMessages = await this.processFilePartsToText(convertedMessages);

                    const result = await generateText({
                        model: aiModel,
                        messages: convertedMessages,
                        tools: selectedTools,
                    });

                    const response = {
                        id: `chatcmpl-${Date.now()}`,
                        object: 'chat.completion',
                        created: Math.floor(Date.now() / 1000),
                        model: modelId,
                        choices: [
                            {
                                index: 0,
                                message: {
                                    role: 'assistant',
                                    content: result.text,
                                },
                                finish_reason: 'stop',
                            },
                        ],
                        usage: {
                            prompt_tokens: result.usage.inputTokens || -1,
                            completion_tokens: result.usage.outputTokens || -1,
                            total_tokens: result.usage.totalTokens || -1,
                        },
                    };

                    res.json(response);
                } catch (completionError) {
                    console.error('Completion error:', completionError);
                    res.status(500).json({
                        error: {
                            message: completionError instanceof Error ? completionError.message : 'Completion failed',
                            type: 'api_error',
                            code: 'completion_error',
                        },
                    });
                }
            }
        } catch (error) {
            console.error('Chat completion error:', error);
            res.status(500).json({
                error: {
                    message: error instanceof Error ? error.message : 'Internal server error',
                    type: 'internal_server_error',
                    code: 'server_error',
                },
            });
        }
    }

    /**
     * OpenAI Responses API proxy endpoint.
     * Converts Responses API requests to Chat Completions API requests.
     * This enables compatibility with providers that only support Chat Completions API (like Moonshot).
     *
     * Route: /proxy/:providerId/v1/responses
     * - providerId: The ID of the provider to proxy to
     * - Authorization header: Bearer <api_key> (the actual API key to use)
     */
    private async handleResponsesApi(req: express.Request, res: express.Response) {
        try {
            // Extract providerId from URL path
            const { providerId } = req.params;
            if (!providerId) {
                return res.status(400).json({
                    error: {
                        message: 'Provider ID is required in the URL path.',
                        type: 'invalid_request_error',
                        code: 'missing_provider_id',
                    },
                });
            }

            // Look up the provider from database
            const provider = databaseService.getProviderById(providerId);
            if (!provider) {
                return res.status(404).json({
                    error: {
                        message: `Provider not found: ${providerId}`,
                        type: 'invalid_request_error',
                        code: 'provider_not_found',
                    },
                });
            }

            // Determine base URL based on provider type
            let baseUrl: string;
            switch (provider.type) {
                case 'openai':
                    baseUrl = provider.baseURL || 'https://api.openai.com/v1';
                    break;
                case 'openrouter':
                    baseUrl = provider.baseURL || 'https://openrouter.ai/api/v1';
                    break;
                case 'aihubmix':
                    baseUrl = provider.baseURL || 'https://aihubmix.com/v1';
                    break;
                case 'deepseek':
                    baseUrl = provider.baseURL || 'https://api.deepseek.com';
                    break;
                case 'azure':
                    baseUrl = provider.baseURL || '';
                    break;
                case 'moonshot':
                    baseUrl = provider.baseURL || 'https://api.moonshot.cn/v1';
                    break;
                case 'custom':
                    baseUrl = provider.baseURL || '';
                    break;
                default:
                    baseUrl = provider.baseURL || 'https://api.openai.com/v1';
            }

            // Extract API key from Authorization header
            const authHeader = req.headers.authorization;
            const apiKey = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

            if (!apiKey) {
                return res.status(401).json({
                    error: {
                        message: 'API key is required. Provide it via Authorization header.',
                        type: 'authentication_error',
                        code: 'missing_api_key',
                    },
                });
            }

            // Model mapping: Codex uses model names like "gpt-5-codex" which need to be mapped
            // to the actual model supported by the provider
            const requestModel = req.body?.model;
            let targetModel = requestModel;

            // First, try to get the model that user selected in the chat UI
            // This is stored in acpSessionManager when the Codex ACP session is created
            const userSelectedModel = acpSessionManager.getTargetModelForLinkedProvider(providerId);
            if (userSelectedModel) {
                targetModel = userSelectedModel;
                console.log(`[Responses API] Using user-selected model: ${requestModel} -> ${targetModel}`);
            } else {
                // Fallback: try to find a suitable model from the provider's models
                console.log(`[Responses API] No user-selected model found, checking provider models`);
                console.log(`[Responses API] Provider models count: ${provider.models?.length || 0}`);

                if (provider.models && provider.models.length > 0) {
                    const enabledModels = provider.models.filter(m => m.enabled);
                    console.log(`[Responses API] Enabled models: ${enabledModels.map(m => m.id).join(', ') || '(none)'}`);
                    if (enabledModels.length > 0) {
                        // Use the first enabled model
                        targetModel = enabledModels[0].id;
                        console.log(`[Responses API] Model mapping: ${requestModel} -> ${targetModel}`);
                    } else {
                        // No enabled models, use the first available model
                        targetModel = provider.models[0].id;
                        console.log(`[Responses API] No enabled models, using first available: ${requestModel} -> ${targetModel}`);
                    }
                } else {
                    console.log(`[Responses API] No models configured, using request model: ${requestModel}`);
                }
            }

            // Override the model in the request body
            if (req.body && targetModel !== requestModel) {
                req.body.model = targetModel;
            }

            console.log(`[Responses API] Proxying to ${baseUrl} (provider: ${provider.name}, model: ${targetModel})`);

            await handleResponsesApiRequest(req, res, baseUrl, apiKey);
        } catch (error) {
            console.error('[Responses API] Error:', error);
            res.status(500).json({
                error: {
                    message: error instanceof Error ? error.message : 'Internal server error',
                    type: 'internal_server_error',
                    code: 'server_error',
                },
            });
        }
    }

    // Chat thread CRUD methods
    private getThreads(_req: express.Request, res: express.Response) {
        try {
            const threads = databaseService.getAllThreads();
            res.json(threads);
        } catch (error) {
            console.error('Error getting threads:', error);
            res.status(500).json({ error: 'Failed to get threads' });
        }
    }

    private getThread(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            let thread = databaseService.getThreadWithMessages(id);
            if (!thread) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            // Auto-fix stale artifact workspace: if artifacts enabled but workspace doesn't exist, create one
            if (thread.enableArtifacts && thread.artifactWorkspaceId) {
                const workspace = databaseService.getWorkspaceById(thread.artifactWorkspaceId);
                if (!workspace) {
                    console.log(`[getThread] Stale artifact workspace ${thread.artifactWorkspaceId}, creating new one`);
                    const newWorkspace = databaseService.createArtifactWorkspace(`Artifacts - ${thread.title}`);
                    databaseService.updateThread(id, { artifactWorkspaceId: newWorkspace.id }, { skipUpdatedAt: true });
                    // Refresh thread data
                    thread = databaseService.getThreadWithMessages(id)!;
                }
            }

            // Extract images to HTTP URLs to reduce response size
            const messagesWithExtractedImages = thread.messages.map(m => this.extractAndPersistImages(m));
            res.json({ ...thread, messages: messagesWithExtractedImages });
        } catch (error) {
            console.error('Error getting thread:', error);
            res.status(500).json({ error: 'Failed to get thread' });
        }
    }

    private createThread(req: express.Request, res: express.Response) {
        try {
            const { title, model, workspaceId, enableArtifacts } = req.body;
            if (!title) {
                return res.status(400).json({ error: 'Title is required' });
            }

            // Use provided workspaceId, or create a temporary workspace if not specified
            let finalWorkspaceId = workspaceId;
            if (!finalWorkspaceId) {
                const tempWorkspace = databaseService.createTemporaryWorkspace();
                finalWorkspaceId = tempWorkspace.id;
            }

            const thread = databaseService.createThread(title, model, finalWorkspaceId, enableArtifacts);

            // Notify thread sync clients
            this.broadcastThreadSync('thread_created', thread);

            res.status(201).json(thread);
        } catch (error) {
            console.error('Error creating thread:', error);
            res.status(500).json({ error: 'Failed to create thread' });
        }
    }

    private updateThread(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { skipUpdatedAt, ...updates } = req.body;

            const thread = databaseService.updateThread(id, updates, { skipUpdatedAt });
            if (!thread) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            // Notify thread sync clients
            this.broadcastThreadSync('thread_updated', thread);

            res.json(thread);
        } catch (error) {
            console.error('Error updating thread:', error);
            res.status(500).json({ error: 'Failed to update thread' });
        }
    }

    private deleteThread(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deleteThread(id);
            if (!success) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            // Clean up any ACP sessions associated with this thread
            acpSessionManager.cleanupSession(id).catch(error => {
                console.error('[ACP] Error cleaning up sessions for deleted thread:', error);
            });

            // Notify thread sync clients
            this.broadcastThreadSync('thread_deleted', { id });

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting thread:', error);
            res.status(500).json({ error: 'Failed to delete thread' });
        }
    }

    private branchThread(req: express.Request, res: express.Response) {
        try {
            const { id: sourceThreadId } = req.params;
            const { targetMessageId, title } = req.body as { targetMessageId: string; title?: string };

            if (!targetMessageId) {
                return res.status(400).json({ error: 'targetMessageId is required' });
            }

            // Get source thread with messages
            const sourceThread = databaseService.getThreadWithMessages(sourceThreadId);
            if (!sourceThread) {
                return res.status(404).json({ error: 'Source thread not found' });
            }

            // Find target message index
            const targetIndex = sourceThread.messages.findIndex(m => m.id === targetMessageId);
            if (targetIndex === -1) {
                return res.status(404).json({ error: 'Target message not found in source thread' });
            }

            // Build branch title
            const anchorMessage = sourceThread.messages[targetIndex];
            const branchTitle = title || this.buildBranchTitle(sourceThread, anchorMessage);

            // Create new thread
            const newThread = databaseService.createThread(branchTitle, sourceThread.model || undefined);

            // Copy messages up to and including target message
            const messagesToCopy = sourceThread.messages.slice(0, targetIndex + 1);
            for (const message of messagesToCopy) {
                const parts = message.message.parts;
                if (!parts || parts.length === 0) {
                    continue;
                }

                // Normalize reasoning state: copied messages should never be 'streaming'
                const normalizedParts = parts.map(part => {
                    if (part.type === 'reasoning' && (part as { state?: string }).state === 'streaming') {
                        return { ...part, state: 'done' as const };
                    }
                    return part;
                });

                const uiMessage: UIMessage = {
                    id: databaseService.generateId(),
                    role: message.message.role,
                    parts: normalizedParts,
                };

                // Get current activePath for insertion
                const thread = databaseService.getThreadById(newThread.id);
                const meta = (thread?.metadata || {}) as Record<string, unknown>;
                const activePath: string[] = Array.isArray(meta.activePath) ? (meta.activePath as string[]) : [];

                databaseService.addMessage(newThread.id, uiMessage, {
                    parentId: activePath.length > 0 ? activePath[activePath.length - 1] : null,
                    slotId: null,
                    depth: activePath.length,
                    appendToActivePath: true,
                    metadata: message.metadata as Record<string, unknown>,
                });
            }

            // Get the hydrated branch thread
            const hydratedBranch = databaseService.getThreadWithMessages(newThread.id);

            // Notify thread sync clients
            this.broadcastThreadSync('thread_created', hydratedBranch);

            res.status(201).json(hydratedBranch);
        } catch (error) {
            console.error('Error branching thread:', error);
            res.status(500).json({ error: 'Failed to branch thread' });
        }
    }

    private buildBranchTitle(sourceThread: ChatThreadWithMessages, anchorMessage: ChatMessage): string {
        // Extract first few words from the anchor message for context
        const textPart = anchorMessage.message.parts?.find((p: UIMessage['parts'][number]) => p.type === 'text') as { text?: string } | undefined;
        const messagePreview = textPart?.text?.slice(0, 30) || '';
        const suffix = messagePreview ? ` - ${messagePreview}${messagePreview.length >= 30 ? '...' : ''}` : '';
        return `Branch of ${sourceThread.title}${suffix}`;
    }

    // Chat message CRUD methods
    private getMessages(req: express.Request, res: express.Response) {
        try {
            const { threadId } = req.params;
            const messages = databaseService.getMessagesByThreadId(threadId);
            res.json(messages);
        } catch (error) {
            console.error('Error getting messages:', error);
            res.status(500).json({ error: 'Failed to get messages' });
        }
    }

    private deleteMessage(req: express.Request, res: express.Response) {
        try {
            const { messageId } = req.params;

            const existing = databaseService.getMessageById(messageId);
            if (!existing) {
                return res.status(404).json({ error: 'Message not found' });
            }

            const success = databaseService.deleteMessage(messageId);
            if (!success) {
                return res.status(500).json({ error: 'Failed to delete message' });
            }

            this.broadcastThreadSync('message_deleted', { id: messageId, threadId: existing.threadId });

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting message:', error);
            res.status(500).json({ error: 'Failed to delete message' });
        }
    }

    /**
     * Handle tool permission decision from the user.
     * Notifies the permission manager to resolve the waiting promise,
     * allowing the tool execution to proceed or be rejected.
     */
    private handleToolPermissionDecision(req: express.Request, res: express.Response) {
        try {
            const { toolCallId } = req.params;
            const { decision, reason } = req.body as {
                decision: 'approved' | 'approved_all' | 'denied';
                reason?: string;
            };

            if (!toolCallId || !decision) {
                return res.status(400).json({ error: 'Missing required fields: toolCallId, decision' });
            }

            if (decision !== 'approved' && decision !== 'approved_all' && decision !== 'denied') {
                return res.status(400).json({ error: 'Invalid decision. Must be "approved", "approved_all", or "denied"' });
            }

            // Handle "approve all" - approve all pending requests for the current thread
            if (decision === 'approved_all') {
                const pendingRequest = toolPermissionManager.getRequestByToolCallId(toolCallId);
                if (!pendingRequest) {
                    return res.status(404).json({ error: 'Permission request not found for this tool call' });
                }

                const approvedRequests = toolPermissionManager.approveAllPendingByThread(pendingRequest.threadId);
                return res.json({ success: true, approvedCount: approvedRequests.length, requests: approvedRequests });
            }

            // Submit the decision to the permission manager
            // This will resolve the waiting promise in the tool's execute function
            const request = toolPermissionManager.submitDecisionByToolCallId(toolCallId, decision, reason);

            if (!request) {
                return res.status(404).json({ error: 'Permission request not found for this tool call' });
            }

            res.json({ success: true, request });
        } catch (error) {
            console.error('Error handling tool permission decision:', error);
            res.status(500).json({ error: 'Failed to handle permission decision' });
        }
    }

    private switchMessageVersion(req: express.Request, res: express.Response) {
        try {
            const { messageId } = req.params;
            const { direction, toMessageId } = (req.body || {}) as { direction?: 'prev' | 'next'; toMessageId?: string };
            const current = databaseService.getMessageById(messageId);
            if (!current) return res.status(404).json({ error: 'Message not found' });
            const threadId = current.threadId;
            let targetId = toMessageId || '';
            if (!targetId) {
                const slotId = current.slotId || current.id;
                const siblings = databaseService
                    .getMessagesByThreadId(threadId)
                    .filter(m => (m.slotId || m.id) === slotId)
                    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
                const idx = siblings.findIndex(m => m.id === current.id);
                if (idx === -1) return res.status(400).json({ error: 'Current message not among siblings' });
                if (direction === 'prev') targetId = siblings[(idx - 1 + siblings.length) % siblings.length].id;
                else targetId = siblings[(idx + 1) % siblings.length].id;
            }
            const newActive = databaseService.selectVersion(threadId, current.id, targetId);
            this.broadcastThreadSync('thread_updated', databaseService.getThreadById(threadId));
            res.json({ activePath: newActive });
        } catch (error) {
            console.error('Error switching message version:', error);
            res.status(500).json({ error: 'Failed to switch version' });
        }
    }

    // Settings CRUD methods
    private getSettings(_req: express.Request, res: express.Response) {
        try {
            const settings = databaseService.getSettings();
            if (!settings) {
                // Return empty settings object if none exist
                return res.json({});
            }

            // Parse the settings JSON and return
            const settingsData = JSON.parse(settings.settingsData);

            // Check if embedding model needs rebuild
            let needsEmbeddingRebuild = false;
            const configuredEmbeddingModel = settingsData.memory?.embeddingModel;
            if (configuredEmbeddingModel) {
                const configuredModelId = extractModelId(configuredEmbeddingModel);
                const storedModelId = memoryService.getStoredEmbeddingModel();
                const stats = memoryService.getStats();

                // Need rebuild if: has memories AND (no stored model OR different model)
                needsEmbeddingRebuild = stats.total > 0 && (storedModelId === null || storedModelId !== configuredModelId);
            }

            res.json({ ...settingsData, needsEmbeddingRebuild });
        } catch (error) {
            console.error('Error getting settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    private async testProxy(req: express.Request, res: express.Response) {
        try {
            const { proxy, url, timeoutMs } = req.body ?? {};
            const normalizedProxy = normalizeProxySettings(proxy);
            const result = await testProxyConnection(normalizedProxy, url, timeoutMs);
            res.json(result);
        } catch (error) {
            console.error('Error testing proxy:', error);
            res.status(500).json({ ok: false, error: 'Failed to test proxy' });
        }
    }

    private updateSettings(req: express.Request, res: express.Response) {
        try {
            const settingsData = req.body;

            if (!settingsData || typeof settingsData !== 'object') {
                return res.status(400).json({ error: 'Invalid settings data' });
            }

            // Check if embedding model needs rebuild before saving
            let needsEmbeddingRebuild = false;
            const newEmbeddingModel = settingsData.memory?.embeddingModel;
            if (newEmbeddingModel) {
                // Extract model ID from "providerId:modelId" format
                const newModelId = extractModelId(newEmbeddingModel);
                const storedModelId = memoryService.getStoredEmbeddingModel();
                const stats = memoryService.getStats();

                // Need rebuild if: has memories AND (no stored model OR different model)
                needsEmbeddingRebuild = stats.total > 0 && (storedModelId === null || storedModelId !== newModelId);
            }

            // Save settings as JSON string
            const settingsJson = JSON.stringify(settingsData);
            const savedSettings = databaseService.saveSettings(settingsJson);
            invalidateNetworkSettingsCache();

            // Return the parsed settings
            const result = JSON.parse(savedSettings.settingsData);

            // Broadcast settings update to all connected clients
            this.broadcastSettingsSync('settings_updated', result);

            res.json({ ...result, needsEmbeddingRebuild });
        } catch (error) {
            console.error('Error updating settings:', error);
            res.status(500).json({ error: 'Failed to update settings' });
        }
    }

    private resetSettings(_req: express.Request, res: express.Response) {
        try {
            const success = databaseService.resetSettings();
            if (!success) {
                return res.status(404).json({ error: 'No settings found to reset' });
            }
            invalidateNetworkSettingsCache();
            res.status(204).send();
        } catch (error) {
            console.error('Error resetting settings:', error);
            res.status(500).json({ error: 'Failed to reset settings' });
        }
    }

    // Tool model endpoints
    private getToolModel(_req: express.Request, res: express.Response) {
        try {
            const result = getEffectiveToolModel();
            res.json(result);
        } catch (error) {
            console.error('Error getting tool model:', error);
            res.status(500).json({ error: 'Failed to get tool model' });
        }
    }

    private getMemoryToolModelEndpoint(_req: express.Request, res: express.Response) {
        try {
            const result = getMemoryToolModel();
            res.json(result);
        } catch (error) {
            console.error('Error getting memory tool model:', error);
            res.status(500).json({ error: 'Failed to get memory tool model' });
        }
    }

    /**
     * Test the tool model by generating a sample title.
     * Returns metrics like response time, tokens per second, etc.
     */
    private async testToolModel(req: express.Request, res: express.Response) {
        const startTime = performance.now();
        try {
            const { model: modelOverride } = req.body as { model?: string };

            // Get the tool model (use override if provided)
            let toolModelString: string | undefined;
            if (modelOverride) {
                toolModelString = modelOverride;
            } else {
                const toolModelResult = getEffectiveToolModel();
                toolModelString = toolModelResult.model ?? undefined;
            }

            if (!toolModelString) {
                return res.status(400).json({ error: 'No tool model configured' });
            }

            const parsedToolModel = parseModelString(toolModelString);
            if (!parsedToolModel) {
                return res.status(400).json({ error: 'Invalid tool model format' });
            }

            const { providerId, modelId } = parsedToolModel;
            const provider = databaseService.getProviderById(providerId);
            if (!provider || !provider.enabled) {
                return res.status(400).json({ error: 'Tool model provider not found or disabled' });
            }

            // Sample conversation for title generation test
            const testConversation = `user: How can I improve the performance of my React application?
assistant: There are several ways to optimize React performance: use React.memo, implement virtualization for long lists, avoid unnecessary re-renders, and use code splitting.`;

            const aiModel = await this.getAIModel(provider, modelId);

            const firstTokenTime = { value: 0 };
            let outputTokens = 0;

            const result = await streamText({
                model: aiModel,
                messages: [
                    {
                        role: 'system',
                        content: `You are a helpful assistant that generates concise, descriptive titles for chat conversations.
Generate a short title (3-8 words) that captures the main topic or purpose of the conversation.
The title should be clear and informative, not generic.
Do NOT use quotes around the title.
Do NOT include any explanation, just output the title directly.`,
                    },
                    {
                        role: 'user',
                        content: `Generate a concise title for this conversation:\n\n${testConversation}`,
                    },
                ],
                onChunk: ({ chunk }) => {
                    if (chunk.type === 'text-delta' && firstTokenTime.value === 0) {
                        firstTokenTime.value = performance.now() - startTime;
                    }
                },
                onFinish: ({ usage }) => {
                    outputTokens = usage?.outputTokens || 0;
                },
            });

            const title = (await result.text).trim().replace(/^["']|["']$/g, '');
            const totalTime = performance.now() - startTime;
            const timeToFirstToken = firstTokenTime.value;
            const generationTime = totalTime - timeToFirstToken;

            // Calculate tokens per second (only for generation time, excluding TTFT)
            const tokensPerSecond = generationTime > 0 && outputTokens > 0 ? (outputTokens / (generationTime / 1000)).toFixed(2) : null;

            res.json({
                success: true,
                title,
                metrics: {
                    totalTimeMs: Math.round(totalTime),
                    timeToFirstTokenMs: Math.round(timeToFirstToken),
                    generationTimeMs: Math.round(generationTime),
                    outputTokens,
                    tokensPerSecond: tokensPerSecond ? parseFloat(tokensPerSecond) : null,
                },
                model: toolModelString,
            });
        } catch (error) {
            const totalTime = performance.now() - startTime;
            console.error('Tool model test failed:', error);
            res.status(500).json({
                success: false,
                error: error instanceof Error ? error.message : 'Test failed',
                metrics: {
                    totalTimeMs: Math.round(totalTime),
                },
            });
        }
    }

    // WebSocket broadcast methods
    private broadcastThreadSync(
        type: string,
        data: any,
        options?: {
            target?: WebSocket;
            exclude?: WebSocket;
        }
    ) {
        const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
        const target = options?.target;
        if (target && target.readyState === WebSocket.OPEN) {
            try {
                target.send(message);
            } catch (error) {
                console.error('Failed to send targeted thread sync message:', error);
            }
        }

        this.threadSyncClients.forEach(client => {
            if (options?.exclude && client === options.exclude) {
                return;
            }
            if (client.readyState === WebSocket.OPEN) {
                try {
                    client.send(message);
                } catch (error) {
                    console.error('Failed to broadcast thread sync message:', error);
                }
            }
        });
    }

    private broadcastSettingsSync(type: string, data: any) {
        const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
        this.settingsSyncClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    private broadcastProviderSync(type: string, data: any) {
        const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
        this.providerSyncClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    private broadcastToClients(type: string, data: any) {
        const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
        this.memorySyncClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                try {
                    client.send(message);
                } catch (error) {
                    console.error('Failed to broadcast memory sync message:', error);
                }
            }
        });
    }

    // Bun sandbox API handlers
    private async getBunStatus(_req: express.Request, res: express.Response) {
        try {
            const status = await bunRuntime.detectInstallation();
            res.json(status);
        } catch (error) {
            console.error('Error getting Bun status:', error);
            res.status(500).json({ error: 'Failed to get Bun status' });
        }
    }

    private async installBun(_req: express.Request, res: express.Response) {
        try {
            // Start installation in background
            bunRuntime.installBun().catch(error => {
                console.error('Bun installation error:', error);
            });

            // Return immediately with installing status
            res.json({ success: true, message: 'Installation started' });
        } catch (error) {
            console.error('Error starting Bun installation:', error);
            res.status(500).json({ error: 'Failed to start Bun installation' });
        }
    }

    private async executeBunCode(req: express.Request, res: express.Response) {
        try {
            const { code, language, timeout, allowNetwork } = req.body as BunExecutionConfig;

            if (!code || typeof code !== 'string') {
                return res.status(400).json({ error: 'Code is required' });
            }

            const validLanguages = ['typescript', 'javascript'];
            const lang = validLanguages.includes(language) ? language : 'typescript';

            const executionId = await bunSandbox.execute({
                code,
                language: lang as 'typescript' | 'javascript',
                timeout: typeof timeout === 'number' ? timeout : undefined,
                allowNetwork: typeof allowNetwork === 'boolean' ? allowNetwork : true,
            });

            res.json({ executionId });
        } catch (error) {
            console.error('Error executing Bun code:', error);
            const message = error instanceof Error ? error.message : 'Failed to execute code';
            res.status(500).json({ error: message });
        }
    }

    private async getBunExecution(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const session = bunSandbox.getSession(id);

            if (!session) {
                return res.status(404).json({ error: 'Execution not found' });
            }

            res.json(session);
        } catch (error) {
            console.error('Error getting Bun execution:', error);
            res.status(500).json({ error: 'Failed to get execution status' });
        }
    }

    private async cancelBunExecution(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const cancelled = bunSandbox.cancelExecution(id);

            if (!cancelled) {
                return res.status(404).json({ error: 'Execution not found or already completed' });
            }

            res.json({ cancelled: true });
        } catch (error) {
            console.error('Error cancelling Bun execution:', error);
            res.status(500).json({ error: 'Failed to cancel execution' });
        }
    }

    // Setup WebSocket server
    private setupWebSocket() {
        if (!this.server) return;

        this.wss = new WebSocketServer({ server: this.server });

        this.wss.on('connection', (ws, req) => {
            const url = new URL(req.url || '', `http://${req.headers.host}`);
            const path = url.pathname;

            if (path === '/ws/threads') {
                // Thread sync WebSocket
                this.threadSyncClients.add(ws);
                console.log('Thread sync client connected');

                ws.on('message', async data => {
                    try {
                        const payload = JSON.parse(data.toString());
                        if (payload.type === 'generate_response') {
                            const { threadId, model, userMessage, retryOfMessageId, replaceMessageId, tools, reasoningEffort, enabledMCPServerIds } =
                                payload.data;

                            await this.generateChatResponse(threadId, model, userMessage, {
                                retryOfMessageId,
                                replaceMessageId,
                                toolKeys: tools,
                                reasoningEffort,
                                enabledMCPServerIds,
                                sourceClient: ws,
                            });
                        } else if (payload.type === 'stop_generation') {
                            const { threadId } = payload.data;
                            this.stopGeneration(threadId);
                        }
                    } catch (error) {
                        console.error('WebSocket message error:', error);
                        ws.send(
                            JSON.stringify({
                                type: 'error',
                                data: { error: 'Invalid message format' },
                                timestamp: new Date().toISOString(),
                            })
                        );
                    }
                });
                ws.on('close', () => {
                    this.threadSyncClients.delete(ws);
                    console.log('Thread sync client disconnected');
                });
            } else if (path === '/ws/settings') {
                // Settings sync WebSocket
                this.settingsSyncClients.add(ws);
                console.log('Settings sync client connected');

                ws.on('close', () => {
                    this.settingsSyncClients.delete(ws);
                    console.log('Settings sync client disconnected');
                });
            } else if (path === '/ws/providers') {
                // Provider sync WebSocket
                this.providerSyncClients.add(ws);
                console.log('Provider sync client connected');

                ws.on('close', () => {
                    this.providerSyncClients.delete(ws);
                    console.log('Provider sync client disconnected');
                });
            } else if (path === '/ws/memory') {
                // Memory sync WebSocket (for rebuild progress)
                this.memorySyncClients.add(ws);
                console.log('Memory sync client connected');

                ws.on('close', () => {
                    this.memorySyncClients.delete(ws);
                    console.log('Memory sync client disconnected');
                });
            } else if (path.startsWith('/ws/terminal/')) {
                // Terminal WebSocket
                const sessionId = path.replace('/ws/terminal/', '');
                const added = terminalManager.addClient(sessionId, ws);

                if (!added) {
                    ws.send(JSON.stringify({ type: 'error', error: 'Terminal session not found' }));
                    ws.close();
                    return;
                }

                console.log(`Terminal client connected to session ${sessionId}`);

                ws.on('message', data => {
                    try {
                        const payload = JSON.parse(data.toString());
                        if (payload.type === 'input') {
                            terminalManager.write(sessionId, payload.data);
                        } else if (payload.type === 'resize') {
                            terminalManager.resize(sessionId, payload.cols, payload.rows);
                        }
                    } catch (error) {
                        console.error('Terminal WebSocket message error:', error);
                    }
                });

                ws.on('close', () => {
                    terminalManager.removeClient(sessionId, ws);
                    console.log(`Terminal client disconnected from session ${sessionId}`);
                });
            } else if (path.startsWith('/ws/workspace/')) {
                // Workspace file watching WebSocket
                const workspaceId = path.replace('/ws/workspace/', '');
                const workspace = databaseService.getWorkspaceById(workspaceId);

                if (!workspace) {
                    ws.send(JSON.stringify({ type: 'error', error: 'Workspace not found' }));
                    ws.close();
                    return;
                }

                console.log(`Workspace watcher client connected for ${workspaceId}`);

                // Send initial file tree
                buildFileTree(workspace.path).then(files => {
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'file_tree_sync', files }));
                    }
                });

                // Set up file watching callback
                const callback = async (event: FileChangeEvent) => {
                    if (ws.readyState === WebSocket.OPEN) {
                        // Send the file change event
                        ws.send(
                            JSON.stringify({
                                type: 'file_change',
                                eventType: event.type,
                                path: event.path,
                                timestamp: event.timestamp,
                            })
                        );

                        // Also send updated file tree for immediate sync
                        try {
                            const files = await buildFileTree(workspace.path);
                            if (ws.readyState === WebSocket.OPEN) {
                                ws.send(JSON.stringify({ type: 'file_tree_sync', files }));
                            }
                        } catch (error) {
                            console.error('[Workspace WS] Failed to build file tree after change:', error);
                        }
                    }
                };

                workspaceFileWatcher.startWatching(workspaceId, workspace.path, callback);

                ws.on('close', () => {
                    workspaceFileWatcher.removeCallback(workspaceId, callback);
                    console.log(`Workspace watcher client disconnected for ${workspaceId}`);
                });
            } else if (path.startsWith('/ws/bun/')) {
                // Bun execution output WebSocket
                const executionId = path.replace('/ws/bun/', '');
                console.log(`Bun execution client connected for ${executionId}`);

                // Subscribe to execution output
                const unsubscribe = bunSandbox.subscribeToOutput(executionId, (type, data) => {
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type, data }));
                    }
                });

                ws.on('close', () => {
                    unsubscribe();
                    console.log(`Bun execution client disconnected for ${executionId}`);
                });
            } else if (path.startsWith('/ws/preview/')) {
                // Preview server status WebSocket
                const workspaceId = path.replace('/ws/preview/', '');
                console.log(`Preview status client connected for ${workspaceId}`);

                // Send current status if any
                const currentInfo = previewServerManager.getServerInfo(workspaceId);
                if (currentInfo && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'preview_status', ...currentInfo }));
                }

                // Subscribe to status updates
                const callback = (info: typeof currentInfo) => {
                    if (info && info.workspaceId === workspaceId && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'preview_status', ...info }));
                    }
                };

                const unsubscribePreview = previewServerManager.onStatusChange(callback);

                ws.on('close', () => {
                    unsubscribePreview();
                    console.log(`Preview status client disconnected for ${workspaceId}`);
                });
            }

            ws.on('error', error => {
                console.error('WebSocket error:', error);
            });
        });
    }

    private annotateToolCallDurations(uiMessage: UIMessage, tracker: ToolCallTimingTracker) {
        if (!Array.isArray(uiMessage.parts)) {
            return;
        }

        for (const part of uiMessage.parts as UIPart[]) {
            const info = this.getToolCallInfo(part);
            if (!info) {
                continue;
            }

            const { toolCallId, state } = info;

            // Check if part already has executionStartedAt (from database persistence)
            const existingStartedAt = (part as { executionStartedAt?: number }).executionStartedAt;

            if (!tracker.startTimes.has(toolCallId)) {
                if (existingStartedAt != null) {
                    // Restore from persisted value - use it for timestamp, estimate startTime based on elapsed
                    tracker.startTimestamps.set(toolCallId, existingStartedAt);
                    tracker.startTimes.set(toolCallId, performance.now() - (Date.now() - existingStartedAt));
                } else {
                    // New tool call - record current time
                    tracker.startTimes.set(toolCallId, performance.now());
                    tracker.startTimestamps.set(toolCallId, Date.now());
                }
            }

            // Always attach the start timestamp so frontend can calculate duration across remounts
            const startTimestamp = tracker.startTimestamps.get(toolCallId);
            if (startTimestamp != null) {
                (part as Record<string, unknown>).executionStartedAt = startTimestamp;
            }

            if ((state === 'output-available' || state === 'output-error') && !tracker.durations.has(toolCallId)) {
                const startedAt = tracker.startTimes.get(toolCallId);
                if (startedAt != null) {
                    const duration = Math.max(0, Math.round(performance.now() - startedAt));
                    tracker.durations.set(toolCallId, duration);
                }
            }

            const duration = tracker.durations.get(toolCallId);
            if (duration != null) {
                (part as Record<string, unknown>).executionDurationMs = duration;
            }

            // Inject pending permission request if exists for this tool call
            const permissionRequest = toolPermissionManager.getRequestByToolCallId(toolCallId);
            if (permissionRequest) {
                (part as Record<string, unknown>).permissionRequest = {
                    id: permissionRequest.id,
                    title: permissionRequest.title,
                    description: permissionRequest.description,
                    decision: permissionRequest.decision,
                    decidedAt: permissionRequest.decidedAt,
                };
            }
        }
    }

    private getToolCallInfo(part: UIPart | undefined): { toolCallId: string; state: string } | null {
        if (!part || typeof part !== 'object') {
            return null;
        }

        if ((part as { type?: string }).type === 'dynamic-tool') {
            return {
                toolCallId: (part as { toolCallId: string }).toolCallId,
                state: (part as { state: string }).state,
            };
        }

        if (isToolUIPart(part as any)) {
            return {
                toolCallId: (part as { toolCallId: string }).toolCallId,
                state: (part as { state: string }).state,
            };
        }

        return null;
    }

    // Stop generation for a specific thread
    stopGeneration(threadId: string) {
        const abortController = this.activeGenerations.get(threadId);
        if (abortController) {
            abortController.abort();
            this.activeGenerations.delete(threadId);

            // Cancel any pending permission requests for this thread
            toolPermissionManager.cancelRequestsByThread(threadId);
            toolPermissionManager.setContext(null);

            // Set thread as not generating
            databaseService.updateThread(threadId, { isGenerating: false });
            this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });

            // Update the last message to mark reasoning as complete (not streaming)
            const messages = databaseService.getMessagesByThreadId(threadId);
            if (messages.length > 0) {
                const lastMessage = messages[messages.length - 1];
                if (lastMessage.message.parts) {
                    let updated = false;
                    const updatedParts = lastMessage.message.parts.map(part => {
                        if (part.type === 'reasoning' && (part as any).state === 'streaming') {
                            updated = true;
                            return { ...part, state: 'done' as const };
                        }
                        return part;
                    });
                    if (updated) {
                        const updatedMessage = { ...lastMessage.message, parts: updatedParts };
                        const result = databaseService.updateMessageContent(lastMessage.id, updatedMessage as any);
                        if (result) {
                            const resultForBroadcast = this.extractAndPersistImages(result);
                            this.broadcastThreadSync('message_updated', this.enrichMessageForBroadcast(resultForBroadcast));
                        }
                    }
                }
            }

            console.log(`Generation stopped for thread: ${threadId}`);
        }
    }

    // Extract text from UIMessage for memory operations
    private extractTextFromUIMessage(message: UIMessage): string {
        if (!message.parts) return '';
        return message.parts
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n');
    }

    // Get memory settings from app settings
    private getMemorySettings(): {
        enabled: boolean;
        autoSummarize: boolean;
        autoRetrieve: boolean;
        maxRetrievedMemories: number;
        similarityThreshold: number;
        queryRewriting: boolean;
    } {
        const defaults = {
            enabled: true,
            autoSummarize: true,
            autoRetrieve: true,
            maxRetrievedMemories: 5,
            similarityThreshold: 0.1,
            queryRewriting: true,
        };

        try {
            const settings = databaseService.getSettings();
            if (!settings) return defaults;

            const parsed = JSON.parse(settings.settingsData);
            return {
                enabled: parsed.memory?.enabled ?? defaults.enabled,
                autoSummarize: parsed.memory?.autoSummarize ?? defaults.autoSummarize,
                autoRetrieve: parsed.memory?.autoRetrieve ?? defaults.autoRetrieve,
                maxRetrievedMemories: parsed.memory?.maxRetrievedMemories ?? defaults.maxRetrievedMemories,
                similarityThreshold: parsed.memory?.similarityThreshold ?? defaults.similarityThreshold,
                queryRewriting: parsed.memory?.queryRewriting ?? defaults.queryRewriting,
            };
        } catch {
            return defaults;
        }
    }

    // Rewrite user query to optimize it for memory embedding search
    // Uses the tool model to transform conversational queries into semantic search terms
    private async rewriteQueryForMemorySearch(userMessage: string): Promise<string> {
        const startTime = performance.now();
        try {
            // Get the memory tool model (or fallback to general tool model)
            const toolModelResult = getMemoryToolModel();
            if (!toolModelResult.model) {
                console.log('[Memory] No tool model available for query rewriting, using original query');
                return userMessage;
            }

            const parsedToolModel = parseModelString(toolModelResult.model);
            if (!parsedToolModel) {
                console.log('[Memory] Invalid tool model format for query rewriting');
                return userMessage;
            }
            const { providerId, modelId } = parsedToolModel;

            const provider = databaseService.getProviderById(providerId);
            if (!provider || !provider.enabled) {
                console.log('[Memory] Tool model provider not found or disabled for query rewriting');
                return userMessage;
            }

            const aiModel = await this.getAIModel(provider, modelId);

            const result = await generateText({
                model: aiModel,
                messages: [
                    {
                        role: 'system',
                        content: `You are a query optimizer for semantic memory search. Transform the user's message into English search terms.

## Key Rules
1. ALWAYS output in English, regardless of input language
2. Think: what stored facts would answer this question?
3. Memories are stored like: "User's name is John", "User works as engineer", "User likes Python"
4. For broad queries about the user, list multiple specific attributes

## Examples

"我叫什么" → "User's name is"
"What's my job?" → "User works as occupation job"
"我喜欢吃什么" → "User likes food eat"
"介绍一下我" → "User's name is, User works as, User likes, User lives in"
"Help me with React" → "User React programming frontend"
"我住在哪里" → "User lives in location city"
"Remember my favorite color?" → "User's favorite color is"
"你还记得我的爱好吗" → "User's hobbies are, User likes"
"Tell me about myself" → "User's name is, User works as, User lives in, User likes"
"What do you know about me?" → "User's name, User works, User lives, User likes, User prefers"

## Output
English only. Match the storage format. No quotes around output.`,
                    },
                    {
                        role: 'user',
                        content: userMessage,
                    },
                ],
            });

            const rewrittenQuery = result.text.trim();
            const duration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.log(`[Memory] Query rewriting completed in ${duration}s`);
            console.log(`[Memory] Original: "${userMessage.substring(0, 100)}..."`);
            console.log(`[Memory] Rewritten: "${rewrittenQuery}"`);

            return rewrittenQuery || userMessage;
        } catch (error) {
            const duration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.error(`[Memory] Query rewriting failed after ${duration}s:`, error);
            return userMessage;
        }
    }

    // Retrieve relevant memories and format them for context injection
    // Returns both the formatted context and the used memory info for tracking
    private async retrieveMemoriesForContext(
        userMessage: string,
        threadId: string,
        onProgress?: (progress: { stage: 'retrieving' | 'ready'; message: string; retrievedMemories?: Array<{ id: string; content: string }> }) => void
    ): Promise<{ context: string; usedMemories: Array<{ id: string; content: string }> }> {
        // Check if thread is in incognito mode - skip memory retrieval
        const thread = databaseService.getThreadById(threadId);
        if (thread?.isIncognito) {
            console.log(`[Memory] Skipping memory retrieval - thread ${threadId} is in incognito mode`);
            return { context: '', usedMemories: [] };
        }

        const memorySettings = this.getMemorySettings();
        if (!memorySettings.enabled || !memorySettings.autoRetrieve) {
            return { context: '', usedMemories: [] };
        }

        const embeddingProvider = this.getEmbeddingProvider();
        if (!embeddingProvider) {
            console.log('No embedding provider available for memory retrieval');
            return { context: '', usedMemories: [] };
        }

        try {
            // Broadcast retrieving stage
            onProgress?.({ stage: 'retrieving', message: 'Retrieving memories...' });

            // Optionally rewrite the query for better semantic matching
            let searchQuery = userMessage;
            if (memorySettings.queryRewriting) {
                searchQuery = await this.rewriteQueryForMemorySearch(userMessage);
            }

            const queryEmbedding = await memoryService.generateEmbedding(searchQuery, embeddingProvider);
            const relevantMemories = await memoryService.searchMemories(queryEmbedding, {
                limit: memorySettings.maxRetrievedMemories,
                threshold: memorySettings.similarityThreshold,
            });

            if (relevantMemories.length > 0) {
                console.log(`Retrieved ${relevantMemories.length} relevant memories for context`);
                const usedMemories = relevantMemories.map(m => ({ id: m.id, content: m.content }));
                // Broadcast ready stage with full memories list
                onProgress?.({ stage: 'ready', message: 'Memories retrieved', retrievedMemories: usedMemories });
                return { context: formatMemoriesForContext(relevantMemories), usedMemories };
            } else {
                // No memories found - still broadcast ready with empty array
                onProgress?.({ stage: 'ready', message: 'No memories found', retrievedMemories: [] });
            }
        } catch (error) {
            console.error('Error retrieving memories:', error);
            // On error, broadcast ready with empty array
            onProgress?.({ stage: 'ready', message: 'Memory retrieval failed', retrievedMemories: [] });
        }

        return { context: '', usedMemories: [] };
    }

    // Generate a concise title for a thread based on conversation content
    private async generateThreadTitle(threadId: string, messages: UIMessage[]): Promise<string | null> {
        const startTime = performance.now();
        try {
            // Get the tool model for title generation
            const toolModelResult = getEffectiveToolModel();
            if (!toolModelResult.model) {
                console.log('[ToolModel] No tool model available for title generation');
                return null;
            }

            const parsedToolModel = parseModelString(toolModelResult.model);
            if (!parsedToolModel) {
                console.log('[ToolModel] Invalid tool model format');
                return null;
            }
            const { providerId, modelId } = parsedToolModel;

            const provider = databaseService.getProviderById(providerId);
            if (!provider || !provider.enabled) {
                console.log('[ToolModel] Tool model provider not found or disabled');
                return null;
            }

            console.log(
                `[ToolModel] Generating title for thread ${threadId} using ${toolModelResult.model} (auto-detected: ${toolModelResult.isAutoDetected})`
            );

            // Broadcast that title generation has started
            this.broadcastThreadSync('title_generating', { id: threadId, isGeneratingTitle: true });

            // Extract conversation content for title generation
            const conversationText = messages
                .slice(0, 4) // Use first few messages for context
                .map(m => {
                    const text = this.extractTextFromUIMessage(m);
                    return `${m.role}: ${text.substring(0, 500)}`; // Limit text length
                })
                .join('\n\n');

            const aiModel = await this.getAIModel(provider, modelId);

            const result = await generateText({
                model: aiModel,
                messages: [
                    {
                        role: 'system',
                        content: `You are a helpful assistant that generates concise, descriptive titles for chat conversations.
Generate a short title (3-8 words) that captures the main topic or purpose of the conversation.
The title should be clear and informative, not generic.
Do NOT use quotes around the title.
Do NOT include any explanation, just output the title directly.`,
                    },
                    {
                        role: 'user',
                        content: `Generate a concise title for this conversation:\n\n${conversationText}`,
                    },
                ],
            });

            const title = result.text.trim().replace(/^["']|["']$/g, ''); // Remove any surrounding quotes
            const duration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.log(`[ToolModel] Title generation completed in ${duration}s`);
            console.log(`[ToolModel] Generated title: "${title}"`);

            // Update the thread with the new title
            if (title && title.length > 0 && title.length <= 100) {
                databaseService.updateThread(threadId, { title });
                // Broadcast title generation complete with the new title
                this.broadcastThreadSync('title_generated', { id: threadId, title, isGeneratingTitle: false });
                return title;
            }

            // Broadcast that title generation has finished (even if no title was generated)
            this.broadcastThreadSync('title_generating', { id: threadId, isGeneratingTitle: false });
            return null;
        } catch (error) {
            const duration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.error(`[ToolModel] Title generation failed after ${duration}s:`, error);
            // Broadcast that title generation has finished due to error
            this.broadcastThreadSync('title_generating', { id: threadId, isGeneratingTitle: false });
            return null;
        }
    }

    // Summarize conversation, store new memories, and delete memories as requested
    // Returns both created and deleted memories for tracking in message metadata
    private async summarizeAndStoreMemories(
        threadId: string,
        messages: UIMessage[],
        _model: string,
        _provider: Provider,
        assistantMessageId?: string
    ): Promise<{ created: Array<{ id: string; content: string }>; deleted: Array<{ id: string; content: string }> }> {
        const startTime = performance.now();
        const emptyResult = { created: [], deleted: [] };

        // Check if thread is in incognito mode - skip memory extraction/storage
        const thread = databaseService.getThreadById(threadId);
        if (thread?.isIncognito) {
            console.log(`[Memory] Skipping memory extraction - thread ${threadId} is in incognito mode`);
            return emptyResult;
        }

        const memorySettings = this.getMemorySettings();
        console.log(`[Memory] Settings - enabled: ${memorySettings.enabled}, autoSummarize: ${memorySettings.autoSummarize}`);
        if (!memorySettings.enabled || !memorySettings.autoSummarize) {
            console.log('[Memory] Skipping - memory feature disabled or auto-summarize off');
            return emptyResult;
        }

        // Check if memories have already been extracted for this message
        if (assistantMessageId) {
            const existingMessage = databaseService.getMessageById(assistantMessageId);
            console.log(
                `[Memory] Checking message ${assistantMessageId}, found: ${!!existingMessage}, memoryExtracted: ${existingMessage?.metadata?.memoryExtracted}`
            );
            if (existingMessage?.metadata?.memoryExtracted) {
                console.log(`[Memory] Skipping memory extraction for message ${assistantMessageId} - already extracted`);
                return emptyResult;
            }
        }

        const embeddingProvider = this.getEmbeddingProvider();
        if (!embeddingProvider) {
            console.log('[Memory] No embedding provider available for memory storage');
            return emptyResult;
        }
        console.log(`[Memory] Using embedding provider: ${embeddingProvider.type}, model: ${embeddingProvider.model}`);

        // Get the memory tool model
        const toolModelResult = getMemoryToolModel();
        if (!toolModelResult.model) {
            console.log('[ToolModel] No tool model available for memory extraction');
            return emptyResult;
        }

        const parsedToolModel = parseModelString(toolModelResult.model);
        if (!parsedToolModel) {
            console.log('[ToolModel] Invalid tool model format for memory extraction');
            return emptyResult;
        }
        const { providerId, modelId } = parsedToolModel;

        const provider = databaseService.getProviderById(providerId);
        if (!provider || !provider.enabled) {
            console.log('[ToolModel] Tool model provider not found or disabled for memory extraction');
            return emptyResult;
        }

        console.log(
            `[ToolModel] Starting memory extraction for thread ${threadId} with model: ${toolModelResult.model} (auto-detected: ${toolModelResult.isAutoDetected})`
        );

        const createdMemories: Array<{ id: string; content: string }> = [];
        const deletedMemories: Array<{ id: string; content: string }> = [];

        try {
            // Get the last few messages for summarization (user + assistant)
            const recentMessages = messages.slice(-4);
            console.log(`[Memory] Total messages: ${messages.length}, Recent messages: ${recentMessages.length}`);
            console.log(`[Memory] Message roles: ${recentMessages.map(m => m.role).join(', ')}`);
            if (recentMessages.length < 2) {
                console.log('[Memory] Skipping - not enough messages');
                return emptyResult;
            }

            const conversationText = recentMessages
                .map(m => {
                    const text = this.extractTextFromUIMessage(m);
                    return `${m.role}: ${text}`;
                })
                .join('\n\n');

            // Use tool model to extract memories
            const aiModel = await this.getAIModel(provider, modelId);

            const result = await generateText({
                model: aiModel,
                messages: [
                    { role: 'system', content: MEMORY_SUMMARIZATION_PROMPT },
                    { role: 'user', content: `Extract memories from this conversation:\n\n${conversationText}` },
                ],
            });

            const extractionDuration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.log(`[ToolModel] Memory extraction LLM call completed in ${extractionDuration}s`);

            // Parse the response
            const responseText = result.text.trim();
            console.log(`[Memory] LLM response: ${responseText}`);
            let memoryOperations: ParsedMemory[] = [];

            // Best effort JSON array parsing - supports new format with operations
            const parseMemoryResponse = (text: string): ParsedMemory[] => {
                // Extract JSON array from text (handles markdown code blocks, surrounding text, etc.)
                const arrayMatch = text.match(/\[[\s\S]*\]/);
                if (!arrayMatch) return [];

                try {
                    const parsed = bestEffortJsonParse(arrayMatch[0]);
                    if (Array.isArray(parsed)) {
                        return parsed
                            .filter(m => {
                                // Filter out NO_MEMORY entries
                                if (typeof m === 'string') return m !== 'NO_MEMORY';
                                if (typeof m === 'object' && m !== null) return m.content !== 'NO_MEMORY';
                                return false;
                            })
                            .map(m => {
                                // Handle both new format (object with operation) and legacy format (string or object without operation)
                                if (typeof m === 'string') {
                                    return { content: m, durability: 'permanent' as const, operation: 'add' as const };
                                }
                                if (typeof m === 'object' && m !== null && typeof m.content === 'string') {
                                    const operation = m.operation === 'delete' ? 'delete' : 'add';
                                    const durability: MemoryDurability = m.durability === 'temporary' ? 'temporary' : 'permanent';
                                    return { content: m.content, durability, operation } as ParsedMemory;
                                }
                                return null;
                            })
                            .filter((m): m is ParsedMemory => m !== null);
                    }
                } catch {
                    // Not valid JSON
                }
                return [];
            };

            const parsed = parseMemoryResponse(responseText);
            console.log(`[Memory] Parsed operations: ${parsed.length}, operations: ${JSON.stringify(parsed)}`);
            if (parsed.length > 0) {
                memoryOperations = parsed;
            } else if (!responseText.includes('NO_MEMORY') && !responseText.includes('[')) {
                // Fallback: use as single memory only if it doesn't look like a failed JSON array
                memoryOperations = [{ content: responseText, durability: 'permanent', operation: 'add' }];
            }
            console.log(`[Memory] Final memory operations: ${memoryOperations.length}`);

            // Process DELETE operations first using a two-stage approach:
            // 1. Vector search to get candidate memories
            // 2. LLM to determine which candidates should actually be deleted
            for (const op of memoryOperations.filter(m => m.operation === 'delete')) {
                if (op.content.trim().length === 0) continue;

                try {
                    console.log(`[Memory] Processing DELETE: "${op.content}"`);
                    // Stage 1: Vector search to get candidate memories
                    const queryEmbedding = await memoryService.generateEmbedding(op.content.trim(), embeddingProvider);
                    const candidates = await memoryService.searchMemories(queryEmbedding, {
                        limit: 10,
                        threshold: 0, // Get top candidates regardless of score
                    });

                    if (candidates.length === 0) {
                        console.log('[Memory] No candidate memories found');
                        continue;
                    }

                    console.log(`[Memory] Found ${candidates.length} candidate memories`);
                    candidates.forEach((m, i) => {
                        console.log(`[Memory]   ${i + 1}. score=${m.score.toFixed(3)}: "${m.content.substring(0, 60)}..."`);
                    });

                    // Stage 2: Use LLM to determine which memories should be deleted
                    const candidateList = candidates
                        .map((m, i) => {
                            const meta = m.metadata as MemoryMetadata;
                            const durability = meta.durability === 'temporary' ? '[temporary]' : '[permanent]';
                            return `${i + 1}. ${durability} ${m.content}`;
                        })
                        .join('\n');
                    const deleteJudgmentPrompt = `The user wants to delete memories about: "${op.content}"

Here are the candidate memories from the database:
${candidateList}

Which memories should be deleted? Respond with ONLY a JSON array of the numbers (1-indexed) of memories that should be deleted.
If none should be deleted, respond with [].
Example response: [1, 3, 5] or []

Be precise - only select memories that truly match what the user wants to delete.`;

                    const judgmentResult = await generateText({
                        model: aiModel,
                        messages: [{ role: 'user', content: deleteJudgmentPrompt }],
                    });

                    console.log(`[Memory] LLM judgment response: ${judgmentResult.text}`);

                    // Parse the LLM response to get indices
                    const indexMatch = judgmentResult.text.match(/\[[\d,\s]*\]/);
                    if (!indexMatch) {
                        console.log('[Memory] Could not parse LLM judgment response');
                        continue;
                    }

                    let indicesToDelete: number[] = [];
                    try {
                        indicesToDelete = JSON.parse(indexMatch[0]);
                    } catch {
                        console.log('[Memory] Failed to parse indices from LLM response');
                        continue;
                    }

                    console.log(`[Memory] LLM selected indices to delete: ${indicesToDelete.join(', ')}`);

                    // Delete the selected memories
                    for (const idx of indicesToDelete) {
                        const candidate = candidates[idx - 1]; // Convert to 0-indexed
                        if (!candidate) continue;

                        const success = memoryService.deleteMemory(candidate.id);
                        if (success) {
                            deletedMemories.push({ id: candidate.id, content: candidate.content });
                            console.log(`[Memory] Deleted memory: "${candidate.content.substring(0, 50)}..."`);
                        }
                    }
                } catch (error) {
                    console.error('[Memory] Error processing delete operation:', error);
                }
            }

            // Process ADD operations with LLM-based deduplication
            for (const op of memoryOperations.filter(m => m.operation === 'add')) {
                if (op.content.trim().length === 0) continue;

                try {
                    console.log(`[Memory] Processing ADD: "${op.content.substring(0, 50)}..."`);
                    const embedding = await memoryService.generateEmbedding(op.content.trim(), embeddingProvider);

                    // Stage 1: Vector search to find potentially similar memories
                    const candidates = await memoryService.searchMemories(embedding, {
                        limit: 5,
                        threshold: 0.3, // Lower threshold to catch potential duplicates
                    });

                    let isDuplicate = false;

                    if (candidates.length > 0) {
                        console.log(`[Memory] Found ${candidates.length} similar memories for deduplication check`);
                        candidates.forEach((m, i) => {
                            console.log(`[Memory]   ${i + 1}. score=${m.score.toFixed(3)}: "${m.content.substring(0, 60)}..."`);
                        });

                        // Stage 2: Use LLM to determine if the new memory is a duplicate
                        const candidateList = candidates
                            .map((m, i) => {
                                const meta = m.metadata as MemoryMetadata;
                                const durability = meta.durability === 'temporary' ? '[temporary]' : '[permanent]';
                                return `${i + 1}. ${durability} ${m.content}`;
                            })
                            .join('\n');

                        const dedupPrompt = `New memory to add: "${op.content}"

Existing memories in the database:
${candidateList}

Is the new memory essentially a duplicate of any existing memory? Consider it a duplicate if:
- It contains the same core information (even if worded differently)
- It would be redundant to store both

Respond with ONLY a JSON object:
- If duplicate: {"isDuplicate": true, "reason": "brief explanation", "duplicateOf": <number>}
- If not duplicate: {"isDuplicate": false}

Be strict - only mark as duplicate if the information is truly redundant.`;

                        console.log(
                            `[ToolModel] Starting deduplication check with model: ${toolModelResult.model} (auto-detected: ${toolModelResult.isAutoDetected})`
                        );
                        const dedupResult = await generateText({
                            model: aiModel,
                            messages: [{ role: 'user', content: dedupPrompt }],
                        });

                        console.log(`[Memory] Dedup LLM response: ${dedupResult.text}`);

                        // Parse the LLM response
                        const jsonMatch = dedupResult.text.match(/\{[\s\S]*\}/);
                        if (jsonMatch) {
                            try {
                                const result = JSON.parse(jsonMatch[0]);
                                isDuplicate = result.isDuplicate === true;
                                if (isDuplicate) {
                                    console.log(`[Memory] Skipping duplicate - ${result.reason || 'duplicate of #' + result.duplicateOf}`);
                                }
                            } catch {
                                console.log('[Memory] Failed to parse dedup response, proceeding with add');
                            }
                        }
                    }

                    if (isDuplicate) {
                        continue;
                    }

                    const memory = await memoryService.addMemory(op.content.trim(), embedding, {
                        threadId,
                        messageId: assistantMessageId,
                        metadata: {
                            source: 'auto',
                            tags: ['conversation-summary'],
                            durability: op.durability,
                        },
                    });
                    createdMemories.push({ id: memory.id, content: memory.content });
                    const durabilityLabel = op.durability === 'temporary' ? '[temporary]' : '[permanent]';
                    console.log(`[Memory] Stored new memory ${durabilityLabel}: ${op.content.substring(0, 50)}...`);
                } catch (error) {
                    console.error('[Memory] Error storing memory:', error);
                }
            }

            // Cleanup outdated temporary memories based on conversation context
            await this.cleanupTemporaryMemories(conversationText, aiModel, embeddingProvider, deletedMemories);
        } catch (error) {
            console.error('[Memory] Error summarizing and storing memories:', error);
        }

        const totalDuration = ((performance.now() - startTime) / 1000).toFixed(2);
        console.log(`[ToolModel] Memory extraction completed in ${totalDuration}s - created: ${createdMemories.length}, deleted: ${deletedMemories.length}`);
        return { created: createdMemories, deleted: deletedMemories };
    }

    // Cleanup outdated temporary memories based on conversation context
    private async cleanupTemporaryMemories(
        conversationText: string,
        aiModel: LanguageModel,
        embeddingProvider: EmbeddingProvider,
        deletedMemories: Array<{ id: string; content: string }>
    ): Promise<void> {
        try {
            // Generate embedding for the conversation to find related temporary memories
            const conversationEmbedding = await memoryService.generateEmbedding(conversationText, embeddingProvider);

            // Search for memories related to the current conversation
            const relatedMemories = await memoryService.searchMemories(conversationEmbedding, {
                limit: 20,
                threshold: 0.3, // Lower threshold to catch potentially related memories
            });

            // Filter to only temporary memories
            const relatedTemporaryMemories = relatedMemories.filter(m => {
                const meta = m.metadata as MemoryMetadata;
                return meta.durability === 'temporary';
            });

            if (relatedTemporaryMemories.length === 0) {
                console.log('[Memory] No related temporary memories to cleanup');
                return;
            }

            console.log(`[Memory] Found ${relatedTemporaryMemories.length} related temporary memories for cleanup check`);

            // Format temporary memories for LLM analysis (include id for deletion)
            const formatToLocalTime = (isoString: string): string => {
                const d = new Date(isoString);
                const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                const time = d.toLocaleTimeString();
                return `${date} ${time}`;
            };

            const memoryList = relatedTemporaryMemories
                .map(m => `- id: "${m.id}", created: "${formatToLocalTime(m.createdAt)}", content: "${m.content}"`)
                .join('\n');

            const now = new Date();
            const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
            const currentTime = now.toLocaleTimeString();
            const cleanupPrompt = `Current date and time: ${currentDate} ${currentTime}

Current conversation context:
${conversationText}

Temporary memories related to this conversation:
${memoryList}`;

            console.log('[Memory] Requesting LLM to analyze temporary memories for cleanup');
            const result = await generateText({
                model: aiModel,
                messages: [
                    { role: 'system', content: TEMPORARY_MEMORY_CLEANUP_PROMPT },
                    { role: 'user', content: cleanupPrompt },
                ],
            });

            console.log(`[Memory] Cleanup LLM response: ${result.text}`);

            // Parse the response - expecting a JSON array of memory IDs
            const arrayMatch = result.text.match(/\[[\s\S]*?\]/);
            if (!arrayMatch) {
                console.log('[Memory] No valid array in cleanup response, skipping cleanup');
                return;
            }

            try {
                const idsToDelete = JSON.parse(arrayMatch[0]) as string[];
                if (!Array.isArray(idsToDelete) || idsToDelete.length === 0) {
                    console.log('[Memory] No temporary memories to delete');
                    return;
                }

                console.log(`[Memory] LLM selected IDs to delete: ${idsToDelete.join(', ')}`);

                // Delete the selected temporary memories
                for (const id of idsToDelete) {
                    const memory = relatedTemporaryMemories.find(m => m.id === id);
                    if (!memory) {
                        console.log(`[Memory] Memory ID ${id} not found in candidates, skipping`);
                        continue;
                    }

                    const success = memoryService.deleteMemory(id);
                    if (success) {
                        deletedMemories.push({ id: memory.id, content: memory.content });
                        console.log(`[Memory] Deleted outdated temporary memory: "${memory.content.substring(0, 50)}..."`);
                    }
                }
            } catch (parseError) {
                console.error('[Memory] Failed to parse cleanup response:', parseError);
            }
        } catch (error) {
            console.error('[Memory] Error during temporary memory cleanup:', error);
        }
    }

    // WebSocket-based chat generation
    // Two modes:
    // 1. Send new message: pass userMessage, save it to DB, then generate response
    // 2. Retry mode: pass null userMessage with retryOfMessageId, read from DB directly
    async generateChatResponse(
        threadId: string,
        model: string,
        userMessage: { role: UIMessage['role']; parts: UIMessage['parts'] } | null,
        opts?: {
            retryOfMessageId?: string | null;
            replaceMessageId?: string | null;
            toolKeys?: string[];
            reasoningEffort?: 'off' | 'low' | 'medium' | 'high';
            enabledMCPServerIds?: string[];
            sourceClient?: WebSocket;
        }
    ) {
        console.log('=== GENERATE CHAT RESPONSE DEBUG ===');
        console.log('Thread ID:', threadId);
        console.log('Model:', model);
        console.log('Mode:', userMessage ? 'new message' : 'retry');
        if (userMessage) {
            console.log('User message role:', userMessage.role);
            console.log('User message parts count:', userMessage.parts?.length);
        }

        // Step 1: If new message mode, save the user message to the database
        if (userMessage) {
            const uiMessage: UIMessage = {
                id: `user-${Date.now()}`,
                role: userMessage.role,
                parts: userMessage.parts,
            };

            let userInsertOptions: { parentId?: string | null; slotId?: string | null; depth?: number | null; appendToActivePath?: boolean } = {
                appendToActivePath: true,
            };

            if (opts?.replaceMessageId) {
                const target = databaseService.getMessageById(opts.replaceMessageId);
                if (!target) {
                    throw new Error('Target message for replace not found');
                }
                databaseService.beginReplaceAtSlot(threadId, opts.replaceMessageId);
                this.broadcastThreadSync('thread_updated', databaseService.getThreadById(threadId));
                userInsertOptions = {
                    parentId: target.parentId ?? null,
                    slotId: target.slotId ?? target.id,
                    depth: typeof target.depth === 'number' ? target.depth : null,
                    appendToActivePath: true,
                };
            } else {
                const threadForPath = databaseService.getThreadById(threadId);
                const meta = (threadForPath?.metadata || {}) as Record<string, unknown>;
                const activePath: string[] = Array.isArray(meta.activePath) ? (meta.activePath as string[]) : [];
                userInsertOptions = {
                    parentId: activePath.length > 0 ? activePath[activePath.length - 1] : null,
                    slotId: null,
                    depth: activePath.length,
                    appendToActivePath: true,
                };
            }

            const [savedUserMessage] = databaseService.addMessage(threadId, uiMessage, userInsertOptions);
            this.broadcastThreadSync('message_added', this.enrichMessageForBroadcast(savedUserMessage));

            // Auto title generation when first user message is added
            if (userMessage.role === 'user' && !opts?.replaceMessageId) {
                const threadForTitle = databaseService.getThreadById(threadId);
                if (threadForTitle && threadForTitle.title === 'New Chat') {
                    const allMessages = databaseService.getMessagesByThreadId(threadId);
                    const userMessages = allMessages.filter(m => m.message.role === 'user');
                    if (userMessages.length === 1) {
                        this.generateThreadTitle(threadId, [uiMessage]).catch(err => {
                            console.error('Background title generation failed:', err);
                        });
                    }
                }
            }
        }

        // Step 2: Read messages from database for generation
        // Use getThreadWithMessages to get only messages in the active path (handles branching correctly)
        const threadWithMessages = databaseService.getThreadWithMessages(threadId);
        let dbMessages = threadWithMessages?.messages ?? [];
        if (opts?.retryOfMessageId) {
            // Find the index of the message being retried and include only messages before it
            const retryIndex = dbMessages.findIndex(m => m.id === opts.retryOfMessageId);
            if (retryIndex > 0) {
                dbMessages = dbMessages.slice(0, retryIndex);
            }
        }
        const messages: UIMessage[] = dbMessages.map(m => m.message);
        console.log('Messages count from DB:', messages.length);

        const abortController = new AbortController();
        this.activeGenerations.set(threadId, abortController);

        // Capture the original error from onError callback since readUIMessageStream
        // may throw a simplified error that loses important details like responseBody
        let capturedStreamError: unknown = null;

        // Get the thread's workspace for tool execution context
        const thread = databaseService.getThreadById(threadId);
        let workspacePath: string | null = null;

        // If artifacts mode is enabled, use the artifact workspace
        if (thread?.enableArtifacts && thread?.artifactWorkspaceId) {
            const artifactWorkspace = databaseService.getWorkspaceById(thread.artifactWorkspaceId);
            workspacePath = artifactWorkspace?.path || null;
            console.log(`[Workspace] Using artifact workspace for thread ${threadId}: ${workspacePath}`);
        } else if (thread?.workspaceId) {
            const workspace = databaseService.getWorkspaceById(thread.workspaceId);
            workspacePath = workspace?.path || null;
        }

        // If thread has no workspace and this appears to be the first user message, create a temporary workspace
        if (!workspacePath) {
            const existingMessages = databaseService.getMessagesByThreadId(threadId);
            // Only create temp workspace if there's at most 1 message (the user message just added)
            if (existingMessages.length <= 1) {
                const tempWorkspace = databaseService.createTemporaryWorkspace();
                databaseService.updateThread(threadId, { workspaceId: tempWorkspace.id });
                workspacePath = tempWorkspace.path;
                // Broadcast workspace update to clients
                this.broadcastThreadSync('thread_workspace_set', {
                    id: threadId,
                    workspaceId: tempWorkspace.id,
                    workspacePath: tempWorkspace.path,
                });
                console.log(`[Workspace] Created temporary workspace for thread ${threadId}: ${workspacePath}`);
            }
        }

        // Execute the generation within the workspace context
        const executeGeneration = async () => {
            try {
                // Parse model string to get provider ID and model name (needed before conversion for normalization)
                const parsedModel = parseModelString(model);
                if (!parsedModel) {
                    throw new Error('Invalid model format. Expected format: providerId:modelName');
                }
                const { providerId, modelId } = parsedModel;

                // Load provider configuration
                const provider = databaseService.getProviderById(providerId);
                if (!provider || !provider.enabled) {
                    throw new Error('Provider not found or disabled');
                }

                // Verify the model is enabled for this provider
                const enabledModel = provider.models.find(m => m.id === modelId);
                if (!enabledModel) {
                    throw new Error('Model not found or not enabled for this provider');
                }

                // === AUTO TOOL SELECTION: If auto mode, analyze the message to select tools ===
                // Skip auto tool selection for ACP providers - they manage their own tools via MCP
                let effectiveToolKeys: string[] = opts?.toolKeys ?? [];
                if (provider.type !== 'acp' && opts?.toolKeys && opts.toolKeys.length === 1 && opts.toolKeys[0] === AUTO_TOOL_SELECTION) {
                    // Get user message text for analysis
                    const lastUserMessageIndex = [...messages].reverse().findIndex(m => m.role === 'user');
                    const lastUserMessage = lastUserMessageIndex >= 0 ? messages[messages.length - 1 - lastUserMessageIndex] : undefined;
                    const userText = lastUserMessage ? this.extractTextFromUIMessage(lastUserMessage) : '';

                    if (userText.trim()) {
                        // Build context from up to 2 messages before the current user message (1 assistant + 1 user)
                        const contextMessages: ContextMessage[] = [];
                        const currentUserIndex = messages.length - 1 - lastUserMessageIndex;
                        if (currentUserIndex >= 2) {
                            // Get the previous assistant message and user message
                            for (let i = currentUserIndex - 2; i < currentUserIndex; i++) {
                                const msg = messages[i];
                                if (msg.role === 'user' || msg.role === 'assistant') {
                                    const text = this.extractTextFromUIMessage(msg);
                                    if (text.trim()) {
                                        contextMessages.push({ role: msg.role, text: text.substring(0, 500) });
                                    }
                                }
                            }
                        }

                        // Get MCP tools from enabled servers for auto-selection
                        const enabledMCPServerIds = opts?.enabledMCPServerIds || [];
                        const enabledServerIdSet = new Set(enabledMCPServerIds);
                        // Also create a DNS-format set for matching tool IDs
                        const enabledServerIdDnsSet = new Set(enabledMCPServerIds.map(toDnsFormat));
                        const allMcpTools = mcpClientManager.getAllTools();
                        const mcpToolsForAnalysis = allMcpTools
                            .filter(t => enabledServerIdSet.has(t.serverName))
                            .map(t => ({
                                id: `${toDnsFormat(t.serverName)}__${t.tool.name}`,
                                name: t.tool.name,
                                description: t.tool.description || t.tool.name,
                                serverName: t.serverName,
                            }));

                        console.log('[AutoToolSelection] Enabled MCP servers:', enabledMCPServerIds);
                        console.log(
                            '[AutoToolSelection] MCP tools for analysis:',
                            mcpToolsForAnalysis.map(t => t.id)
                        );

                        try {
                            const analysisResult = await analyzeToolsForMessage(
                                userText,
                                (progress: ToolAnalysisProgress) => {
                                    // Broadcast progress to clients
                                    this.broadcastThreadSync('tool_analysis_progress', {
                                        threadId,
                                        stage: progress.stage,
                                        message: progress.message,
                                        selectedTools: progress.selectedTools,
                                    });
                                },
                                contextMessages.length > 0 ? contextMessages : undefined,
                                mcpToolsForAnalysis
                            );

                            // Merge with previously accumulated tools from this thread's messages
                            const accumulatedBuiltInTools = new Set<AnalyzableToolKey>(analysisResult.tools);
                            const accumulatedMcpTools = new Set<string>();

                            // Collect server names from current analysis - when any MCP tool is selected,
                            // we'll include ALL tools from that server
                            const selectedMcpServerNames = new Set(analysisResult.mcpTools.map(toolId => toolId.split('__')[0]));

                            const threadMessages = databaseService.getMessagesByThreadId(threadId);
                            for (const msg of threadMessages) {
                                const metadata = msg.metadata as { autoSelectedTools?: string[] } | undefined;
                                if (metadata?.autoSelectedTools) {
                                    for (const tool of metadata.autoSelectedTools) {
                                        if (ALL_ANALYZABLE_TOOL_KEYS.includes(tool as AnalyzableToolKey)) {
                                            accumulatedBuiltInTools.add(tool as AnalyzableToolKey);
                                        } else if (tool.includes('__')) {
                                            // MCP tool format: dnsServerName__toolName
                                            const dnsServerName = tool.split('__')[0];
                                            if (enabledServerIdDnsSet.has(dnsServerName)) {
                                                // Add server to selected servers so all its tools get included
                                                selectedMcpServerNames.add(dnsServerName);
                                            }
                                        }
                                    }
                                }
                            }

                            // Expand accumulated MCP tools to include all tools from selected servers
                            for (const mcpTool of mcpToolsForAnalysis) {
                                if (selectedMcpServerNames.has(toDnsFormat(mcpTool.serverName))) {
                                    accumulatedMcpTools.add(mcpTool.id);
                                }
                            }

                            // Combine built-in and MCP tools
                            effectiveToolKeys = [...Array.from(accumulatedBuiltInTools), ...Array.from(accumulatedMcpTools)];
                            console.log('Auto tool selection result:', analysisResult);
                            console.log('Accumulated tools for thread:', effectiveToolKeys);
                        } catch (error) {
                            console.error('Auto tool selection failed, using no tools:', error);
                            effectiveToolKeys = [];
                        }
                    } else {
                        effectiveToolKeys = [];
                    }
                }

                // Skip tool injection for ACP providers - they manage their own tools via MCP
                const threadForArtifactTools = databaseService.getThreadById(threadId);
                if (provider.type !== 'acp') {
                    // Auto-inject artifact tools when artifact mode is enabled
                    if (threadForArtifactTools?.enableArtifacts) {
                        const artifactTools = ['Write', 'Edit', 'Read', 'Glob', 'Bash', 'Recall', 'WebSearch', 'WebFetch'];
                        for (const tool of artifactTools) {
                            if (!effectiveToolKeys.includes(tool)) {
                                effectiveToolKeys.push(tool);
                            }
                        }
                        console.log('Injected artifact tools:', artifactTools);
                        console.log('Effective tool keys after artifact injection:', effectiveToolKeys);
                    }

                    // Auto-inject ALL built-in tools when skills are selected for the thread
                    if (threadForArtifactTools?.skillIds && threadForArtifactTools.skillIds.length > 0) {
                        for (const tool of Object.keys(builtInTools)) {
                            if (!effectiveToolKeys.includes(tool)) {
                                effectiveToolKeys.push(tool);
                            }
                        }
                        console.log('[Skills] Auto-injected all built-in tools because thread has skills selected');
                    }
                }

                // For ACP providers, use provider.tools (provider-defined tools)
                // For other providers, resolve tools from effectiveToolKeys
                let selectedTools: Record<string, any> | undefined;
                if (provider.type === 'acp') {
                    // Get ACP provider's tools from session
                    const acpSession = acpSessionManager.getSession(threadId, provider.id);
                    selectedTools = acpSession?.provider.tools;
                } else {
                    selectedTools = this.resolveToolSelection(effectiveToolKeys, threadId);
                }

                // === MEMORY RETRIEVAL: Before generation, retrieve relevant memories ===
                const lastUserMessage = [...messages].reverse().find(m => m.role === 'user');
                let memoryContext = '';
                let usedMemories: Array<{ id: string; content: string }> = [];
                if (lastUserMessage) {
                    const userText = this.extractTextFromUIMessage(lastUserMessage);
                    if (userText.trim()) {
                        const memoryResult = await this.retrieveMemoriesForContext(userText, threadId, progress => {
                            // Broadcast memory retrieval progress to clients
                            this.broadcastThreadSync('memory_retrieval_progress', {
                                threadId,
                                stage: progress.stage,
                                message: progress.message,
                                retrievedMemories: progress.retrievedMemories,
                            });
                        });
                        memoryContext = memoryResult.context;
                        usedMemories = memoryResult.usedMemories;
                    }
                }

                // Build Alma identity system prompt
                const now = new Date();
                // Use local timezone date instead of UTC
                const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; // YYYY-MM-DD format in local timezone
                // Get UTC offset in format like "UTC+8" or "UTC-5"
                const timezoneOffset = -now.getTimezoneOffset();
                const offsetHours = Math.floor(Math.abs(timezoneOffset) / 60);
                const offsetMinutes = Math.abs(timezoneOffset) % 60;
                const offsetSign = timezoneOffset >= 0 ? '+' : '-';
                const userTimezone =
                    offsetMinutes === 0 ? `UTC${offsetSign}${offsetHours}` : `UTC${offsetSign}${offsetHours}:${String(offsetMinutes).padStart(2, '0')}`;
                const platform = process.platform;
                const platformInfo =
                    platform === 'darwin'
                        ? `macOS (you can use osascript via Bash to interact with system features like Calendar, Reminders, Mail, Notifications, and other apps).

IMPORTANT for AppleScript date handling: When setting dates in AppleScript (for Reminders, Calendar, etc.), use the current date as a base and modify it. Do NOT use string date parsing like 'date "2025-12-09 16:00:00"' as it's unreliable. Instead use:
  set targetDate to current date
  set year of targetDate to 2025
  set month of targetDate to 12
  set day of targetDate to 9
  set hours of targetDate to 16
  set minutes of targetDate to 0
  set seconds of targetDate to 0`
                        : platform === 'win32'
                          ? 'Windows'
                          : 'Linux';
                const workspaceInfo = workspacePath
                    ? `\n\nWORKING DIRECTORY - Your current working directory is: ${workspacePath}. All file operations and shell commands will be executed relative to this directory.`
                    : '';
                const almaSystemPrompt = `You are Alma, a powerful AI assistant with memory capabilities and emotional system, developed by yetone.

IMPORTANT - Today's date is ${currentDate} (user's timezone: ${userTimezone}). This is the current date and you must use it accurately when answering time-sensitive questions. Do not confuse or misremember this date.

SYSTEM INFO - You are running on ${platformInfo}.${workspaceInfo}`;

                // Build combined system prompt with memory context
                let systemPrompt = almaSystemPrompt;
                if (memoryContext) {
                    systemPrompt = `${almaSystemPrompt}\n\n${memoryContext}`;
                    console.log('Injected memory context into system prompt');
                }

                // Add Recall tool guidance if available
                if (selectedTools && 'Recall' in selectedTools) {
                    const recallGuidance = `
MEMORY RETRIEVAL - You have access to a persistent memory system containing valuable context from past interactions, including user preferences, prior decisions, project details, and historical conversations. When the information provided in the current conversation is insufficient to fully address the user's request, proactively use the Recall tool to search your memory for relevant context. Do not ask the user for information that may already exist in memory—retrieve it yourself first.`;
                    systemPrompt = `${systemPrompt}\n${recallGuidance}`;
                }

                // Add Artifacts mode guidance if enabled (reuse threadForArtifactTools from earlier)
                if (threadForArtifactTools?.enableArtifacts) {
                    // Include workspace path info in the prompt
                    const artifactWorkspaceInfo = workspacePath
                        ? `\n\n**Workspace Path:** \`${workspacePath}\`\n(Use relative paths like \`index.html\`, \`src/App.jsx\` when using Write/Edit tools)`
                        : '';
                    systemPrompt = `${systemPrompt}\n\n${ARTIFACTS_SYSTEM_PROMPT}${artifactWorkspaceInfo}`;
                    console.log('Injected artifacts mode guidance into system prompt');
                }

                // Add Skills context if any skills are enabled for this thread
                const threadSkillIds = threadForArtifactTools?.skillIds;
                if (threadSkillIds && threadSkillIds.length > 0) {
                    const skillsContext = skillsManager.buildSkillsContext(threadSkillIds);
                    if (skillsContext) {
                        systemPrompt = `${systemPrompt}\n\n<available_skills>\n${skillsContext}\n</available_skills>`;
                        const skillNames = threadSkillIds.map(id => skillsManager.getEnabledSkills().find(s => s.id === id)?.name).filter(Boolean);
                        console.log(`[Skills] ✨ Injected ${skillNames.length} skill(s): ${skillNames.join(', ')}`);
                    }
                }

                // Keep messages as-is (no longer injecting system messages into the array)
                const messagesWithMemory = messages;
                console.log('System prompt:', systemPrompt);

                // Normalize tool part states then convert messages to ensure image support
                const normalizedMessages = normalizeMessagesForConversion(messagesWithMemory);
                let modelMessages = convertToModelMessages(normalizedMessages, selectedTools ? { tools: selectedTools } : undefined);
                modelMessages = await this.processFilePartsToText(modelMessages);
                console.log('Model messages after conversion:', modelMessages.length, 'messages');

                // Set thread as generating and update the model
                databaseService.updateThread(threadId, { isGenerating: true, model });
                this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: true, model });

                // Compute insertion options for the assistant message (parent/slot/depth)
                let insertOptions: { parentId?: string | null; slotId?: string | null; depth?: number | null; appendToActivePath?: boolean } = {
                    appendToActivePath: true,
                };
                if (opts?.retryOfMessageId) {
                    const target = databaseService.getMessageById(opts.retryOfMessageId);
                    if (!target) throw new Error('Target message for retry not found');
                    databaseService.beginReplaceAtSlot(threadId, target.id);
                    // Note: We don't broadcast thread_updated here because:
                    // 1. The activePath has been truncated, but the new message will be added shortly
                    // 2. Broadcasting now would cause the frontend to refetch with truncated activePath,
                    //    making all messages after the retry target disappear temporarily
                    // 3. The message_added event will trigger a proper refetch with the new message included
                    insertOptions = {
                        parentId: target.parentId ?? null,
                        slotId: target.slotId ?? target.id,
                        depth: typeof target.depth === 'number' ? target.depth : null,
                        appendToActivePath: true,
                    };
                } else {
                    const thread = databaseService.getThreadById(threadId);
                    const meta = (thread?.metadata || {}) as any;
                    const activePath: string[] = Array.isArray(meta.activePath) ? meta.activePath : [];
                    insertOptions = {
                        parentId: activePath.length > 0 ? activePath[activePath.length - 1] : null,
                        slotId: null,
                        depth: activePath.length,
                        appendToActivePath: true,
                    };
                }

                const messageHasRenderableText = (uiMessage: UIMessage): boolean => {
                    if (!Array.isArray(uiMessage.parts)) {
                        return false;
                    }
                    return uiMessage.parts.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0);
                };

                // Determine if model supports image output for responseModalities
                const modelSupportsImageOutput = await supportsImageOutput(modelId, provider.type);
                // Determine if model supports reasoning/thinking
                const modelSupportsReasoning = await supportsReasoning(modelId, provider.type);

                // Determine effective reasoning effort based on model capability and user preference
                const effectiveReasoningEffort = modelSupportsReasoning ? (opts?.reasoningEffort ?? 'medium') : 'off';
                const reasoningEnabled = effectiveReasoningEffort !== 'off';

                // Map reasoning effort to thinking budget
                const getThinkingBudget = (effort: string): number => {
                    switch (effort) {
                        case 'low':
                            return 4096;
                        case 'medium':
                            return 16384;
                        case 'high':
                            return 32768;
                        default:
                            return 0;
                    }
                };

                // Build provider options based on provider type
                const providerOptions: Record<string, any> = {};

                // Google provider options
                if (provider.type === 'google') {
                    const googleOptions: Record<string, any> = {};
                    if (modelSupportsImageOutput) {
                        googleOptions.responseModalities = ['TEXT', 'IMAGE'];
                        googleOptions.imageConfig = {
                            imageSize: '4K',
                        };
                    }
                    if (modelSupportsReasoning && reasoningEnabled) {
                        googleOptions.thinkingConfig = {
                            thinkingBudget: getThinkingBudget(effectiveReasoningEffort),
                            includeThoughts: true,
                        };
                    }
                    if (Object.keys(googleOptions).length > 0) {
                        providerOptions.google = googleOptions;
                    }
                }

                // Anthropic provider options (extended thinking)
                if (provider.type === 'anthropic' && modelSupportsReasoning && reasoningEnabled) {
                    providerOptions.anthropic = {
                        thinking: {
                            type: 'enabled',
                            budgetTokens: getThinkingBudget(effectiveReasoningEffort),
                        },
                    };
                }

                // OpenRouter provider options (reasoning)
                if (provider.type === 'openrouter' && modelSupportsReasoning) {
                    if (reasoningEnabled) {
                        providerOptions.openrouter = {
                            reasoning: {
                                max_tokens: getThinkingBudget(effectiveReasoningEffort),
                            },
                        };
                    } else {
                        // Explicitly disable reasoning when turned off
                        providerOptions.openrouter = {
                            reasoning: {
                                exclude: true,
                            },
                        };
                    }
                }

                // Merge user-configured providerOptions from model settings
                // User options override auto-generated options (deep merge)
                if (enabledModel.providerOptions && Object.keys(enabledModel.providerOptions).length > 0) {
                    for (const [key, value] of Object.entries(enabledModel.providerOptions)) {
                        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                            // Deep merge for nested objects
                            providerOptions[key] = {
                                ...(providerOptions[key] || {}),
                                ...value,
                            };
                        } else {
                            providerOptions[key] = value;
                        }
                    }
                    console.log(`[ProviderOptions] Merged user-configured options for model ${modelId}:`, enabledModel.providerOptions);
                }

                // Get AI model instance
                // Disable parallel tool calls for OpenRouter + reasoning + tools to avoid
                // "thinking blocks cannot be modified" error. When thinking is enabled,
                // Anthropic requires thinking blocks to remain unchanged in follow-up requests,
                // but the AI SDK's agentic loop modifies them when handling parallel tool results.
                const disableParallelToolCalls = provider.type === 'openrouter' && reasoningEnabled && selectedTools && Object.keys(selectedTools).length > 0;
                const hasTools = !!selectedTools && Object.keys(selectedTools).length > 0;
                const aiModel = await this.getAIModel(provider, modelId, {
                    parallelToolCalls: disableParallelToolCalls ? false : undefined,
                    withTools: hasTools,
                    // ACP-specific options
                    threadId,
                    workspacePath: workspacePath || undefined,
                });

                // Stream the response with abort controller
                const generationRequestedAt = performance.now();

                // For ACP providers, disable AI SDK's agentic loop (maxSteps: 1)
                // ACP agents handle tool calls internally, so AI SDK should not auto-continue
                const isAcpProvider = provider.type === 'acp';

                const result = streamText({
                    model: aiModel,
                    system: systemPrompt,
                    messages: modelMessages,
                    abortSignal: abortController.signal,
                    tools: selectedTools,
                    // ACP: maxSteps=1 to disable auto-continue (ACP handles tools internally)
                    // Others: use stepCountIs to limit autonomous tool steps
                    ...(isAcpProvider ? { maxSteps: 1 } : { stopWhen: stepCountIs(MAX_AUTONOMOUS_TOOL_STEPS) }),
                    // Add provider-specific options if any
                    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
                    // Capture the original error which contains detailed info like responseBody
                    onError: ({ error }) => {
                        capturedStreamError = error;
                    },
                });

                const toolTimingTracker: ToolCallTimingTracker = {
                    startTimes: new Map(),
                    startTimestamps: new Map(),
                    durations: new Map(),
                };
                const uiMessageId = databaseService.generateId();
                const messageStorageId = `${threadId}--${uiMessageId}`;

                // Set the permission manager context so tools can access threadId and messageId
                toolPermissionManager.setContext({
                    threadId,
                    messageId: messageStorageId,
                });
                let prevIsReasoning = false;
                let firstTokenTimestamp: number | null = null;
                let lastStreamTimestamp: number | null = null;

                // Cache active path to avoid repeated database queries during streaming
                // Refresh periodically to detect version switches
                let cachedActivePath: string[] = [];
                let lastActivePathRefresh = 0;
                const ACTIVE_PATH_REFRESH_INTERVAL = 500; // Refresh every 500ms

                const refreshActivePath = () => {
                    const now = Date.now();
                    if (now - lastActivePathRefresh > ACTIVE_PATH_REFRESH_INTERVAL) {
                        const thread = databaseService.getThreadById(threadId);
                        cachedActivePath = (thread?.metadata as any)?.activePath || [];
                        lastActivePathRefresh = now;
                    }
                    return cachedActivePath;
                };

                // Use custom stream processor for ACP providers to fix text/tool ordering issue
                // The AI SDK's readUIMessageStream merges all text into one part, ignoring tool boundaries
                const messageStream = isAcpProvider
                    ? processACPFullStream(result.fullStream, {
                          onError: streamError => {
                              console.error('ACP stream error:', streamError);
                              if (!capturedStreamError) {
                                  capturedStreamError = streamError;
                              }
                          },
                      })
                    : readUIMessageStream({
                          stream: result.toUIMessageStream(),
                          terminateOnError: true,
                          onError: streamError => {
                              console.error('UI message stream error:', streamError);
                              if (!capturedStreamError) {
                                  capturedStreamError = streamError;
                              }
                          },
                      });

                for await (const uiMessage of messageStream) {
                    // Check if generation was aborted
                    if (abortController.signal.aborted) {
                        console.log(`Generation aborted for thread: ${threadId}, breaking out of stream loop`);
                        break;
                    }

                    // Extract memories from Recall tool results and add to usedMemories
                    if (uiMessage.parts) {
                        for (const part of uiMessage.parts) {
                            if (
                                part.type === 'tool-Recall' &&
                                (part as { state?: string }).state === 'output-available' &&
                                (part as { output?: { memories?: Array<{ id: string; content: string }> } }).output?.memories
                            ) {
                                const recallOutput = (part as { output: { memories: Array<{ id: string; content: string }> } }).output;
                                for (const memory of recallOutput.memories) {
                                    // Avoid duplicates
                                    if (!usedMemories.some(m => m.id === memory.id)) {
                                        usedMemories.push({ id: memory.id, content: memory.content });
                                    }
                                }
                            }
                        }
                    }

                    this.annotateToolCallDurations(uiMessage, toolTimingTracker);
                    if (!uiMessage.id) {
                        uiMessage.id = uiMessageId;
                    }

                    const nowTimestamp = performance.now();
                    if (uiMessage.role === 'assistant') {
                        if (firstTokenTimestamp === null && messageHasRenderableText(uiMessage)) {
                            firstTokenTimestamp = nowTimestamp;
                        }
                    }
                    lastStreamTimestamp = nowTimestamp;

                    // Check if delta tracker already has this message (indicates it's an update, not first message)
                    const isStreamingUpdate = streamingDeltaTracker.hasMessage(uiMessageId);

                    if (isStreamingUpdate) {
                        // STREAMING UPDATE: Write to DB first, then send delta
                        databaseService.addMessage(threadId, uiMessage, insertOptions);

                        // Update reasoning duration if needed
                        const isReasoning = uiMessage.parts?.some(part => part.type === 'reasoning' && part.state === 'streaming');
                        if (!isReasoning && prevIsReasoning) {
                            const dbMsgId = `${threadId}--${uiMessageId}`;
                            const msg = databaseService.getMessageById(dbMsgId);
                            if (msg) {
                                const createdAt = new Date(msg.timestamp);
                                databaseService.updateMessageMetadata(msg.id, { reasoningDuration: (Date.now() - createdAt.getTime()) / 1000 });
                            }
                        }
                        prevIsReasoning = isReasoning;

                        // Check if message is still in active path (user may have switched versions)
                        // Use cached activePath with 500ms refresh to reduce DB queries
                        const currentActivePath = refreshActivePath();
                        const isInActivePath = currentActivePath.length === 0 || currentActivePath.includes(messageStorageId);

                        if (isInActivePath) {
                            // Compute and send deltas
                            const deltas = streamingDeltaTracker.computeDeltas(uiMessageId, threadId, uiMessage.parts || [], messageStorageId);

                            if (deltas.length > 0) {
                                const deltaPayload: MessageDeltaPayload = {
                                    messageId: messageStorageId,
                                    threadId,
                                    deltas,
                                };
                                this.broadcastThreadSync('message_delta', deltaPayload);
                            }
                        }
                    } else {
                        // FIRST MESSAGE: Need to insert to DB first to get proper structure
                        const [message, exists] = databaseService.addMessage(threadId, uiMessage, insertOptions);
                        let m = message;
                        const isReasoning = uiMessage.parts?.some(part => part.type === 'reasoning' && part.state === 'streaming');
                        if (!isReasoning && prevIsReasoning) {
                            const createdAt = new Date(message.timestamp);
                            m = databaseService.updateMessageMetadata(message.id, { reasoningDuration: (Date.now() - createdAt.getTime()) / 1000 })!;
                        }
                        prevIsReasoning = isReasoning;

                        if (!exists) {
                            // Broadcast message_added so the message appears in the thread
                            // Note: Don't check isInActivePath here - new messages aren't in the path yet
                            const mForBroadcast = this.extractAndPersistImages(m);
                            const enrichedMessage = this.enrichMessageForBroadcast(mForBroadcast);
                            this.broadcastThreadSync('message_added', enrichedMessage);
                            // Initialize delta tracking for this message (use uiMessageId for consistency)
                            streamingDeltaTracker.initMessage(uiMessageId, threadId);
                            // Set initial state with current parts
                            streamingDeltaTracker.computeDeltas(uiMessageId, threadId, m.message.parts || []);
                        } else {
                            // Edge case: tracker doesn't have message but DB says it exists
                            // This can happen with ACP providers or retries
                            // IMPORTANT: Frontend needs message_added to initialize deltaAccumulator
                            // so we must send it even if the message exists in DB
                            const mForBroadcast = this.extractAndPersistImages(m);
                            const enrichedMessage = this.enrichMessageForBroadcast(mForBroadcast);
                            this.broadcastThreadSync('message_added', enrichedMessage);
                            // Initialize delta tracking
                            streamingDeltaTracker.initMessage(uiMessageId, threadId);
                            // Set initial state with current parts
                            streamingDeltaTracker.computeDeltas(uiMessageId, threadId, m.message.parts || []);
                        }
                    }
                }

                // Skip post-generation processing if aborted
                if (abortController.signal.aborted) {
                    console.log(`Generation was aborted for thread: ${threadId}, skipping post-processing`);
                    // Clean up delta tracking (use uiMessageId for consistency)
                    streamingDeltaTracker.cleanup(uiMessageId);
                    // Clean up is already done in stopGeneration(), just return
                    return;
                }

                // Use timeout to prevent hanging if Promises never resolve (common with ACP providers)
                const USAGE_METRICS_TIMEOUT_MS = 5000;
                let totalUsage: LanguageModelUsage | undefined;
                try {
                    const steps = await withTimeout(result.steps, USAGE_METRICS_TIMEOUT_MS);
                    if (steps) {
                        totalUsage = aggregateUsageFromSteps(steps);
                    }
                } catch (stepUsageError) {
                    console.warn('Failed to capture step usage metrics:', stepUsageError);
                }

                if (!totalUsage) {
                    try {
                        totalUsage = await withTimeout(result.totalUsage, USAGE_METRICS_TIMEOUT_MS);
                    } catch (usageError) {
                        console.warn('Failed to capture usage metrics:', usageError);
                    }
                }

                const timeToFirstTokenMs = firstTokenTimestamp != null ? firstTokenTimestamp - generationRequestedAt : undefined;
                const overallDurationMs = lastStreamTimestamp != null ? lastStreamTimestamp - generationRequestedAt : undefined;
                const streamingDurationMs =
                    firstTokenTimestamp != null && lastStreamTimestamp != null ? lastStreamTimestamp - firstTokenTimestamp : overallDurationMs;
                const tokensPerSecond =
                    totalUsage?.outputTokens != null && streamingDurationMs && streamingDurationMs > 0
                        ? Number((totalUsage.outputTokens / (streamingDurationMs / 1000)).toFixed(2))
                        : undefined;

                // Update reasoning state from 'streaming' to 'done' FIRST (no broadcast)
                // This must happen before metadata update so the single broadcast includes both changes
                const preUpdateMessage = databaseService.getMessageById(messageStorageId);
                if (preUpdateMessage?.message.parts) {
                    let reasoningUpdated = false;
                    const updatedParts = preUpdateMessage.message.parts.map(part => {
                        if (part.type === 'reasoning' && (part as { state?: string }).state === 'streaming') {
                            reasoningUpdated = true;
                            return { ...part, state: 'done' as const };
                        }
                        return part;
                    });
                    if (reasoningUpdated) {
                        const updatedContent = { ...preUpdateMessage.message, parts: updatedParts };
                        // Update content without broadcast - the metadata update below will broadcast
                        databaseService.updateMessageContent(messageStorageId, updatedContent as UIMessage);
                    }
                }

                // Consolidate all post-generation metadata updates into a single update
                // to avoid multiple message_updated events causing UI flash
                const postGenMetadata: Record<string, unknown> = {};

                // Add usage metrics
                const hasUsageNumbers =
                    typeof totalUsage?.inputTokens === 'number' ||
                    typeof totalUsage?.outputTokens === 'number' ||
                    typeof totalUsage?.totalTokens === 'number' ||
                    typeof totalUsage?.reasoningTokens === 'number' ||
                    typeof totalUsage?.cachedInputTokens === 'number';

                if (
                    hasUsageNumbers ||
                    typeof timeToFirstTokenMs === 'number' ||
                    typeof streamingDurationMs === 'number' ||
                    typeof tokensPerSecond === 'number'
                ) {
                    postGenMetadata.usage = {
                        inputTokens: totalUsage?.inputTokens,
                        outputTokens: totalUsage?.outputTokens,
                        totalTokens: totalUsage?.totalTokens,
                        reasoningTokens: totalUsage?.reasoningTokens,
                        cachedInputTokens: totalUsage?.cachedInputTokens,
                        timeToFirstTokenMs: typeof timeToFirstTokenMs === 'number' ? Math.max(0, Math.round(timeToFirstTokenMs)) : undefined,
                        streamingDurationMs: typeof streamingDurationMs === 'number' ? Math.max(0, Math.round(streamingDurationMs)) : undefined,
                        tokensPerSecond,
                    };
                }

                // Add auto-selected tools if any
                if (effectiveToolKeys && effectiveToolKeys.length > 0 && opts?.toolKeys?.includes(AUTO_TOOL_SELECTION)) {
                    postGenMetadata.autoSelectedTools = effectiveToolKeys;
                }

                // Add used memories if any
                if (usedMemories.length > 0) {
                    postGenMetadata.usedMemories = usedMemories.map(m => ({ id: m.id, content: m.content, type: 'used' as const }));
                }

                // Apply consolidated metadata update (single message_updated event)
                if (Object.keys(postGenMetadata).length > 0) {
                    const updatedMessage = databaseService.updateMessageMetadata(messageStorageId, postGenMetadata);
                    if (updatedMessage) {
                        const updatedMessageForBroadcast = this.extractAndPersistImages(updatedMessage);
                        this.broadcastThreadSync('message_updated', this.enrichMessageForBroadcast(updatedMessageForBroadcast));
                    }
                }

                // Broadcast generation completed event for analytics
                this.broadcastThreadSync('generation_completed', {
                    threadId,
                    model: modelId,
                    providerId,
                    usage: totalUsage
                        ? {
                              inputTokens: totalUsage.inputTokens,
                              outputTokens: totalUsage.outputTokens,
                              totalTokens: totalUsage.totalTokens,
                              reasoningTokens: totalUsage.reasoningTokens,
                              cachedInputTokens: totalUsage.cachedInputTokens,
                          }
                        : undefined,
                    toolCallsCount: toolTimingTracker.durations.size,
                    durationMs: overallDurationMs != null ? Math.round(overallDurationMs) : 0,
                });

                // Clean up delta tracking for this message (use uiMessageId for consistency)
                streamingDeltaTracker.cleanup(uiMessageId);

                // === MEMORY STORAGE: After generation, summarize and store memories ===
                // Do this in the background to not block the response
                // IMPORTANT: Fetch fresh messages from database to include the just-saved assistant response
                // Without this, the first message in a thread won't trigger memory extraction
                // because the original 'messages' parameter only contains the user message
                const dbMessages = databaseService.getMessagesByThreadId(threadId);
                console.log(`[Memory] DB messages count: ${dbMessages.length}, IDs: ${dbMessages.map(m => m.id).join(', ')}`);
                const freshMessages = dbMessages.map(m => m.message);
                console.log(`[Memory] Fresh messages count: ${freshMessages.length}, roles: ${freshMessages.map(m => m.role).join(', ')}`);
                this.summarizeAndStoreMemories(threadId, freshMessages, model, provider, messageStorageId)
                    .then(result => {
                        // Always mark message as having been processed for memory extraction (even if no memories were created/deleted)
                        // This prevents duplicate extraction attempts
                        const metadataUpdate: {
                            memoryExtracted: boolean;
                            memoryExtractedAt: string;
                            createdMemories?: Array<{ id: string; content: string; type: 'created' }>;
                            deletedMemories?: Array<{ id: string; content: string; type: 'created' }>;
                        } = {
                            memoryExtracted: true,
                            memoryExtractedAt: new Date().toISOString(),
                        };

                        if (result.created.length > 0) {
                            metadataUpdate.createdMemories = result.created.map(m => ({
                                id: m.id,
                                content: m.content,
                                type: 'created' as const,
                            }));
                        }

                        if (result.deleted.length > 0) {
                            metadataUpdate.deletedMemories = result.deleted.map(m => ({
                                id: m.id,
                                content: m.content,
                                type: 'created' as const, // Using 'created' type for consistency with existing interface
                            }));
                        }

                        const updatedAssistantMsg = databaseService.updateMessageMetadata(messageStorageId, metadataUpdate);
                        if (updatedAssistantMsg) {
                            const updatedAssistantMsgForBroadcast = this.extractAndPersistImages(updatedAssistantMsg);
                            this.broadcastThreadSync('message_updated', this.enrichMessageForBroadcast(updatedAssistantMsgForBroadcast));
                        }
                    })
                    .catch(err => {
                        console.error('Background memory summarization failed:', err);
                    });

                // Clean up and set thread as not generating
                this.activeGenerations.delete(threadId);
                toolPermissionManager.setContext(null);
                databaseService.updateThread(threadId, { isGenerating: false });
                this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });
            } catch (error) {
                console.error('Chat generation error:', error);

                // Clean up
                this.activeGenerations.delete(threadId);
                toolPermissionManager.setContext(null);
                toolPermissionManager.cancelRequestsByThread(threadId);

                // Set thread as not generating
                databaseService.updateThread(threadId, { isGenerating: false });
                this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });

                if (error instanceof Error && error.name === 'AbortError') {
                    return;
                }

                // Use the captured stream error if it has more details (e.g., responseBody)
                // The AI SDK's readUIMessageStream may throw a simplified error that loses
                // important details from the original API error
                const errorToFormat = capturedStreamError ?? error;
                const errorText = this.formatGenerationError(errorToFormat);
                console.error('Broadcasting generation_error via WebSocket', {
                    threadId,
                    hasSourceClient: Boolean(opts?.sourceClient),
                    snippet: errorText.slice(0, 200),
                });
                this.broadcastThreadSync(
                    'generation_error',
                    {
                        threadId,
                        error: errorText,
                    },
                    opts?.sourceClient
                        ? {
                              target: opts.sourceClient,
                              exclude: opts.sourceClient,
                          }
                        : undefined
                );
            }
        };

        // Execute within workspace context if workspace is set
        if (workspacePath) {
            console.log(`[Workspace] Executing generation with workspace: ${workspacePath}`);
            await runWithWorkspaceAsync(workspacePath, executeGeneration);
        } else {
            console.log('[Workspace] No workspace set, executing with default workspace');
            await executeGeneration();
        }
    }

    // Memory API handlers
    private async getMemoryServiceStatus(_req: express.Request, res: express.Response) {
        const status = memoryService.getStatus();
        res.json({
            ready: memoryService.isReady(),
            ...status,
        });
    }

    private async getMemories(req: express.Request, res: express.Response) {
        try {
            // Check if memory service is ready
            if (!memoryService.isReady()) {
                const status = memoryService.getStatus();
                return res.status(503).json({
                    error: 'Memory service not available',
                    details: status.error || 'Service not initialized',
                    serviceStatus: status,
                });
            }

            const threadId = req.query.threadId as string | undefined;
            const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;

            const memories = memoryService.getAllMemories({ threadId, limit });
            res.json(memories);
        } catch (error: any) {
            console.error('Error getting memories:', error);
            res.status(500).json({
                error: 'Failed to get memories',
                details: error?.message || 'Unknown error',
            });
        }
    }

    private async getMemory(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const memory = memoryService.getMemoryById(id);

            if (!memory) {
                return res.status(404).json({ error: 'Memory not found' });
            }

            res.json(memory);
        } catch (error) {
            console.error('Error getting memory:', error);
            res.status(500).json({ error: 'Failed to get memory' });
        }
    }

    private async getMemoryStats(_req: express.Request, res: express.Response) {
        try {
            // Check if memory service is ready
            if (!memoryService.isReady()) {
                const status = memoryService.getStatus();
                return res.status(503).json({
                    error: 'Memory service not available',
                    details: status.error || 'Service not initialized',
                    serviceStatus: status,
                });
            }

            const stats = memoryService.getStats();
            res.json(stats);
        } catch (error: any) {
            console.error('Error getting memory stats:', error);
            res.status(500).json({
                error: 'Failed to get memory stats',
                details: error?.message || 'Unknown error',
            });
        }
    }

    private async getStoredEmbeddingModel(_req: express.Request, res: express.Response) {
        try {
            const storedModel = memoryService.getStoredEmbeddingModel();
            res.json({ model: storedModel });
        } catch (error: any) {
            console.error('Error getting stored embedding model:', error);
            res.status(500).json({ error: 'Failed to get stored embedding model' });
        }
    }

    private async getRebuildProgress(_req: express.Request, res: express.Response) {
        try {
            const progress = memoryService.getRebuildProgress();
            res.json(progress);
        } catch (error: any) {
            console.error('Error getting rebuild progress:', error);
            res.status(500).json({ error: 'Failed to get rebuild progress' });
        }
    }

    private async rebuildMemoryEmbeddings(_req: express.Request, res: express.Response) {
        try {
            const embeddingProvider = this.getEmbeddingProvider();
            if (!embeddingProvider) {
                return res.status(400).json({
                    error: 'No embedding provider available',
                    details: 'Please configure an OpenAI or custom provider with an API key',
                });
            }

            // Start rebuild asynchronously
            const result = await memoryService.rebuildEmbeddings(embeddingProvider, progress => {
                // Broadcast progress via WebSocket
                this.broadcastToClients('memory-rebuild-progress', progress);
            });

            if (result.success) {
                res.json({ success: true, message: 'Embedding rebuild completed' });
            } else {
                res.status(500).json({ success: false, error: result.error });
            }
        } catch (error: any) {
            console.error('Error rebuilding memory embeddings:', error);
            res.status(500).json({ error: 'Failed to rebuild memory embeddings', details: error?.message });
        }
    }

    private async cancelRebuild(_req: express.Request, res: express.Response) {
        try {
            memoryService.cancelRebuild();
            res.json({ success: true, message: 'Rebuild cancelled' });
        } catch (error: any) {
            console.error('Error cancelling rebuild:', error);
            res.status(500).json({ error: 'Failed to cancel rebuild' });
        }
    }

    private isValidUrl(urlString: string | undefined): boolean {
        if (!urlString) return false;
        try {
            new URL(urlString);
            return true;
        } catch {
            return false;
        }
    }

    private getEmbeddingProvider(): EmbeddingProvider | null {
        // Find the first embedding-capable provider with an API key
        const providers = databaseService.getAllProviders();

        // Get configured embedding model from settings
        // Format can be "providerId:modelId" or just "modelId" for backward compatibility
        const settingsResult = databaseService.getSettings();
        let configuredProviderId: string | undefined;
        let embeddingModel = 'text-embedding-3-small';

        if (settingsResult) {
            try {
                const parsed = JSON.parse(settingsResult.settingsData);
                if (parsed.memory?.embeddingModel) {
                    const embeddingModelValue = parsed.memory.embeddingModel;
                    const parsedEmbeddingModel = parseModelString(embeddingModelValue);
                    if (parsedEmbeddingModel) {
                        // New format: providerId:modelId
                        configuredProviderId = parsedEmbeddingModel.providerId;
                        embeddingModel = parsedEmbeddingModel.modelId;
                    } else {
                        // Old format: just modelId
                        embeddingModel = embeddingModelValue;
                    }
                }
            } catch {
                // Ignore parse errors, use default
            }
        }

        // Helper to map provider type to EmbeddingProvider type
        const mapProviderType = (type: string): 'openai' | 'google' | 'custom' => {
            if (type === 'openai' || type === 'aihubmix' || type === 'openrouter') return 'openai'; // AiHubMix/OpenRouter are OpenAI-compatible
            if (type === 'google') return 'google';
            return 'custom';
        };

        // If a specific provider is configured, try to use it
        if (configuredProviderId) {
            const configuredProvider = providers.find(p => p.id === configuredProviderId && p.enabled && p.apiKey);
            if (configuredProvider) {
                const baseURL = configuredProvider.baseURL && this.isValidUrl(configuredProvider.baseURL) ? configuredProvider.baseURL : undefined;
                return {
                    type: mapProviderType(configuredProvider.type),
                    apiKey: configuredProvider.apiKey,
                    baseURL,
                    model: embeddingModel,
                };
            }
        }

        // Fallback: Prefer OpenAI provider
        const openaiProvider = providers.find(p => p.type === 'openai' && p.enabled && p.apiKey);
        if (openaiProvider) {
            // Validate baseURL if provided
            const baseURL = openaiProvider.baseURL && this.isValidUrl(openaiProvider.baseURL) ? openaiProvider.baseURL : undefined;
            return {
                type: 'openai',
                apiKey: openaiProvider.apiKey,
                baseURL,
                model: embeddingModel,
            };
        }

        // Try AiHubMix provider (OpenAI-compatible)
        const aihubmixProvider = providers.find(p => p.type === 'aihubmix' && p.enabled && p.apiKey);
        if (aihubmixProvider) {
            const baseURL = aihubmixProvider.baseURL && this.isValidUrl(aihubmixProvider.baseURL) ? aihubmixProvider.baseURL : 'https://aihubmix.com/v1';
            return {
                type: 'openai', // AiHubMix uses OpenAI-compatible API
                apiKey: aihubmixProvider.apiKey,
                baseURL,
                model: embeddingModel,
            };
        }

        // Try OpenRouter provider (OpenAI-compatible)
        const openrouterProvider = providers.find(p => p.type === 'openrouter' && p.enabled && p.apiKey);
        if (openrouterProvider) {
            const baseURL =
                openrouterProvider.baseURL && this.isValidUrl(openrouterProvider.baseURL) ? openrouterProvider.baseURL : 'https://openrouter.ai/api/v1';
            return {
                type: 'openai', // OpenRouter uses OpenAI-compatible API
                apiKey: openrouterProvider.apiKey,
                baseURL,
                model: embeddingModel,
            };
        }

        // Try Google provider
        const googleProvider = providers.find(p => p.type === 'google' && p.enabled && p.apiKey);
        if (googleProvider) {
            return {
                type: 'google',
                apiKey: googleProvider.apiKey,
                model: embeddingModel || 'text-embedding-004',
            };
        }

        // Fall back to custom provider if it has a valid baseURL
        const customProvider = providers.find(p => p.type === 'custom' && p.enabled && p.apiKey && p.baseURL && this.isValidUrl(p.baseURL));
        if (customProvider) {
            return {
                type: 'custom',
                apiKey: customProvider.apiKey,
                baseURL: customProvider.baseURL || undefined,
                model: embeddingModel,
            };
        }

        return null;
    }

    private async createMemory(req: express.Request, res: express.Response) {
        try {
            // Check if memory service is ready
            if (!memoryService.isReady()) {
                const status = memoryService.getStatus();
                return res.status(503).json({
                    error: 'Memory service not available',
                    details: status.error || 'Service not initialized',
                    serviceStatus: status,
                });
            }

            const { content, threadId, messageId, metadata } = req.body as {
                content: string;
                threadId?: string;
                messageId?: string;
                metadata?: Partial<MemoryMetadata>;
            };

            if (!content || typeof content !== 'string' || content.trim().length === 0) {
                return res.status(400).json({ error: 'Content is required' });
            }

            const embeddingProvider = this.getEmbeddingProvider();
            if (!embeddingProvider) {
                return res.status(400).json({
                    error: 'No embedding provider configured. Please add a provider with an API key. (Recommended: AiHubMix provider for cost savings)',
                });
            }

            // Generate embedding
            const embedding = await memoryService.generateEmbedding(content.trim(), embeddingProvider);

            // Create memory
            const memory = await memoryService.addMemory(content.trim(), embedding, {
                threadId,
                messageId,
                metadata,
            });

            res.status(201).json(memory);
        } catch (error: any) {
            console.error('Error creating memory:', error);
            res.status(500).json({
                error: 'Failed to create memory',
                details: error?.message || 'Unknown error',
            });
        }
    }

    private async searchMemories(req: express.Request, res: express.Response) {
        try {
            // Check if memory service is ready
            if (!memoryService.isReady()) {
                const status = memoryService.getStatus();
                return res.status(503).json({
                    error: 'Memory service not available',
                    details: status.error || 'Service not initialized',
                    serviceStatus: status,
                });
            }

            const { query, limit, threshold, threadId, tags, rewriteQuery } = req.body as {
                query: string;
                limit?: number;
                threshold?: number;
                threadId?: string;
                tags?: string[];
                rewriteQuery?: boolean;
            };

            if (!query || typeof query !== 'string' || query.trim().length === 0) {
                return res.status(400).json({ error: 'Query is required' });
            }

            const embeddingProvider = this.getEmbeddingProvider();
            if (!embeddingProvider) {
                return res.status(400).json({
                    error: 'No embedding provider configured. Please add a provider with an API key. (Recommended: AiHubMix provider for cost savings)',
                });
            }

            // Optionally rewrite the query for better semantic matching
            // If rewriteQuery is not specified, check the memory settings
            const memorySettings = this.getMemorySettings();
            const shouldRewrite = rewriteQuery ?? memorySettings.queryRewriting;

            let searchQuery = query.trim();
            let rewrittenQuery: string | undefined;

            if (shouldRewrite) {
                rewrittenQuery = await this.rewriteQueryForMemorySearch(searchQuery);
                searchQuery = rewrittenQuery;
            }

            // Generate query embedding
            const queryEmbedding = await memoryService.generateEmbedding(searchQuery, embeddingProvider);

            // Search memories
            const results = await memoryService.searchMemories(queryEmbedding, {
                limit,
                threshold,
                threadId,
                tags,
            });

            // Include the rewritten query in the response for transparency
            res.json({
                results,
                originalQuery: query.trim(),
                rewrittenQuery: rewrittenQuery,
            });
        } catch (error: any) {
            console.error('Error searching memories:', error);
            res.status(500).json({
                error: 'Failed to search memories',
                details: error?.message || 'Unknown error',
            });
        }
    }

    private async updateMemory(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { content, metadata } = req.body as {
                content?: string;
                metadata?: Partial<MemoryMetadata>;
            };

            const existing = memoryService.getMemoryById(id);
            if (!existing) {
                return res.status(404).json({ error: 'Memory not found' });
            }

            const newContent = content?.trim() || existing.content;

            // If content changed, regenerate embedding
            let embedding: number[] | undefined;
            if (content && content.trim() !== existing.content) {
                const embeddingProvider = this.getEmbeddingProvider();
                if (!embeddingProvider) {
                    return res.status(400).json({
                        error: 'No embedding provider configured. Please add a provider with an API key. (Recommended: AiHubMix provider for cost savings)',
                    });
                }
                embedding = await memoryService.generateEmbedding(newContent, embeddingProvider);
            }

            // Get existing embedding if not regenerating
            if (!embedding) {
                // Re-use existing embedding - need to fetch from vector table
                // For now, regenerate if content changes, otherwise keep existing
                const embeddingProvider = this.getEmbeddingProvider();
                if (!embeddingProvider) {
                    return res.status(400).json({
                        error: 'No embedding provider configured. Please add a provider with an API key. (Recommended: AiHubMix provider for cost savings)',
                    });
                }
                embedding = await memoryService.generateEmbedding(newContent, embeddingProvider);
            }

            const updated = await memoryService.updateMemory(id, newContent, embedding, metadata);

            if (!updated) {
                return res.status(500).json({ error: 'Failed to update memory' });
            }

            res.json(updated);
        } catch (error) {
            console.error('Error updating memory:', error);
            res.status(500).json({ error: 'Failed to update memory' });
        }
    }

    private async deleteMemory_(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = memoryService.deleteMemory(id);

            if (!success) {
                return res.status(404).json({ error: 'Memory not found' });
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting memory:', error);
            res.status(500).json({ error: 'Failed to delete memory' });
        }
    }

    private async clearMemories(req: express.Request, res: express.Response) {
        try {
            const { threadId } = req.query as { threadId?: string };

            if (threadId) {
                const deleted = memoryService.deleteMemoriesByThreadId(threadId);
                res.json({ deleted });
            } else {
                memoryService.clearAllMemories();
                res.json({ message: 'All memories cleared' });
            }
        } catch (error) {
            console.error('Error clearing memories:', error);
            res.status(500).json({ error: 'Failed to clear memories' });
        }
    }

    private async isPortAvailable(port: number): Promise<boolean> {
        // Try to connect to the port - if connection succeeds, port is in use
        const checkHost = (host: string): Promise<boolean> => {
            return new Promise(resolve => {
                const socket = new net.Socket();
                socket.setTimeout(200);

                socket.once('connect', () => {
                    socket.destroy();
                    resolve(false); // Port is in use
                });

                socket.once('timeout', () => {
                    socket.destroy();
                    resolve(true); // Port is available
                });

                socket.once('error', () => {
                    socket.destroy();
                    resolve(true); // Port is available
                });

                socket.connect(port, host);
            });
        };

        // Check both IPv4 and IPv6 localhost
        const [ipv4Available, ipv6Available] = await Promise.all([checkHost('127.0.0.1'), checkHost('::1')]);

        // Port is only available if nothing is listening on either address
        return ipv4Available && ipv6Available;
    }

    private async findAvailablePort(startPort: number): Promise<number> {
        let port = startPort;
        while (!(await this.isPortAvailable(port))) {
            console.log(`Port ${port} is in use, trying ${port + 1}...`);
            port++;
        }
        return port;
    }

    async start(): Promise<number> {
        // Initialize database first
        await databaseService.initialize();

        // Initialize default workspace after database is ready
        this.initializeDefaultWorkspace();

        // Initialize model capabilities cache and MCP client in background (don't block app startup)
        initializeCapabilitiesCache().catch(error => {
            console.error('[Capabilities] Background initialization failed:', error);
        });
        mcpClientManager.initialize().catch(error => {
            console.error('[MCP] Background initialization failed:', error);
        });

        // Initialize skills manager with database callbacks
        skillsManager.setDBCallbacks(
            async () => databaseService.getAllSkillStates(),
            async state => {
                databaseService.upsertSkillState(state);
            }
        );
        skillsManager.loadSkills().catch(error => {
            console.error('[Skills] Background initialization failed:', error);
        });

        // Find an available port before starting
        this.port = await this.findAvailablePort(this.port);

        return new Promise((resolve, reject) => {
            this.server = createServer(this.app);

            this.server.listen(this.port, '127.0.0.1', () => {
                console.log(`API server started on http://localhost:${this.port}`);
                this.setupWebSocket();
                resolve(this.port);
            });

            this.server.on('error', (error: NodeJS.ErrnoException) => {
                if (error.code === 'EADDRINUSE') {
                    // Try next port if current one is in use
                    this.port++;
                    this.start().then(resolve).catch(reject);
                } else {
                    reject(error);
                }
            });
        });
    }

    async stop(): Promise<void> {
        // Stop all active generations
        for (const [threadId, abortController] of this.activeGenerations) {
            abortController.abort();
            console.log(`Stopped generation for thread: ${threadId}`);
        }
        this.activeGenerations.clear();

        // Close WebSocket connections
        if (this.wss) {
            this.wss.clients.forEach(client => {
                client.terminate();
            });
            this.wss.close();
        }

        // Stop MCP servers
        await mcpClientManager.stopAll();

        // Close database
        databaseService.close();

        if (this.server) {
            return new Promise(resolve => {
                this.server!.close(() => {
                    console.log('API server stopped');
                    resolve();
                });
            });
        }
    }

    // Gallery API - Get images metadata from assistant messages (with pagination)
    private getGalleryImages(req: express.Request, res: express.Response) {
        try {
            // Parse pagination params
            const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
            const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : 0;

            const { images, total } = databaseService.getGalleryImagesCached(limit !== undefined ? { limit, offset } : undefined);
            const toStaticUrl = (filePath?: string | null) =>
                filePath && fs.existsSync(filePath) ? `${req.protocol}://${req.get('host')}/api/gallery/cache/${path.basename(filePath)}` : undefined;
            const imagesWithLocal = images.map(img => ({ ...img, url: toStaticUrl(img.filePath) }));

            if (limit !== undefined) {
                const hasMore = total > offset + images.length;
                res.json({ images: imagesWithLocal, total, hasMore });
            } else {
                // Legacy response format for backward compatibility (no pagination requested)
                res.json(imagesWithLocal);
            }
        } catch (error) {
            console.error('Error getting gallery images:', error);
            res.status(500).json({ error: 'Failed to get gallery images' });
        }
    }

    // Gallery API - Get single image URL by id
    private getGalleryImageById(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            // Try fast cache first
            const cached = databaseService.getGalleryImageByIdCached(id);
            if (cached) {
                if (cached.filePath && fs.existsSync(cached.filePath)) {
                    const staticUrl = `${req.protocol}://${req.get('host')}/api/gallery/cache/${path.basename(cached.filePath)}`;
                    return res.json({ url: staticUrl });
                }
            }

            // id format: messageId-partIndex
            const lastDash = id.lastIndexOf('-');
            if (lastDash === -1) {
                return res.status(400).json({ error: 'Invalid image id format' });
            }

            const messageId = id.substring(0, lastDash);
            const partIndex = parseInt(id.substring(lastDash + 1), 10);

            if (isNaN(partIndex)) {
                return res.status(400).json({ error: 'Invalid part index' });
            }

            const message = databaseService.getMessageById(messageId);
            if (!message) {
                return res.status(404).json({ error: 'Message not found' });
            }

            const parts = message.message.parts;
            if (!parts) {
                return res.status(404).json({ error: 'No parts in message' });
            }

            // Find the image part at the specified index
            let currentImageIndex = 0;
            for (const part of parts) {
                if (
                    typeof part === 'object' &&
                    part !== null &&
                    'type' in part &&
                    part.type === 'file' &&
                    'mediaType' in part &&
                    typeof part.mediaType === 'string' &&
                    part.mediaType.includes('image') &&
                    'url' in part &&
                    typeof part.url === 'string'
                ) {
                    if (currentImageIndex === partIndex) {
                        return res.json({ url: part.url });
                    }
                    currentImageIndex++;
                }
            }

            res.status(404).json({ error: 'Image not found' });
        } catch (error) {
            console.error('Error getting gallery image:', error);
            res.status(500).json({ error: 'Failed to get gallery image' });
        }
    }

    // Prompt Apps API
    private async getPromptApps(_req: express.Request, res: express.Response) {
        try {
            const apps = databaseService.getAllPromptApps();
            res.json(apps);
        } catch (error) {
            console.error('Error getting prompt apps:', error);
            res.status(500).json({ error: 'Failed to get prompt apps' });
        }
    }

    private async getPromptApp(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const app = databaseService.getPromptAppById(id);

            if (!app) {
                return res.status(404).json({ error: 'Prompt app not found' });
            }

            res.json(app);
        } catch (error) {
            console.error('Error getting prompt app:', error);
            res.status(500).json({ error: 'Failed to get prompt app' });
        }
    }

    private async createPromptApp(req: express.Request, res: express.Response) {
        try {
            const { name, description, icon, promptTemplate, placeholders, model, tools, reasoningEffort, expectsImageResult, isIncognito, enabled, shortcut } =
                req.body;

            if (!name || !promptTemplate) {
                return res.status(400).json({ error: 'Missing required fields: name and promptTemplate' });
            }

            const newApp = databaseService.createPromptApp({
                name,
                description,
                icon,
                promptTemplate,
                placeholders,
                model,
                tools,
                reasoningEffort,
                expectsImageResult,
                isIncognito,
                enabled,
                shortcut,
            });

            res.status(201).json(newApp);
        } catch (error) {
            console.error('Error creating prompt app:', error);
            res.status(500).json({ error: 'Failed to create prompt app' });
        }
    }

    private async updatePromptApp(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            const updatedApp = databaseService.updatePromptApp(id, updates);

            if (!updatedApp) {
                return res.status(404).json({ error: 'Prompt app not found' });
            }

            res.json(updatedApp);
        } catch (error) {
            console.error('Error updating prompt app:', error);
            res.status(500).json({ error: 'Failed to update prompt app' });
        }
    }

    private async deletePromptApp(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deletePromptApp(id);

            if (!success) {
                return res.status(404).json({ error: 'Prompt app not found' });
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting prompt app:', error);
            res.status(500).json({ error: 'Failed to delete prompt app' });
        }
    }

    private async reorderPromptApps(req: express.Request, res: express.Response) {
        try {
            const { orderedIds } = req.body;

            if (!Array.isArray(orderedIds)) {
                return res.status(400).json({ error: 'orderedIds must be an array' });
            }

            databaseService.reorderPromptApps(orderedIds);
            res.json({ success: true });
        } catch (error) {
            console.error('Error reordering prompt apps:', error);
            res.status(500).json({ error: 'Failed to reorder prompt apps' });
        }
    }

    // Quick Prompts API
    private async getPrompts(_req: express.Request, res: express.Response) {
        try {
            const promptsList = databaseService.getAllPrompts();
            res.json(promptsList);
        } catch (error) {
            console.error('Error getting prompts:', error);
            res.status(500).json({ error: 'Failed to get prompts' });
        }
    }

    private async getPrompt(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const prompt = databaseService.getPromptById(id);

            if (!prompt) {
                return res.status(404).json({ error: 'Prompt not found' });
            }

            res.json(prompt);
        } catch (error) {
            console.error('Error getting prompt:', error);
            res.status(500).json({ error: 'Failed to get prompt' });
        }
    }

    private async createPrompt(req: express.Request, res: express.Response) {
        try {
            const { name, content } = req.body;

            if (!name || !content) {
                return res.status(400).json({ error: 'Missing required fields: name and content' });
            }

            // Check for duplicate name
            const existing = databaseService.getPromptByName(name);
            if (existing) {
                return res.status(400).json({ error: 'A prompt with this name already exists' });
            }

            const newPrompt = databaseService.createPrompt({ name, content });
            res.status(201).json(newPrompt);
        } catch (error) {
            console.error('Error creating prompt:', error);
            res.status(500).json({ error: 'Failed to create prompt' });
        }
    }

    private async updatePrompt(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            // If name is being updated, check for duplicates
            if (updates.name) {
                const existing = databaseService.getPromptByName(updates.name);
                if (existing && existing.id !== id) {
                    return res.status(400).json({ error: 'A prompt with this name already exists' });
                }
            }

            const updatedPrompt = databaseService.updatePrompt(id, updates);

            if (!updatedPrompt) {
                return res.status(404).json({ error: 'Prompt not found' });
            }

            res.json(updatedPrompt);
        } catch (error) {
            console.error('Error updating prompt:', error);
            res.status(500).json({ error: 'Failed to update prompt' });
        }
    }

    private async deletePrompt(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deletePrompt(id);

            if (!success) {
                return res.status(404).json({ error: 'Prompt not found' });
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting prompt:', error);
            res.status(500).json({ error: 'Failed to delete prompt' });
        }
    }

    private async reorderPrompts(req: express.Request, res: express.Response) {
        try {
            const { orderedIds } = req.body;

            if (!Array.isArray(orderedIds)) {
                return res.status(400).json({ error: 'orderedIds must be an array' });
            }

            databaseService.reorderPrompts(orderedIds);
            res.json({ success: true });
        } catch (error) {
            console.error('Error reordering prompts:', error);
            res.status(500).json({ error: 'Failed to reorder prompts' });
        }
    }

    // Prompt App Executions API
    private async getPromptAppExecutions(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;

            const executions = databaseService.getPromptAppExecutions(id, limit);
            res.json(executions);
        } catch (error) {
            console.error('Error getting prompt app executions:', error);
            res.status(500).json({ error: 'Failed to get prompt app executions' });
        }
    }

    private async executePromptApp(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { inputValues, attachmentCount } = req.body;

            // Get the prompt app
            const app = databaseService.getPromptAppById(id);
            if (!app) {
                return res.status(404).json({ error: 'Prompt app not found' });
            }

            // Generate the prompt from template
            let generatedPrompt = app.promptTemplate;
            for (const [key, value] of Object.entries(inputValues || {})) {
                // Escape special regex characters in placeholder name
                const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                // Support both halfwidth {{ }} and fullwidth ｛｛ ｝｝ curly braces
                const regex = new RegExp(`(?:\\{\\{|｛｛)\\s*${escapedKey}\\s*(?:\\}\\}|｝｝)`, 'g');
                if (typeof value === 'boolean') {
                    generatedPrompt = generatedPrompt.replace(regex, value ? 'Yes' : 'No');
                } else {
                    generatedPrompt = generatedPrompt.replace(regex, String(value));
                }
            }

            // Create a new thread with prompt app association (inherit model config from prompt app)
            const threadTitle = app.name;
            const thread = databaseService.createThreadWithPromptApp(threadTitle, id, {
                model: app.model || undefined,
                tools: app.tools || undefined,
                reasoningEffort: app.reasoningEffort || undefined,
                isIncognito: app.isIncognito || undefined,
            });

            // Create execution record
            const execution = databaseService.createPromptAppExecution({
                promptAppId: id,
                threadId: thread.id,
                inputValues: inputValues || {},
                generatedPrompt,
                attachmentCount: attachmentCount || 0,
            });

            // Broadcast thread creation
            this.broadcastThreadSync('thread_created', thread);

            res.status(201).json({
                execution,
                thread,
                generatedPrompt,
            });
        } catch (error) {
            console.error('Error executing prompt app:', error);
            res.status(500).json({ error: 'Failed to execute prompt app' });
        }
    }

    private async getPromptAppExecution(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const execution = databaseService.getPromptAppExecutionById(id);

            if (!execution) {
                return res.status(404).json({ error: 'Execution not found' });
            }

            res.json(execution);
        } catch (error) {
            console.error('Error getting prompt app execution:', error);
            res.status(500).json({ error: 'Failed to get prompt app execution' });
        }
    }

    private async deletePromptAppExecution(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deletePromptAppExecution(id);

            if (!success) {
                return res.status(404).json({ error: 'Execution not found' });
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting prompt app execution:', error);
            res.status(500).json({ error: 'Failed to delete prompt app execution' });
        }
    }

    // MCP Server endpoints - based on config file ~/.config/alma/mcp.json
    private async getMCPServers(_req: express.Request, res: express.Response) {
        try {
            const config = mcpClientManager.getConfig();
            const clientStatus = mcpClientManager.getStatus();

            // Build server list from config file
            const servers = Object.entries(config.mcpServers).map(([name, serverConfig]) => {
                const status = clientStatus.find(s => s.name === name);
                return {
                    id: name, // Use server name as ID
                    name,
                    description: undefined,
                    config: serverConfig,
                    enabled: true, // If in config, it's enabled
                    status: status?.initialized ? 'connected' : 'disconnected',
                    lastError: status?.lastError,
                    installedAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                };
            });

            res.json(servers);
        } catch (error) {
            console.error('Error loading MCP servers:', error);
            res.status(500).json({ error: 'Failed to load MCP servers' });
        }
    }

    private async getMCPServer(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const config = mcpClientManager.getConfig();
            const serverConfig = config.mcpServers[id];

            if (!serverConfig) {
                return res.status(404).json({ error: 'MCP server not found' });
            }

            const clientStatus = mcpClientManager.getStatus();
            const status = clientStatus.find(s => s.name === id);

            res.json({
                id,
                name: id,
                config: serverConfig,
                enabled: true,
                status: status?.initialized ? 'connected' : 'disconnected',
                installedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
        } catch (error) {
            console.error('Error loading MCP server:', error);
            res.status(500).json({ error: 'Failed to load MCP server' });
        }
    }

    private async createMCPServer(req: express.Request, res: express.Response) {
        try {
            const { name, config: serverConfig } = req.body;

            // Validate config - must have either command (stdio) or url (remote)
            if (!name || !serverConfig || (!serverConfig.command && !serverConfig.url)) {
                return res.status(400).json({ error: 'Missing required fields: name and config (with command or url) are required' });
            }

            const mcpConfig = mcpClientManager.getConfig();

            // Check if server already exists
            if (mcpConfig.mcpServers[name]) {
                return res.status(409).json({ error: 'MCP server with this name already exists' });
            }

            // Add to config - support both stdio and remote types
            let newConfig: MCPServerConfigData;
            if (serverConfig.command) {
                // Stdio transport
                newConfig = {
                    command: serverConfig.command,
                    args: serverConfig.args,
                    env: serverConfig.env,
                };
            } else {
                // Remote transport
                newConfig = {
                    url: serverConfig.url,
                    headers: serverConfig.headers,
                };
            }
            mcpConfig.mcpServers[name] = newConfig;

            // Save config
            mcpClientManager.saveConfig(mcpConfig);

            // Refresh MCP client to start the new server
            await mcpClientManager.refresh();

            const clientStatus = mcpClientManager.getStatus();
            const status = clientStatus.find(s => s.name === name);

            res.status(201).json({
                id: name,
                name,
                config: serverConfig,
                enabled: true,
                status: status?.initialized ? 'connected' : 'disconnected',
                installedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
        } catch (error) {
            console.error('Error creating MCP server:', error);
            res.status(500).json({ error: 'Failed to create MCP server' });
        }
    }

    private async updateMCPServer(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            const mcpConfig = mcpClientManager.getConfig();

            if (!mcpConfig.mcpServers[id]) {
                return res.status(404).json({ error: 'MCP server not found' });
            }

            // Update config - handle both stdio and remote types
            if (updates.config) {
                const existingConfig = mcpConfig.mcpServers[id];
                const newConfig = updates.config;

                // Determine the type of config based on existing or new config
                if (newConfig.url || isMCPRemoteConfig(existingConfig)) {
                    // Remote transport
                    const existing = isMCPRemoteConfig(existingConfig) ? existingConfig : { url: '', headers: undefined };
                    mcpConfig.mcpServers[id] = {
                        url: newConfig.url || existing.url,
                        headers: newConfig.headers ?? existing.headers,
                    };
                } else {
                    // Stdio transport
                    const existing = isMCPStdioConfig(existingConfig) ? existingConfig : { command: '', args: undefined, env: undefined };
                    mcpConfig.mcpServers[id] = {
                        command: newConfig.command || existing.command,
                        args: newConfig.args ?? existing.args,
                        env: newConfig.env ?? existing.env,
                    };
                }
            }

            // Handle name change (rename)
            let finalName = id;
            if (updates.name && updates.name !== id) {
                mcpConfig.mcpServers[updates.name] = mcpConfig.mcpServers[id];
                delete mcpConfig.mcpServers[id];
                finalName = updates.name;
            }

            // Save config
            mcpClientManager.saveConfig(mcpConfig);

            // Refresh MCP client
            await mcpClientManager.refresh();

            const clientStatus = mcpClientManager.getStatus();
            const status = clientStatus.find(s => s.name === finalName);

            res.json({
                id: finalName,
                name: finalName,
                config: mcpConfig.mcpServers[finalName],
                enabled: true,
                status: status?.initialized ? 'connected' : 'disconnected',
                installedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
        } catch (error) {
            console.error('Error updating MCP server:', error);
            res.status(500).json({ error: 'Failed to update MCP server' });
        }
    }

    private async deleteMCPServer(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const mcpConfig = mcpClientManager.getConfig();

            if (!mcpConfig.mcpServers[id]) {
                return res.status(404).json({ error: 'MCP server not found' });
            }

            // Remove from config
            delete mcpConfig.mcpServers[id];

            // Save config
            mcpClientManager.saveConfig(mcpConfig);

            // Refresh MCP client to stop the server
            await mcpClientManager.refresh();

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting MCP server:', error);
            res.status(500).json({ error: 'Failed to delete MCP server' });
        }
    }

    // Workspace API endpoints
    private async getWorkspaces(req: express.Request, res: express.Response) {
        try {
            const includeHiddenTemporary = req.query.includeHiddenTemporary === 'true';
            const workspacesList = databaseService.getAllWorkspaces({ includeHiddenTemporary });

            // Add thread count to each workspace
            const workspacesWithCounts = workspacesList.map(ws => ({
                ...ws,
                threadCount: databaseService.getThreadCountByWorkspaceId(ws.id),
            }));

            res.json(workspacesWithCounts);
        } catch (error) {
            console.error('Error getting workspaces:', error);
            res.status(500).json({ error: 'Failed to get workspaces' });
        }
    }

    private async getWorkspace(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            res.json({
                ...workspace,
                threadCount: databaseService.getThreadCountByWorkspaceId(workspace.id),
            });
        } catch (error) {
            console.error('Error getting workspace:', error);
            res.status(500).json({ error: 'Failed to get workspace' });
        }
    }

    private async createWorkspace(req: express.Request, res: express.Response) {
        try {
            const { path: workspacePath, name, isTemporary } = req.body;

            if (!workspacePath || !name) {
                return res.status(400).json({ error: 'Path and name are required' });
            }

            // Check if workspace with this path already exists
            const existing = databaseService.getWorkspaceByPath(workspacePath);
            if (existing) {
                return res.status(409).json({ error: 'Workspace with this path already exists', workspace: existing });
            }

            const workspace = databaseService.createWorkspace({
                path: workspacePath,
                name,
                isTemporary: isTemporary ?? false,
                showInList: true,
            });

            res.status(201).json(workspace);
        } catch (error) {
            console.error('Error creating workspace:', error);
            res.status(500).json({ error: 'Failed to create workspace' });
        }
    }

    private async updateWorkspace(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            const workspace = databaseService.updateWorkspace(id, updates);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            res.json(workspace);
        } catch (error) {
            console.error('Error updating workspace:', error);
            res.status(500).json({ error: 'Failed to update workspace' });
        }
    }

    private async deleteWorkspace(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            // Check if this is the default workspace
            const defaultWorkspace = databaseService.getOrCreateDefaultWorkspace();
            if (id === defaultWorkspace.id) {
                return res.status(400).json({
                    error: 'Cannot delete the default workspace',
                });
            }

            // Check if any threads are using this workspace
            const threadCount = databaseService.getThreadCountByWorkspaceId(id);
            if (threadCount > 0) {
                return res.status(400).json({
                    error: 'Cannot delete workspace with associated threads',
                    threadCount,
                });
            }

            const success = databaseService.deleteWorkspace(id);

            if (!success) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting workspace:', error);
            res.status(500).json({ error: 'Failed to delete workspace' });
        }
    }

    // Workspace file operations for artifact sidebar
    private async getWorkspaceFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            console.log(`[getWorkspaceFiles] Requested workspace ID: ${id}`);

            // List all workspaces for debugging
            const allWorkspaces = databaseService.getAllWorkspaces();
            console.log(
                `[getWorkspaceFiles] All workspace IDs in DB:`,
                allWorkspaces.map(w => w.id)
            );

            const workspace = databaseService.getWorkspaceById(id);
            console.log(`[getWorkspaceFiles] Workspace found:`, workspace ? 'yes' : 'no');
            if (workspace) {
                console.log(`[getWorkspaceFiles] Workspace path:`, workspace.path);
            }

            if (!workspace) {
                console.log(`[getWorkspaceFiles] Workspace not found in DB: ${id}`);
                return res.status(404).json({ error: 'Workspace not found' });
            }

            console.log(`[getWorkspaceFiles] Building file tree for: ${workspace.path}`);
            const fileTree = await buildFileTree(workspace.path);
            console.log(`[getWorkspaceFiles] File tree built with ${fileTree.length} items`);
            res.json({ files: fileTree, workspacePath: workspace.path });
        } catch (error) {
            console.error('Error getting workspace files:', error);
            res.status(500).json({ error: 'Failed to get workspace files' });
        }
    }

    private async getWorkspaceFileContent(req: express.Request, res: express.Response) {
        try {
            const { id, filePath: rawFilePath } = req.params;

            // In path-to-regexp v8, wildcard {*filePath} returns an array
            const filePath = Array.isArray(rawFilePath) ? rawFilePath.join('/') : rawFilePath;

            if (!filePath) {
                return res.status(400).json({ error: 'File path is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const { content, language } = await getFileContent(workspace.path, filePath);
            res.json({ content, language, path: filePath });
        } catch (error: any) {
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'File not found' });
            }
            if (error.message === 'Path traversal detected') {
                return res.status(403).json({ error: 'Access denied' });
            }
            console.error('Error getting file content:', error);
            res.status(500).json({ error: 'Failed to get file content' });
        }
    }

    // Preview server operations
    private async startPreviewServer(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const info = await previewServerManager.startServer(id, workspace.path);
            res.json(info);
        } catch (error: any) {
            console.error('Error starting preview server:', error);
            res.status(500).json({ error: error.message || 'Failed to start preview server' });
        }
    }

    private async stopPreviewServer(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const stopped = await previewServerManager.stopServer(id);

            if (!stopped) {
                return res.status(404).json({ error: 'No preview server running for this workspace' });
            }

            res.json({ success: true });
        } catch (error) {
            console.error('Error stopping preview server:', error);
            res.status(500).json({ error: 'Failed to stop preview server' });
        }
    }

    private getPreviewServerStatus(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const info = previewServerManager.getServerInfo(id);

            if (!info) {
                return res.json({ status: 'stopped' });
            }

            res.json(info);
        } catch (error) {
            console.error('Error getting preview server status:', error);
            res.status(500).json({ error: 'Failed to get preview server status' });
        }
    }

    private detectProjectType(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const config = previewServerManager.detectProjectType(workspace.path);
            res.json({
                type: config.type,
                command: config.command,
                defaultPort: config.defaultPort,
            });
        } catch (error) {
            console.error('Error detecting project type:', error);
            res.status(500).json({ error: 'Failed to detect project type' });
        }
    }

    // Terminal operations
    private createTerminal(req: express.Request, res: express.Response) {
        try {
            const { workspaceId } = req.body;

            if (!workspaceId) {
                return res.status(400).json({ error: 'workspaceId is required' });
            }

            const workspace = databaseService.getWorkspaceById(workspaceId);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const sessionId = terminalManager.createSession(workspaceId, workspace.path);
            res.json({ sessionId, workspaceId });
        } catch (error) {
            console.error('Error creating terminal:', error);
            res.status(500).json({ error: 'Failed to create terminal' });
        }
    }

    private killTerminal(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const killed = terminalManager.killSession(id);

            if (!killed) {
                return res.status(404).json({ error: 'Terminal session not found' });
            }

            res.json({ success: true });
        } catch (error) {
            console.error('Error killing terminal:', error);
            res.status(500).json({ error: 'Failed to kill terminal' });
        }
    }

    private getTerminalSessions(_req: express.Request, res: express.Response) {
        try {
            const sessions = terminalManager.getAllSessions().map(s => ({
                id: s.id,
                workspaceId: s.workspaceId,
                createdAt: s.createdAt,
            }));
            res.json({ sessions });
        } catch (error) {
            console.error('Error getting terminal sessions:', error);
            res.status(500).json({ error: 'Failed to get terminal sessions' });
        }
    }

    private async getMCPMarketplace(_req: express.Request, res: express.Response) {
        try {
            // Fetch the registry JSON directly
            const registryUrl = 'https://ravitemer.github.io/mcp-registry/registry.json';
            const response = await networkFetch(registryUrl, {
                headers: {
                    'User-Agent': 'Alma-Desktop-App',
                },
            });

            if (!response.ok) {
                throw new Error(`Failed to fetch MCP registry: ${response.status}`);
            }

            const registry = (await response.json()) as {
                version: string;
                generatedAt: number;
                totalServers: number;
                servers: any[];
            };

            res.json({
                servers: registry.servers,
                lastUpdated: new Date(registry.generatedAt).toISOString(),
            });
        } catch (error) {
            console.error('Error fetching MCP marketplace:', error);
            res.status(500).json({ error: 'Failed to fetch MCP marketplace' });
        }
    }

    // MCP Client API methods
    private getMCPClientStatus(_req: express.Request, res: express.Response) {
        try {
            const status = mcpClientManager.getStatus();
            res.json({ servers: status });
        } catch (error) {
            console.error('Error getting MCP client status:', error);
            res.status(500).json({ error: 'Failed to get MCP client status' });
        }
    }

    private getMCPClientTools(_req: express.Request, res: express.Response) {
        try {
            const allTools = mcpClientManager.getAllTools();
            // Format for frontend consumption
            const tools = allTools.map(({ serverName, tool }) => ({
                id: `${toDnsFormat(serverName)}__${tool.name}`,
                serverName,
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
            }));
            res.json({ tools });
        } catch (error) {
            console.error('Error getting MCP client tools:', error);
            res.status(500).json({ error: 'Failed to get MCP client tools' });
        }
    }

    private async refreshMCPClient(_req: express.Request, res: express.Response) {
        try {
            // Refresh MCP client connections from config file
            await mcpClientManager.refresh();
            const status = mcpClientManager.getStatus();

            res.json({ success: true, servers: status });
        } catch (error) {
            console.error('Error refreshing MCP client:', error);
            res.status(500).json({ error: 'Failed to refresh MCP client' });
        }
    }

    private async reconnectMCPServer(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const result = await mcpClientManager.reconnectServer(name);

            if (result.success) {
                const status = mcpClientManager.getStatus();
                res.json({ success: true, servers: status });
            } else {
                res.status(400).json({ success: false, error: result.error });
            }
        } catch (error) {
            console.error('Error reconnecting MCP server:', error);
            res.status(500).json({ error: 'Failed to reconnect MCP server' });
        }
    }

    // Skills API methods
    private async getSkills(_req: express.Request, res: express.Response) {
        try {
            // Ensure skills are loaded
            if (!skillsManager.isInitialized()) {
                await skillsManager.loadSkills();
            }
            const skills = skillsManager.getAllSkills();
            res.json({ skills });
        } catch (error) {
            console.error('Error getting skills:', error);
            res.status(500).json({ error: 'Failed to get skills' });
        }
    }

    private async getSkill(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const skill = skillsManager.getSkillById(id);
            if (!skill) {
                res.status(404).json({ error: 'Skill not found' });
                return;
            }
            res.json(skill);
        } catch (error) {
            console.error('Error getting skill:', error);
            res.status(500).json({ error: 'Failed to get skill' });
        }
    }

    private async updateSkill(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { enabled, sortOrder } = req.body;

            let skill: Skill | null = null;

            if (enabled !== undefined) {
                skill = await skillsManager.updateSkillEnabled(id, enabled);
            }

            if (sortOrder !== undefined) {
                skill = await skillsManager.updateSkillSortOrder(id, sortOrder);
            }

            if (!skill) {
                res.status(404).json({ error: 'Skill not found' });
                return;
            }

            res.json(skill);
        } catch (error) {
            console.error('Error updating skill:', error);
            res.status(500).json({ error: 'Failed to update skill' });
        }
    }

    private async deleteSkill(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = await skillsManager.deleteSkill(id);

            if (!success) {
                res.status(404).json({ error: 'Skill not found or cannot be deleted' });
                return;
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting skill:', error);
            res.status(500).json({ error: 'Failed to delete skill' });
        }
    }

    private async refreshSkills(_req: express.Request, res: express.Response) {
        try {
            const skills = await skillsManager.refresh();
            res.json({ skills });
        } catch (error) {
            console.error('Error refreshing skills:', error);
            res.status(500).json({ error: 'Failed to refresh skills' });
        }
    }

    private getSkillsPath(_req: express.Request, res: express.Response) {
        try {
            // Ensure the directory exists before returning the path
            skillsManager.ensurePersonalSkillsDir();
            const personalPath = skillsManager.getPersonalSkillsPath();
            res.json({ personalPath });
        } catch (error) {
            console.error('Error getting skills path:', error);
            res.status(500).json({ error: 'Failed to get skills path' });
        }
    }

    getPort(): number {
        return this.port;
    }

    // Public methods for accessing prompt apps from main process
    getAllPromptApps() {
        return databaseService.getAllPromptApps();
    }

    getPromptAppById(id: string) {
        return databaseService.getPromptAppById(id);
    }

    updatePromptAppWindowSize(id: string, width: number, height: number) {
        return databaseService.updatePromptAppWindowSize(id, width, height);
    }

    // Whisper model management
    private getWhisperModelPath(modelId: string): string {
        return path.join(this.whisperModelsDir, `ggml-${modelId}.bin`);
    }

    private getWhisperModelUrl(modelId: string): string {
        return `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${modelId}.bin`;
    }

    private async getWhisperModels(_req: express.Request, res: express.Response) {
        try {
            // List all downloaded models
            const files = fs.readdirSync(this.whisperModelsDir);
            const downloadedModels = files.filter(f => f.startsWith('ggml-') && f.endsWith('.bin')).map(f => f.replace('ggml-', '').replace('.bin', ''));

            // Build downloading models map with detailed progress info
            const downloadingModels: Record<
                string,
                {
                    progress: number;
                    downloadedBytes: number;
                    totalBytes: number;
                    speed: number;
                    eta: number; // estimated time remaining in seconds
                }
            > = {};
            for (const [modelId, data] of this.whisperDownloads) {
                const remainingBytes = data.totalBytes - data.downloadedBytes;
                const eta = data.speed > 0 ? remainingBytes / data.speed : 0;
                downloadingModels[modelId] = {
                    progress: data.progress,
                    downloadedBytes: data.downloadedBytes,
                    totalBytes: data.totalBytes,
                    speed: data.speed,
                    eta,
                };
            }

            res.json({
                downloadedModels,
                downloadingModels,
                modelsDir: this.whisperModelsDir,
            });
        } catch (error) {
            console.error('Error getting whisper models:', error);
            res.status(500).json({ error: 'Failed to get whisper models' });
        }
    }

    private async downloadWhisperModel(req: express.Request, res: express.Response) {
        try {
            const { modelId } = req.params;

            // Validate model ID
            const validModels = [
                'tiny',
                'tiny.en',
                'base',
                'base.en',
                'small',
                'small.en',
                'medium',
                'medium.en',
                'large-v1',
                'large-v2',
                'large-v3',
                'large-v3-turbo',
            ];

            if (!validModels.includes(modelId)) {
                return res.status(400).json({ error: `Invalid model ID: ${modelId}` });
            }

            const modelPath = this.getWhisperModelPath(modelId);

            // Check if already downloaded
            if (fs.existsSync(modelPath)) {
                return res.json({ success: true, message: 'Model already downloaded', modelPath });
            }

            // Check if already downloading
            if (this.whisperDownloads.has(modelId)) {
                return res.json({ success: true, message: 'Download already in progress' });
            }

            const modelUrl = this.getWhisperModelUrl(modelId);
            const abortController = new AbortController();

            this.whisperDownloads.set(modelId, {
                progress: 0,
                abortController,
                downloadedBytes: 0,
                totalBytes: 0,
                startTime: Date.now(),
                speed: 0,
            });

            // Start download in background
            this.performWhisperModelDownload(modelId, modelUrl, modelPath, abortController.signal).catch(error => {
                console.error(`Failed to download whisper model ${modelId}:`, error);
                this.whisperDownloads.delete(modelId);
            });

            res.json({ success: true, message: 'Download started' });
        } catch (error) {
            console.error('Error starting whisper model download:', error);
            res.status(500).json({ error: 'Failed to start download' });
        }
    }

    private async performWhisperModelDownload(modelId: string, url: string, destPath: string, signal: AbortSignal): Promise<void> {
        const tempPath = destPath + '.tmp';

        try {
            const response = await networkFetch(url, {
                signal,
                headers: {
                    'User-Agent': 'Alma-Desktop-App',
                },
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            const contentLength = response.headers.get('content-length');
            const totalSize = contentLength ? parseInt(contentLength, 10) : 0;

            // Update total size in download info
            const downloadInfo = this.whisperDownloads.get(modelId);
            if (downloadInfo) {
                downloadInfo.totalBytes = totalSize;
            }

            const fileStream = fs.createWriteStream(tempPath);
            const reader = response.body?.getReader();

            if (!reader) {
                throw new Error('No response body');
            }

            let downloadedSize = 0;
            let lastSpeedCalcTime = Date.now();
            let lastSpeedCalcBytes = 0;
            const SPEED_CALC_INTERVAL = 500; // Calculate speed every 500ms

            // eslint-disable-next-line no-constant-condition
            while (true) {
                const { done, value } = await reader.read();

                if (done) break;

                if (signal.aborted) {
                    reader.cancel();
                    fileStream.close();
                    if (fs.existsSync(tempPath)) {
                        fs.unlinkSync(tempPath);
                    }
                    throw new Error('Download aborted');
                }

                fileStream.write(Buffer.from(value));
                downloadedSize += value.length;

                const currentInfo = this.whisperDownloads.get(modelId);
                if (currentInfo) {
                    // Update downloaded bytes
                    currentInfo.downloadedBytes = downloadedSize;

                    // Calculate progress
                    if (totalSize > 0) {
                        currentInfo.progress = (downloadedSize / totalSize) * 100;
                    }

                    // Calculate speed periodically
                    const now = Date.now();
                    const timeDiff = now - lastSpeedCalcTime;
                    if (timeDiff >= SPEED_CALC_INTERVAL) {
                        const bytesDiff = downloadedSize - lastSpeedCalcBytes;
                        currentInfo.speed = (bytesDiff / timeDiff) * 1000; // bytes per second
                        lastSpeedCalcTime = now;
                        lastSpeedCalcBytes = downloadedSize;
                    }
                }
            }

            fileStream.close();

            // Wait for file stream to close
            await new Promise<void>((resolve, reject) => {
                fileStream.on('close', resolve);
                fileStream.on('error', reject);
            });

            // Rename temp file to final path
            fs.renameSync(tempPath, destPath);

            console.log(`Whisper model ${modelId} downloaded successfully to ${destPath}`);
        } catch (error) {
            // Clean up temp file on error
            if (fs.existsSync(tempPath)) {
                fs.unlinkSync(tempPath);
            }
            throw error;
        } finally {
            this.whisperDownloads.delete(modelId);
        }
    }

    private async deleteWhisperModel(req: express.Request, res: express.Response) {
        try {
            const { modelId } = req.params;
            const modelPath = this.getWhisperModelPath(modelId);

            // Cancel if currently downloading
            const downloadInfo = this.whisperDownloads.get(modelId);
            if (downloadInfo) {
                downloadInfo.abortController.abort();
                this.whisperDownloads.delete(modelId);
            }

            // Delete the file if it exists
            if (fs.existsSync(modelPath)) {
                fs.unlinkSync(modelPath);
                res.json({ success: true, message: 'Model deleted' });
            } else {
                res.status(404).json({ error: 'Model not found' });
            }
        } catch (error) {
            console.error('Error deleting whisper model:', error);
            res.status(500).json({ error: 'Failed to delete model' });
        }
    }

    // Public method to get whisper models directory
    getWhisperModelsDir(): string {
        return this.whisperModelsDir;
    }
}
