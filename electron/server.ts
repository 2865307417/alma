/* eslint-disable @typescript-eslint/no-explicit-any */
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import { app } from 'electron';
import { getAppInfo, checkForUpdatesManually, downloadUpdate, quitAndInstall } from './auto-updater';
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
import { createACPProvider, acpTools } from '@mcpc-tech/acp-ai-provider';
import {
    streamText,
    generateText,
    generateImage,
    UIMessage,
    convertToModelMessages,
    readUIMessageStream,
    ModelMessage,
    FilePart,
    TextPart,
    UserContent,
    stepCountIs,
    hasToolCall,
    isToolUIPart,
    LanguageModelUsage,
    wrapLanguageModel,
    LanguageModel,
    SystemModelMessage,
    UserModelMessage,
    type TextStreamPart,
    type ToolSet,
    type StepResult,
} from 'ai';
import { hermesToolMiddleware } from '@ai-sdk-tool/parser';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import net from 'net';
import { handleResponsesApiRequest, type ProxyOptions } from './responses-api';
import { handleAnthropicApiRequest } from './anthropic-api';
import { handleAnthropicApiViaGoogle } from './google-anthropic-proxy';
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
import { isMCPStdioConfig, isMCPRemoteConfig, getEmbeddingSdkType } from './database-schema';
import { builtInTools, type BuiltInToolSet } from './tools/builtInTools';
import { getPluginToolsForAISDK, isPluginToolId, getPluginToolForAISDK } from './tools/pluginTools';
import { toolHooksContext, wrapToolsWithHooks } from './tools/toolHooks';
import { setTodoChangeCallback, setCurrentThreadId, type TodoState, writeTodos, getTodos } from './tools/todoState';
import { enterPlanMode, exitPlanMode, getPlanModeState } from './tools/planState';
import { setCreateThreadBroadcastCallback } from './tools/createThread';
import { setDeleteThreadBroadcastCallback } from './tools/deleteThread';
import { setCurrentModelContext, clearCurrentModelContext } from './tools/modelRegistry';
import { setSubagentContextForThread, clearSubagentContextForThread, type SubagentRuntimeContext } from './tools/subagentContext';
import { setBashStreamingContextForThread, clearBashStreamingContextForThread, type BashStreamingContext } from './tools/bashStreamingContext';
import { killAllForegroundProcesses } from './tools/shellManager';
import type { SubagentStreamPayload, SubagentMessageAddedPayload, SubagentStreamEventType, ToolOutputStreamingDelta } from './streaming-delta-types';
import { runWithWorkspaceAsync } from './tools/utils';
import { getSnapshotService } from './snapshotService';
import { resolveWindowsAcpCommand } from './acp-utils';
import { ARTIFACTS_SYSTEM_PROMPT } from './artifacts-prompt';
import { performance } from 'node:perf_hooks';
import fontList from 'font-list';
import { parse as bestEffortJsonParse } from 'best-effort-json-parser';
import { networkFetch, invalidateNetworkSettingsCache, testProxyConnection, normalizeProxySettings, wrapFetchWithProxy } from './network';
import {
    getModelCapabilitiesForApi,
    getModelCapabilitiesWithOverrides,
    getModelCapabilitiesWithOverridesSync,
    supportsImageOutput,
    supportsReasoning,
    supportsFunctionCalling,
    initializeCapabilitiesCache,
    isCapabilitiesCacheReady,
    calculateCost,
    type ModelCapabilities,
} from './model-capabilities';
import { getEffectiveToolModel, getMemoryToolModel } from './tool-model';
import { parseModelString, extractModelId } from './model-utils';
import { getProviderTypeById, getAIModelByProviderId, getUnifiedProvider } from './ai-model';
import { analyzeToolsForMessage, type ToolAnalysisProgress, type ContextMessage, type AnalyzableToolKey, ALL_ANALYZABLE_TOOL_KEYS } from './tool-analysis';
import { analyzeSkillsForMessage, type SkillAnalysisProgress, skillsToSkillInfo } from './skill-analysis';
import { generateSuggestionsWithToolModel } from './suggestion-generator';
import { mcpClientManager, toDnsFormat } from './mcp-client';
import { mcpOAuthManager } from './mcp-oauth-service';
import { skillsManager, type Skill } from './skills/skillsManager';
import { pluginManager } from './plugins';
import { hooksManager } from './hooks/hooksManager';
import { themeManager } from './plugins/themeManager';
import { MessageBridge } from './channels/message-bridge';
import { DiscordBridge } from './channels/discord-bridge';
import { FeishuBridge } from './channels/feishu-bridge';
import { channelMappingService } from './channels/channel-mapping';
import { HeartbeatService } from './services/heartbeatService';
import { CronService } from './services/cronService';
import { ThreadArchiver } from './services/threadArchiver';
import { pluginHooks } from './plugins/hooks';
import { setStatusBarCommandExecutor } from './plugins/statusBarManager';
import { executeCommand } from './plugins/context';
import { providerRegistry } from './plugins/providerRegistry';
import { copilotService, COPILOT_REQUEST_HEADERS } from './copilot-service';
import { claudeSubscriptionService } from './claude-subscription-service';
import { workspaceFileWatcher, buildFileTree, getFileContent, touchFile, type FileChangeEvent } from './fileWatcher';
import { terminalManager } from './terminalManager';
import { previewServerManager } from './previewServerManager';
import { bunRuntime } from './bunRuntime';
import * as gitService from './gitService';
import * as worktrunkService from './worktrunkService';
import * as githubService from './githubService';
import * as conflictResolver from './conflictResolver';
import { acpSessionManager, type ACPSessionConfig, type ACPToolExecutionResult } from './acp-session-manager';
import { bunSandbox, type BunExecutionConfig } from './bunSandbox';
import { shouldCompact, estimateTotalContextTokens, isOverflow, type TokenUsage, OUTPUT_TOKEN_MAX } from './token-counter';
import { compactContext, fallbackCompaction, compactModelMessages, type CompactionResult } from './context-compactor';
import { getModelCapabilities, getModelPricing, getModelPricingSync } from './model-capabilities';
import { generateApiSpec } from './api-spec-generator';
import { uniqueNamesGenerator, adjectives, animals } from 'unique-names-generator';

const AUTO_TOOL_SELECTION = '__auto__';
const AUTO_SKILL_SELECTION = '__auto_skill__';

const MAX_AUTONOMOUS_TOOL_STEPS = 100;

// Stream resilience constants
const STREAM_INACTIVITY_TIMEOUT_MS = 60_000; // 60 seconds with no data → abort
const MAX_GENERATION_TIME_MS = 10 * 60 * 1000; // 10 minutes max generation time (watchdog)
const GENERATION_RETRY_MAX = 3;
const GENERATION_RETRY_BASE_DELAY_MS = 1000;

/**
 * Wraps an async iterable with an inactivity timeout.
 * If no item is yielded within `timeoutMs`, the provided AbortController is aborted
 * and a timeout error is thrown.
 */
async function* withInactivityTimeout<T>(source: AsyncIterable<T>, timeoutMs: number, abortController: AbortController, label: string): AsyncGenerator<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;

    const resetTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timedOut = true;
            console.error(`[StreamTimeout] ${label}: No data received for ${timeoutMs}ms, aborting stream`);
            abortController.abort();
        }, timeoutMs);
    };

    try {
        resetTimer();
        for await (const item of source) {
            if (timedOut) break;
            resetTimer();
            yield item;
        }
    } finally {
        if (timer) clearTimeout(timer);
    }

    if (timedOut) {
        throw new Error('STREAM_INACTIVITY_TIMEOUT');
    }
}

/**
 * Check if an error is retryable (network errors, rate limits, server errors).
 */
function isRetryableError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message || '';
    // Rate limit
    if (msg.includes('429') || msg.toLowerCase().includes('rate limit')) return true;
    // Server errors
    if (msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504')) return true;
    // Network errors
    if (msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT') || msg.includes('fetch failed') || msg.includes('network')) return true;
    // Stream timeout (our own)
    if (msg === 'STREAM_INACTIVITY_TIMEOUT') return true;
    // Check for status code on the error object
    const statusCode = (error as any).statusCode ?? (error as any).status;
    if (statusCode === 429 || statusCode === 500 || statusCode === 502 || statusCode === 503 || statusCode === 504) return true;
    return false;
}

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

/**
 * Race a promise against a timeout. Returns undefined if timeout expires.
 */
const withTimeout = <T>(promiseLike: PromiseLike<T>, timeoutMs: number): Promise<T | undefined> => {
    return Promise.race([Promise.resolve(promiseLike), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), timeoutMs))]);
};

/**
 * Debug helper: Check for duplicate toolCallIds in UIMessage(s) and log details.
 * Returns true if duplicates are found.
 */
const debugCheckDuplicateToolCallIds = (context: string, messages: UIMessage | UIMessage[]): boolean => {
    const messageArray = Array.isArray(messages) ? messages : [messages];
    const allToolCallIds: { id: string; toolName: string; messageIndex: number }[] = [];

    messageArray.forEach((msg, msgIndex) => {
        if (msg.role === 'assistant' && msg.parts) {
            for (const part of msg.parts) {
                const toolPart = part as { toolCallId?: string; toolName?: string; type?: string };
                if (toolPart.toolCallId && toolPart.type?.startsWith('tool-')) {
                    allToolCallIds.push({
                        id: toolPart.toolCallId,
                        toolName: toolPart.toolName || toolPart.type,
                        messageIndex: msgIndex,
                    });
                }
            }
        }
    });

    // Check for duplicates
    const idCounts = new Map<string, typeof allToolCallIds>();
    for (const item of allToolCallIds) {
        const existing = idCounts.get(item.id) || [];
        existing.push(item);
        idCounts.set(item.id, existing);
    }

    const duplicates = Array.from(idCounts.entries()).filter(([, items]) => items.length > 1);
    if (duplicates.length > 0) {
        console.error(`[DEBUG:${context}] ⚠️ DUPLICATE toolCallIds detected!`);
        for (const [id, items] of duplicates) {
            console.error(`  - id="${id}" appears ${items.length} times:`);
            for (const item of items) {
                console.error(`    - messageIndex=${item.messageIndex}, toolName=${item.toolName}`);
            }
        }
        return true;
    }
    return false;
};

/**
 * Normalizes UIMessage tool parts for conversion to model messages.
 * The AI SDK's convertToModelMessages doesn't support 'input-streaming' or 'input-available' states.
 * These states occur when tool input is incomplete or ready but the tool hasn't executed yet.
 * This function converts such tool parts to 'output-error' state to indicate interrupted execution.
 *
 * Additionally, this function ensures all toolCallIds are unique across the entire conversation.
 * Some providers may return duplicate tool_use ids (e.g., when Claude returns multiple parallel
 * tool calls with the same id), which causes Anthropic API to reject the request with
 * "tool_use ids must be unique" error.
 */
const normalizeMessagesForConversion = (messages: UIMessage[]): UIMessage[] => {
    // Track used toolCallIds across all messages to detect duplicates
    const usedToolCallIds = new Set<string>();
    let duplicateCounter = 0;

    return messages.map(message => {
        if (!message.parts || message.role !== 'assistant') {
            return message;
        }

        const normalizedParts = message.parts
            .map(part => {
                // Check if this is a tool part that needs normalization
                if (isToolUIPart(part)) {
                    const toolPart = part as any;
                    const state = toolPart.state;
                    let modifiedPart = toolPart;

                    // Ensure unique toolCallId
                    if (toolPart.toolCallId) {
                        if (usedToolCallIds.has(toolPart.toolCallId)) {
                            // Duplicate detected! Generate unique id
                            duplicateCounter++;
                            const uniqueId = `${toolPart.toolCallId}_dup_${duplicateCounter}`;
                            console.warn(`[normalizeMessagesForConversion] Duplicate toolCallId detected: ${toolPart.toolCallId}, using ${uniqueId} instead`);
                            modifiedPart = { ...toolPart, toolCallId: uniqueId };
                        }
                        usedToolCallIds.add(modifiedPart.toolCallId);
                    }

                    // Convert incomplete tool states to output-error
                    if (state === 'input-streaming' || state === 'input-available') {
                        return {
                            ...modifiedPart,
                            state: 'output-error',
                            errorText: 'Tool execution was interrupted',
                        };
                    }

                    return modifiedPart;
                }
                return part;
            })
            // Filter out empty text parts to avoid "text content blocks must be non-empty" error
            // This can happen when assistant message only has tool_use without any text content
            .filter(part => {
                if (part.type === 'text') {
                    const textPart = part as { text?: string };
                    // Remove text parts that are empty or only whitespace
                    return textPart.text && textPart.text.trim().length > 0;
                }
                return true;
            });

        return {
            ...message,
            parts: normalizedParts,
        };
    });
};

/**
 * Cache control options for different providers.
 * Reference: opencode's implementation in transform.ts
 */
const PROMPT_CACHE_PROVIDER_OPTIONS: Record<string, Record<string, any>> = {
    anthropic: {
        cacheControl: { type: 'ephemeral' },
    },
    openrouter: {
        cacheControl: { type: 'ephemeral' },
    },
    bedrock: {
        cachePoint: { type: 'default' },
    },
    openaiCompatible: {
        cache_control: { type: 'ephemeral' },
    },
    copilot: {
        copilot_cache_control: { type: 'ephemeral' },
    },
};

/** Providers that support explicit prompt caching markers. */
const CACHE_SUPPORTED_PROVIDERS = ['anthropic', 'openrouter', 'aihubmix', 'custom', 'deepseek', 'copilot'];

/** Providers that require message-level (not content-level) providerOptions for caching. */
const MESSAGE_LEVEL_CACHE_PROVIDERS = ['anthropic', 'bedrock'];

/**
 * Deep-merge two objects (one level deep for providerOptions).
 */
function deepMergeProviderOptions(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
    const result = { ...target };
    for (const key of Object.keys(source)) {
        if (key in result && typeof result[key] === 'object' && typeof source[key] === 'object') {
            result[key] = { ...result[key], ...source[key] };
        } else {
            result[key] = source[key];
        }
    }
    return result;
}

/**
 * Apply prompt caching markers to messages for supported providers.
 * This enables ephemeral caching on the first 2 system messages and the last 2 non-system messages.
 * Reference: opencode's applyCaching function in transform.ts
 *
 * @param msgs - The model messages to apply caching to
 * @param providerType - The provider type (anthropic, openrouter, custom, aihubmix, etc.)
 * @returns The messages with cache control markers applied
 */
const applyCaching = (msgs: ModelMessage[], providerType: string): ModelMessage[] => {
    if (!CACHE_SUPPORTED_PROVIDERS.includes(providerType)) {
        return msgs;
    }

    // Get first 2 system messages and last 2 non-system messages
    const systemMessages = msgs.filter(msg => msg.role === 'system').slice(0, 2);
    const nonSystemMessages = msgs.filter(msg => msg.role !== 'system');
    const finalMessages = nonSystemMessages.slice(-2);

    // Combine and deduplicate
    const messagesToCache = new Set([...systemMessages, ...finalMessages]);

    for (const msg of messagesToCache) {
        // For anthropic/bedrock, apply cache control at message level
        // For other providers, apply at content level if array content exists
        const useMessageLevel = MESSAGE_LEVEL_CACHE_PROVIDERS.some(p => providerType === p || providerType.includes(p));
        const shouldUseContentOptions = !useMessageLevel && Array.isArray(msg.content) && msg.content.length > 0;

        if (shouldUseContentOptions) {
            const lastContent = msg.content[msg.content.length - 1];
            if (lastContent && typeof lastContent === 'object') {
                (lastContent as any).providerOptions = deepMergeProviderOptions((lastContent as any).providerOptions ?? {}, PROMPT_CACHE_PROVIDER_OPTIONS);
                continue;
            }
        }

        // Apply at message level
        (msg as any).providerOptions = deepMergeProviderOptions((msg as any).providerOptions ?? {}, PROMPT_CACHE_PROVIDER_OPTIONS);
    }

    return msgs;
};

/**
 * Build system prompt as SystemModelMessage[] with cache control providerOptions.
 * This is critical for prompt caching: when system is passed as a plain string to streamText(),
 * the AI SDK creates system messages WITHOUT providerOptions, so providers like Anthropic
 * never receive cache_control on the system prompt.
 *
 * By passing SystemModelMessage[] instead, the providerOptions (including cache control)
 * are preserved and sent to the provider API.
 *
 * @param systemPrompt - The system prompt text
 * @param providerType - The provider type for cache control
 * @returns SystemModelMessage[] with cache control markers, or the raw string for unsupported providers
 */
const buildSystemWithCacheControl = (systemPrompt: string, providerType: string): string | SystemModelMessage[] => {
    if (!CACHE_SUPPORTED_PROVIDERS.includes(providerType)) {
        return systemPrompt;
    }

    // Split system prompt into 2 parts for better cache granularity:
    // Part 1: Base identity + date (very stable across requests)
    // Part 2: Feature guidance (stable per thread/session)
    // This mirrors opencode's 2-part system prompt strategy.
    const parts: string[] = [];
    const lines = systemPrompt.split('\n');

    // Find the split point: after the base identity block (first empty line or after SYSTEM INFO)
    let splitIndex = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('SYSTEM INFO')) {
            // Include the SYSTEM INFO line in part 1, split after it
            splitIndex = i + 1;
            break;
        }
    }

    if (splitIndex > 0 && splitIndex < lines.length) {
        parts.push(lines.slice(0, splitIndex).join('\n'));
        parts.push(lines.slice(splitIndex).join('\n'));
    } else {
        // Can't find a good split point, use the whole prompt as one part
        parts.push(systemPrompt);
    }

    return parts
        .filter(p => p.trim().length > 0)
        .map(content => ({
            role: 'system' as const,
            content,
            providerOptions: PROMPT_CACHE_PROVIDER_OPTIONS,
        }));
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
            argsText: string; // Accumulated JSON text for streaming tool input
            state: 'input-streaming' | 'input-available' | 'output-available' | 'output-error';
            output?: any;
            error?: string;
            partIndex: number;
            providerExecuted?: boolean;
            originalPartId?: string; // Original part.id for matching subsequent events
        }
    >();

    // Track used toolCallIds to detect duplicates
    const usedToolCallIds = new Set<string>();
    // Map from original part.id to the toolCallId we actually used (for duplicate handling)
    const partIdToToolCallId = new Map<string, string>();
    // Counter for generating unique suffixes
    let duplicateCounter = 0;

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

    // Helper to find a tool by id (either part.id or toolCallId), handling duplicate id cases
    // When duplicate ids are detected, we store tools with unique toolCallIds.
    // This function tries:
    // 1. Direct lookup in toolCalls Map (works for unique ids or already-mapped ids)
    // 2. Lookup via partIdToToolCallId mapping (for original duplicate ids)
    const findToolById = (id: string) => {
        // First try direct lookup
        let tool = toolCalls.get(id);
        if (tool) return tool;
        // If not found, try using the mapped toolCallId (for duplicate handling)
        const mappedId = partIdToToolCallId.get(id);
        if (mappedId) {
            tool = toolCalls.get(mappedId);
        }
        return tool;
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

                case 'text-delta': {
                    // Handle id mismatch - ACP provider may send text-delta with different id
                    if (currentTextId !== part.id) {
                        // Flush any existing text and start new segment with this id
                        flushCurrentText();
                        currentTextId = part.id;
                        currentTextContent = '';
                    }
                    // ACP SDK sends 'delta' property, AI SDK expects 'text' property
                    // Handle both for compatibility
                    const textDelta = part.text ?? (part as unknown as { delta?: string }).delta ?? '';
                    currentTextContent += textDelta;
                    yield buildUIMessage();
                    break;
                }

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

                case 'reasoning-delta': {
                    if (currentReasoningId === part.id) {
                        // ACP SDK sends 'delta' property, AI SDK expects 'text' property
                        // Handle both for compatibility
                        const reasoningDelta = part.text ?? (part as unknown as { delta?: string }).delta ?? '';
                        currentReasoningContent += reasoningDelta;
                        yield buildUIMessage();
                    }
                    break;
                }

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

                    // Generate unique toolCallId to avoid duplicate id errors from Anthropic API
                    // Some providers (e.g., ACP) may return multiple tool_use blocks with the same id
                    let toolCallId = part.id;
                    if (usedToolCallIds.has(part.id)) {
                        // Duplicate detected! Generate unique id by appending counter
                        duplicateCounter++;
                        toolCallId = `${part.id}_dup_${duplicateCounter}`;
                        console.warn(`[processACPFullStream] Duplicate tool_use id detected: ${part.id}, using ${toolCallId} instead`);
                    }
                    usedToolCallIds.add(toolCallId);
                    // Record the mapping from original part.id to the toolCallId we're using
                    // This allows subsequent events to find the correct tool
                    partIdToToolCallId.set(part.id, toolCallId);

                    const toolPartIndex = parts.length;
                    parts.push({
                        type: `tool-${part.toolName}`,
                        toolCallId: toolCallId,
                        toolName: part.toolName,
                        input: {},
                        state: 'input-streaming',
                        ...(part.providerExecuted !== undefined ? { providerExecuted: part.providerExecuted } : {}),
                    } as unknown as UIPart);

                    toolCalls.set(toolCallId, {
                        type: `tool-${part.toolName}`,
                        toolCallId: toolCallId,
                        toolName: part.toolName,
                        args: {},
                        argsText: '', // Initialize for accumulating JSON text
                        state: 'input-streaming',
                        partIndex: toolPartIndex,
                        providerExecuted: part.providerExecuted,
                        originalPartId: part.id,
                    });
                    yield buildUIMessage();
                    break;
                }

                case 'tool-input-delta': {
                    const tool = findToolById(part.id);
                    if (tool) {
                        tool.state = 'input-streaming';

                        // Accumulate JSON text from delta
                        const delta = (part as any).delta as string;
                        if (delta) {
                            tool.argsText += delta;

                            // Try to parse accumulated JSON text using best-effort parser
                            try {
                                const partialArgs = bestEffortJsonParse(tool.argsText);
                                if (partialArgs && typeof partialArgs === 'object') {
                                    // ACP may wrap args in {toolCallId, toolName, args} format
                                    // Extract the actual args if wrapped
                                    const actualArgs = partialArgs.args && typeof partialArgs.args === 'object' ? partialArgs.args : partialArgs;
                                    tool.args = actualArgs;
                                    // Update the input in parts array for StreamingDeltaTracker
                                    if (parts[tool.partIndex]) {
                                        (parts[tool.partIndex] as any).input = actualArgs;
                                    }
                                }
                            } catch {
                                // Ignore parse errors during streaming, continue accumulating
                            }
                        }

                        // Update the part state in parts array
                        if (parts[tool.partIndex]) {
                            (parts[tool.partIndex] as any).state = 'input-streaming';
                        }
                        yield buildUIMessage();
                    }
                    break;
                }

                case 'tool-input-end': {
                    const tool = findToolById(part.id);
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
                    const tool = findToolById(part.toolCallId);
                    if (tool) {
                        // AI SDK uses 'input' for tool arguments
                        const rawInput = (part as any).input ?? (part as any).args ?? {};
                        // ACP may wrap args in {toolCallId, toolName, args} format
                        // Extract the actual args if wrapped
                        const toolInput = rawInput.args && typeof rawInput.args === 'object' ? rawInput.args : rawInput;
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
                    const tool = findToolById(part.toolCallId);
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
                    const tool = findToolById(part.toolCallId);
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
                    // Re-throw the error so it can be caught by the outer try-catch
                    // and broadcasted to the frontend via WebSocket
                    throw part.error;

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
                // Send delta when output changes OR when state changes (even without output)
                // This ensures tool state transitions (input-streaming -> input-available -> output-available) are captured
                if (prev.state !== curr.state || (prevOutput !== currOutput && curr.output !== undefined)) {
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
    private skillsSyncClients = new Set<WebSocket>();
    private mcpResourcesSyncClients = new Set<WebSocket>();
    private activeGenerations = new Map<string, AbortController>();
    // Mutex lock for settings operations to prevent race conditions
    private settingsLock: Promise<void> = Promise.resolve();
    // Cache for usage stats to avoid recomputing on every request
    private usageStatsCache: { data: any; timestamp: number; key: string } | null = null;
    private static USAGE_STATS_CACHE_TTL = 60000; // 60 seconds
    // Thread diff stats cache is now persisted in the database (via databaseService.getThreadDiffStatsCache/setThreadDiffStatsCache)
    // Background migration state
    private usageMigrationRunning = false;
    private subagentAccumulators = new Map<
        string,
        {
            message: { id: string; role: 'assistant'; parts: any[] };
            parentToolCallId: string;
            lastSeq: number;
        }
    >();
    private messageBridge: MessageBridge | null = null;
    private discordBridge: DiscordBridge | null = null;
    private feishuBridge: FeishuBridge | null = null;

    /** Detect platform for a chatId by checking channel_mappings */
    private detectPlatformForChatId(chatId: string): 'telegram' | 'discord' | 'feishu' {
        try {
            const sqlite = databaseService.getSqlite();
            if (sqlite) {
                const row = sqlite.prepare('SELECT platform FROM channel_mappings WHERE external_chat_id = ? AND is_active = 1 LIMIT 1').get(chatId) as
                    | { platform: string }
                    | undefined;
                if (row?.platform === 'discord') return 'discord';
                if (row?.platform === 'feishu') return 'feishu';
            }
        } catch {
            // ignore lookup errors
        }
        return 'telegram';
    }
    private heartbeatService: HeartbeatService | null = null;
    private cronService: CronService | null = null;
    private threadArchiver: ThreadArchiver | null = null;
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
        this.setupTodoManager();
        this.setupMCPResourcesSync();
        this.setupACPToolCallUpdateHandler();
        this.setupThreadToolBroadcasts();
    }

    /**
     * Acquire a lock for settings operations to prevent race conditions.
     * Returns a release function that must be called when done.
     */
    private async acquireSettingsLock(): Promise<() => void> {
        // Wait for any existing lock to be released
        await this.settingsLock;

        // Create a new lock
        let release: () => void;
        this.settingsLock = new Promise<void>(resolve => {
            release = resolve;
        });

        return release!;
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
     * Setup the todo manager callbacks to broadcast todo updates via WebSocket.
     */
    private setupTodoManager(): void {
        setTodoChangeCallback((state: TodoState) => {
            this.broadcastThreadSync('todo_update', state);
            console.log(`[TodoWrite] Broadcasting todo update: ${state.todos.length} todos for thread ${state.threadId}`);
        });
    }

    /**
     * Setup thread tool broadcast callbacks so CreateThread/DeleteThread notify the frontend sidebar.
     */
    private setupThreadToolBroadcasts(): void {
        setCreateThreadBroadcastCallback((event: string, data: any) => {
            this.broadcastThreadSync(event, data);
        });
        setDeleteThreadBroadcastCallback((event: string, data: any) => {
            this.broadcastThreadSync(event, data);
        });
    }

    /**
     * Setup the MCP resources sync callbacks to broadcast resource updates via WebSocket.
     */
    private setupMCPResourcesSync(): void {
        // When resource list changes on a server
        mcpClientManager.on('resources_changed', (data: { serverName: string }) => {
            this.broadcastMCPResourcesSync('resources_list_changed', data);
            console.log(`[MCP Resources] Broadcasting resources_list_changed for server: ${data.serverName}`);
        });

        // When a subscribed resource is updated
        mcpClientManager.on('resource_updated', (data: { serverName: string; uri: string }) => {
            this.broadcastMCPResourcesSync('resource_updated', data);
            console.log(`[MCP Resources] Broadcasting resource_updated: ${data.uri} on server: ${data.serverName}`);
        });
    }

    /**
     * Broadcast a message to all MCP resources sync WebSocket clients.
     */
    private broadcastMCPResourcesSync(type: string, data: any): void {
        const message = JSON.stringify({
            type,
            data,
            timestamp: new Date().toISOString(),
        });

        this.mcpResourcesSyncClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    /**
     * Setup the ACP tool call update handler to update tool state in database.
     * This is needed for ACP providers where tool execution happens internally.
     */
    private setupACPToolCallUpdateHandler(): void {
        acpSessionManager.setToolExecutionResultCallback((result: ACPToolExecutionResult) => {
            this.handleACPToolExecutionResult(result);
        });
    }

    /**
     * Handle ACP tool_call_update session update.
     * Updates the tool part state in the message and broadcasts the update.
     */
    private handleACPToolExecutionResult(result: ACPToolExecutionResult): void {
        try {
            const { toolCallId, output, isError, status, threadId } = result;

            // Only process completed or failed tool calls
            if (status !== 'completed' && status !== 'failed') {
                return;
            }

            // Find the message containing this tool call
            const messages = databaseService.getMessagesByThreadId(threadId);
            for (const dbMessage of messages) {
                const parts = (dbMessage.message.parts || []) as UIPart[];
                const toolPartIndex = parts.findIndex(
                    (part: UIPart) => part && typeof part === 'object' && 'toolCallId' in part && (part as any).toolCallId === toolCallId
                );

                if (toolPartIndex === -1) {
                    continue;
                }

                // Update the tool part state
                const toolPart = parts[toolPartIndex] as any;
                toolPart.output = output;
                toolPart.state = isError ? 'output-error' : 'output-available';

                // Save updated message
                const updatedUIMessage: UIMessage = {
                    ...dbMessage.message,
                    parts,
                };
                databaseService.updateMessageContent(dbMessage.id, updatedUIMessage);

                console.log(`[ACP] Updated tool state for ${toolCallId} to ${toolPart.state}`);

                // Broadcast the message update
                const updatedMessage = databaseService.getMessageById(dbMessage.id);
                if (updatedMessage) {
                    this.broadcastThreadSync('message_updated', updatedMessage);
                }
                return;
            }

            console.warn(`[ACP] Tool part not found for toolCallId: ${toolCallId}`);
        } catch (error) {
            console.error('[ACP] Error handling tool call update:', error);
        }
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
     * Uses gallery_images cache to avoid re-creating files on every request.
     */
    private extractAndPersistImages(message: import('./database-sqlite').ChatMessage): import('./database-sqlite').ChatMessage {
        const parts = message.message?.parts;
        if (!parts) return message;

        let modified = false;
        let imageIndex = 0;
        const newParts = parts.map(part => {
            if (part.type === 'file') {
                const filePart = part as { type: 'file'; url?: string; mediaType?: string };
                if (filePart.mediaType?.includes('image')) {
                    const currentImageIndex = imageIndex++;

                    // Check gallery_images cache first
                    const cacheId = `${message.id}-${currentImageIndex}`;
                    const cached = databaseService.getGalleryImageByIdCached(cacheId);
                    if (cached?.filePath && fs.existsSync(cached.filePath)) {
                        // Use cached file path
                        const filename = path.basename(cached.filePath);
                        modified = true;
                        return {
                            ...filePart,
                            url: `http://localhost:${this.port}/api/gallery/cache/${filename}`,
                        };
                    }

                    // No cache, check if it's a base64 URL that needs conversion
                    if (filePart.url?.startsWith('data:')) {
                        const base64Match = filePart.url.match(/^data:[^;]+;base64,(.+)$/);
                        if (base64Match) {
                            const base64Data = base64Match[1];
                            const ext = filePart.mediaType.split('/')[1] || 'png';
                            // Use stable filename based on message ID and image index
                            const stableFilename = `${message.id}-${currentImageIndex}.${ext}`;
                            const stableFilePath = path.join(this.galleryCacheDir, stableFilename);

                            // Only write if file doesn't exist
                            if (!fs.existsSync(stableFilePath)) {
                                fs.writeFileSync(stableFilePath, Buffer.from(base64Data, 'base64'));
                            }

                            modified = true;
                            return {
                                ...filePart,
                                url: `http://localhost:${this.port}/api/gallery/cache/${stableFilename}`,
                            };
                        }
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

    /**
     * Check if an error is a token/context limit exceeded error
     * These errors indicate the request was too large for the model's context window
     */
    private isTokenLimitError(error: unknown): boolean {
        if (!error) return false;

        const errorString = this.formatGenerationError(error).toLowerCase();

        // Common patterns for context/token limit errors across different providers
        const tokenLimitPatterns = [
            'context length exceeded',
            'context_length_exceeded',
            'maximum context length',
            'max_tokens',
            'token limit',
            'tokens exceed',
            'input is too long',
            'request too large',
            'prompt is too long',
            'exceeds the model',
            'reduce the length',
            'reduce your prompt',
            'too many tokens',
            'content_too_large',
            'request_too_large',
            'max_context_length',
            'input_too_long',
        ];

        return tokenLimitPatterns.some(pattern => errorString.includes(pattern));
    }

    private setupMiddleware() {
        this.app.use(cors());
        // Increase payload size limit for image uploads (50MB)
        this.app.use(express.json({ limit: '50mb' }));
        this.app.use(express.urlencoded({ limit: '50mb', extended: true }));
        // Serve persisted gallery binaries with timing logs
        fs.mkdirSync(this.galleryCacheDir, { recursive: true });
        this.app.use(
            '/api/gallery/cache',
            (req, res, next) => {
                const start = Date.now();
                const filePath = path.join(this.galleryCacheDir, req.path);
                const fileSize = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
                console.log(`[Gallery] START ${req.path} (${(fileSize / 1024 / 1024).toFixed(2)} MB)`);
                res.on('finish', () => {
                    console.log(`[Gallery] END ${req.path} - ${Date.now() - start}ms`);
                });
                next();
            },
            express.static(this.galleryCacheDir, {
                maxAge: '1d', // Cache for 1 day
                etag: true,
                lastModified: true,
            })
        );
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
        this.app.post('/api/providers/:id/authenticate', this.authenticatePluginProvider.bind(this));
        this.app.post('/api/providers/:id/logout', this.logoutPluginProvider.bind(this));
        this.app.get('/api/providers/:id/accounts', this.getProviderAccounts.bind(this));
        this.app.delete('/api/providers/:id/accounts/:accountId', this.removeProviderAccount.bind(this));
        this.app.post('/api/providers/:id/refresh-quotas', this.refreshProviderQuotas.bind(this));

        // Chat thread routes
        this.app.get('/api/threads', this.getThreads.bind(this));
        this.app.get('/api/threads/:id', this.getThread.bind(this));
        this.app.post('/api/threads', this.createThread.bind(this));
        this.app.put('/api/threads/:id', this.updateThread.bind(this));
        this.app.delete('/api/threads/:id', this.deleteThread.bind(this));
        this.app.post('/api/threads/archive', (_req: Request, res: Response) => {
            if (this.threadArchiver) {
                this.threadArchiver.archiveAllThreads();
                res.json({ message: 'Archive triggered' });
            } else {
                res.status(503).json({ error: 'Thread archiver not initialized' });
            }
        });
        this.app.post('/api/threads/:id/branch', this.branchThread.bind(this));
        this.app.post('/api/threads/:id/activate', this.activateThread.bind(this));
        this.app.post('/api/threads/:id/switch', this.switchThread.bind(this));
        this.app.post('/api/threads/:id/compact', this.compactThread.bind(this));

        // Chat message routes
        this.app.get('/api/threads/:threadId/messages', this.getMessages.bind(this));
        this.app.get('/api/threads/:threadId/subagent-messages', this.getSubagentMessages.bind(this));
        this.app.get('/api/threads/:threadId/context-usage', this.getThreadContextUsage.bind(this));
        this.app.get('/api/threads/:threadId/file-writes', this.getThreadFileWrites.bind(this));
        this.app.get('/api/threads/:threadId/diff-stats', this.getThreadDiffStats.bind(this));
        this.app.post('/api/messages/:messageId/switch-version', this.switchMessageVersion.bind(this));
        this.app.delete('/api/messages/:messageId', this.deleteMessage.bind(this));
        this.app.post('/api/messages/:messageId/rollback', this.rollbackToMessage.bind(this));

        // Search routes
        this.app.get('/api/search/threads', this.searchThreads.bind(this));

        // Settings routes
        this.app.get('/api/settings', this.getSettings.bind(this));
        this.app.put('/api/settings', this.updateSettings.bind(this));
        this.app.post('/api/settings/reset', this.resetSettings.bind(this));
        this.app.post('/api/settings/test-proxy', this.testProxy.bind(this));
        this.app.post('/api/settings/test-telegram', this.testTelegram.bind(this));
        this.app.post('/api/settings/detect-telegram-users', this.detectTelegramUsers.bind(this));

        // Tool model routes
        this.app.get('/api/tool-model', this.getToolModel.bind(this));
        this.app.get('/api/tool-model/memory', this.getMemoryToolModelEndpoint.bind(this));
        this.app.post('/api/tool-model/test', this.testToolModel.bind(this));

        // Health check
        this.app.get('/api/health', (_req, res) => {
            res.json({ status: 'ok', timestamp: new Date().toISOString() });
        });

        // Auto-update API
        this.app.get('/api/update/status', (_req, res) => {
            res.json(getAppInfo());
        });
        this.app.post('/api/update/check', async (_req, res) => {
            try {
                const result = await checkForUpdatesManually();
                res.json(result);
            } catch (error: any) {
                res.status(500).json({ status: 'error', message: error.message });
            }
        });
        this.app.post('/api/update/download', async (_req, res) => {
            try {
                const result = await downloadUpdate();
                res.json(result);
            } catch (error: any) {
                res.status(500).json({ success: false, error: error.message });
            }
        });
        this.app.post('/api/update/install', (_req, res) => {
            res.json({ status: 'installing' });
            setTimeout(() => quitAndInstall(), 1000);
        });

        // Pin/unpin message
        this.app.post('/api/groups/:chatId/pin', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { messageId, silent } = req.body;
                if (!chatId || !messageId) return res.status(400).json({ error: 'chatId and messageId required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const ok = await this.messageBridge.pinMessage(chatId, messageId, silent !== false);
                res.json({ success: ok });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });
        this.app.post('/api/groups/:chatId/unpin', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { messageId } = req.body || {};
                if (!chatId) return res.status(400).json({ error: 'chatId required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const ok = await this.messageBridge.unpinMessage(chatId, messageId);
                res.json({ success: ok });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // Leave group
        this.app.post('/api/groups/:chatId/send', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { message } = req.body;
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!message) return res.status(400).json({ error: 'Message required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupMessage(chatId, message);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/groups/:chatId/send-photo', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { filePath, caption } = req.body;
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupPhoto(chatId, filePath, caption);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/groups/:chatId/send-document', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { filePath, caption } = req.body;
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupDocument(chatId, filePath, caption);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/groups/:chatId/send-video', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { filePath, caption } = req.body;
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupVideo(chatId, filePath, caption);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // ── Discord list servers/channels ──
        this.app.get('/api/discord/servers', async (_req, res) => {
            try {
                const servers = await this.discordBridge?.listServers();
                res.json({ servers: servers || [] });
            } catch (err) {
                res.status(500).json({ error: String(err) });
            }
        });

        // ── Discord group send endpoint ──
        this.app.post('/api/discord/channels/:channelId/send', async (req, res) => {
            try {
                const channelId = req.params.channelId;
                const { message, replyTo } = req.body;
                if (!channelId) return res.status(400).json({ error: 'Invalid channelId' });
                if (!message) return res.status(400).json({ error: 'Message required' });
                if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                const messageId = await this.discordBridge.sendMessage(channelId, message, replyTo);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // ── Discord sticker endpoints ──
        this.app.post('/api/discord/channels/:channelId/sticker', async (req, res) => {
            try {
                const channelId = req.params.channelId;
                const { stickerId } = req.body;
                if (!channelId) return res.status(400).json({ error: 'Invalid channelId' });
                if (!stickerId) return res.status(400).json({ error: 'stickerId required' });
                if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                const messageId = await this.discordBridge.sendSticker(channelId, stickerId);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // ── Discord DM endpoint ──
        this.app.post('/api/discord/dm', async (req, res) => {
            try {
                const { userId, message } = req.body;
                if (!userId) return res.status(400).json({ error: 'userId required' });
                if (!message) return res.status(400).json({ error: 'Message required' });
                if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                const messageId = await this.discordBridge.sendDM(userId, message);
                if (messageId) {
                    res.json({ ok: true, messageId });
                } else {
                    res.status(500).json({ error: 'Failed to send DM — user may not share a server with the bot or has DMs disabled' });
                }
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.delete('/api/discord/channels/:channelId/messages/:messageId', async (req, res) => {
            try {
                const { channelId, messageId } = req.params;
                if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                const ok = await this.discordBridge.deleteMessage(channelId, messageId);
                if (ok) {
                    res.json({ ok: true });
                } else {
                    res.status(500).json({ error: 'Failed to delete message' });
                }
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : 'Unknown error';
                res.status(500).json({ error: msg });
            }
        });

        this.app.get('/api/discord/stickers', async (req, res) => {
            try {
                if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                const guildId = req.query.guildId as string | undefined;
                const stickers = await this.discordBridge.listStickers(guildId);
                res.json({ ok: true, stickers });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/discord/reaction', async (req, res) => {
            try {
                const { channelId, messageId, emoji } = req.body;
                if (!channelId || !messageId || !emoji) return res.status(400).json({ error: 'channelId, messageId, emoji required' });
                if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                const ok = await this.discordBridge.setReaction(channelId, messageId, emoji);
                res.json({ ok });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // ── Feishu group send endpoint ──
        this.app.post('/api/feishu/chats/:chatId/send', async (req, res) => {
            try {
                const chatId = req.params.chatId;
                const { message } = req.body;
                if (!chatId) return res.status(400).json({ error: 'Invalid chatId' });
                if (!message) return res.status(400).json({ error: 'Message required' });
                if (!this.feishuBridge) return res.status(400).json({ error: 'Feishu bot not active' });
                const messageId = await this.feishuBridge.sendMessage(chatId, message);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/feishu/send-photo', async (req, res) => {
            try {
                const { chatId, filePath, caption } = req.body;
                if (!chatId) return res.status(400).json({ error: 'chatId required' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.feishuBridge) return res.status(400).json({ error: 'Feishu bot not active' });
                const messageId = await this.feishuBridge.sendPhoto(chatId, filePath, caption);
                res.json({ ok: !!messageId, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/feishu/send-file', async (req, res) => {
            try {
                const { chatId, filePath, caption } = req.body;
                if (!chatId) return res.status(400).json({ error: 'chatId required' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.feishuBridge) return res.status(400).json({ error: 'Feishu bot not active' });
                const messageId = await this.feishuBridge.sendFile(chatId, filePath, caption);
                res.json({ ok: !!messageId, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/feishu/messages/:messageId/reaction', async (req, res) => {
            try {
                const { messageId } = req.params;
                const { emoji } = req.body;
                if (!messageId) return res.status(400).json({ error: 'Invalid messageId' });
                if (!emoji) return res.status(400).json({ error: 'emoji required' });
                if (!this.feishuBridge) return res.status(400).json({ error: 'Feishu bot not active' });
                const ok = await this.feishuBridge.setReaction(messageId, emoji);
                res.json({ ok });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // ── Generic chat send endpoints (works for both private and group chats) ──
        this.app.post('/api/chat/:chatId/send-photo', async (req, res) => {
            try {
                const rawChatId = req.params.chatId;
                const { filePath, caption } = req.body;
                if (!rawChatId) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });

                // Detect platform from channel_mappings
                const platform = this.detectPlatformForChatId(rawChatId);
                if (platform === 'discord') {
                    if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                    const messageId = await this.discordBridge.sendPhoto(rawChatId, filePath, caption);
                    return res.json({ ok: true, messageId });
                }
                // Default: Telegram
                const chatId = Number(rawChatId);
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupPhoto(chatId, filePath, caption);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/chat/:chatId/send-document', async (req, res) => {
            try {
                const rawChatId = req.params.chatId;
                const { filePath, caption } = req.body;
                if (!rawChatId) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });

                const platform = this.detectPlatformForChatId(rawChatId);
                if (platform === 'discord') {
                    if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                    const messageId = await this.discordBridge.sendFile(rawChatId, filePath, caption);
                    return res.json({ ok: true, messageId });
                }
                const chatId = Number(rawChatId);
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupDocument(chatId, filePath, caption);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/chat/:chatId/send-video', async (req, res) => {
            try {
                const rawChatId = req.params.chatId;
                const { filePath, caption } = req.body;
                if (!rawChatId) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });

                const platform = this.detectPlatformForChatId(rawChatId);
                if (platform === 'discord') {
                    if (!this.discordBridge) return res.status(400).json({ error: 'Discord bot not active' });
                    const messageId = await this.discordBridge.sendFile(rawChatId, filePath, caption);
                    return res.json({ ok: true, messageId });
                }
                const chatId = Number(rawChatId);
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const messageId = await this.messageBridge.sendGroupVideo(chatId, filePath, caption);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        // Check local TTS availability
        this.app.get('/api/tts/local-status', async (_req, res) => {
            try {
                const { execSync } = await import('child_process');
                const ttsDir = path.join(os.homedir(), '.config', 'alma', 'tts');
                const hasPython = (() => {
                    try {
                        execSync('python3 --version', { timeout: 5000, encoding: 'utf-8' });
                        return true;
                    } catch {
                        return false;
                    }
                })();
                const isAppleSilicon = process.arch === 'arm64' && process.platform === 'darwin';
                const hasVenv = fs.existsSync(path.join(ttsDir, '.venv', 'bin', 'python3'));
                const hasModel = fs.existsSync(path.join(ttsDir, 'models', 'CustomVoice-1.7B'));
                const hasScript = fs.existsSync(path.join(ttsDir, 'tts_cli.py'));
                res.json({
                    available: hasPython && isAppleSilicon,
                    ready: hasPython && isAppleSilicon && hasVenv && hasModel && hasScript,
                    hasPython,
                    isAppleSilicon,
                    hasVenv,
                    hasModel,
                    hasScript,
                });
            } catch (error: unknown) {
                res.status(500).json({ error: error instanceof Error ? error.message : 'unknown' });
            }
        });

        this.app.post('/api/tts/test', async (req, res) => {
            try {
                const { text = '你好，这是一条测试语音。', voice } = req.body;
                const settings = this.settingsService.getSettings();
                const provider = settings.tts?.provider || 'local';

                if (provider === 'local') {
                    const ttsDir = path.join(os.homedir(), '.config', 'alma', 'tts');
                    const python = path.join(ttsDir, '.venv', 'bin', 'python3');
                    const script = path.join(ttsDir, 'tts_cli.py');
                    const outputPath = path.join(os.tmpdir(), `alma-tts-test-${Date.now()}.wav`);
                    const voiceId = voice || settings.tts?.voiceId || 'serena';

                    if (!fs.existsSync(python) || !fs.existsSync(script)) {
                        res.status(400).json({ error: 'Local TTS not set up. Model download required (~2.2GB).' });
                        return;
                    }

                    // Build proxy env for HuggingFace model downloads
                    const proxyEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
                    const proxySettings = settings?.network?.proxy;
                    if (proxySettings?.enabled && proxySettings?.host && proxySettings?.port) {
                        const auth = proxySettings.username ? `${proxySettings.username}:${proxySettings.password || ''}@` : '';
                        const scheme = proxySettings.type === 'socks5' ? 'socks5' : proxySettings.type || 'http';
                        const proxyUrl = `${scheme}://${auth}${proxySettings.host}:${proxySettings.port}`;
                        proxyEnv.HTTP_PROXY = proxyUrl;
                        proxyEnv.HTTPS_PROXY = proxyUrl;
                        proxyEnv.http_proxy = proxyUrl;
                        proxyEnv.https_proxy = proxyUrl;
                    }

                    const { execSync } = await import('child_process');
                    execSync(`${python} ${script} --text ${JSON.stringify(text)} --voice ${voiceId} --output ${outputPath}`, {
                        timeout: 30000,
                        encoding: 'utf-8',
                        env: proxyEnv,
                    });

                    if (!fs.existsSync(outputPath)) {
                        res.status(500).json({ error: 'TTS generation failed - no output file' });
                        return;
                    }

                    const audioBuffer = fs.readFileSync(outputPath);
                    fs.unlinkSync(outputPath);
                    res.set('Content-Type', 'audio/wav');
                    res.send(audioBuffer);
                } else if (provider === 'openai') {
                    // OpenAI TTS
                    const apiKey = settings.tts?.apiKey;
                    if (!apiKey) {
                        res.status(400).json({ error: 'OpenAI API key not configured' });
                        return;
                    }
                    const ttsResp = await fetch('https://api.openai.com/v1/audio/speech', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            model: settings.tts?.modelId || 'tts-1',
                            input: text,
                            voice: voice || settings.tts?.voiceId || 'nova',
                        }),
                    });
                    if (!ttsResp.ok) {
                        const errText = await ttsResp.text();
                        res.status(ttsResp.status).json({ error: errText });
                        return;
                    }
                    const buf = Buffer.from(await ttsResp.arrayBuffer());
                    res.set('Content-Type', 'audio/mpeg');
                    res.send(buf);
                } else {
                    res.status(400).json({ error: `Unsupported TTS provider: ${provider}` });
                }
            } catch (error: unknown) {
                console.error('[TTS Test]', error);
                res.status(500).json({ error: error instanceof Error ? error.message : 'unknown' });
            }
        });

        this.app.post('/api/chat/:chatId/send-audio', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { filePath } = req.body;
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                // Send audio as voice bubble (convert to OGG/Opus first)
                const fs = await import('fs');
                const { execFileSync } = await import('child_process');
                let audioBuffer: Buffer;
                try {
                    const tmpOgg = `/tmp/alma-voice-${Date.now()}.ogg`;
                    execFileSync('ffmpeg', ['-i', filePath, '-c:a', 'libopus', '-b:a', '64k', '-y', tmpOgg], {
                        timeout: 30000,
                    });
                    audioBuffer = fs.readFileSync(tmpOgg);
                    fs.unlinkSync(tmpOgg);
                } catch {
                    // Fallback: send raw file
                    audioBuffer = fs.readFileSync(filePath);
                }
                const messageId = await this.messageBridge.sendGroupVoice(chatId, audioBuffer);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/chat/:chatId/send-voice', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                const { filePath } = req.body;
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!filePath) return res.status(400).json({ error: 'filePath required' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const fs = await import('fs');
                const audioBuffer = fs.readFileSync(filePath);
                const messageId = await this.messageBridge.sendGroupVoice(chatId, audioBuffer);
                res.json({ ok: true, messageId });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
        });

        this.app.post('/api/groups/:chatId/leave', async (req, res) => {
            try {
                const chatId = Number(req.params.chatId);
                if (!chatId || isNaN(chatId)) return res.status(400).json({ error: 'Invalid chatId' });
                if (!this.messageBridge) return res.status(400).json({ error: 'Telegram bot not active' });
                const ok = await this.messageBridge.leaveGroup(chatId);
                res.json({ success: ok });
            } catch (error: any) {
                res.status(500).json({ error: error.message });
            }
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

        // Anthropic Messages API proxy endpoint (converts to OpenAI Chat Completions API)
        // Path-based routing: /anthropic-proxy/:providerId/v1/messages
        this.app.post('/anthropic-proxy/:providerId/v1/messages', this.handleAnthropicApi.bind(this));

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

        // People routes
        this.app.get('/api/people', this.getPeople.bind(this));
        this.app.get('/api/people/:name', this.getPerson.bind(this));
        this.app.put('/api/people/:name', this.putPerson.bind(this));
        this.app.delete('/api/people/:name/avatar', this.deletePersonAvatar.bind(this));
        this.app.delete('/api/people/:name', this.deletePerson.bind(this));
        this.app.get('/api/people/:name/avatar', this.getPersonAvatar.bind(this));
        this.app.post('/api/people/:name/avatar', this.uploadPersonAvatar.bind(this));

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

        // Custom Themes routes
        this.app.get('/api/custom-themes', this.getCustomThemes.bind(this));
        this.app.get('/api/custom-themes/:id', this.getCustomTheme.bind(this));
        this.app.post('/api/custom-themes', this.createCustomTheme.bind(this));
        this.app.put('/api/custom-themes/:id', this.updateCustomTheme.bind(this));
        this.app.delete('/api/custom-themes/:id', this.deleteCustomTheme.bind(this));

        // Thread Labels routes (for GTD sidebar mode)
        this.app.get('/api/thread-labels', this.getThreadLabels.bind(this));
        this.app.post('/api/thread-labels', this.createThreadLabel.bind(this));
        this.app.put('/api/thread-labels/reorder', this.reorderThreadLabels.bind(this)); // Must be before :id routes
        this.app.get('/api/thread-labels/:id', this.getThreadLabel.bind(this));
        this.app.put('/api/thread-labels/:id', this.updateThreadLabel.bind(this));
        this.app.delete('/api/thread-labels/:id', this.deleteThreadLabel.bind(this));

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
        this.app.get('/api/mcp-client/resources', this.getMCPClientResources.bind(this));
        this.app.get('/api/mcp-client/resources/:serverName', this.getMCPServerResources.bind(this));
        this.app.get('/api/mcp-client/resource-templates', this.getMCPResourceTemplates.bind(this));
        this.app.post('/api/mcp-client/resources/read', this.readMCPResource.bind(this));
        this.app.post('/api/mcp-client/resources/subscribe', this.subscribeMCPResource.bind(this));
        this.app.delete('/api/mcp-client/resources/subscribe', this.unsubscribeMCPResource.bind(this));
        this.app.post('/api/mcp-client/refresh', this.refreshMCPClient.bind(this));
        this.app.post('/api/mcp-client/reconnect/:name', this.reconnectMCPServer.bind(this));

        // MCP OAuth callback route (not under /api since it's a redirect target)
        this.app.get('/mcp/oauth/callback', this.handleMCPOAuthCallback.bind(this));

        // MCP OAuth status routes
        this.app.get('/api/mcp-servers/:id/oauth/status', this.getMCPOAuthStatus.bind(this));
        this.app.delete('/api/mcp-servers/:id/oauth', this.revokeMCPOAuth.bind(this));

        // Skills routes
        this.app.get('/api/skills', this.getSkills.bind(this));
        this.app.get('/api/skills/:id', this.getSkill.bind(this));
        this.app.put('/api/skills/:id', this.updateSkill.bind(this));
        this.app.delete('/api/skills/:id', this.deleteSkill.bind(this));
        this.app.post('/api/skills/refresh', this.refreshSkills.bind(this));
        this.app.get('/api/skills-path', this.getSkillsPath.bind(this));

        // Plugin routes - IMPORTANT: specific routes must come before :id routes
        this.app.get('/api/plugins', this.getPlugins.bind(this));
        this.app.post('/api/plugins', this.installPlugin.bind(this));
        this.app.post('/api/plugins/refresh', this.refreshPlugins.bind(this));
        this.app.get('/api/plugins/updates', this.checkPluginUpdates.bind(this));
        this.app.get('/api/plugins-path', this.getPluginsPath.bind(this));
        // Routes with :id parameter must come after specific routes
        this.app.get('/api/plugins/:id', this.getPlugin.bind(this));
        this.app.delete('/api/plugins/:id', this.uninstallPlugin.bind(this));
        this.app.post('/api/plugins/:id/enable', this.enablePlugin.bind(this));
        this.app.post('/api/plugins/:id/disable', this.disablePlugin.bind(this));
        this.app.get('/api/plugins/:id/settings', this.getPluginSettings.bind(this));
        this.app.put('/api/plugins/:id/settings', this.updatePluginSettings.bind(this));
        this.app.get('/api/plugins/:id/permissions', this.getPluginPermissions.bind(this));
        this.app.put('/api/plugins/:id/permissions', this.updatePluginPermissions.bind(this));
        this.app.post('/api/plugins/:id/update', this.updatePlugin.bind(this));

        // Plugin themes routes
        this.app.get('/api/plugin-themes', this.getPluginThemes.bind(this));
        this.app.get('/api/plugin-themes/:id', this.getPluginTheme.bind(this));
        this.app.post('/api/plugin-themes/:id/apply', this.applyPluginTheme.bind(this));
        this.app.post('/api/plugin-themes/clear', this.clearPluginTheme.bind(this));

        // Hooks routes
        this.app.get('/api/hooks', this.getHooksConfig.bind(this));
        this.app.put('/api/hooks', this.updateHooksConfig.bind(this));
        this.app.get('/api/hooks/path', this.getHooksConfigPath.bind(this));
        this.app.post('/api/hooks/reload', this.reloadHooks.bind(this));

        // Workspace routes - IMPORTANT: Put specific routes before generic :id routes
        this.app.get('/api/workspaces', this.getWorkspaces.bind(this));
        this.app.post('/api/workspaces', this.createWorkspace.bind(this));

        // Workspace file routes (for artifact sidebar) - must come before /api/workspaces/:id
        console.log('[Routes] Registering /api/workspaces/:id/files');
        this.app.get('/api/workspaces/:id/files', this.getWorkspaceFiles.bind(this));
        this.app.get('/api/workspaces/:id/files/{*filePath}', this.getWorkspaceFileContent.bind(this));
        this.app.get('/api/workspaces/:id/files-binary/{*filePath}', this.getWorkspaceFileBinary.bind(this));
        this.app.post('/api/workspaces/:id/files/touch', this.touchWorkspaceFile.bind(this));
        this.app.post('/api/workspaces/:id/files/mkdir', this.createWorkspaceDirectory.bind(this));
        this.app.post('/api/workspaces/:id/files/rename', this.renameWorkspaceFile.bind(this));
        this.app.post('/api/workspaces/:id/files/copy', this.copyWorkspaceFile.bind(this));
        this.app.post('/api/workspaces/:id/files/move', this.moveWorkspaceFile.bind(this));
        this.app.delete('/api/workspaces/:id/files/{*filePath}', this.deleteWorkspaceFile.bind(this));

        // Debug test route
        this.app.get('/api/test-workspace-route', (_req, res) => {
            res.json({ message: 'Workspace routes are working' });
        });

        // Preview server routes - must come before /api/workspaces/:id
        this.app.post('/api/workspaces/:id/preview/start', this.startPreviewServer.bind(this));
        this.app.post('/api/workspaces/:id/preview/stop', this.stopPreviewServer.bind(this));
        this.app.get('/api/workspaces/:id/preview/status', this.getPreviewServerStatus.bind(this));
        this.app.get('/api/workspaces/:id/preview/detect', this.detectProjectType.bind(this));
        this.app.get('/api/workspaces/:id/preview/html-files', this.getPreviewHtmlFiles.bind(this));

        // Git routes - must come before /api/workspaces/:id
        this.app.get('/api/workspaces/:id/git/status', this.getGitStatus.bind(this));
        this.app.get('/api/workspaces/:id/git/is-repo', this.checkIsGitRepo.bind(this));
        this.app.post('/api/workspaces/:id/git/init', this.initGitRepo.bind(this));
        this.app.post('/api/workspaces/:id/git/stage', this.stageFiles.bind(this));
        this.app.post('/api/workspaces/:id/git/unstage', this.unstageFiles.bind(this));
        this.app.post('/api/workspaces/:id/git/stage-all', this.stageAllFiles.bind(this));
        this.app.post('/api/workspaces/:id/git/unstage-all', this.unstageAllFiles.bind(this));
        this.app.post('/api/workspaces/:id/git/discard', this.discardChanges.bind(this));
        this.app.get('/api/workspaces/:id/git/diff', this.getGitDiff.bind(this));
        this.app.get('/api/workspaces/:id/git/diff-stats', this.getGitDiffStats.bind(this));
        this.app.post('/api/workspaces/:id/git/commit', this.createGitCommit.bind(this));
        this.app.get('/api/workspaces/:id/git/log', this.getGitLog.bind(this));
        this.app.get('/api/workspaces/:id/git/commit/:hash', this.getGitCommitDetail.bind(this));
        this.app.get('/api/workspaces/:id/git/branches', this.getGitBranches.bind(this));
        this.app.post('/api/workspaces/:id/git/checkout', this.checkoutGitBranch.bind(this));
        this.app.post('/api/workspaces/:id/git/create-branch', this.createGitBranch.bind(this));
        this.app.delete('/api/workspaces/:id/git/branch', this.deleteGitBranch.bind(this));
        this.app.get('/api/workspaces/:id/git/remotes', this.getGitRemotes.bind(this));
        this.app.post('/api/workspaces/:id/git/push', this.gitPush.bind(this));
        this.app.post('/api/workspaces/:id/git/pull', this.gitPull.bind(this));
        this.app.post('/api/workspaces/:id/git/fetch', this.gitFetch.bind(this));
        this.app.get('/api/workspaces/:id/git/stash', this.getGitStashes.bind(this));
        this.app.post('/api/workspaces/:id/git/stash/push', this.gitStashPush.bind(this));
        this.app.post('/api/workspaces/:id/git/stash/pop', this.gitStashPop.bind(this));
        this.app.post('/api/workspaces/:id/git/stash/apply', this.gitStashApply.bind(this));
        this.app.post('/api/workspaces/:id/git/stash/drop', this.gitStashDrop.bind(this));
        this.app.post('/api/workspaces/:id/git/generate-commit-message', this.generateCommitMessage.bind(this));

        // Git worktree routes
        this.app.get('/api/workspaces/:id/git/worktrees', this.getGitWorktrees.bind(this));
        this.app.post('/api/workspaces/:id/git/worktrees', this.createGitWorktree.bind(this));
        this.app.delete('/api/workspaces/:id/git/worktrees', this.deleteGitWorktree.bind(this));

        // GitHub workflow routes
        this.app.get('/api/github/status', this.getGitHubStatus.bind(this));
        this.app.get('/api/workspaces/:id/github/pr', this.getWorkspacePR.bind(this));
        this.app.post('/api/workspaces/:id/github/pr', this.createWorkspacePR.bind(this));
        this.app.post('/api/workspaces/:id/github/pr/merge', this.mergeWorkspacePR.bind(this));
        this.app.post('/api/workspaces/:id/github/pr/close', this.closeWorkspacePR.bind(this));
        this.app.get('/api/workspaces/:id/github/pr/refresh', this.refreshWorkspacePRStatus.bind(this));
        this.app.get('/api/workspaces/:id/github/ci-logs', this.getCILogs.bind(this));

        // Git rebase and conflict resolution routes
        this.app.get('/api/workspaces/:id/git/rebase/status', this.getRebaseStatus.bind(this));
        this.app.post('/api/workspaces/:id/git/rebase', this.startRebase.bind(this));
        this.app.post('/api/workspaces/:id/git/rebase/continue', this.continueRebase.bind(this));
        this.app.post('/api/workspaces/:id/git/rebase/abort', this.abortRebase.bind(this));
        this.app.get('/api/workspaces/:id/git/conflicts', this.getConflicts.bind(this));
        this.app.post('/api/workspaces/:id/git/conflicts/resolve', this.resolveConflict.bind(this));
        this.app.post('/api/workspaces/:id/git/conflicts/resolve-ai', this.resolveConflictWithAI.bind(this));
        this.app.post('/api/workspaces/:id/git/conflicts/resolve-all-ai', this.resolveAllConflictsWithAI.bind(this));

        // Worktree cleanup after merge
        this.app.post('/api/workspaces/:id/worktree/cleanup', this.cleanupWorktreeAfterMerge.bind(this));

        // Worktrunk status and install routes
        this.app.get('/api/worktrunk/status', this.getWorktrunkStatus.bind(this));
        this.app.post('/api/worktrunk/install', this.installWorktrunkRoute.bind(this));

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

        // Data export/import routes
        this.app.get('/api/data/export', this.exportAllData.bind(this));
        this.app.post('/api/data/import', this.importAllData.bind(this));

        // Usage stats routes
        this.app.get('/api/usage/stats', this.getUsageStats.bind(this));
        this.app.get('/api/usage/migration-status', this.getUsageMigrationStatus.bind(this));
        this.app.post('/api/usage/start-migration', this.startUsageMigration.bind(this));

        // Skills-first API routes (voice, reaction, todo, plan-mode)
        this.app.post('/api/voice/send', this.sendVoiceApi.bind(this));
        this.app.post('/api/reaction/set', this.setReactionApi.bind(this));
        this.app.get('/api/todos', this.getTodosApi.bind(this));
        this.app.post('/api/todos', this.writeTodosApi.bind(this));
        this.app.get('/api/plan-mode', this.getPlanModeApi.bind(this));
        this.app.post('/api/plan-mode/enter', this.enterPlanModeApi.bind(this));
        this.app.post('/api/plan-mode/exit', this.exitPlanModeApi.bind(this));

        // Heartbeat API
        this.app.get('/api/heartbeat/config', (_req, res) => {
            if (!this.heartbeatService) return res.json({ enabled: false });
            res.json(this.heartbeatService.getConfig());
        });
        this.app.put('/api/heartbeat/config', (req, res) => {
            if (!this.heartbeatService) {
                this.heartbeatService = new HeartbeatService(this.port);
            }
            this.heartbeatService.saveConfig(req.body);
            this.heartbeatService.restart();
            res.json(this.heartbeatService.getConfig());
        });
        this.app.get('/api/heartbeat/status', (_req, res) => {
            res.json({
                running: !!this.heartbeatService,
                lastHeartbeat: this.heartbeatService?.getLastHeartbeatTime() || null,
                config: this.heartbeatService?.getConfig() || null,
            });
        });

        // Cron Jobs API
        this.app.get('/api/cron/jobs', (_req, res) => {
            if (!this.cronService) return res.json([]);
            res.json(this.cronService.listJobs());
        });
        this.app.post('/api/cron/jobs', (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            try {
                const job = this.cronService.addJob(req.body);
                res.json(job);
            } catch (err: unknown) {
                res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
            }
        });
        this.app.get('/api/cron/jobs/:id', (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            const job = this.cronService.getJob(req.params.id);
            if (!job) return res.status(404).json({ error: 'Job not found' });
            res.json(job);
        });
        this.app.delete('/api/cron/jobs/:id', (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            const removed = this.cronService.removeJob(req.params.id);
            res.json({ removed });
        });
        this.app.put('/api/cron/jobs/:id', (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            const job = this.cronService.updateJob(req.params.id, req.body);
            if (!job) return res.status(404).json({ error: 'Job not found' });
            res.json(job);
        });
        this.app.post('/api/cron/jobs/:id/toggle', (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            const job = this.cronService.toggleJob(req.params.id, req.body.enabled);
            if (!job) return res.status(404).json({ error: 'Job not found' });
            res.json(job);
        });
        this.app.post('/api/cron/jobs/:id/run', async (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            try {
                await this.cronService.runJobNow(req.params.id);
                res.json({ ok: true });
            } catch (err: unknown) {
                res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
            }
        });
        this.app.get('/api/cron/jobs/:id/runs', (req, res) => {
            if (!this.cronService) return res.status(503).json({ error: 'Cron service not started' });
            const limit = parseInt((req.query.limit as string) || '20');
            res.json(this.cronService.getJobRuns(req.params.id, limit));
        });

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
            // Pre-warm the capabilities cache before processing (skip if already ready)
            if (!isCapabilitiesCacheReady()) {
                await initializeCapabilitiesCache();
            }

            const providers = databaseService.getAllProviders();

            // Process database providers and plugin providers in parallel
            const [processedProviders, pluginProviders] = await Promise.all([
                // Process each provider to merge user customizations with auto-detected capabilities
                // Using sync version since cache is already loaded
                (async () => {
                    return providers.map(provider => {
                        const availableModels = (provider.availableModels || []) as StoredProviderModel[];

                        // Process availableModels with auto-detected capabilities merged with user customizations
                        // User customizations are stored in capabilityOverrides field
                        const processedAvailableModels = availableModels.map(m => {
                            const mergedCapabilities = getModelCapabilitiesWithOverridesSync(m.id, provider.type, {
                                userCapabilities: m.capabilityOverrides,
                                forApiResponse: true,
                            });
                            return {
                                ...m,
                                capabilities: mergedCapabilities,
                            };
                        });

                        return {
                            ...provider,
                            availableModels: processedAvailableModels,
                        };
                    });
                })(),
                // Also include plugin-registered providers
                this.getPluginProvidersForAPI(),
            ]);

            res.json([...processedProviders, ...pluginProviders]);
        } catch (error) {
            console.error('Error loading providers:', error);
            res.status(500).json({ error: 'Failed to load providers' });
        }
    }

    /**
     * Convert plugin-registered providers to API format
     */
    private async getPluginProvidersForAPI() {
        const pluginProviderInfos = await providerRegistry.getAllProvidersInfo();
        const now = new Date().toISOString();

        const pluginProviders = await Promise.all(
            pluginProviderInfos.map(async info => {
                // Get models from the plugin provider
                let availableModels: Array<{
                    id: string;
                    name: string;
                    capabilities?: Record<string, unknown>;
                }> = [];
                try {
                    const models = await providerRegistry.getModels(info.id);
                    availableModels = models.map(m => ({
                        id: m.id,
                        name: m.name,
                        capabilities: m.capabilities,
                    }));
                } catch (error) {
                    console.error(`Failed to get models for plugin provider ${info.id}:`, error);
                }

                // Get enabled models from storage (defaults to empty array)
                const enabledModels = this.getPluginProviderEnabledModels(info.id);

                return {
                    id: info.id,
                    name: info.name,
                    type: 'plugin' as const,
                    apiKey: '', // Plugin providers don't use API keys
                    baseURL: null,
                    models: enabledModels,
                    availableModels,
                    enabled: true,
                    createdAt: now,
                    updatedAt: now,
                    // Plugin-specific fields
                    pluginId: info.pluginId,
                    authType: info.authType as 'none' | 'api-key' | 'oauth',
                    isAuthenticated: info.isAuthenticated,
                    description: info.description,
                    icon: info.icon,
                    // Multi-account support
                    supportsMultiAccount: info.supportsMultiAccount,
                    accounts: info.accounts,
                    // SDK type for proxy API support
                    sdkType: info.sdkType,
                };
            })
        );

        return pluginProviders;
    }

    /**
     * Storage key for plugin provider enabled models
     */
    private getPluginProviderModelsKey(providerId: string): string {
        return `plugin-provider-models:${providerId}`;
    }

    /**
     * Get enabled models for a plugin provider from app settings
     * Returns string[] (model IDs). Handles migration from old object format.
     */
    private getPluginProviderEnabledModels(providerId: string): string[] {
        try {
            const settings = databaseService.getSettings();
            if (!settings?.settingsData) return [];

            const parsed = JSON.parse(settings.settingsData);
            const key = this.getPluginProviderModelsKey(providerId);
            const stored = parsed[key];

            if (!stored || !Array.isArray(stored)) return [];

            // Handle migration from old object format to string[]
            // Old format: [{ id: 'model-a', name: 'Model A', capabilities: {...} }]
            // New format: ['model-a']
            return stored
                .map((item: unknown) => {
                    if (typeof item === 'string') {
                        return item;
                    }
                    if (item && typeof item === 'object' && 'id' in item) {
                        const obj = item as { id: unknown };
                        return typeof obj.id === 'string' ? obj.id : String(obj.id);
                    }
                    return '';
                })
                .filter((id: string) => id.length > 0);
        } catch (error) {
            console.error(`Failed to get enabled models for plugin provider ${providerId}:`, error);
            return [];
        }
    }

    /**
     * Save enabled models for a plugin provider to app settings
     * Uses a lock to prevent race conditions with other settings operations
     */
    private async savePluginProviderEnabledModels(
        providerId: string,
        models: Array<{ id: string; name: string; capabilities?: Record<string, unknown> }>
    ): Promise<void> {
        const releaseLock = await this.acquireSettingsLock();
        try {
            const settings = databaseService.getSettings();
            const parsed = settings?.settingsData ? JSON.parse(settings.settingsData) : {};

            const key = this.getPluginProviderModelsKey(providerId);
            parsed[key] = models;

            databaseService.saveSettings(JSON.stringify(parsed));
        } catch (error) {
            console.error(`Failed to save enabled models for plugin provider ${providerId}:`, error);
            throw error;
        } finally {
            releaseLock();
        }
    }

    /**
     * Authenticate a plugin provider (e.g., start OAuth flow)
     */
    private async authenticatePluginProvider(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            console.log('[Server] authenticatePluginProvider called with id:', id);

            // Check if this is a plugin provider
            if (!providerRegistry.isPluginProvider(id)) {
                console.log('[Server] Not a plugin provider, id does not start with plugin:', id);
                return res.status(400).json({ error: 'Not a plugin provider' });
            }

            console.log('[Server] Starting authentication for provider:', id);
            const result = await providerRegistry.authenticate(id);
            console.log('[Server] Authentication result:', result);

            // Broadcast provider update to refresh UI after authentication
            if (result.success) {
                this.broadcastProviderSync('provider_updated', { id });
            }

            res.json(result);
        } catch (error) {
            console.error('Error authenticating plugin provider:', error);
            res.status(500).json({ error: 'Failed to authenticate provider' });
        }
    }

    /**
     * Logout from a plugin provider
     */
    private async logoutPluginProvider(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            // Check if this is a plugin provider
            if (!providerRegistry.isPluginProvider(id)) {
                return res.status(400).json({ error: 'Not a plugin provider' });
            }

            await providerRegistry.logout(id);

            // Broadcast provider update to refresh UI after logout
            this.broadcastProviderSync('provider_updated', { id });

            res.json({ success: true });
        } catch (error) {
            console.error('Error logging out plugin provider:', error);
            res.status(500).json({ error: 'Failed to logout from provider' });
        }
    }

    /**
     * Get accounts for a multi-account plugin provider
     */
    private async getProviderAccounts(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            // Check if this is a plugin provider
            if (!providerRegistry.isPluginProvider(id)) {
                return res.status(400).json({ error: 'Not a plugin provider' });
            }

            // Check if provider supports multi-account
            if (!providerRegistry.supportsMultiAccount(id)) {
                return res.status(400).json({ error: 'Provider does not support multiple accounts' });
            }

            const accounts = await providerRegistry.getAccounts(id);
            res.json({ accounts });
        } catch (error) {
            console.error('Error getting provider accounts:', error);
            res.status(500).json({ error: 'Failed to get provider accounts' });
        }
    }

    /**
     * Remove a specific account from a multi-account plugin provider
     */
    private async removeProviderAccount(req: express.Request, res: express.Response) {
        try {
            const { id, accountId } = req.params;

            // Check if this is a plugin provider
            if (!providerRegistry.isPluginProvider(id)) {
                return res.status(400).json({ error: 'Not a plugin provider' });
            }

            // Check if provider supports multi-account
            if (!providerRegistry.supportsMultiAccount(id)) {
                return res.status(400).json({ error: 'Provider does not support multiple accounts' });
            }

            await providerRegistry.removeAccount(id, accountId);

            // Broadcast provider update to refresh UI after account removal
            this.broadcastProviderSync('provider_updated', { id });

            res.json({ success: true });
        } catch (error) {
            console.error('Error removing provider account:', error);
            res.status(500).json({ error: 'Failed to remove provider account' });
        }
    }

    /**
     * Refresh quotas for a multi-account plugin provider
     */
    private async refreshProviderQuotas(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            // Check if this is a plugin provider
            if (!providerRegistry.isPluginProvider(id)) {
                return res.status(400).json({ error: 'Not a plugin provider' });
            }

            // Check if provider supports multi-account
            if (!providerRegistry.supportsMultiAccount(id)) {
                return res.status(400).json({ error: 'Provider does not support multiple accounts' });
            }

            await providerRegistry.refreshQuotas(id);

            // Broadcast provider update to refresh UI after quota refresh
            this.broadcastProviderSync('provider_updated', { id });

            res.json({ success: true });
        } catch (error) {
            console.error('Error refreshing provider quotas:', error);
            res.status(500).json({ error: 'Failed to refresh provider quotas' });
        }
    }

    private async createProvider(req: express.Request, res: express.Response) {
        try {
            const {
                id,
                name,
                type,
                apiKey,
                baseURL,
                enabled,
                models,
                acpCommand,
                acpArgs,
                acpAuthMethodId,
                acpMcpServerIds,
                apiFormat,
                isResponseAPI,
                useMaxCompletionTokens,
            } = req.body;

            if (!name || !type) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            // Normalize common provider type aliases
            const TYPE_ALIASES: Record<string, string> = { gemini: 'google', 'google-gemini': 'google', gpt: 'openai', claude: 'anthropic' };
            const normalizedType = TYPE_ALIASES[type.toLowerCase()] || type;

            // Create base provider
            let newProvider = databaseService.createProvider(name, normalizedType, apiKey || '', baseURL, id);

            // Apply additional fields if provided (especially for ACP providers)
            const additionalUpdates: Record<string, unknown> = {};
            if (enabled !== undefined) additionalUpdates.enabled = enabled;
            if (models !== undefined) additionalUpdates.models = models;
            if (acpCommand !== undefined) additionalUpdates.acpCommand = acpCommand;
            if (acpArgs !== undefined) additionalUpdates.acpArgs = acpArgs;
            if (acpAuthMethodId !== undefined) additionalUpdates.acpAuthMethodId = acpAuthMethodId;
            if (acpMcpServerIds !== undefined) additionalUpdates.acpMcpServerIds = acpMcpServerIds;
            if (apiFormat !== undefined) additionalUpdates.apiFormat = apiFormat;
            if (isResponseAPI !== undefined) additionalUpdates.isResponseAPI = isResponseAPI;
            if (useMaxCompletionTokens !== undefined) additionalUpdates.useMaxCompletionTokens = useMaxCompletionTokens;

            if (Object.keys(additionalUpdates).length > 0) {
                const updated = databaseService.updateProvider(newProvider.id, additionalUpdates);
                if (updated) {
                    newProvider = updated;
                }
            }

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
            const oldProvider = databaseService.getProviderByIdFromDatabaseOnly(id);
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

    // Test provider connection using AI SDK
    private async testProvider(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;
            const { modelId: requestedModelId } = req.body as { modelId?: string };

            // Check if this is a plugin provider first
            if (providerRegistry.isPluginProvider(providerId)) {
                return this.testPluginProvider(res, providerId, requestedModelId);
            }

            const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);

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
            let testResult: { success: boolean; error?: string; latencyMs?: number; modelId?: string } = { success: false };

            // ACP providers need special handling - test by initializing a session
            if (provider.type === 'acp') {
                try {
                    const resolvedCommand = resolveWindowsAcpCommand(provider.acpCommand!);
                    console.log(`[TestProvider] ACP - Testing provider ${provider.name} (command: ${provider.acpCommand}, resolved: ${resolvedCommand})`);
                    const acpOptions: Parameters<typeof createACPProvider>[0] = {
                        command: resolvedCommand,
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

                return res.json(testResult);
            }

            // For all other providers, use AI SDK's generateText
            // Get the first enabled model for testing, or use provider-specific defaults
            const getDefaultTestModel = (providerType: string): string => {
                switch (providerType) {
                    case 'anthropic':
                        return 'claude-3-5-haiku-latest';
                    case 'google':
                        return 'gemini-2.0-flash';
                    case 'copilot':
                        return 'gpt-4o-mini';
                    default:
                        return 'gpt-4o-mini';
                }
            };

            // Use requested modelId if provided, otherwise fall back to first enabled model or default
            // provider.models is now string[] of enabled model IDs
            const testModelId = requestedModelId || provider.models?.[0] || getDefaultTestModel(provider.type);

            try {
                console.log(`[TestProvider] ${provider.type} - Testing with model: ${testModelId}`);
                const aiModel = await this.getAIModel(provider, testModelId);

                const result = await generateText({
                    model: aiModel,
                    messages: [{ role: 'user', content: 'Hi' }],
                    maxOutputTokens: 16, // Some providers require minimum 16
                    // Claude Subscription requires Claude Code system prompt for OAuth credentials
                    system: provider.type === 'claude-subscription' ? "You are Claude Code, Anthropic's official CLI for Claude." : undefined,
                });

                console.log(`[TestProvider] ${provider.type} - Success, response: ${result.text?.substring(0, 50)}...`);
                testResult = { success: true, latencyMs: Date.now() - startTime, modelId: testModelId };
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : 'Connection failed';
                console.error(`[TestProvider] ${provider.type} - Error:`, errorMessage);
                testResult = {
                    success: false,
                    error: errorMessage,
                    latencyMs: Date.now() - startTime,
                    modelId: testModelId,
                };
            }

            res.json(testResult);
        } catch (error) {
            console.error('Error testing provider:', error);
            res.status(500).json({ error: 'Failed to test provider connection' });
        }
    }

    // Test plugin provider connection
    private async testPluginProvider(res: express.Response, providerId: string, requestedModelId?: string) {
        const startTime = Date.now();

        try {
            // Check if plugin provider is authenticated
            const isAuth = await providerRegistry.isAuthenticated(providerId);
            if (!isAuth) {
                return res.status(400).json({ error: 'Plugin provider not authenticated' });
            }

            // Get models from plugin provider
            const models = await providerRegistry.getModels(providerId);
            if (models.length === 0) {
                return res.json({
                    success: true,
                    latencyMs: Date.now() - startTime,
                    error: 'No models available',
                });
            }

            // Use requested model or first available model
            const testModelId = requestedModelId || models[0].id;

            // Get AI model for testing
            const aiModel = await getAIModelByProviderId(providerId, testModelId);
            if (!aiModel) {
                return res.status(400).json({ error: 'Failed to create AI model for testing' });
            }

            // Test with a simple request
            const result = await generateText({
                model: aiModel,
                messages: [{ role: 'user', content: 'Hi' }],
                maxOutputTokens: 16,
            });

            console.log(`[TestProvider] plugin - Success, response: ${result.text?.substring(0, 50)}...`);
            return res.json({
                success: true,
                latencyMs: Date.now() - startTime,
                modelId: testModelId,
            });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Connection failed';
            console.error(`[TestProvider] plugin - Error:`, errorMessage);
            return res.json({
                success: false,
                error: errorMessage,
                latencyMs: Date.now() - startTime,
            });
        }
    }

    private async getModels(_req: express.Request, res: express.Response) {
        try {
            const providersWithModels = databaseService.getAllProviders().filter(provider => provider.enabled);

            const models = await Promise.all(
                providersWithModels.flatMap(provider => {
                    // Build a map of model id to model data from availableModels
                    const availableModels = (provider.availableModels || []) as StoredProviderModel[];
                    const modelDataMap = new Map<string, StoredProviderModel>();
                    for (const m of availableModels) {
                        modelDataMap.set(m.id, m);
                    }

                    // provider.models is now string[] of enabled model IDs
                    const enabledModelIds = (provider.models || []) as string[];
                    return enabledModelIds.map(async modelId => {
                        // Get model data from availableModels
                        const modelData = modelDataMap.get(modelId);
                        const displayName = modelData?.name || modelId;
                        // Get capabilities with user customizations merged
                        const mergedCapabilities = await getModelCapabilitiesWithOverrides(modelId, provider.type, {
                            userCapabilities: modelData?.capabilityOverrides,
                            forApiResponse: true,
                        });

                        return {
                            providerId: provider.id,
                            providerName: provider.name,
                            providerType: provider.type,
                            id: modelId,
                            name: displayName,
                            capabilities: mergedCapabilities,
                        };
                    });
                })
            );

            // Also include models from plugin providers (only enabled models)
            const pluginProviderModels: Array<{
                providerId: string;
                providerName: string;
                providerType: string;
                id: string;
                name: string;
                capabilities: Record<string, unknown>;
            }> = [];

            const pluginProvidersInfo = await providerRegistry.getAllProvidersInfo();
            for (const info of pluginProvidersInfo) {
                // Include plugin providers that are authenticated or don't require authentication
                if (info.isAuthenticated || info.authType === 'none') {
                    try {
                        // Get enabled models from storage instead of all available models
                        const enabledModels = this.getPluginProviderEnabledModels(info.id);

                        // If no models are enabled, skip this provider
                        if (enabledModels.length === 0) {
                            continue;
                        }

                        // Get all available models to merge capabilities
                        const allModels = await providerRegistry.getModels(info.id);

                        for (const enabledModelId of enabledModels) {
                            // Find the full model info from available models
                            const fullModelInfo = allModels.find(m => m.id === enabledModelId);

                            pluginProviderModels.push({
                                providerId: info.id,
                                providerName: info.name,
                                providerType: 'plugin',
                                id: enabledModelId,
                                name: fullModelInfo?.name || enabledModelId,
                                capabilities: {
                                    streaming: fullModelInfo?.capabilities?.streaming ?? true,
                                    reasoning: fullModelInfo?.capabilities?.reasoning ?? false,
                                    functionCalling: fullModelInfo?.capabilities?.functionCalling ?? false,
                                    vision: fullModelInfo?.capabilities?.vision ?? false,
                                    contextWindow: fullModelInfo?.contextWindow,
                                    maxOutputTokens: fullModelInfo?.maxOutputTokens,
                                },
                            });
                        }
                    } catch (error) {
                        console.error(`Error getting models from plugin provider ${info.id}:`, error);
                    }
                }
            }

            res.json({ data: [...models, ...pluginProviderModels] });
        } catch (error) {
            console.error('Error getting models:', error);
            res.status(500).json({ error: 'Failed to get models' });
        }
    }

    // Returns only the stored availableModels from database
    private async getProviderModels(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;

            // Check if this is a plugin provider
            if (providerRegistry.isPluginProvider(providerId)) {
                try {
                    const models = await providerRegistry.getModels(providerId);
                    const sdkType = providerRegistry.getSDKType(providerId);

                    const modelsWithCapabilities = await Promise.all(
                        models.map(async m => ({
                            id: m.id,
                            name: m.name || m.id,
                            capabilities: await getModelCapabilitiesForApi(m.id, sdkType),
                            autoDetectedCapabilities: await getModelCapabilitiesForApi(m.id, sdkType),
                        }))
                    );

                    return res.json({
                        data: modelsWithCapabilities.map(m => m.id),
                        models: modelsWithCapabilities,
                    });
                } catch (error) {
                    console.error('Error getting plugin provider models:', error);
                    return res.status(500).json({ error: 'Failed to get plugin provider models' });
                }
            }

            const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);

            if (!provider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // Return stored availableModels from database, merged with auto-detected capabilities
            // User customizations are now stored directly in availableModels
            const availableModels = (provider.availableModels || []) as StoredProviderModel[];

            // Filter out invalid models (missing id) that might exist from corrupted data
            const validModels = availableModels.filter(m => m && typeof m.id === 'string' && m.id.length > 0);

            const modelsWithCapabilities = await Promise.all(
                validModels.map(async m => {
                    // Get auto-detected capabilities (without user overrides)
                    const autoDetectedCapabilities = await getModelCapabilitiesForApi(m.id, provider.type);
                    // Get merged capabilities (auto-detected + user overrides from capabilityOverrides)
                    const mergedCapabilities = await getModelCapabilitiesWithOverrides(m.id, provider.type, {
                        userCapabilities: m.capabilityOverrides,
                        forApiResponse: true,
                    });

                    return {
                        id: m.id,
                        name: m.name,
                        capabilities: mergedCapabilities,
                        autoDetectedCapabilities,
                        isManual: m.isManual,
                    };
                })
            );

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
            const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);
            if (!provider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            if (provider.type !== 'acp') {
                return res.status(400).json({ error: 'Provider is not an ACP provider' });
            }

            if (!provider.acpCommand) {
                return res.status(400).json({ error: 'ACP command is not configured' });
            }

            // Gemini CLI doesn't support slash commands, return empty array immediately
            if (provider.acpCommand === 'gemini') {
                console.log(`[ACP] Gemini CLI doesn't support slash commands, returning empty array`);
                return res.json({
                    commands: [],
                    threadId,
                    providerId,
                });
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
                    ? provider.acpMcpServerIds.map(id => databaseService.getMCPServerById(id)).filter((s): s is NonNullable<typeof s> => s != null)
                    : [];

                // Claude Code ACP handles auth externally via `claude /login` - don't pass authMethodId
                const shouldSkipAuth = provider.acpCommand === 'claude-code-acp';
                const acpConfig: ACPSessionConfig = {
                    command: resolveWindowsAcpCommand(provider.acpCommand),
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
                    const model = acpSession.provider.languageModel() as any;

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

            // Check if this is a plugin provider
            if (providerRegistry.isPluginProvider(providerId)) {
                try {
                    // Use fetchModels to get fresh data from the plugin's backend API
                    const models = await providerRegistry.fetchModels(providerId);
                    const sdkType = providerRegistry.getSDKType(providerId);

                    // Convert to ModelWithCapabilities format
                    const modelsWithCapabilities: ModelWithCapabilities[] = await Promise.all(
                        models.map(async m => ({
                            id: m.id,
                            name: m.name || m.id,
                            capabilities: await getModelCapabilitiesForApi(m.id, sdkType),
                            autoDetectedCapabilities: await getModelCapabilitiesForApi(m.id, sdkType),
                        }))
                    );

                    // Get updated plugin provider info for response
                    const pluginProviders = await this.getPluginProvidersForAPI();
                    const updatedProvider = pluginProviders.find(p => p.id === providerId);

                    if (updatedProvider) {
                        // Broadcast provider update to all connected clients
                        this.broadcastProviderSync('provider_updated', updatedProvider);
                    }

                    return res.json({ models: modelsWithCapabilities });
                } catch (error) {
                    console.error('Error fetching plugin provider models:', error);
                    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                    return res.status(500).json({ error: `Failed to fetch models: ${errorMessage}` });
                }
            }

            const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);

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
                        const fallbackModels = ['gpt-4o-mini', 'gpt-4o', 'gpt-4-turbo', 'gpt-3.5-turbo'];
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
                        const fallbackModels = ['gpt-4o-mini', 'gpt-4o', 'claude-3-5-sonnet-20241022', 'gemini-1.5-pro', 'deepseek-chat'];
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
                        const fallbackModels = ['openai/gpt-4o-mini', 'openai/gpt-4o', 'anthropic/claude-3.5-sonnet', 'google/gemini-pro-1.5'];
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
                case 'zai-coding-plan': {
                    try {
                        // Coding Plan uses dedicated coding endpoint: https://api.z.ai/api/coding/paas/v4
                        const baseURL = provider.baseURL || 'https://api.z.ai/api/coding/paas/v4';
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
                                    capabilities: await getModelCapabilitiesForApi(id, 'zhipuai'),
                                }))
                            );
                        } else {
                            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                        }
                    } catch (error) {
                        console.error('Error fetching Z.AI Coding Plan models:', error);
                        // Fallback to known GLM models if API call fails
                        const fallbackModels = ['glm-4.7', 'glm-4.6', 'glm-4.5'];
                        modelsWithCapabilities = await Promise.all(
                            fallbackModels.map(async id => ({
                                id,
                                name: id.toUpperCase().replace('-', ' '),
                                capabilities: await getModelCapabilitiesForApi(id, 'zhipuai'),
                            }))
                        );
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
                case 'claude-subscription': {
                    // Claude Pro/Max subscription - fetch models using OAuth Bearer token
                    try {
                        const accessToken = await claudeSubscriptionService.getAccessToken();
                        const modelFetchHeaders = {
                            authorization: `Bearer ${accessToken}`,
                            'anthropic-version': '2023-06-01',
                            'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
                            'Content-Type': 'application/json',
                        };
                        console.log('[ClaudeSubscription] Fetching models with headers:', {
                            hasAuthorization: !!modelFetchHeaders.authorization,
                            anthropicBeta: modelFetchHeaders['anthropic-beta'],
                        });
                        // Use native fetch like opencode does
                        const response = await fetch('https://api.anthropic.com/v1/models', {
                            headers: modelFetchHeaders,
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
                            console.error('[ClaudeSubscription] Failed to fetch models:', response.status, errorText);
                            return res.status(response.status).json({
                                error: `Failed to fetch models: ${response.status} ${response.statusText}`,
                                details: errorText,
                            });
                        }
                    } catch (error) {
                        console.error('[ClaudeSubscription] Error fetching models:', error);
                        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                        return res.status(500).json({
                            error: `Failed to fetch models: ${errorMessage}`,
                        });
                    }
                    break;
                }
                case 'azure': {
                    // Azure OpenAI uses deployment names which are custom per resource
                    // We provide common deployment name suggestions, users should add their actual deployment names
                    const azureModels = [
                        { id: 'gpt-4o-mini', name: 'GPT-4o Mini' },
                        { id: 'gpt-4o', name: 'GPT-4o' },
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
                case 'cloudflare-ai-gateway': {
                    if (!provider.baseURL) {
                        return res
                            .status(400)
                            .json({ error: 'Gateway URL is required (e.g., https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/openai)' });
                    }
                    // Detect upstream provider from the gateway URL
                    const cfUrl = provider.baseURL.toLowerCase();
                    const isAnthropicGateway = cfUrl.includes('/anthropic');
                    const isGoogleGateway = cfUrl.includes('/google');

                    if (isAnthropicGateway) {
                        // Anthropic via Cloudflare
                        try {
                            const response = await networkFetch(`${provider.baseURL}/models`, {
                                headers: { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' },
                            });
                            if (response.ok) {
                                const data = await response.json();
                                const modelIds = data.data?.map((m: { id: string }) => m.id) || [];
                                modelsWithCapabilities = await Promise.all(
                                    modelIds.map(async (id: string) => ({ id, name: id, capabilities: await getModelCapabilitiesForApi(id, 'anthropic') }))
                                );
                            }
                        } catch {
                            const fallback = ['claude-sonnet-4-20250514', 'claude-opus-4-20250918', 'claude-3-5-haiku-20241022'];
                            modelsWithCapabilities = await Promise.all(
                                fallback.map(async id => ({ id, name: id, capabilities: await getModelCapabilitiesForApi(id, 'anthropic') }))
                            );
                        }
                    } else if (isGoogleGateway) {
                        // Google via Cloudflare
                        try {
                            const response = await networkFetch(`${provider.baseURL}/models?key=${provider.apiKey}`);
                            if (response.ok) {
                                const data = await response.json();
                                const modelIds = (data.models || []).map((m: { name: string }) => m.name.replace('models/', ''));
                                modelsWithCapabilities = await Promise.all(
                                    modelIds.map(async (id: string) => ({ id, name: id, capabilities: await getModelCapabilitiesForApi(id, 'google') }))
                                );
                            }
                        } catch {
                            modelsWithCapabilities = [];
                        }
                    } else {
                        // OpenAI-compatible (default)
                        try {
                            const response = await networkFetch(`${provider.baseURL}/models`, {
                                headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
                            });
                            if (response.ok) {
                                const data = await response.json();
                                const modelIds = data.data?.map((m: { id: string }) => m.id) || [];
                                modelsWithCapabilities = await Promise.all(
                                    modelIds.map(async (id: string) => ({ id, name: id, capabilities: await getModelCapabilitiesForApi(id, 'openai') }))
                                );
                            }
                        } catch {
                            const fallback = ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo'];
                            modelsWithCapabilities = await Promise.all(
                                fallback.map(async id => ({ id, name: id, capabilities: await getModelCapabilitiesForApi(id, 'openai') }))
                            );
                        }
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
                        const linkedProvider = databaseService.getProviderByIdFromDatabaseOnly(provider.acpApiProviderId);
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
                                    case 'openai':
                                        // OpenAI models endpoint
                                        modelsApiURL = (linkedProvider.baseURL || 'https://api.openai.com/v1') + '/models';
                                        headers = {
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        };
                                        break;
                                    case 'deepseek':
                                        // DeepSeek uses OpenAI-compatible API
                                        modelsApiURL = (linkedProvider.baseURL || 'https://api.deepseek.com') + '/models';
                                        headers = {
                                            Authorization: `Bearer ${linkedProvider.apiKey}`,
                                        };
                                        break;
                                    case 'azure':
                                        // Azure OpenAI - models endpoint varies by deployment
                                        // For now, skip model fetching for Azure (use configured models)
                                        modelsApiURL = '';
                                        headers = {};
                                        break;
                                    case 'custom':
                                        // Custom OpenAI-compatible provider
                                        modelsApiURL = linkedProvider.baseURL ? `${linkedProvider.baseURL}/models` : '';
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

                                // Skip model fetching if URL is empty (e.g., Azure)
                                if (!modelsApiURL) {
                                    console.log(`[ACP] Skipping model fetch for ${linkedProvider.type}, using configured models`);
                                } else {
                                    console.log(`[ACP] Fetching models from: ${modelsApiURL}`);
                                }

                                try {
                                    if (!modelsApiURL) {
                                        // Skip to ACP discovery
                                        throw new Error('No models API URL configured');
                                    }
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
                        const resolvedCommand = resolveWindowsAcpCommand(provider.acpCommand);
                        console.log(`[ACP] Discovering models for provider ${provider.name} (command: ${provider.acpCommand}, resolved: ${resolvedCommand})`);
                        // Create a temporary provider to discover models
                        const acpDiscoverOptions: Parameters<typeof createACPProvider>[0] = {
                            command: resolvedCommand,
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

            // Get existing models from database to preserve user-customized capabilities and providerOptions
            const existingAvailableModels = (provider.availableModels || []) as StoredProviderModel[];
            const existingModelsMap = new Map(existingAvailableModels.map(m => [m.id, m]));
            const manualModels = existingAvailableModels.filter(m => m.isManual);

            // Merge fetched models with manual models
            // IMPORTANT: Preserve user-customized capabilities and providerOptions from existing models
            const fetchedModelIds = new Set(modelsWithCapabilities.map(m => m.id));
            const modelsToStore: StoredProviderModel[] = [
                // Fetched models - preserve user-customized capabilities and providerOptions if they exist
                ...modelsWithCapabilities.map(m => {
                    const existing = existingModelsMap.get(m.id);
                    return {
                        id: m.id,
                        name: m.name,
                        // Preserve user-customized capability overrides (e.g., embedding: true)
                        capabilityOverrides: existing?.capabilityOverrides,
                        // Preserve providerOptions if set by user
                        providerOptions: existing?.providerOptions,
                    };
                }),
                // Manual models that are not in fetched results (keep all their existing fields)
                ...manualModels
                    .filter(m => !fetchedModelIds.has(m.id))
                    .map(m => ({
                        id: m.id,
                        name: m.name,
                        isManual: m.isManual,
                        capabilityOverrides: m.capabilityOverrides,
                        providerOptions: m.providerOptions,
                    })),
            ];

            // Store in provider's availableModels field
            const updatedProvider = databaseService.updateProviderAvailableModels(providerId, modelsToStore);

            if (!updatedProvider) {
                return res.status(500).json({ error: 'Failed to update provider models' });
            }

            // Broadcast provider update
            this.broadcastProviderSync('provider_updated', updatedProvider);

            // Build a map of auto-detected capabilities from the fetched models for response
            const autoDetectedCapsMap = new Map(modelsWithCapabilities.map(m => [m.id, m.capabilities]));

            // Return the updated models with merged capabilities (auto-detected + user overrides)
            // Include autoDetectedCapabilities for the frontend Model Options dialog
            res.json({
                data: modelsToStore.map(m => m.id),
                models: await Promise.all(
                    modelsToStore.map(async m => {
                        // Get auto-detected capabilities from fetch result, or dynamically fetch for manual models
                        const autoDetectedCaps = autoDetectedCapsMap.get(m.id) || (await getModelCapabilitiesForApi(m.id, provider.type));
                        // Merge with user overrides (capabilityOverrides from stored model)
                        const mergedCaps = await getModelCapabilitiesWithOverrides(m.id, provider.type, {
                            userCapabilities: m.capabilityOverrides,
                            forApiResponse: true,
                        });
                        return {
                            id: m.id,
                            name: m.name,
                            capabilities: mergedCaps,
                            autoDetectedCapabilities: autoDetectedCaps,
                            isManual: m.isManual,
                        };
                    })
                ),
            });
        } catch (error) {
            console.error('Error fetching provider models:', error);
            res.status(500).json({ error: 'Failed to fetch provider models' });
        }
    }

    private async updateProviderModels(req: express.Request, res: express.Response) {
        try {
            const providerId = req.params.id;
            const { models, availableModels } = req.body;

            if (!models || !Array.isArray(models)) {
                return res.status(400).json({ error: 'Models array is required' });
            }

            // Check if this is a plugin provider
            if (providerRegistry.isPluginProvider(providerId)) {
                // Save to app settings instead of database
                await this.savePluginProviderEnabledModels(providerId, models);

                // Get updated plugin provider info for response
                const pluginProviders = await this.getPluginProvidersForAPI();
                const updatedProvider = pluginProviders.find(p => p.id === providerId);

                if (updatedProvider) {
                    // Broadcast provider update to all connected clients
                    this.broadcastProviderSync('provider_updated', updatedProvider);
                    return res.json(updatedProvider);
                }

                return res.status(404).json({ error: 'Plugin provider not found' });
            }

            // Update provider models in database
            let updatedProvider = databaseService.updateProviderModels(providerId, models);

            if (!updatedProvider) {
                return res.status(404).json({ error: 'Provider not found' });
            }

            // Also update availableModels if provided (for storing options on non-enabled models)
            // IMPORTANT: Frontend may send either:
            // - 'capabilityOverrides': explicit user overrides for a specific model
            //   - null: means "reset to default" (clear all user overrides)
            //   - object: means user has customized some capabilities
            // - 'capabilities': merged value from API (should NOT be stored as overrides)
            // We preserve existing capabilityOverrides unless frontend explicitly sends capabilityOverrides.
            if (availableModels && Array.isArray(availableModels)) {
                // Get existing models from database to preserve capabilityOverrides
                const existingProvider = databaseService.getProviderByIdFromDatabaseOnly(providerId);
                const existingModelsMap = new Map(((existingProvider?.availableModels || []) as StoredProviderModel[]).map(m => [m.id, m]));

                const convertedModels = availableModels.map((m: any) => {
                    const existing = existingModelsMap.get(m.id);
                    // Check if frontend explicitly sent capabilityOverrides (means user edited this model)
                    // Note: 'capabilityOverrides' in m checks for property existence, works with null
                    const hasExplicitOverrides = 'capabilityOverrides' in m;

                    return {
                        id: m.id,
                        name: m.name,
                        isManual: m.isManual,
                        providerOptions: m.providerOptions,
                        // If frontend explicitly set capabilityOverrides:
                        // - null means "reset to default" (clear overrides) -> store undefined
                        // - object means user customizations -> store the object
                        // Otherwise, preserve existing capabilityOverrides from database.
                        capabilityOverrides: hasExplicitOverrides
                            ? m.capabilityOverrides === null
                                ? undefined
                                : m.capabilityOverrides
                            : existing?.capabilityOverrides,
                    };
                });
                updatedProvider = databaseService.updateProviderAvailableModels(providerId, convertedModels) || updatedProvider;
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
        let model: any;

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
                    // Enable fine-grained tool streaming for real-time tool input updates
                    headers: {
                        'anthropic-beta': 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
                    },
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
                // Check if model supports 128K output (Claude 3.7 Sonnet, Claude 4 series)
                const supports128KOutput = modelId.includes('claude-3-7') || modelId.includes('claude-3.7');
                // Check if model requires Responses API (gpt-5* models)
                const requiresResponsesApi = modelId.toLowerCase().startsWith('gpt-5');

                // Custom fetch wrapper to add APP-Code header and anthropic-beta header for 128K output
                const aihubmixFetch: typeof fetch = (input, init) => {
                    const headers = new Headers(init?.headers);
                    headers.set('APP-Code', 'OJQA1051');
                    // Add anthropic-beta header for models that support 128K output
                    if (supports128KOutput) {
                        headers.set('anthropic-beta', 'output-128k-2025-02-19');
                    }
                    return networkFetch(input, { ...init, headers });
                };
                const aihubmix = createAihubmix({
                    apiKey: provider.apiKey,
                    fetch: aihubmixFetch,
                });
                // Use Responses API for gpt-5* models, Chat Completions API for others
                if (requiresResponsesApi) {
                    console.log(`[aihubmix] Using Responses API for model: ${modelId}`);
                    model = aihubmix.responses(modelId);
                } else {
                    model = aihubmix(modelId);
                }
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
            case 'claude-subscription': {
                // Claude Subscription (Pro/Max) uses OAuth tokens with Anthropic API
                // Exactly matches opencode-anthropic-auth implementation

                // Custom fetch wrapper exactly like opencode-anthropic-auth
                // IMPORTANT: Get fresh token on EVERY request (like opencode does)
                const claudeSubscriptionFetch: typeof fetch = async (input, init) => {
                    // Get fresh access token on every request (exactly like opencode)
                    const accessToken = await claudeSubscriptionService.getAccessToken();

                    // Merge OAuth beta headers with any existing beta headers
                    const incomingBeta = (init?.headers as Record<string, string>)?.['anthropic-beta'] || '';
                    const incomingBetasList = incomingBeta
                        .split(',')
                        .map(b => b.trim())
                        .filter(Boolean);

                    const mergedBetas = [
                        ...new Set([
                            'oauth-2025-04-20',
                            'claude-code-20250219',
                            'interleaved-thinking-2025-05-14',
                            'fine-grained-tool-streaming-2025-05-14',
                            ...incomingBetasList,
                        ]),
                    ].join(',');

                    // Build headers exactly like opencode does
                    const headers: Record<string, string> = {
                        ...(init?.headers as Record<string, string>),
                        authorization: `Bearer ${accessToken}`,
                        'anthropic-beta': mergedBetas,
                    };
                    // Remove x-api-key header (SDK adds it but OAuth doesn't use it)
                    delete headers['x-api-key'];
                    // Override user-agent to match OpenCode's Bun runtime
                    headers['user-agent'] = 'ai-sdk/anthropic/2.0.50 ai-sdk/provider-utils/3.0.18 runtime/bun/1.3.5';

                    // Modify body to match OpenCode's format
                    let modifiedInit = init;
                    if (init?.body) {
                        try {
                            const bodyStr = typeof init.body === 'string' ? init.body : String(init.body);
                            const bodyObj = JSON.parse(bodyStr);

                            // Prepend Claude Code system message (required for OAuth)
                            if (bodyObj.system && Array.isArray(bodyObj.system)) {
                                bodyObj.system.unshift({
                                    type: 'text',
                                    text: "You are Claude Code, Anthropic's official CLI for Claude.",
                                    cache_control: { type: 'ephemeral' },
                                });
                            } else if (typeof bodyObj.system === 'string') {
                                bodyObj.system = [
                                    {
                                        type: 'text',
                                        text: "You are Claude Code, Anthropic's official CLI for Claude.",
                                        cache_control: { type: 'ephemeral' },
                                    },
                                    {
                                        type: 'text',
                                        text: bodyObj.system,
                                    },
                                ];
                            }

                            modifiedInit = {
                                ...init,
                                body: JSON.stringify(bodyObj),
                            };
                        } catch (e) {
                            console.log('[ClaudeSubscription] Failed to modify body:', e);
                        }
                    }

                    // Use native fetch like opencode does (not networkFetch)
                    return fetch(input, {
                        ...modifiedInit,
                        headers,
                    });
                };

                const anthropic = createAnthropic({
                    // Empty string - exactly like opencode
                    apiKey: '',
                    fetch: claudeSubscriptionFetch,
                    // Pass headers to createAnthropic like opencode does via CUSTOM_LOADERS
                    headers: {
                        'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
                    },
                });
                model = anthropic(modelId);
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
            case 'zai-coding-plan': {
                // Z.AI Coding Plan uses OpenAI-compatible API
                // Coding Plan uses dedicated coding endpoint: https://api.z.ai/api/coding/paas/v4
                const zaiBaseURL = provider.baseURL || 'https://api.z.ai/api/coding/paas/v4';
                console.log(`[Z.AI Coding Plan] Using baseURL: ${zaiBaseURL}, model: ${modelId}`);
                const zai = createOpenAICompatible({
                    name: 'zai-coding-plan',
                    apiKey: provider.apiKey,
                    baseURL: zaiBaseURL,
                    fetch: networkFetch,
                });
                model = zai(modelId);
                break;
            }
            case 'cloudflare-ai-gateway': {
                const cfGatewayUrl = provider.baseURL?.toLowerCase() || '';
                if (cfGatewayUrl.includes('/anthropic')) {
                    const anthropic = createAnthropic({
                        apiKey: provider.apiKey,
                        baseURL: provider.baseURL || undefined,
                        fetch: networkFetch,
                        headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14' },
                    });
                    model = anthropic(modelId);
                } else if (cfGatewayUrl.includes('/google')) {
                    const google = createGoogleGenerativeAI({
                        apiKey: provider.apiKey,
                        baseURL: provider.baseURL || undefined,
                        fetch: networkFetch,
                    });
                    model = google(modelId);
                } else {
                    // OpenAI-compatible (default)
                    const openai = createOpenAI({
                        apiKey: provider.apiKey,
                        baseURL: provider.baseURL || undefined,
                        fetch: networkFetch,
                    });
                    model = openai(modelId);
                }
                break;
            }
            case 'custom': {
                // Determine API format: use apiFormat if set, fallback to isResponseAPI for backwards compatibility
                const format = provider.apiFormat || (provider.isResponseAPI ? 'openai-responses' : 'openai-chat');

                if (format === 'anthropic') {
                    // Use Anthropic SDK for Anthropic-compatible APIs
                    const anthropic = createAnthropic({
                        apiKey: provider.apiKey,
                        baseURL: provider.baseURL || undefined,
                        fetch: networkFetch,
                    });
                    model = anthropic(modelId);
                } else if (format === 'openai-responses') {
                    // Use OpenAI SDK for Responses API support
                    const openai = createOpenAI({
                        apiKey: provider.apiKey,
                        baseURL: provider.baseURL!,
                        fetch: networkFetch,
                    });
                    model = openai.responses(modelId);
                } else {
                    // Custom fetch wrapper to convert max_tokens to max_completion_tokens if needed
                    const customFetch: typeof fetch = provider.useMaxCompletionTokens
                        ? async (input, init) => {
                              if (init?.body) {
                                  try {
                                      const bodyStr = typeof init.body === 'string' ? init.body : String(init.body);
                                      const bodyObj = JSON.parse(bodyStr);
                                      // Convert max_tokens to max_completion_tokens for newer OpenAI models
                                      if ('max_tokens' in bodyObj) {
                                          bodyObj.max_completion_tokens = bodyObj.max_tokens;
                                          delete bodyObj.max_tokens;
                                          return networkFetch(input, {
                                              ...init,
                                              body: JSON.stringify(bodyObj),
                                          });
                                      }
                                  } catch {
                                      // If parsing fails, proceed with original body
                                  }
                              }
                              return networkFetch(input, init);
                          }
                        : networkFetch;

                    // Use OpenAI-compatible for better third-party service support
                    const openai = createOpenAICompatible({
                        name: provider.name,
                        apiKey: provider.apiKey,
                        baseURL: provider.baseURL!,
                        fetch: customFetch,
                    });
                    model = openai(modelId);
                }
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
                    ? provider.acpMcpServerIds.map(id => databaseService.getMCPServerById(id)).filter((s): s is NonNullable<typeof s> => s != null)
                    : [];

                // Build apiProviderEnv if an external API provider is configured
                let apiProviderEnv: ACPSessionConfig['apiProviderEnv'] | undefined;
                let codexLinkedProviderId: string | undefined;
                if (provider.acpApiProviderId) {
                    const linkedProvider = databaseService.getProviderByIdFromDatabaseOnly(provider.acpApiProviderId);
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
                                case 'openai':
                                case 'deepseek':
                                case 'azure':
                                case 'zai-coding-plan':
                                case 'custom':
                                    // OpenAI-compatible providers: use local Anthropic API proxy
                                    // The proxy converts Anthropic Messages API → OpenAI Chat Completions API
                                    baseURL = `http://localhost:${this.port}/anthropic-proxy/${linkedProvider.id}`;
                                    break;
                                default:
                                    baseURL = linkedProvider.baseURL || 'https://api.anthropic.com';
                            }

                            // Determine if we need model mapping and if using OpenAI-compatible proxy
                            const isOpenAICompatible = ['openai', 'deepseek', 'azure', 'custom', 'aihubmix', 'zai-coding-plan'].includes(linkedProvider.type);
                            const needsModelMapping = linkedProvider.type !== 'anthropic';
                            const modelMapping = provider.acpModelMapping;

                            // For OpenAI-compatible providers using our proxy, store linkedProviderId for model mapping
                            if (isOpenAICompatible) {
                                codexLinkedProviderId = linkedProvider.id;
                            }

                            // For third-party providers, set model mapping env vars from config
                            // so Claude Code uses the correct model names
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

                            if (isOpenAICompatible) {
                                console.log(`[ACP] Using Anthropic API proxy for OpenAI-compatible provider: ${linkedProvider.name} (${linkedProvider.type})`);
                                console.log(`[ACP] Proxy URL: ${baseURL}`);
                                console.log(`[ACP] Target model: ${modelId}`);
                            } else {
                                console.log(`[ACP] Using linked Anthropic-compatible provider: ${linkedProvider.name} (${linkedProvider.type})`);
                                console.log(`[ACP] ANTHROPIC_BASE_URL: ${baseURL}`);
                            }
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

                // Determine the actual target model for the linked provider
                // For Claude Code ACP with OpenAI-compatible providers, use model mapping
                // For Codex ACP, use the selected modelId directly
                let actualTargetModelId: string | undefined;
                if (codexLinkedProviderId) {
                    const linkedProvider = databaseService.getProviderByIdFromDatabaseOnly(provider.acpApiProviderId!);
                    if (provider.acpCommand === 'claude-code-acp') {
                        // Use model mapping for Claude Code ACP
                        // linkedProvider.models is now string[] of enabled model IDs
                        const modelMapping = provider.acpModelMapping;
                        actualTargetModelId = modelMapping?.defaultModel || linkedProvider?.models?.[0] || modelId;
                    } else {
                        // For Codex ACP, use modelId directly
                        actualTargetModelId = modelId;
                    }
                }

                const acpConfig: ACPSessionConfig = {
                    command: resolveWindowsAcpCommand(provider.acpCommand),
                    args: provider.acpArgs || [],
                    cwd: options.workspacePath || process.cwd(),
                    mcpServers,
                    authMethodId,
                    apiProviderEnv,
                    // Store linked provider ID and target model for proxy
                    linkedProviderId: codexLinkedProviderId,
                    targetModelId: actualTargetModelId,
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

                let acpModel: any;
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

                    middleware: hermesToolMiddleware as any,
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

    /**
     * Inject dummy thought signatures into message content parts for Gemini image generation models.
     * This is required because when using Gemini models with thinking enabled, the API requires
     * thought signatures on ALL content parts in the conversation history.
     * See: https://ai.google.dev/gemini-api/docs/thought-signatures
     */
    private injectThoughtSignaturesForGemini(modelMessages: ModelMessage[]): ModelMessage[] {
        const DUMMY_THOUGHT_SIGNATURE = 'context_engineering_is_the_way_to_go';

        const injectIntoContentPart = (part: any): any => {
            if (!part || typeof part !== 'object') return part;

            // Skip parts that already have a thought signature
            if (part.providerOptions?.google?.thoughtSignature) return part;

            // Only inject into text, image, and file parts
            if (part.type === 'text' || part.type === 'image' || part.type === 'file') {
                return {
                    ...part,
                    providerOptions: {
                        ...part.providerOptions,
                        google: {
                            ...part.providerOptions?.google,
                            thoughtSignature: DUMMY_THOUGHT_SIGNATURE,
                        },
                    },
                };
            }

            return part;
        };

        return modelMessages.map(message => {
            if (!message || !Array.isArray(message.content)) {
                return message;
            }

            // Process user and assistant messages
            if (message.role === 'user' || message.role === 'assistant') {
                const newContent = message.content.map(injectIntoContentPart);
                return { ...message, content: newContent };
            }

            return message;
        });
    }

    // Removed provider-specific patching; normalization above is provider-agnostic.

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    private resolveToolSelection(toolKeys?: string[] | null, _threadId?: string): Record<string, any> | undefined {
        console.log('[Tools] resolveToolSelection called with toolKeys:', toolKeys);

        if (!Array.isArray(toolKeys) || toolKeys.length === 0) {
            console.log('[Tools] No tool keys provided, returning undefined');
            return undefined;
        }

        // Separate built-in tools, MCP tools, and plugin tools
        const builtInToolKeys: (keyof BuiltInToolSet)[] = [];
        const mcpToolKeys: string[] = [];
        const pluginToolKeys: string[] = [];

        for (const key of toolKeys) {
            if (typeof key !== 'string') continue;
            if (key.includes('__')) {
                // MCP tool format: serverName__toolName
                mcpToolKeys.push(key);
            } else if (key in builtInTools) {
                builtInToolKeys.push(key as keyof BuiltInToolSet);
            } else if (isPluginToolId(key)) {
                // Plugin tool format: pluginId.toolName
                pluginToolKeys.push(key);
            }
        }

        console.log('[Tools] Built-in tool keys:', builtInToolKeys);
        console.log('[Tools] MCP tool keys:', mcpToolKeys);
        console.log('[Tools] Plugin tool keys:', pluginToolKeys);

        // Build tool entries
        const toolEntries: [string, any][] = [];

        // Add built-in tools
        for (const key of builtInToolKeys) {
            toolEntries.push([key, builtInTools[key]]);
        }

        // Add MCP tools (wrapped with hooks to enable plugin event tracking)
        const mcpToolSet = mcpClientManager.getMCPToolSet();
        const mcpResourceToolSet = mcpClientManager.getMCPResourceToolSet();
        const combinedMcpToolSet = { ...mcpToolSet, ...mcpResourceToolSet };
        console.log('[Tools] Available MCP tools from mcpClientManager:', Object.keys(combinedMcpToolSet));

        // Collect MCP tools to wrap
        const mcpToolsToWrap: Record<string, any> = {};
        for (const key of mcpToolKeys) {
            if (combinedMcpToolSet[key]) {
                mcpToolsToWrap[key] = combinedMcpToolSet[key];
                console.log('[Tools] Added MCP tool:', key);
            } else {
                console.log('[Tools] MCP tool not found:', key);
            }
        }

        // Wrap MCP tools with hooks (like built-in tools) so plugin events are triggered
        if (Object.keys(mcpToolsToWrap).length > 0) {
            const wrappedMcpTools = wrapToolsWithHooks(mcpToolsToWrap);
            for (const [key, tool] of Object.entries(wrappedMcpTools)) {
                toolEntries.push([key, tool]);
            }
        }

        // Add plugin tools (wrapped with hooks for event tracking)
        const pluginToolsToWrap: Record<string, any> = {};
        for (const key of pluginToolKeys) {
            const pluginTool = getPluginToolForAISDK(key);
            if (pluginTool) {
                pluginToolsToWrap[key] = pluginTool;
                console.log('[Tools] Added plugin tool:', key);
            } else {
                console.log('[Tools] Plugin tool not found:', key);
            }
        }

        // Wrap plugin tools with hooks so plugin events are triggered
        if (Object.keys(pluginToolsToWrap).length > 0) {
            const wrappedPluginTools = wrapToolsWithHooks(pluginToolsToWrap);
            for (const [key, tool] of Object.entries(wrappedPluginTools)) {
                toolEntries.push([key, tool]);
            }
        }

        if (toolEntries.length === 0) {
            console.log('[Tools] No tools resolved, returning undefined');
            return undefined;
        }

        // Memory recall is now handled by the memory-management skill (no auto-inject needed)

        // Auto-inject ToolSearch tool if:
        // 1. Tools are enabled (toolEntries.length > 0)
        // 2. ToolSearch is not already in the list
        // This allows the LLM to discover and search for available tools on-demand
        if (!toolKeys.includes('ToolSearch')) {
            toolEntries.push(['ToolSearch', builtInTools.ToolSearch]);
        }

        const finalTools = Object.fromEntries(toolEntries);
        console.log('[Tools] Final tools being passed to LLM:', Object.keys(finalTools));
        return finalTools;
    }

    /**
     * Load ALL available tools (built-in + MCP + plugin) for use with activeTools filtering.
     * This enables ToolSearch to dynamically activate tools discovered during execution.
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    private resolveAllAvailableTools(_threadId?: string): Record<string, any> {
        console.log('[Tools] resolveAllAvailableTools called');

        const toolEntries: [string, any][] = [];

        // Add ALL built-in tools
        for (const [key, tool] of Object.entries(builtInTools)) {
            toolEntries.push([key, tool]);
        }

        // Add ALL MCP tools (wrapped with hooks)
        const mcpToolSet = mcpClientManager.getMCPToolSet();
        const mcpResourceToolSet = mcpClientManager.getMCPResourceToolSet();
        const combinedMcpToolSet = { ...mcpToolSet, ...mcpResourceToolSet };
        if (Object.keys(combinedMcpToolSet).length > 0) {
            const wrappedMcpTools = wrapToolsWithHooks(combinedMcpToolSet);
            for (const [key, tool] of Object.entries(wrappedMcpTools)) {
                toolEntries.push([key, tool]);
            }
        }

        // Add ALL plugin tools (wrapped with hooks)
        const pluginToolSet = getPluginToolsForAISDK();
        if (Object.keys(pluginToolSet).length > 0) {
            const wrappedPluginTools = wrapToolsWithHooks(pluginToolSet);
            for (const [key, tool] of Object.entries(wrappedPluginTools)) {
                toolEntries.push([key, tool]);
            }
            console.log('[Tools] Added plugin tools:', Object.keys(pluginToolSet));
        }

        // Memory recall is now a skill, no auto-injection needed

        const allTools = Object.fromEntries(toolEntries);
        console.log('[Tools] All available tools loaded:', Object.keys(allTools).length, 'tools');
        return allTools;
    }

    private async chatCompletions(req: express.Request, res: express.Response) {
        try {
            const { messages, model, stream = true, tools: requestedToolKeys, threadId, workspacePath } = req.body;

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

            // Resolve tools first (used by both plugin and database providers)
            let selectedTools = this.resolveToolSelection(requestedToolKeys);

            let aiModel: LanguageModel;
            let providerType: string | undefined;

            // Check if this is a plugin-registered provider
            if (providerRegistry.isPluginProvider(providerId)) {
                // Plugin providers use unified getAIModelByProviderId from ai-model.ts
                const pluginModel = await getAIModelByProviderId(providerId, modelId);
                if (!pluginModel) {
                    return res.status(404).json({ error: 'Plugin provider not found or not authenticated' });
                }
                aiModel = pluginModel;
                providerType = 'plugin';
            } else {
                // Load provider configuration from database
                const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);

                if (!provider || !provider.enabled) {
                    return res.status(404).json({ error: 'Provider not found or disabled' });
                }

                // Check if the model is enabled (warning only, not blocking)
                const rawModels2 = (provider.models || []) as any[];
                const enabledModelIds = rawModels2.map((m: any) => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
                if (!enabledModelIds.includes(modelId)) {
                    console.warn(`[REST] Model "${modelId}" is not in the enabled list for provider "${providerId}". Proceeding anyway.`);
                }

                // Get AI model instance
                aiModel = await this.getAIModel(provider, modelId, {
                    withTools: !!selectedTools && Object.keys(selectedTools).length > 0,
                    // ACP-specific options
                    threadId,
                    workspacePath: workspacePath || undefined,
                });
                providerType = provider.type;
            }

            // Auto-inject AttemptCompletion tool for Gemini text models to prevent premature stopping
            // Gemini models have a tendency to stop generation before fully completing tasks.
            // This tool provides a structured way for the model to signal task completion.
            // Note: Only inject for Gemini text models (not image output models)
            const isGeminiModelForApi = modelId.toLowerCase().includes('gemini');
            if (isGeminiModelForApi) {
                const modelSupportsImageOutputForAttempt = await supportsImageOutput(modelId, providerType === 'google' ? 'google' : 'plugin');
                if (!modelSupportsImageOutputForAttempt) {
                    if (!selectedTools) {
                        selectedTools = {};
                    }
                    if (!('AttemptCompletion' in selectedTools)) {
                        selectedTools['AttemptCompletion'] = builtInTools.AttemptCompletion;
                        console.log(`[AttemptCompletion] Auto-injected AttemptCompletion tool for Gemini model in API: ${modelId}`);
                    }
                }
            }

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
                    let convertedMessages = await convertToModelMessages(normalizedMessages, selectedTools ? { tools: selectedTools } : undefined);
                    convertedMessages = await this.processFilePartsToText(convertedMessages);

                    // Apply prompt caching markers for supported providers
                    // For plugin providers, try to get SDK type; otherwise use providerType directly
                    const apiEffectiveProviderType = providerType === 'plugin' ? providerRegistry.getSDKType(providerId) || 'plugin' : providerType || '';
                    convertedMessages = applyCaching(convertedMessages, apiEffectiveProviderType);

                    // Inject thought signatures for Gemini image generation models (only for Google provider)
                    if (providerType === 'google') {
                        const modelSupportsImageOutputForApi = await supportsImageOutput(modelId, providerType);
                        if (modelSupportsImageOutputForApi) {
                            convertedMessages = this.injectThoughtSignaturesForGemini(convertedMessages);
                            console.log(`[ThoughtSignature] Injected dummy thought signatures for Gemini image generation model in API: ${modelId}`);
                        }
                    }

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
                    let convertedMessages = await convertToModelMessages(normalizedMessages, selectedTools ? { tools: selectedTools } : undefined);
                    convertedMessages = await this.processFilePartsToText(convertedMessages);

                    // Apply prompt caching markers for supported providers
                    const nonStreamEffectiveProviderType = providerType === 'plugin' ? providerRegistry.getSDKType(providerId) || 'plugin' : providerType || '';
                    convertedMessages = applyCaching(convertedMessages, nonStreamEffectiveProviderType);

                    // Inject thought signatures for Gemini image generation models (only for Google provider)
                    if (providerType === 'google') {
                        const modelSupportsImageOutputForNonStream = await supportsImageOutput(modelId, providerType);
                        if (modelSupportsImageOutputForNonStream) {
                            convertedMessages = this.injectThoughtSignaturesForGemini(convertedMessages);
                            console.log(
                                `[ThoughtSignature] Injected dummy thought signatures for Gemini image generation model in non-streaming API: ${modelId}`
                            );
                        }
                    }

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
                            prompt_tokens: result.usage?.inputTokens ?? -1,
                            completion_tokens: result.usage?.outputTokens ?? -1,
                            total_tokens: result.usage?.totalTokens ?? -1,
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

            // Check if this is a plugin provider
            if (providerRegistry.isPluginProvider(providerId)) {
                return this.handleResponsesApiForPluginProvider(req, res, providerId);
            }

            // Look up the provider from database
            const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);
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
                case 'cloudflare-ai-gateway':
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
                console.log(`[Responses API] Using user-selected model from ACP session: ${requestModel} -> ${targetModel}`);
            } else if (requestModel) {
                // User specified a model in request, use it directly
                targetModel = requestModel;
                console.log(`[Responses API] Using request model: ${targetModel}`);
            } else if (provider.models && provider.models.length > 0) {
                // Fallback: use first enabled model only when no model specified
                // provider.models is now string[] of enabled model IDs
                targetModel = provider.models[0];
                console.log(`[Responses API] No model specified, using first enabled model: ${targetModel}`);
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

    /**
     * Anthropic Messages API proxy endpoint.
     * Converts Anthropic Messages API requests to OpenAI Chat Completions API requests.
     * This enables using Anthropic-compatible clients with OpenAI-compatible providers.
     *
     * Route: /anthropic-proxy/:providerId/v1/messages
     * - providerId: The ID of the provider to proxy to
     * - x-api-key header: The API key to use
     */
    private async handleAnthropicApi(req: express.Request, res: express.Response) {
        try {
            // Extract providerId from URL path
            const { providerId } = req.params;
            if (!providerId) {
                return res.status(400).json({
                    type: 'error',
                    error: {
                        type: 'invalid_request_error',
                        message: 'Provider ID is required in the URL path.',
                    },
                });
            }

            // Check if this is a plugin provider
            if (providerRegistry.isPluginProvider(providerId)) {
                return this.handleAnthropicApiForPluginProvider(req, res, providerId);
            }

            // Look up the provider from database
            const provider = databaseService.getProviderByIdFromDatabaseOnly(providerId);
            if (!provider) {
                return res.status(404).json({
                    type: 'error',
                    error: {
                        type: 'invalid_request_error',
                        message: `Provider not found: ${providerId}`,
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
                case 'zai-coding-plan':
                    baseUrl = provider.baseURL || 'https://api.z.ai/api/coding/paas/v4';
                    break;
                case 'custom':
                    baseUrl = provider.baseURL || '';
                    break;
                case 'cloudflare-ai-gateway':
                    baseUrl = provider.baseURL || '';
                    break;
                default:
                    baseUrl = provider.baseURL || 'https://api.openai.com/v1';
            }

            // Use the provider's API key from database (not the request header)
            // The request header contains ANTHROPIC_AUTH_TOKEN which is for Claude Code auth,
            // but we need the actual provider's API key to call the OpenAI-compatible API
            const apiKey = provider.apiKey;

            if (!apiKey) {
                return res.status(401).json({
                    type: 'error',
                    error: {
                        type: 'authentication_error',
                        message: `Provider ${provider.name} has no API key configured.`,
                    },
                });
            }

            // Model mapping: try to get the model that user selected
            const requestModel = req.body?.model;
            let targetModel = requestModel;

            // Try to get user-selected model from ACP session
            const userSelectedModel = acpSessionManager.getTargetModelForLinkedProvider(providerId);
            if (userSelectedModel) {
                targetModel = userSelectedModel;
                console.log(`[Anthropic API] Using user-selected model from ACP session: ${requestModel} -> ${targetModel}`);
            } else if (requestModel) {
                // User specified a model in request, use it directly
                targetModel = requestModel;
                console.log(`[Anthropic API] Using request model: ${targetModel}`);
            } else if (provider.models && provider.models.length > 0) {
                // Fallback: use first enabled model only when no model specified
                // provider.models is now string[] of enabled model IDs
                targetModel = provider.models[0];
                console.log(`[Anthropic API] No model specified, using first enabled model: ${targetModel}`);
            }

            // Override the model in the request body
            if (req.body && targetModel !== requestModel) {
                req.body.model = targetModel;
            }

            console.log(`[Anthropic API] Proxying to ${baseUrl} (provider: ${provider.name}, model: ${targetModel})`);

            await handleAnthropicApiRequest(req, res, baseUrl, apiKey);
        } catch (error) {
            console.error('[Anthropic API] Error:', error);
            res.status(500).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: error instanceof Error ? error.message : 'Internal server error',
                },
            });
        }
    }

    /**
     * Handle Responses API for plugin providers.
     * Plugin providers use custom fetch functions for OAuth and other auth mechanisms.
     * Note: Only OpenAI SDK type providers are supported for proxy API.
     */
    private async handleResponsesApiForPluginProvider(req: express.Request, res: express.Response, providerId: string) {
        try {
            // 1. Check authentication
            const isAuthenticated = await providerRegistry.isAuthenticated(providerId);
            if (!isAuthenticated) {
                return res.status(401).json({
                    error: {
                        message: 'Plugin provider is not authenticated. Please authenticate first.',
                        type: 'authentication_error',
                        code: 'not_authenticated',
                    },
                });
            }

            // 2. Check SDK type - only 'openai' SDK type supports proxy API
            const sdkType = providerRegistry.getSDKType(providerId);
            if (sdkType !== 'openai') {
                return res.status(400).json({
                    error: {
                        message: `Plugin provider uses ${sdkType} SDK, which does not support OpenAI Responses API proxy. Only OpenAI-compatible providers are supported.`,
                        type: 'invalid_request_error',
                        code: 'unsupported_sdk_type',
                    },
                });
            }

            // 3. Get SDK config
            const sdkConfig = await providerRegistry.getSDKConfig(providerId);

            // 3. Model mapping
            const requestModel = req.body?.model;
            let targetModel = requestModel;

            const userSelectedModel = acpSessionManager.getTargetModelForLinkedProvider(providerId);
            if (userSelectedModel) {
                targetModel = userSelectedModel;
                console.log(`[Responses API/Plugin] Using user-selected model from ACP session: ${requestModel} -> ${targetModel}`);
            } else if (!requestModel) {
                // Try to get first available model from plugin provider
                try {
                    const models = await providerRegistry.getModels(providerId);
                    if (models.length > 0) {
                        targetModel = models[0].id;
                        console.log(`[Responses API/Plugin] No model specified, using first model: ${targetModel}`);
                    }
                } catch {
                    // ignore
                }
            }

            if (req.body && targetModel !== requestModel) {
                req.body.model = targetModel;
            }

            // 4. Create proxy options with custom fetch (wrapped with proxy support)
            const proxyOptions: ProxyOptions = {
                baseUrl: sdkConfig.baseURL,
                apiKey: sdkConfig.apiKey,
                customFetch: wrapFetchWithProxy(sdkConfig.fetch),
                headers: sdkConfig.headers,
            };

            console.log(`[Responses API/Plugin] Proxying to plugin provider: ${providerId}, model: ${targetModel}`);

            await handleResponsesApiRequest(req, res, proxyOptions);
        } catch (error) {
            console.error('[Responses API/Plugin] Error:', error);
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
     * Handle Anthropic API for plugin providers.
     * Plugin providers use custom fetch functions for OAuth and other auth mechanisms.
     * Note: Only OpenAI SDK type providers are supported for proxy API.
     */
    private async handleAnthropicApiForPluginProvider(req: express.Request, res: express.Response, providerId: string) {
        try {
            // 1. Check authentication
            const isAuthenticated = await providerRegistry.isAuthenticated(providerId);
            if (!isAuthenticated) {
                return res.status(401).json({
                    type: 'error',
                    error: {
                        type: 'authentication_error',
                        message: 'Plugin provider is not authenticated. Please authenticate first.',
                    },
                });
            }

            // 2. Check SDK type - 'openai' and 'google' SDK types support proxy API
            const sdkType = providerRegistry.getSDKType(providerId);
            if (sdkType !== 'openai' && sdkType !== 'google') {
                return res.status(400).json({
                    type: 'error',
                    error: {
                        type: 'invalid_request_error',
                        message: `Plugin provider uses ${sdkType} SDK, which does not support Anthropic Messages API proxy.`,
                    },
                });
            }

            // 3. Get SDK config
            const sdkConfig = await providerRegistry.getSDKConfig(providerId);

            // 4. Model mapping
            const requestModel = req.body?.model;
            let targetModel = requestModel;

            const userSelectedModel = acpSessionManager.getTargetModelForLinkedProvider(providerId);
            if (userSelectedModel) {
                targetModel = userSelectedModel;
                console.log(`[Anthropic API/Plugin] Using user-selected model from ACP session: ${requestModel} -> ${targetModel}`);
            } else if (!requestModel) {
                // Try to get first available model from plugin provider
                try {
                    const models = await providerRegistry.getModels(providerId);
                    if (models.length > 0) {
                        targetModel = models[0].id;
                        console.log(`[Anthropic API/Plugin] No model specified, using first model: ${targetModel}`);
                    }
                } catch {
                    // ignore
                }
            }

            if (req.body && targetModel !== requestModel) {
                req.body.model = targetModel;
            }

            // 5. Create proxy options with custom fetch (wrapped with proxy support)
            const proxyOptions: ProxyOptions = {
                baseUrl: sdkConfig.baseURL,
                apiKey: sdkConfig.apiKey,
                customFetch: wrapFetchWithProxy(sdkConfig.fetch),
                headers: sdkConfig.headers,
            };

            console.log(`[Anthropic API/Plugin] Proxying to plugin provider: ${providerId}, model: ${targetModel}, sdkType: ${sdkType}`);

            // 6. Route to appropriate handler based on SDK type
            if (sdkType === 'google') {
                await handleAnthropicApiViaGoogle(req, res, proxyOptions);
            } else {
                await handleAnthropicApiRequest(req, res, proxyOptions);
            }
        } catch (error) {
            console.error('[Anthropic API/Plugin] Error:', error);
            res.status(500).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: error instanceof Error ? error.message : 'Internal server error',
                },
            });
        }
    }

    // Chat thread CRUD methods
    private getThreads(_req: express.Request, res: express.Response) {
        try {
            const threads = databaseService.getAllThreads();
            // Filter out threads created by Telegram/Discord channel mappings (hide from UI)
            const sqlite = databaseService.getSqlite();
            if (sqlite) {
                const mappedThreadIds = new Set(
                    (sqlite.prepare('SELECT thread_id FROM channel_mappings').all() as Array<{ thread_id: string }>).map(r => r.thread_id)
                );
                const filtered = threads.filter(t => !mappedThreadIds.has(t.id));
                return res.json(filtered);
            }
            res.json(threads);
        } catch (error) {
            console.error('Error getting threads:', error);
            res.status(500).json({ error: 'Failed to get threads' });
        }
    }

    private getThread(req: express.Request, res: express.Response) {
        try {
            const startTime = Date.now();
            const { id } = req.params;
            let thread = databaseService.getThreadWithMessages(id);
            const dbTime = Date.now() - startTime;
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
            const extractStart = Date.now();
            const messagesWithExtractedImages = thread.messages.map(m => this.extractAndPersistImages(m));
            const extractTime = Date.now() - extractStart;
            const totalTime = Date.now() - startTime;
            console.log(`[getThread] id=${id} dbTime=${dbTime}ms extractTime=${extractTime}ms totalTime=${totalTime}ms messageCount=${thread.messages.length}`);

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

            // Use provided workspaceId, or check for default workspace, or create a temporary workspace
            let finalWorkspaceId = workspaceId;
            if (!finalWorkspaceId) {
                // Check if there's a default workspace configured in settings
                const settingsResult = databaseService.getSettings();
                if (settingsResult?.settingsData) {
                    try {
                        const settings = JSON.parse(settingsResult.settingsData);
                        const defaultWorkspaceId = settings?.general?.defaultWorkspaceId;

                        if (defaultWorkspaceId) {
                            // Verify the default workspace still exists
                            const defaultWorkspace = databaseService.getWorkspaceById(defaultWorkspaceId);
                            if (defaultWorkspace) {
                                finalWorkspaceId = defaultWorkspaceId;
                            }
                        }
                    } catch {
                        // Ignore JSON parse errors
                    }
                }

                // If no valid default workspace, create a temporary one
                if (!finalWorkspaceId) {
                    const tempWorkspace = databaseService.createTemporaryWorkspace();
                    finalWorkspaceId = tempWorkspace.id;
                }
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

            // Clean up diff stats cache from database
            databaseService.deleteThreadDiffStatsCache(id);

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

    private activateThread(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const thread = databaseService.getThreadById(id);
            if (!thread) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            // Calculate total token usage from all messages in this thread
            const messages = databaseService.getMessagesByThreadId(id);
            let promptTokens = 0;
            let completionTokens = 0;
            let totalTokens = 0;
            let cachedInputTokens = 0;

            for (const msg of messages) {
                const metadata = msg.metadata as Record<string, unknown> | undefined;
                const usage = metadata?.usage as
                    | {
                          inputTokens?: number;
                          outputTokens?: number;
                          totalTokens?: number;
                          cachedInputTokens?: number;
                      }
                    | undefined;

                if (usage) {
                    promptTokens += usage.inputTokens ?? 0;
                    completionTokens += usage.outputTokens ?? 0;
                    totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
                    cachedInputTokens += usage.cachedInputTokens ?? 0;
                }
            }

            // Parse model string to get provider and model ID
            const modelString = thread.model;
            let providerId: string | undefined;
            let modelId: string | undefined;
            if (modelString) {
                const colonIdx = modelString.indexOf(':');
                if (colonIdx !== -1) {
                    providerId = modelString.substring(0, colonIdx);
                    modelId = modelString.substring(colonIdx + 1);
                }
            }

            // Get pricing info for the model and trigger hook
            const triggerHook = async () => {
                let pricing: { input?: number; output?: number; cacheRead?: number } | undefined;
                if (modelId) {
                    // Use getUnifiedProvider to support both database and plugin providers
                    const unifiedProvider = providerId ? await getUnifiedProvider(providerId) : undefined;
                    const caps = await getModelCapabilities(modelId, unifiedProvider?.type);
                    pricing = caps.pricing;
                }

                await pluginHooks.trigger('thread.activated', {
                    threadId: id,
                    title: thread.title,
                    model: modelId,
                    providerId,
                    usage: {
                        promptTokens,
                        completionTokens,
                        totalTokens,
                        cachedInputTokens: cachedInputTokens > 0 ? cachedInputTokens : undefined,
                    },
                    pricing,
                });
            };

            triggerHook().catch(err => console.error('[Plugins] Error in thread.activated hook:', err));

            res.json({ success: true });
        } catch (error) {
            console.error('Error activating thread:', error);
            res.status(500).json({ error: 'Failed to activate thread' });
        }
    }

    /**
     * POST /api/threads/:id/switch
     * Switch the channel mapping (Telegram/Discord) from sourceThreadId to targetThreadId.
     * Body: { sourceThreadId } — the thread currently active in the channel.
     */
    private switchThread(req: express.Request, res: express.Response) {
        try {
            const targetThreadId = req.params.id;
            const { sourceThreadId } = req.body || {};

            const targetThread = databaseService.getThreadById(targetThreadId);
            if (!targetThread) {
                return res.status(404).json({ error: 'Target thread not found' });
            }

            if (!sourceThreadId) {
                return res.status(400).json({ error: 'sourceThreadId is required' });
            }

            const mappings = databaseService.getChannelMappingsByThreadId(sourceThreadId);
            if (mappings.length === 0) {
                return res.status(404).json({ error: 'No channel mapping found for source thread' });
            }

            let switched = 0;
            for (const mapping of mappings) {
                if (mapping.isActive) {
                    channelMappingService.setActiveThread(mapping.platform, mapping.externalChatId, mapping.externalUserId, targetThreadId);
                    switched++;
                }
            }

            res.json({
                success: true,
                switched,
                targetThread: { id: targetThread.id, title: targetThread.title },
            });
        } catch (error) {
            console.error('Error switching thread:', error);
            res.status(500).json({ error: 'Failed to switch thread' });
        }
    }

    /**
     * Persist compaction result to database: mark messages as compacted and add indicator
     * Shared by both manual and auto compaction
     */
    private persistCompactionResult(threadId: string, compactionResult: CompactionResult, dbMessages: { id: string; message: UIMessage }[]): void {
        if (!compactionResult.success || compactionResult.compactedMessageCount === 0) {
            return;
        }

        // Mark compacted messages (don't delete them, just mark for LLM to skip)
        const compactedIdSet = new Set(compactionResult.compactedMessageIds);
        const compactedDbIds: string[] = [];

        for (const dbMsg of dbMessages) {
            const uiMsgId = dbMsg.id.replace(`${threadId}--`, '');
            if (compactedIdSet.has(uiMsgId)) {
                compactedDbIds.push(dbMsg.id);
                // Mark message as compacted (will be skipped when sending to LLM)
                databaseService.updateMessageMetadata(dbMsg.id, { isCompacted: true });
            }
        }

        // Broadcast metadata updates so frontend knows these messages are compacted
        for (const dbId of compactedDbIds) {
            const updatedMsg = databaseService.getMessageById(dbId);
            if (updatedMsg) {
                this.broadcastThreadSync('message_updated', this.enrichMessageForBroadcast(updatedMsg));
            }
        }

        // Create and add compaction indicator message (shows in the chat as a divider)
        // Store the summary in the indicator's metadata so LLM can use it
        const compactionIndicatorMessage: UIMessage = {
            id: `compaction-${Date.now()}`,
            role: 'assistant',
            parts: [
                {
                    type: 'text',
                    text: `---\n\n🗜️ **Context Compacted**\n\n${compactionResult.compactedMessageCount} earlier messages were summarized to save context space.\nTokens: ${compactionResult.originalTokenCount.toLocaleString()} → ${compactionResult.compactedTokenCount.toLocaleString()} (saved ~${(compactionResult.originalTokenCount - compactionResult.compactedTokenCount).toLocaleString()})\n\n---`,
                },
            ],
        };

        const [indicatorDbMsg] = databaseService.addMessage(threadId, compactionIndicatorMessage, {
            appendToActivePath: true,
            metadata: {
                isCompactionIndicator: true,
                compactedMessageCount: compactionResult.compactedMessageCount,
                compactedMessageIds: compactedDbIds, // Store which messages were compacted
                compactionSummary: compactionResult.summary, // Store summary for LLM context
                originalTokens: compactionResult.originalTokenCount,
                compactedTokens: compactionResult.compactedTokenCount,
            },
        });

        this.broadcastThreadSync('message_added', this.enrichMessageForBroadcast(indicatorDbMsg));

        console.log(
            `[Compaction] Persisted: ${compactionResult.compactedMessageCount} messages marked, indicator added. ` +
                `Tokens: ${compactionResult.originalTokenCount} -> ${compactionResult.compactedTokenCount}`
        );
    }

    /**
     * Manually compact the context for a thread
     * POST /api/threads/:id/compact
     */
    private async compactThread(req: express.Request, res: express.Response) {
        const { id: threadId } = req.params;

        try {
            // Get thread and messages
            const thread = databaseService.getThreadById(threadId);
            if (!thread) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            const dbMessages = databaseService.getMessagesByThreadId(threadId);
            if (dbMessages.length < 2) {
                return res.status(400).json({
                    success: false,
                    error: 'Not enough messages to compact (minimum 2 required)',
                });
            }

            // Get settings
            const settingsResult = databaseService.getSettings();
            const parsedSettings = settingsResult ? JSON.parse(settingsResult.settingsData) : null;
            const autoCompactSettings = parsedSettings?.chat?.autoCompact;

            // Determine summary model
            let summaryModelString = autoCompactSettings?.summaryModel;
            if (!summaryModelString) {
                summaryModelString = parsedSettings?.toolModel?.model;
            }
            if (!summaryModelString) {
                summaryModelString = thread.model;
            }
            if (!summaryModelString) {
                return res.status(400).json({
                    success: false,
                    error: 'No model configured for summarization',
                });
            }

            // Parse model string
            const summaryParsed = parseModelString(summaryModelString);
            if (!summaryParsed) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid summary model configuration',
                });
            }

            // Get provider (supports both database and plugin providers)
            const summaryProvider = await getUnifiedProvider(summaryParsed.providerId);
            if (!summaryProvider) {
                return res.status(400).json({
                    success: false,
                    error: 'Summary model provider not found or disabled',
                });
            }

            // Get model capabilities for context window with user overrides
            const enabledModel = summaryProvider.dbProvider
                ? (summaryProvider.dbProvider.availableModels || []).find((m: StoredProviderModel) => m.id === summaryParsed.modelId)
                : null;
            const modelCapabilities = await getModelCapabilitiesWithOverrides(summaryParsed.modelId, summaryProvider.type, {
                userCapabilities: enabledModel?.capabilityOverrides,
                forApiResponse: false,
            });
            const contextWindow = modelCapabilities.contextWindow || 128000; // Default to 128k if not specified

            // Get workspace path from thread
            const workspace = thread.workspaceId ? databaseService.getAllWorkspaces().find(w => w.id === thread.workspaceId) : undefined;
            const workspacePath = workspace?.path;

            // Create AI model instance
            let summaryAiModel;
            if (summaryProvider.isPlugin) {
                summaryAiModel = await getAIModelByProviderId(summaryParsed.providerId, summaryParsed.modelId);
            } else if (summaryProvider.dbProvider) {
                summaryAiModel = await this.getAIModel(summaryProvider.dbProvider, summaryParsed.modelId, {
                    threadId,
                    workspacePath: workspacePath || undefined,
                });
            }
            if (!summaryAiModel) {
                return res.status(400).json({
                    success: false,
                    error: 'Failed to create AI model for summarization',
                });
            }

            // Broadcast compaction start
            this.broadcastThreadSync('context_compaction_started', {
                threadId,
                messageCount: dbMessages.length,
            });

            // For manual compact, use a more aggressive value than auto-compact
            // Cap at 1 to ensure at least some compaction when user explicitly requests it
            const configuredKeep = autoCompactSettings?.keepRecentMessages || 4;
            const keepRecentMessages = Math.min(configuredKeep, 1);

            // Convert db messages to UIMessages
            const messages = dbMessages.map(m => m.message);

            // Perform compaction
            const compactionResult = await compactContext(messages, '', {
                targetTokenLimit: Math.floor(contextWindow * 0.6),
                keepRecentMessages,
                model: summaryAiModel,
                onProgress: (stage, msg) => console.log(`[ManualCompact] ${stage}: ${msg}`),
            });

            // Try to get accurate originalTokenCount from last assistant message's usage
            for (let i = dbMessages.length - 1; i >= 0; i--) {
                const usage = dbMessages[i].metadata?.usage;
                if (dbMessages[i].message.role === 'assistant' && usage?.inputTokens) {
                    // Use accurate API value instead of estimate
                    compactionResult.originalTokenCount = usage.inputTokens + (usage.outputTokens ?? 0);
                    break;
                }
            }

            // Persist compaction result (mark messages, add indicator)
            this.persistCompactionResult(threadId, compactionResult, dbMessages);

            // Broadcast compaction completion
            this.broadcastThreadSync('context_compacted', {
                threadId,
                originalTokens: compactionResult.originalTokenCount,
                compactedTokens: compactionResult.compactedTokenCount,
                compactedMessageCount: compactionResult.compactedMessageCount,
                success: compactionResult.success,
            });

            res.json({
                success: compactionResult.success,
                compactedCount: compactionResult.compactedMessageCount,
                savedTokens: compactionResult.originalTokenCount - compactionResult.compactedTokenCount,
                error: compactionResult.error,
            });
        } catch (error) {
            console.error('Error compacting thread:', error);

            // Broadcast failure to ensure UI doesn't get stuck
            this.broadcastThreadSync('context_compacted', {
                threadId,
                originalTokens: 0,
                compactedTokens: 0,
                compactedMessageCount: 0,
                success: false,
            });

            res.status(500).json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to compact thread',
            });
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

    private getSubagentMessages(req: express.Request, res: express.Response) {
        try {
            const { threadId } = req.params;
            const messages = databaseService.getSubagentMessagesByThreadId(threadId);
            res.json(messages);
        } catch (error) {
            console.error('Error getting subagent messages:', error);
            res.status(500).json({ error: 'Failed to get subagent messages' });
        }
    }

    /**
     * Get all file changes from Write and Edit tool calls in a thread
     * GET /api/threads/:threadId/file-writes
     */
    private getThreadFileWrites(req: express.Request, res: express.Response) {
        try {
            const { threadId } = req.params;
            // Include both direct messages and subagent messages
            const directMessages = databaseService.getMessagesByThreadId(threadId);
            const subagentMessages = databaseService.getSubagentMessagesByThreadId(threadId);
            const messages = [...directMessages, ...subagentMessages];

            interface FileWriteChange {
                type: 'write';
                filePath: string;
                content: string;
                bytesWritten: number;
                toolCallId: string;
                messageId: string;
                timestamp: string;
            }

            interface FileEditChange {
                type: 'edit';
                filePath: string;
                oldString: string;
                newString: string;
                replaceAll: boolean;
                toolCallId: string;
                messageId: string;
                timestamp: string;
            }

            type FileChange = FileWriteChange | FileEditChange;

            // Track all changes in order
            const fileChanges: FileChange[] = [];
            // Track latest write for each file (for deduplication in the final list)
            const fileWritesMap = new Map<string, FileWriteChange>();
            // Track edits per file (keep all edits)
            const fileEditsMap = new Map<string, FileEditChange[]>();

            for (const message of messages) {
                const uiMessage = message.message;
                if (!uiMessage || !uiMessage.parts) continue;

                for (const part of uiMessage.parts) {
                    const toolPart = part as any;

                    // Check if this is a Write tool part with completed output
                    // Note: state can be 'done' (non-ACP) or 'output-available' (ACP providers)
                    const isWriteDone = toolPart.state === 'done' || toolPart.state === 'output-available';
                    if (part.type === 'tool-Write' && isWriteDone && toolPart.input?.file_path && toolPart.input?.content) {
                        const filePath = toolPart.input.file_path;
                        const content = toolPart.input.content;
                        const bytesWritten = toolPart.output?.bytes_written ?? Buffer.byteLength(content, 'utf8');

                        const writeChange: FileWriteChange = {
                            type: 'write',
                            filePath,
                            content,
                            bytesWritten,
                            toolCallId: toolPart.toolCallId,
                            messageId: message.id,
                            timestamp: message.timestamp,
                        };

                        // Keep latest write for each file
                        fileWritesMap.set(filePath, writeChange);
                        // Clear edits for this file since write overwrites everything
                        fileEditsMap.delete(filePath);
                    }

                    // Check if this is an Edit tool part with completed output
                    // Note: state can be 'done' (non-ACP) or 'output-available' (ACP providers)
                    const isEditDone = toolPart.state === 'done' || toolPart.state === 'output-available';
                    if (
                        part.type === 'tool-Edit' &&
                        isEditDone &&
                        toolPart.input?.file_path &&
                        toolPart.input?.old_string !== undefined &&
                        toolPart.input?.new_string !== undefined
                    ) {
                        const filePath = toolPart.input.file_path;
                        const oldString = toolPart.input.old_string;
                        const newString = toolPart.input.new_string;
                        const replaceAll = toolPart.input.replace_all ?? false;

                        const editChange: FileEditChange = {
                            type: 'edit',
                            filePath,
                            oldString,
                            newString,
                            replaceAll,
                            toolCallId: toolPart.toolCallId,
                            messageId: message.id,
                            timestamp: message.timestamp,
                        };

                        // Add to edits list for this file
                        const existingEdits = fileEditsMap.get(filePath) || [];
                        existingEdits.push(editChange);
                        fileEditsMap.set(filePath, existingEdits);
                    }
                }
            }

            // Build final list: writes first (deduplicated), then edits (all of them)
            for (const writeChange of fileWritesMap.values()) {
                fileChanges.push(writeChange);
            }
            for (const edits of fileEditsMap.values()) {
                fileChanges.push(...edits);
            }

            // Sort by timestamp
            fileChanges.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

            // Return as fileWrites for backwards compatibility
            res.json({ fileWrites: fileChanges });
        } catch (error) {
            console.error('Error getting thread file writes:', error);
            res.status(500).json({ error: 'Failed to get thread file writes' });
        }
    }

    /**
     * GET /api/threads/:threadId/diff-stats
     * Calculate diff stats based on Edit and Write tool calls in the thread
     * Results are cached and invalidated when thread.updatedAt changes
     */
    private getThreadDiffStats(req: express.Request, res: express.Response) {
        try {
            const { threadId } = req.params;

            // Get thread to check updatedAt for cache validation
            const thread = databaseService.getThreadById(threadId);
            if (!thread) {
                res.json({ additions: 0, deletions: 0, filesChanged: 0 });
                return;
            }

            // Check persistent database cache
            const cached = databaseService.getThreadDiffStatsCache(threadId);
            if (cached && cached.threadUpdatedAt === thread.updatedAt) {
                res.json({
                    additions: cached.additions,
                    deletions: cached.deletions,
                    filesChanged: cached.filesChanged,
                });
                return;
            }

            // Calculate diff stats - include both direct messages and subagent messages
            const directMessages = databaseService.getMessagesByThreadId(threadId);
            const subagentMessages = databaseService.getSubagentMessagesByThreadId(threadId);
            const allMessages = [...directMessages, ...subagentMessages];

            let additions = 0;
            let deletions = 0;
            const filesChanged = new Set<string>();

            // Helper to count lines in a string
            const countLines = (str: string): number => {
                if (!str) return 0;
                return str.split('\n').length;
            };

            for (const message of allMessages) {
                const uiMessage = message.message;
                if (!uiMessage || !uiMessage.parts) continue;

                for (const part of uiMessage.parts) {
                    const toolPart = part as any;
                    const isDone = toolPart.state === 'done' || toolPart.state === 'output-available';

                    // Write tool: count all lines as additions
                    if (part.type === 'tool-Write' && isDone && toolPart.input?.file_path && toolPart.input?.content) {
                        const content = toolPart.input.content;
                        additions += countLines(content);
                        filesChanged.add(toolPart.input.file_path);
                    }

                    // Edit tool: calculate diff between old_string and new_string
                    if (
                        part.type === 'tool-Edit' &&
                        isDone &&
                        toolPart.input?.file_path &&
                        toolPart.input?.old_string !== undefined &&
                        toolPart.input?.new_string !== undefined
                    ) {
                        const oldLines = countLines(toolPart.input.old_string);
                        const newLines = countLines(toolPart.input.new_string);
                        const diff = newLines - oldLines;

                        if (diff > 0) {
                            additions += diff;
                        } else if (diff < 0) {
                            deletions += Math.abs(diff);
                        }
                        // If lines are equal but content changed, count as 1 modification each
                        if (diff === 0 && toolPart.input.old_string !== toolPart.input.new_string) {
                            // Count character-level changes as additions/deletions
                            const oldLen = toolPart.input.old_string.length;
                            const newLen = toolPart.input.new_string.length;
                            if (newLen > oldLen) {
                                additions += 1;
                            } else if (oldLen > newLen) {
                                deletions += 1;
                            } else {
                                // Same length but different content - count as 1 change
                                additions += 1;
                                deletions += 1;
                            }
                        }
                        filesChanged.add(toolPart.input.file_path);
                    }
                }
            }

            const result = {
                additions,
                deletions,
                filesChanged: filesChanged.size,
            };

            // Cache the result in the database for persistence across app restarts
            databaseService.setThreadDiffStatsCache(threadId, thread.updatedAt, result);

            res.json(result);
        } catch (error) {
            console.error('Error getting thread diff stats:', error);
            res.status(500).json({ error: 'Failed to get thread diff stats' });
        }
    }

    /**
     * Apply a single delta to a parts array (for streaming updates)
     */
    private applyDeltaToPartsArray(parts: any[], delta: MessageDelta): void {
        switch (delta.type) {
            case 'text_append': {
                const part = parts[delta.partIndex];
                if (part && (part.type === 'text' || part.type === 'reasoning')) {
                    part.text = (part.text || '') + delta.text;
                }
                break;
            }

            case 'text_done': {
                const part = parts[delta.partIndex];
                if (part) {
                    part.state = 'done';
                }
                break;
            }

            case 'part_add': {
                parts.push(structuredClone(delta.part));
                break;
            }

            case 'part_update': {
                const part = parts[delta.partIndex];
                if (part) {
                    Object.assign(part, delta.updates);
                }
                break;
            }

            case 'tool_input_append': {
                const part = parts[delta.partIndex];
                if (part && part.type?.startsWith('tool-')) {
                    if (!part.input) part.input = {};
                    part.input[delta.inputKey] = (part.input[delta.inputKey] || '') + delta.text;
                }
                break;
            }

            case 'tool_output_set': {
                const part = parts[delta.partIndex];
                if (part && part.type?.startsWith('tool-')) {
                    part.output = delta.output;
                    part.state = delta.state;
                    if (delta.errorText) {
                        part.errorText = delta.errorText;
                    }
                }
                break;
            }
        }
    }

    private async getThreadContextUsage(req: express.Request, res: express.Response) {
        try {
            const { threadId } = req.params;
            const { model } = req.query;

            if (!model || typeof model !== 'string') {
                return res.status(400).json({ error: 'Model parameter is required' });
            }

            const thread = databaseService.getThreadById(threadId);
            if (!thread) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            const messages = databaseService.getMessagesByThreadId(threadId);
            if (messages.length === 0) {
                return res.json({
                    threadId,
                    usagePercent: 0,
                    totalTokens: 0,
                    contextWindow: 128000,
                });
            }

            // Parse model string to get provider and model ID
            const parsed = parseModelString(model);
            if (!parsed) {
                return res.status(400).json({ error: 'Invalid model format' });
            }

            let contextWindow = 128000;

            // Check if this is a plugin-registered provider
            if (providerRegistry.isPluginProvider(parsed.providerId)) {
                // Try to get context window from plugin provider's model info
                try {
                    const pluginModels = await providerRegistry.getModels(parsed.providerId);
                    const pluginModel = pluginModels.find(m => m.id === parsed.modelId);
                    if (pluginModel?.contextWindow) {
                        contextWindow = pluginModel.contextWindow;
                    } else {
                        // Fall back to getModelCapabilities with 'plugin' type
                        const capabilities = await getModelCapabilities(parsed.modelId, 'plugin');
                        contextWindow = capabilities.contextWindow || 128000;
                    }
                } catch (error) {
                    console.error('Error getting plugin provider models:', error);
                    // Fall back to default
                    const capabilities = await getModelCapabilities(parsed.modelId, 'plugin');
                    contextWindow = capabilities.contextWindow || 128000;
                }
            } else {
                const provider = databaseService.getProviderByIdFromDatabaseOnly(parsed.providerId);
                if (!provider) {
                    return res.status(404).json({ error: 'Provider not found' });
                }

                // Get model capabilities for context window with user overrides
                const enabledModel = (provider.availableModels || []).find((m: StoredProviderModel) => m.id === parsed.modelId);
                const capabilities = await getModelCapabilitiesWithOverrides(parsed.modelId, provider.type, {
                    userCapabilities: enabledModel?.capabilityOverrides,
                    forApiResponse: false,
                });
                contextWindow = capabilities.contextWindow || 128000;
            }

            // Filter messages to match what will actually be sent to LLM:
            // - Skip messages marked as compacted (isCompacted: true)
            // - For compaction indicators, use the summary text instead
            const effectiveMessages: UIMessage[] = [];
            for (const msg of messages) {
                // Skip compacted messages
                if (msg.metadata?.isCompacted) {
                    continue;
                }

                // For compaction indicators, create a message with the summary content
                if (msg.metadata?.isCompactionIndicator && msg.metadata?.compactionSummary) {
                    effectiveMessages.push({
                        id: msg.message.id,
                        role: 'user',
                        parts: [
                            {
                                type: 'text',
                                text: `<context_from_earlier_conversation>\n${msg.metadata.compactionSummary}\n</context_from_earlier_conversation>`,
                            },
                        ],
                    });
                    continue;
                }

                // Skip compaction indicators without summary (shouldn't happen, but be safe)
                if (msg.metadata?.isCompactionIndicator) {
                    continue;
                }

                // Regular message - include as-is
                effectiveMessages.push(msg.message);
            }

            // Try to get actual token usage from the last assistant message's usage metadata
            // But only if there are no compacted messages (otherwise the usage is stale)
            let totalTokens: number | undefined;
            const hasCompactedMessages = messages.some(m => m.metadata?.isCompacted);

            if (!hasCompactedMessages) {
                for (let i = messages.length - 1; i >= 0; i--) {
                    const msg = messages[i];
                    const usage = msg.metadata?.usage;
                    if (msg.message.role === 'assistant' && usage?.inputTokens) {
                        totalTokens = usage.inputTokens + (usage.outputTokens ?? 0);
                        break;
                    }
                }
            }

            // Fall back to character-based estimation if no API usage data available
            // or if we have compacted messages (stale usage data)
            if (totalTokens === undefined) {
                totalTokens = estimateTotalContextTokens('', effectiveMessages);
            }

            const usagePercent = contextWindow > 0 ? (totalTokens / contextWindow) * 100 : 0;

            res.json({
                threadId,
                usagePercent: Math.round(usagePercent * 10) / 10,
                totalTokens,
                contextWindow,
            });
        } catch (error) {
            console.error('Error getting thread context usage:', error);
            res.status(500).json({ error: 'Failed to get context usage' });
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
     * Rollback to a specific message.
     * Supports two modes:
     * - 'files-only': Only rollback file modifications, keep conversation history
     * - 'files-and-messages': Rollback files AND remove all messages after this one
     */
    private async rollbackToMessage(req: express.Request, res: express.Response) {
        try {
            const { messageId } = req.params;
            const { mode } = req.body as { mode: 'files-only' | 'files-and-messages' };

            if (!mode || !['files-only', 'files-and-messages'].includes(mode)) {
                return res.status(400).json({ error: 'Invalid mode. Must be "files-only" or "files-and-messages"' });
            }

            // Get the message and its snapshot ID
            const message = databaseService.getMessageById(messageId);
            if (!message) {
                return res.status(404).json({ error: 'Message not found' });
            }

            const snapshotId = message.metadata?.snapshotId;
            if (!snapshotId) {
                return res.status(400).json({ error: 'No snapshot associated with this message. Cannot rollback.' });
            }

            // Get the thread to find the workspace path
            const thread = databaseService.getThreadById(message.threadId);
            if (!thread) {
                return res.status(404).json({ error: 'Thread not found' });
            }

            // Get workspace path from thread settings or artifact workspace
            let workspacePath: string | null = null;
            if (thread.artifactWorkspaceId) {
                const artifactWorkspace = databaseService.getWorkspaceById(thread.artifactWorkspaceId);
                if (artifactWorkspace) {
                    workspacePath = artifactWorkspace.path;
                }
            }
            if (!workspacePath && thread.workspaceId) {
                const workspace = databaseService.getWorkspaceById(thread.workspaceId);
                workspacePath = workspace?.path || null;
            }

            if (!workspacePath) {
                return res.status(400).json({ error: 'No workspace associated with this thread. Cannot rollback files.' });
            }

            // Rollback files to the snapshot
            const snapshotService = getSnapshotService(workspacePath);
            const rollbackResult = await snapshotService.rollbackToSnapshot(snapshotId, true); // createBackup=true

            if (!rollbackResult.success) {
                return res.status(500).json({ error: rollbackResult.error || 'Failed to rollback files' });
            }

            // If mode is 'files-and-messages', delete all messages after this one
            const deletedMessageIds: string[] = [];
            if (mode === 'files-and-messages') {
                // Get all messages in the thread
                const allMessages = databaseService.getMessagesByThreadId(message.threadId);

                // Find messages that come after the target message
                // Messages are sorted by timestamp, so we find the index and delete everything after
                const targetTimestamp = message.timestamp;
                const messagesToDelete = allMessages.filter((m: ChatMessage) => m.timestamp > targetTimestamp);

                // Delete each message (batch — no individual broadcasts to avoid UI thrashing)
                for (const msgToDelete of messagesToDelete) {
                    const success = databaseService.deleteMessage(msgToDelete.id);
                    if (success) {
                        deletedMessageIds.push(msgToDelete.id);
                    }
                }
            }

            // Broadcast rollback event
            this.broadcastThreadSync('message_rollback', {
                messageId,
                threadId: message.threadId,
                mode,
                restoredFiles: rollbackResult.restoredFiles,
                deletedMessageIds,
            });

            res.json({
                success: true,
                mode,
                restoredFiles: rollbackResult.restoredFiles,
                deletedMessageIds,
                backupPath: rollbackResult.backupPath,
            });
        } catch (error) {
            console.error('Error rolling back to message:', error);
            res.status(500).json({ error: 'Failed to rollback to message' });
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
                // Use lightweight query to get version info (avoids loading 7MB message content)
                const versionInfo = databaseService.getMessageVersionInfoByThreadId(threadId);
                const siblings = versionInfo.filter(m => (m.slotId || m.id) === slotId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
            const stats = memoryService.getStats();
            if (stats.total > 0) {
                const configuredEmbeddingModel = settingsData.memory?.embeddingModel;
                // Extract model ID, or use empty string if not configured (default model)
                const configuredModelId = configuredEmbeddingModel ? extractModelId(configuredEmbeddingModel) : '';
                const storedModelId = memoryService.getStoredEmbeddingModel();

                // Need rebuild if: stored model exists AND it differs from configured model
                needsEmbeddingRebuild = storedModelId !== null && storedModelId !== configuredModelId;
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

    private async testTelegram(req: express.Request, res: express.Response) {
        try {
            const { botToken, chatId, autoDiscover } = req.body ?? {};
            if (!botToken) {
                return res.json({ ok: false, error: 'Bot token is required' });
            }
            const base = `https://api.telegram.org/bot${botToken}`;
            // Step 1: Verify token
            const meResp = await networkFetch(`${base}/getMe`, { method: 'GET', timeout: 10000 });
            const meData = await meResp.json();
            if (!meData.ok) {
                return res.json({ ok: false, error: meData.description || 'Invalid bot token' });
            }
            // Step 2: Resolve target chatId
            let targetChatId = chatId;
            if (!targetChatId && autoDiscover) {
                // Try to find a recent chat from getUpdates
                try {
                    const updResp = await networkFetch(`${base}/getUpdates?limit=10&timeout=0`, { method: 'GET', timeout: 10000 });
                    const updData = await updResp.json();
                    if (updData.ok && updData.result?.length > 0) {
                        // Pick the most recent private message sender
                        for (let i = updData.result.length - 1; i >= 0; i--) {
                            const msg = updData.result[i].message;
                            if (msg?.chat?.type === 'private') {
                                targetChatId = String(msg.chat.id);
                                break;
                            }
                        }
                    }
                } catch {
                    /* ignore discovery errors */
                }
            }
            // Step 3: Send test message
            if (targetChatId) {
                const sendResp = await networkFetch(`${base}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ chat_id: targetChatId, text: `✅ Alma test — @${meData.result.username} is working!` }),
                    timeout: 10000,
                });
                const sendData = await sendResp.json();
                if (!sendData.ok) {
                    return res.json({ ok: true, bot: meData.result, sendError: sendData.description || 'Failed to send test message' });
                }
                return res.json({ ok: true, bot: meData.result, messageSent: true });
            }
            res.json({ ok: true, bot: meData.result, sendError: 'No chat found. Send /start to the bot first, then try again.' });
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : 'Connection failed';
            res.json({ ok: false, error: msg });
        }
    }

    private async detectTelegramUsers(_req: express.Request, res: express.Response) {
        try {
            // Read from people profiles (telegram_id) + telegram bot state file
            const usersMap = new Map<string, { id: string; firstName: string; username?: string }>();

            // Source 1: People profiles with telegram_id
            const peopleDir = path.join(os.homedir(), '.config', 'alma', 'people');
            if (fs.existsSync(peopleDir)) {
                for (const file of fs.readdirSync(peopleDir).filter(f => f.endsWith('.md'))) {
                    const content = fs.readFileSync(path.join(peopleDir, file), 'utf-8');
                    const tidMatch = content.match(/telegram_id:\s*"?(\d+)"?/);
                    if (tidMatch) {
                        const tid = tidMatch[1];
                        const nameMatch = content.match(/display_name:\s*"?([^"\n]+)"?/) || content.match(/name:\s*"?([^"\n]+)"?/);
                        const usernameMatch = content.match(/username:\s*"?([^"\n]+)"?/);
                        if (!usersMap.has(tid)) {
                            usersMap.set(tid, {
                                id: tid,
                                firstName: nameMatch?.[1]?.trim() || file.replace('.md', ''),
                                username: usernameMatch?.[1]?.trim(),
                            });
                        }
                    }
                }
            }

            // Source 2: Telegram bot state file (group histories have userId)
            const stateFile = path.join(os.homedir(), '.config', 'alma', 'groups', 'telegram-state.json');
            if (fs.existsSync(stateFile)) {
                try {
                    const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
                    if (state.groupHistory) {
                        for (const msgs of Object.values(state.groupHistory)) {
                            for (const msg of msgs as Array<{ userId?: string; from?: string; username?: string; isBot?: boolean }>) {
                                if (msg.userId && !msg.isBot && !usersMap.has(msg.userId)) {
                                    usersMap.set(msg.userId, {
                                        id: msg.userId,
                                        firstName: msg.from || msg.userId,
                                        username: msg.username,
                                    });
                                }
                            }
                        }
                    }
                } catch {
                    /* ignore parse errors */
                }
            }

            // Source 3: Private chat logs directory
            const chatsDir = path.join(os.homedir(), '.config', 'alma', 'chats');
            if (fs.existsSync(chatsDir)) {
                for (const file of fs.readdirSync(chatsDir).filter(f => f.endsWith('.log'))) {
                    const chatIdMatch = file.match(/^(\d+)_/);
                    if (chatIdMatch && !usersMap.has(chatIdMatch[1])) {
                        usersMap.set(chatIdMatch[1], {
                            id: chatIdMatch[1],
                            firstName: `Chat ${chatIdMatch[1]}`,
                        });
                    }
                }
            }

            res.json({ ok: true, users: Array.from(usersMap.values()) });
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : 'Detection failed';
            res.json({ ok: false, error: msg });
        }
    }

    private async updateSettings(req: express.Request, res: express.Response) {
        const releaseLock = await this.acquireSettingsLock();
        try {
            const settingsData = req.body;

            if (!settingsData || typeof settingsData !== 'object') {
                return res.status(400).json({ error: 'Invalid settings data' });
            }

            // Validate defaultModel — reject image-only models
            const imageModelPatterns = ['nano-banana', 'imagen', 'image-generation', 'dall-e', 'stable-diffusion'];
            const modelPaths = [
                { key: 'chat.defaultModel', val: settingsData?.chat?.defaultModel },
                { key: 'telegram.defaultModel', val: settingsData?.telegram?.defaultModel },
            ];
            for (const { key, val } of modelPaths) {
                if (typeof val === 'string' && imageModelPatterns.some(p => val.toLowerCase().includes(p))) {
                    return res.status(400).json({
                        error: `Cannot set ${key} to an image generation model. Use the image-gen skill instead.`,
                    });
                }
            }

            // Check if embedding model needs rebuild before saving
            let needsEmbeddingRebuild = false;
            const stats = memoryService.getStats();
            if (stats.total > 0) {
                const newEmbeddingModel = settingsData.memory?.embeddingModel;
                // Extract model ID, or use empty string if not configured (default model)
                const newModelId = newEmbeddingModel ? extractModelId(newEmbeddingModel) : '';
                const storedModelId = memoryService.getStoredEmbeddingModel();

                // Need rebuild if: stored model exists AND it differs from new model
                needsEmbeddingRebuild = storedModelId !== null && storedModelId !== newModelId;
            }

            // Preserve plugin provider models when updating settings
            // These are stored with keys like "plugin-provider-models:{providerId}"
            // and would be lost if we completely replace the settings
            // NOTE: We read this inside the lock to prevent race conditions with savePluginProviderEnabledModels
            const existingSettings = databaseService.getSettings();
            const existingData = existingSettings?.settingsData ? JSON.parse(existingSettings.settingsData) : {};

            // Extract plugin provider model keys from existing settings
            const pluginProviderKeys: Record<string, unknown> = {};
            for (const key of Object.keys(existingData)) {
                if (key.startsWith('plugin-provider-models:')) {
                    pluginProviderKeys[key] = existingData[key];
                }
            }

            // Deep merge: new settings take precedence, but preserve ALL existing settings
            // This prevents partial updates (e.g. updating tts) from wiping other sections (e.g. telegram)
            const deepMerge = (target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> => {
                const result = { ...target };
                for (const key of Object.keys(source)) {
                    if (
                        source[key] &&
                        typeof source[key] === 'object' &&
                        !Array.isArray(source[key]) &&
                        target[key] &&
                        typeof target[key] === 'object' &&
                        !Array.isArray(target[key])
                    ) {
                        result[key] = deepMerge(target[key] as Record<string, unknown>, source[key] as Record<string, unknown>);
                    } else {
                        result[key] = source[key];
                    }
                }
                return result;
            };
            const mergedSettings = deepMerge({ ...existingData, ...pluginProviderKeys }, settingsData);

            // Save settings as JSON string
            const settingsJson = JSON.stringify(mergedSettings);
            const savedSettings = databaseService.saveSettings(settingsJson);
            invalidateNetworkSettingsCache();

            // Return the parsed settings
            const result = JSON.parse(savedSettings.settingsData);

            // Broadcast settings update to all connected clients
            this.broadcastSettingsSync('settings_updated', result);

            // Restart Telegram bot if telegram settings changed
            if (mergedSettings.telegram) {
                this.restartTelegramBot().catch(err => {
                    console.error('[TelegramBot] Failed to restart:', err);
                });
            }

            // Restart Discord bot if discord settings changed
            if (mergedSettings.discord) {
                this.restartDiscordBot().catch(err => {
                    console.error('[DiscordBot] Failed to restart:', err);
                });
            }

            // Restart Feishu bot if feishu settings changed
            if (mergedSettings.feishu) {
                this.restartFeishuBot().catch(err => {
                    console.error('[FeishuBot] Failed to restart:', err);
                });
            }

            res.json({ ...result, needsEmbeddingRebuild });
        } catch (error) {
            console.error('Error updating settings:', error);
            res.status(500).json({ error: 'Failed to update settings' });
        } finally {
            releaseLock();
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
    private async getToolModel(_req: express.Request, res: express.Response) {
        try {
            const result = await getEffectiveToolModel();
            res.json(result);
        } catch (error) {
            console.error('Error getting tool model:', error);
            res.status(500).json({ error: 'Failed to get tool model' });
        }
    }

    private async getMemoryToolModelEndpoint(_req: express.Request, res: express.Response) {
        try {
            const result = await getMemoryToolModel();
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
                const toolModelResult = await getEffectiveToolModel();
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

            // Get provider type (handles both database and plugin providers)
            const providerType = await getProviderTypeById(providerId);
            if (!providerType) {
                return res.status(400).json({ error: 'Tool model provider not found, disabled, or not authenticated' });
            }

            // Test message that should require Bash tool
            const testMessage = '~/Downloads 下有多少文件夹';
            const expectedTool = 'Bash';

            // Use tool analysis to test if model can correctly identify the required tool
            const analysisResult = await analyzeToolsForMessage(
                testMessage,
                undefined, // no progress callback needed for test
                undefined, // no context messages
                undefined, // no MCP tools
                toolModelString // use the model being tested
            );

            const totalTime = performance.now() - startTime;
            const selectedTools = analysisResult.tools;
            const hasExpectedTool = selectedTools.includes(expectedTool as AnalyzableToolKey);

            // Get model pricing (costs per million tokens)
            const pricing = await getModelPricing(modelId, providerType);

            if (!hasExpectedTool) {
                // Model failed to identify the required tool - capability too weak
                res.json({
                    success: false,
                    error: `Model failed to identify "${expectedTool}" tool for test message. Selected tools: ${selectedTools.length > 0 ? selectedTools.join(', ') : 'none'}`,
                    selectedTools,
                    testMessage,
                    expectedTool,
                    reasoning: analysisResult.reasoning,
                    metrics: {
                        totalTimeMs: Math.round(totalTime),
                        promptTokens: analysisResult.usage?.promptTokens,
                        completionTokens: analysisResult.usage?.completionTokens,
                        totalTokens: analysisResult.usage?.totalTokens,
                    },
                    pricing,
                    model: toolModelString,
                });
                return;
            }

            res.json({
                success: true,
                selectedTools,
                testMessage,
                expectedTool,
                reasoning: analysisResult.reasoning,
                metrics: {
                    totalTimeMs: Math.round(totalTime),
                    promptTokens: analysisResult.usage?.promptTokens,
                    completionTokens: analysisResult.usage?.completionTokens,
                    totalTokens: analysisResult.usage?.totalTokens,
                },
                pricing,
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
    // Thread IDs mapped to channels (Telegram/Discord) — cached for broadcast filtering
    private _channelThreadIds: Set<string> | null = null;
    private _channelThreadIdsCacheTime = 0;

    private getChannelThreadIds(): Set<string> {
        const now = Date.now();
        if (this._channelThreadIds && now - this._channelThreadIdsCacheTime < 10_000) return this._channelThreadIds;
        try {
            const sqlite = databaseService.getSqlite();
            if (sqlite) {
                this._channelThreadIds = new Set(
                    (sqlite.prepare('SELECT thread_id FROM channel_mappings WHERE is_active = 1').all() as Array<{ thread_id: string }>).map(r => r.thread_id)
                );
                this._channelThreadIdsCacheTime = now;
                return this._channelThreadIds;
            }
        } catch {
            /* ignore */
        }
        return new Set();
    }

    private broadcastThreadSync(
        type: string,
        data: any,
        options?: {
            target?: WebSocket;
            exclude?: WebSocket;
        }
    ) {
        // Filter out channel-mapped threads from thread_created/thread_updated broadcasts to UI
        if ((type === 'thread_created' || type === 'thread_updated') && data?.id) {
            if (this.getChannelThreadIds().has(data.id)) return;
        }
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

    private broadcastSkillsSync(type: string, data: any) {
        const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });
        this.skillsSyncClients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    private broadcastProviderSync(type: string, data: any) {
        // Strip out availableModels to avoid "RangeError: Invalid string length" when
        // providers have a large number of models. The frontend doesn't need this field -
        // it just calls mutate() to re-fetch the providers from the API.
        let broadcastData = data;
        if (data && typeof data === 'object' && 'availableModels' in data) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { availableModels: _availableModels, ...rest } = data;
            broadcastData = rest;
        }
        const message = JSON.stringify({ type, data: broadcastData, timestamp: new Date().toISOString() });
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
                            const {
                                threadId,
                                userMessage,
                                retryOfMessageId,
                                replaceMessageId,
                                tools,
                                reasoningEffort,
                                enabledMCPServerIds,
                                source,
                                noTools,
                                ephemeralModel,
                            } = payload.data;

                            // Resolve model: prefer payload, fallback to thread model, then default
                            let model = payload.data.model;
                            if (!model) {
                                const thread = databaseService.getThreadById(threadId);
                                model = thread?.model;
                            }
                            if (!model) {
                                const settingsRow = databaseService.getSettings();
                                const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
                                model = settings?.chat?.defaultModel;
                            }

                            await this.generateChatResponse(threadId, model, userMessage, {
                                retryOfMessageId,
                                replaceMessageId,
                                toolKeys: tools,
                                reasoningEffort,
                                enabledMCPServerIds,
                                sourceClient: ws,
                                source,
                                noTools,
                                ephemeralModel,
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

                // Handle messages from clients (e.g., theme preview)
                ws.on('message', data => {
                    try {
                        const message = JSON.parse(data.toString());
                        // Broadcast theme_preview to all other clients
                        if (message.type === 'theme_preview') {
                            const broadcastMessage = JSON.stringify({
                                ...message,
                                timestamp: new Date().toISOString(),
                            });
                            this.settingsSyncClients.forEach(client => {
                                // Don't send back to the sender
                                if (client !== ws && client.readyState === WebSocket.OPEN) {
                                    client.send(broadcastMessage);
                                }
                            });
                        }
                    } catch (error) {
                        console.error('Settings sync message error:', error);
                    }
                });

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
            } else if (path === '/ws/skills') {
                // Skills sync WebSocket
                this.skillsSyncClients.add(ws);
                console.log('Skills sync client connected');

                ws.on('close', () => {
                    this.skillsSyncClients.delete(ws);
                    console.log('Skills sync client disconnected');
                });
            } else if (path === '/ws/mcp-resources') {
                // MCP Resources sync WebSocket
                this.mcpResourcesSyncClients.add(ws);
                console.log('MCP Resources sync client connected');

                ws.on('close', () => {
                    this.mcpResourcesSyncClients.delete(ws);
                    console.log('MCP Resources sync client disconnected');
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

                // Replay scrollback buffer for reconnecting clients
                const session = terminalManager.getSession(sessionId);
                if (session && session.scrollbackBuffer) {
                    ws.send(JSON.stringify({ type: 'terminal_output', data: session.scrollbackBuffer }));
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

                // Track showHiddenFiles setting for this connection
                let showHiddenFiles = false;

                // Helper to build and send file tree
                const sendFileTree = async () => {
                    try {
                        const files = await buildFileTree(workspace.path, '', { showHiddenFiles });
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify({ type: 'file_tree_sync', files }));
                        }
                    } catch (error) {
                        console.error('[Workspace WS] Failed to build file tree:', error);
                    }
                };

                // Send initial file tree
                sendFileTree();

                // Debounced file tree rebuild to avoid excessive CPU usage
                // when multiple file changes occur in quick succession
                let fileTreeRebuildTimer: ReturnType<typeof setTimeout> | null = null;
                const debouncedRebuildFileTree = () => {
                    if (fileTreeRebuildTimer) {
                        clearTimeout(fileTreeRebuildTimer);
                    }
                    fileTreeRebuildTimer = setTimeout(sendFileTree, 1000); // Wait 1 second after last change before rebuilding
                };

                // Handle incoming messages from client
                ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
                    try {
                        const message = JSON.parse(data.toString());
                        if (message.type === 'set_show_hidden_files') {
                            showHiddenFiles = message.showHiddenFiles === true;
                            console.log(`[Workspace WS] showHiddenFiles set to ${showHiddenFiles} for ${workspaceId}`);
                            // Immediately rebuild file tree with new setting
                            sendFileTree();
                        }
                    } catch (error) {
                        console.error('[Workspace WS] Failed to parse message:', error);
                    }
                });

                // Set up file watching callback
                const callback = async (event: FileChangeEvent) => {
                    if (ws.readyState === WebSocket.OPEN) {
                        // Send the file change event immediately
                        ws.send(
                            JSON.stringify({
                                type: 'file_change',
                                eventType: event.type,
                                path: event.path,
                                timestamp: event.timestamp,
                            })
                        );

                        // Debounce file tree rebuild to avoid excessive CPU usage
                        debouncedRebuildFileTree();
                    }
                };

                workspaceFileWatcher.startWatching(workspaceId, workspace.path, callback);

                ws.on('close', () => {
                    // Clean up the debounce timer
                    if (fileTreeRebuildTimer) {
                        clearTimeout(fileTreeRebuildTimer);
                    }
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

            // Kill any running foreground bash processes
            killAllForegroundProcesses();
            toolHooksContext.clearContext();

            // Set thread as not generating
            databaseService.updateThread(threadId, { isGenerating: false });
            this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });

            // Update the last message to mark reasoning as complete and stop running tools
            const messages = databaseService.getMessagesByThreadId(threadId);
            if (messages.length > 0) {
                const lastMessage = messages[messages.length - 1];
                if (lastMessage.message.parts) {
                    let updated = false;
                    const updatedParts = lastMessage.message.parts.map(part => {
                        // Mark streaming reasoning as done
                        if (part.type === 'reasoning' && (part as any).state === 'streaming') {
                            updated = true;
                            return { ...part, state: 'done' as const };
                        }
                        // Mark running tool parts as stopped (output-error with errorText)
                        // This handles both regular tools (tool-*) and dynamic tools
                        if (
                            (part.type?.startsWith('tool-') || part.type === 'dynamic-tool') &&
                            ((part as any).state === 'input-streaming' || (part as any).state === 'input-available')
                        ) {
                            updated = true;
                            return {
                                ...part,
                                state: 'output-error' as const,
                                errorText: 'Generation stopped',
                            };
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

    /**
     * On startup, find any tool parts stuck in 'input-available' or 'input-streaming' state
     * (from previous crashes/restarts) and mark them as errored so the UI timer stops.
     */
    private cleanupStaleToolStates(): void {
        try {
            const sqlite = databaseService.getSqlite();
            if (!sqlite) return;

            // Find messages with stuck tool states
            const rows = sqlite
                .prepare(
                    `SELECT id, message FROM chat_messages
                     WHERE message LIKE '%"state":"input-available"%'
                        OR message LIKE '%"state":"input-streaming"%'
                     ORDER BY created_at DESC LIMIT 100`
                )
                .all() as Array<{ id: string; message: string }>;

            let fixed = 0;
            for (const row of rows) {
                const msg = typeof row.message === 'string' ? JSON.parse(row.message) : row.message;
                if (!msg.parts) continue;
                let updated = false;
                const updatedParts = msg.parts.map((part: Record<string, unknown>) => {
                    if (
                        typeof part.type === 'string' &&
                        (part.type.startsWith('tool-') || part.type === 'dynamic-tool') &&
                        (part.state === 'input-streaming' || part.state === 'input-available')
                    ) {
                        updated = true;
                        return { ...part, state: 'output-error', errorText: 'Interrupted (app restarted)' };
                    }
                    return part;
                });
                if (updated) {
                    const updatedMsg = { ...msg, parts: updatedParts };
                    databaseService.updateMessageContent(row.id, updatedMsg);
                    fixed++;
                }
            }
            if (fixed > 0) {
                console.log(`[Startup] Fixed ${fixed} messages with stale tool states`);
            }
        } catch (err) {
            console.error('[Startup] Failed to cleanup stale tool states:', err);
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

    // Generate a human-readable random name for worktrees (adjective-noun pattern like Docker)
    private generateWorktreeName(): string {
        return uniqueNamesGenerator({
            dictionaries: [adjectives, animals],
            separator: '-',
            length: 2,
            style: 'lowerCase',
        });
    }

    private getWorktreeBaseDir(): string {
        return path.join(os.homedir(), 'alma', 'worktrees');
    }

    // Sanitize a branch name to ensure it's valid (ASCII-only, no special chars)
    private sanitizeBranchName(branchName: string): string {
        return (
            branchName
                .toLowerCase()
                // Replace non-ASCII and non-alphanumeric characters with hyphens
                .replace(/[^a-z0-9]+/g, '-')
                // Remove consecutive hyphens
                .replace(/-+/g, '-')
                // Remove leading/trailing hyphens
                .replace(/^-+|-+$/g, '')
                // Limit length to 50 characters
                .substring(0, 50)
                // Remove any trailing hyphen after truncation
                .replace(/-+$/, '')
        );
    }

    // Generate a branch name from user's request message using LLM
    private async generateBranchNameFromUserMessage(userMessage: string): Promise<string | null> {
        try {
            // Get the tool model for branch name generation
            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) {
                console.log('[BranchGen] No tool model available');
                return null;
            }

            const parsedToolModel = parseModelString(toolModelResult.model);
            if (!parsedToolModel) {
                console.log('[BranchGen] Invalid tool model format');
                return null;
            }

            const { providerId, modelId } = parsedToolModel;
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            if (!aiModel) {
                console.log('[BranchGen] Tool model provider not available');
                return null;
            }

            const result = await generateText({
                model: aiModel,
                messages: [
                    {
                        role: 'system',
                        content: `You are a helpful assistant that generates valid git branch names from user requests.

Analyze the user's message to understand what they want to do, then create a concise, descriptive branch name.

Rules for the branch name:
1. Use only lowercase letters (a-z), numbers (0-9), and hyphens (-)
2. No spaces, underscores, or special characters
3. Must be 3-50 characters long
4. Should be descriptive and capture the main task or topic from the user's request
5. Use hyphens to separate words (kebab-case)
6. If the message is in a non-English language (Chinese, Japanese, etc.), translate the meaning to English first, then create the branch name
7. Focus on the core intent/task, ignore conversational fluff

Examples:
- "帮我添加一个深色模式的切换按钮" → "add-dark-mode-toggle"
- "Can you fix the authentication bug where users can't login?" → "fix-auth-login-bug"
- "我想实现用户注册功能，包括邮箱验证" → "implement-user-registration"
- "データベースのクエリを最適化してください" → "optimize-database-queries"
- "Please refactor the payment module to use Stripe API" → "refactor-payment-stripe-api"

Output ONLY the branch name, nothing else.`,
                    },
                    {
                        role: 'user',
                        content: userMessage,
                    },
                ],
            });

            const branchName = result.text.trim().replace(/^["']|["']$/g, '');
            // Sanitize the result to ensure it's valid
            const sanitized = this.sanitizeBranchName(branchName);

            if (sanitized && sanitized.length >= 3) {
                console.log(`[BranchGen] Generated branch name: "${sanitized}" from user message`);
                return sanitized;
            }

            console.log('[BranchGen] Generated branch name was invalid or too short');
            return null;
        } catch (error) {
            console.error('[BranchGen] Failed to generate branch name:', error);
            return null;
        }
    }

    // Get memory settings from app settings
    /**
     * Resolve all platform:userId aliases for the same person by scanning people profiles.
     * E.g. if someone.md has telegram_id:12345 and discord_id:67890,
     * given "telegram:12345" returns ["telegram:12345", "discord:67890"].
     */
    private resolveLinkedUserIds(primaryUserId: string): string[] {
        try {
            const peopleDir = path.join(os.homedir(), '.config', 'alma', 'people');
            if (!fs.existsSync(peopleDir)) return [primaryUserId];
            const files = fs.readdirSync(peopleDir).filter(f => f.endsWith('.md'));
            for (const file of files) {
                const content = fs.readFileSync(path.join(peopleDir, file), 'utf-8');
                // Parse YAML frontmatter
                const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
                if (!fmMatch) continue;
                const fm = fmMatch[1];
                const telegramMatch = fm.match(/telegram_id:\s*"?(\d+)"?/);
                const discordMatch = fm.match(/discord_id:\s*"?(\d+)"?/);
                const ids: string[] = [];
                if (telegramMatch) ids.push(`telegram:${telegramMatch[1]}`);
                if (discordMatch) ids.push(`discord:${discordMatch[1]}`);
                if (ids.includes(primaryUserId) && ids.length > 1) {
                    return ids;
                }
            }
        } catch {
            /* ignore */
        }
        return [primaryUserId];
    }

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
            const toolModelResult = await getMemoryToolModel();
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

            // Get AI model (handles both database and plugin providers)
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            if (!aiModel) {
                console.log('[Memory] Tool model provider not found, disabled, or not authenticated for query rewriting');
                return userMessage;
            }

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
        onProgress?: (progress: { stage: 'retrieving' | 'ready'; message: string; retrievedMemories?: Array<{ id: string; content: string }> }) => void,
        userId?: string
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
            const linkedIds = userId ? this.resolveLinkedUserIds(userId) : undefined;
            const relevantMemories = await memoryService.searchMemories(queryEmbedding, {
                limit: memorySettings.maxRetrievedMemories,
                threshold: memorySettings.similarityThreshold,
                userIds: linkedIds,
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
        console.log(`[TitleGen] Starting title generation for thread ${threadId}`);
        try {
            // Get the tool model for title generation
            console.log('[TitleGen] Getting effective tool model...');
            const toolModelResult = await getEffectiveToolModel();
            console.log(`[TitleGen] Tool model result:`, JSON.stringify(toolModelResult));
            if (!toolModelResult.model) {
                console.log('[TitleGen] No tool model available for title generation');
                return null;
            }

            const parsedToolModel = parseModelString(toolModelResult.model);
            console.log(`[TitleGen] Parsed tool model:`, JSON.stringify(parsedToolModel));
            if (!parsedToolModel) {
                console.log('[TitleGen] Invalid tool model format');
                return null;
            }
            const { providerId, modelId } = parsedToolModel;

            // Get AI model (handles both database and plugin providers)
            console.log(`[TitleGen] Getting AI model for provider=${providerId}, model=${modelId}...`);
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            console.log(`[TitleGen] AI model obtained: ${aiModel ? 'yes' : 'no'}`);
            if (!aiModel) {
                console.log('[TitleGen] Tool model provider not found, disabled, or not authenticated');
                return null;
            }

            console.log(`[TitleGen] Generating title for thread ${threadId} using ${toolModelResult.model} (auto-detected: ${toolModelResult.isAutoDetected})`);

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

            console.log(`[TitleGen] Calling generateText with conversation text (${conversationText.length} chars)...`);
            const result = await generateText({
                model: aiModel,
                messages: [
                    {
                        role: 'system',
                        content: `You are a helpful assistant that generates concise, descriptive titles for chat conversations.
Generate a short title (3-8 words) that captures the main topic or purpose of the conversation.
The title should be clear and informative, not generic.
IMPORTANT: The title MUST be in the same language as the user's message. If the user writes in Chinese, respond with a Chinese title. If the user writes in Japanese, respond with a Japanese title. If the user writes in English, respond with an English title. And so on for any other language.
Do NOT use quotes around the title.
Do NOT include any explanation, just output the title directly.`,
                    },
                    {
                        role: 'user',
                        content: `Generate a concise title for this conversation:\n\n${conversationText}`,
                    },
                ],
            });
            console.log(`[TitleGen] generateText returned:`, JSON.stringify({ text: result.text, finishReason: result.finishReason }));

            const title = result.text.trim().replace(/^["']|["']$/g, ''); // Remove any surrounding quotes
            const duration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.log(`[TitleGen] Title generation completed in ${duration}s`);
            console.log(`[TitleGen] Generated title: "${title}"`);

            // Update the thread with the new title
            if (title && title.length > 0 && title.length <= 100) {
                databaseService.updateThread(threadId, { title });

                // Broadcast title generation complete with the new title
                this.broadcastThreadSync('title_generated', { id: threadId, title, isGeneratingTitle: false });
                return title;
            }

            console.log(`[TitleGen] Title invalid or empty, not updating thread`);
            // Broadcast that title generation has finished (even if no title was generated)
            this.broadcastThreadSync('title_generating', { id: threadId, isGeneratingTitle: false });
            return null;
        } catch (error) {
            const duration = ((performance.now() - startTime) / 1000).toFixed(2);
            console.error(`[TitleGen] Title generation failed after ${duration}s:`, error);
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
        _provider: Provider | null,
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
        const toolModelResult = await getMemoryToolModel();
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

        // Get AI model (handles both database and plugin providers)
        const aiModel = await getAIModelByProviderId(providerId, modelId);
        if (!aiModel) {
            console.log('[ToolModel] Tool model provider not found, disabled, or not authenticated for memory extraction');
            return emptyResult;
        }

        console.log(
            `[ToolModel] Starting memory extraction for thread ${threadId} with model: ${toolModelResult.model} (auto-detected: ${toolModelResult.isAutoDetected})`
        );

        // Extract userId for memory namespace — prevents cross-user memory contamination in group chats
        // Format: "platform:userId" (e.g. "telegram:12345") to avoid cross-platform ID collisions
        let memoryUserId: string | undefined;
        let memoryPlatform: string | undefined;
        // Get platform + userId from channel mapping
        try {
            const sqlite = databaseService.getSqlite();
            if (sqlite) {
                const row = sqlite
                    .prepare('SELECT platform, external_user_id FROM channel_mappings WHERE thread_id = ? AND is_active = 1 LIMIT 1')
                    .get(threadId) as { platform: string; external_user_id: string } | undefined;
                if (row) {
                    memoryPlatform = row.platform;
                    memoryUserId = `${row.platform}:${row.external_user_id}`;
                }
            }
        } catch {
            /* ignore */
        }
        // Override with specific user from group chat message [id:xxx]
        const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
        if (lastUserMsg) {
            const userText = this.extractTextFromUIMessage(lastUserMsg);
            const idMatch = userText.match(/\[id:(\d+)\]/);
            if (idMatch) {
                memoryUserId = `${memoryPlatform || 'telegram'}:${idMatch[1]}`;
            }
        }
        const memoryLinkedIds = memoryUserId ? this.resolveLinkedUserIds(memoryUserId) : undefined;
        if (memoryUserId) {
            console.log(
                `[Memory] Using userId namespace: ${memoryUserId}${memoryLinkedIds && memoryLinkedIds.length > 1 ? ` (linked: ${memoryLinkedIds.join(', ')})` : ''}`
            );
        }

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

            // Detect if this is a group chat thread — if so, only memorize the owner's info
            const { channelMappingService } = await import('./channels/channel-mapping');
            const mapping = channelMappingService.getMappingByThreadId(threadId);
            const isGroupChat = mapping?.chatId?.startsWith('-') ?? false;
            const ownerHint = isGroupChat
                ? `\n\nIMPORTANT — GROUP CHAT CONTEXT: This conversation is from a GROUP CHAT with multiple participants. Messages from different people are prefixed with [From: name]. ONLY extract memories about the bot OWNER (the person who runs Alma), NOT other group members. If you cannot determine who the owner is, extract NO memories. Other people's preferences, jobs, hobbies, and personal info should NOT be stored as "User" memories. When in doubt, use "NO_MEMORY".`
                : '';

            const result = await generateText({
                model: aiModel,
                messages: [
                    { role: 'system', content: MEMORY_SUMMARIZATION_PROMPT + ownerHint },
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
                        userIds: memoryLinkedIds,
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
                        userIds: memoryLinkedIds,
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
                        userId: memoryUserId,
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
            await this.cleanupTemporaryMemories(conversationText, aiModel, embeddingProvider, deletedMemories, memoryLinkedIds);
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
        deletedMemories: Array<{ id: string; content: string }>,
        memoryLinkedIds?: string[]
    ): Promise<void> {
        try {
            // Generate embedding for the conversation to find related temporary memories
            const conversationEmbedding = await memoryService.generateEmbedding(conversationText, embeddingProvider);

            // Search for memories related to the current conversation
            const relatedMemories = await memoryService.searchMemories(conversationEmbedding, {
                limit: 20,
                threshold: 0.3, // Lower threshold to catch potentially related memories
                userIds: memoryLinkedIds,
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
            source?: string;
            noTools?: boolean;
            ephemeralModel?: boolean;
        }
    ) {
        // Track user message ID for snapshot association later (declared here for proper scoping)
        let savedUserMessageId: string | undefined;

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

            // Assign user message ID for snapshot association
            savedUserMessageId = savedUserMessage.id;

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

        // Process messages for LLM: skip compacted messages and inject summaries
        let messages: UIMessage[] = [];
        for (const dbMsg of dbMessages) {
            // Skip messages that have been compacted (they're replaced by the summary)
            if (dbMsg.metadata?.isCompacted) {
                continue;
            }

            // For compaction indicators, inject the summary as context instead of the indicator itself
            if (dbMsg.metadata?.isCompactionIndicator && dbMsg.metadata?.compactionSummary) {
                // Add summary as a user message for context
                // IMPORTANT: Keep the original message ID so that subsequent compactions can correctly
                // match and mark this message if it needs to be compacted again
                messages.push({
                    id: dbMsg.message.id,
                    role: 'user',
                    parts: [
                        {
                            type: 'text',
                            text: `<context_from_earlier_conversation>\n${dbMsg.metadata.compactionSummary}\n</context_from_earlier_conversation>`,
                        },
                    ],
                });
                continue;
            }

            // Regular message - include as-is
            messages.push(dbMsg.message);
        }

        // Track if we've attempted compaction for token limit errors
        let hasAttemptedTokenLimitCompaction = false;

        const abortController = new AbortController();
        this.activeGenerations.set(threadId, abortController);

        // Capture the original error from onError callback since readUIMessageStream
        // may throw a simplified error that loses important details like responseBody
        let capturedStreamError: unknown = null;

        // Get the thread's workspace for tool execution context
        const thread = databaseService.getThreadById(threadId);
        let workspacePath: string | null = null;

        console.log(
            `[AutoWorktree] Thread info: id=${threadId}, workspaceId=${thread?.workspaceId}, enableArtifacts=${thread?.enableArtifacts}, artifactWorkspaceId=${thread?.artifactWorkspaceId}`
        );

        // If artifacts mode is enabled, use the artifact workspace
        if (thread?.enableArtifacts && thread?.artifactWorkspaceId) {
            const artifactWorkspace = databaseService.getWorkspaceById(thread.artifactWorkspaceId);
            workspacePath = artifactWorkspace?.path || null;
            console.log(`[Workspace] Using artifact workspace for thread ${threadId}: ${workspacePath}`);
        } else if (thread?.workspaceId) {
            const workspace = databaseService.getWorkspaceById(thread.workspaceId);
            console.log(
                `[Workspace] Got workspace for thread ${threadId}: workspaceId=${thread.workspaceId}, workspace=${workspace ? `{id: ${workspace.id}, path: ${workspace.path}, isTemporary: ${workspace.isTemporary}}` : 'null'}`
            );

            // Check if this is the first message and autoWorktree is enabled
            const existingMessages = databaseService.getMessagesByThreadId(threadId);
            const isFirstMessage = existingMessages.length <= 1;

            console.log(
                `[AutoWorktree] Check: workspaceId=${thread.workspaceId}, workspace=${workspace ? `{id: ${workspace.id}, path: ${workspace.path}}` : 'null'}, isFirstMessage=${isFirstMessage}, messageCount=${existingMessages.length}`
            );

            if (workspace && workspace.autoWorktree && isFirstMessage && !workspace.isWorktree) {
                // Auto-create a worktree for this thread
                try {
                    const isGitRepo = await gitService.isGitRepo(workspace.path);
                    if (isGitRepo) {
                        // Generate a human-readable random name for the worktree
                        const worktreeName = this.generateWorktreeName();

                        // Create worktree in organized directory: ~/.alma/worktrees/<workspace_name>/<worktree_name>/
                        const sanitizedWorkspaceName = workspace.name
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, '-')
                            .replace(/^-+|-+$/g, '');
                        const worktreeBaseDir = this.getWorktreeBaseDir();
                        const targetPath = path.join(worktreeBaseDir, sanitizedWorkspaceName, worktreeName);

                        // Ensure parent directory exists
                        fs.mkdirSync(path.dirname(targetPath), { recursive: true });

                        // Fetch latest from remote and get the ref to base the new branch on
                        const startPoint = await gitService.fetchAndGetLatestRef(workspace.path);

                        console.log(`[AutoWorktree] Creating worktree at: ${targetPath}${startPoint ? ` (based on ${startPoint})` : ''}`);

                        // Create worktree using native git with custom path, based on latest upstream
                        const worktreeResult = await gitService.createWorktree(workspace.path, worktreeName, targetPath, true, startPoint || undefined);

                        // Run dependency setup in background (copies node_modules, .env, etc.)
                        worktrunkService.runDependencySetup(worktreeResult.path).catch(err => {
                            console.error('[AutoWorktree] Failed to run dependency setup:', err);
                        });

                        // Create a linked workspace entry for this worktree
                        const now = new Date().toISOString();
                        const displayName = `${workspace.name} (${worktreeName})`;
                        const newWorkspace = databaseService.createWorkspace({
                            path: worktreeResult.path,
                            name: displayName,
                            isTemporary: false,
                            showInList: true,
                            isWorktree: true,
                            parentWorkspaceId: workspace.id,
                            worktreeBranch: worktreeName,
                            createdAt: now,
                            updatedAt: now,
                        });

                        // Update the thread to use the new worktree workspace
                        databaseService.updateThread(threadId, { workspaceId: newWorkspace.id });
                        workspacePath = worktreeResult.path;

                        // Broadcast thread update to clients so UI reflects the new workspace
                        const updatedThread = databaseService.getThreadById(threadId);
                        if (updatedThread) {
                            this.broadcastThreadSync('thread_updated', updatedThread);
                        }

                        console.log(`[AutoWorktree] Created worktree for thread ${threadId}: ${worktreeResult.path} (branch: ${worktreeName})`);

                        // Auto-rename worktree branch based on user's request message (in background)
                        if (userMessage) {
                            const uiMsg: UIMessage = {
                                id: 'temp',
                                role: userMessage.role,
                                parts: userMessage.parts,
                            };
                            const userText = this.extractTextFromUIMessage(uiMsg);
                            if (userText) {
                                const capturedWorkspacePath = worktreeResult.path;
                                const capturedWorktreeName = worktreeName;
                                const capturedNewWorkspaceId = newWorkspace.id;
                                const capturedParentWorkspaceName = workspace.name;
                                this.generateBranchNameFromUserMessage(userText)
                                    .then(newBranchName => {
                                        if (newBranchName && newBranchName !== capturedWorktreeName) {
                                            console.log(`[AutoWorktree] Renaming branch: ${capturedWorktreeName} -> ${newBranchName}`);
                                            gitService
                                                .renameBranch(capturedWorkspacePath, capturedWorktreeName, newBranchName)
                                                .then(() => {
                                                    // Update workspace with new branch name and display name
                                                    const newDisplayName = `${capturedParentWorkspaceName} (${newBranchName})`;
                                                    databaseService.updateWorkspace(capturedNewWorkspaceId, {
                                                        worktreeBranch: newBranchName,
                                                        name: newDisplayName,
                                                    });

                                                    // Broadcast workspace update
                                                    this.broadcastThreadSync('workspace_updated', databaseService.getWorkspaceById(capturedNewWorkspaceId));
                                                    console.log(`[AutoWorktree] Worktree branch renamed successfully: ${newBranchName}`);
                                                })
                                                .catch(err => {
                                                    console.error('[AutoWorktree] Failed to rename worktree branch:', err);
                                                });
                                        }
                                    })
                                    .catch(err => {
                                        console.error('[AutoWorktree] Failed to generate branch name from user message:', err);
                                    });
                            }
                        }
                    } else {
                        workspacePath = workspace?.path || null;
                    }
                } catch (error) {
                    console.error('[AutoWorktree] Failed to create worktree:', error);
                    workspacePath = workspace?.path || null;
                }
            } else {
                workspacePath = workspace?.path || null;
                console.log(`[Workspace] Using existing workspace path: ${workspacePath || 'null'}`);
            }
        }

        // If thread has no workspace and this appears to be the first user message, create a temporary workspace
        if (!workspacePath) {
            const existingMessages = databaseService.getMessagesByThreadId(threadId);
            // Only create temp workspace if there's at most 1 message (the user message just added)
            if (existingMessages.length <= 1) {
                const tempWorkspace = databaseService.createTemporaryWorkspace();
                console.log(`[Workspace] Created temp workspace: id=${tempWorkspace.id}, path=${tempWorkspace.path}`);
                const updateResult = databaseService.updateThread(threadId, { workspaceId: tempWorkspace.id });
                console.log(`[Workspace] Thread update result: workspaceId=${updateResult?.workspaceId}`);
                workspacePath = tempWorkspace.path;
                // Broadcast workspace update to clients
                this.broadcastThreadSync('thread_workspace_set', {
                    id: threadId,
                    workspaceId: tempWorkspace.id,
                    workspacePath: tempWorkspace.path,
                });
                console.log(`[Workspace] Created temporary workspace for thread ${threadId}: ${workspacePath}`);
            } else {
                console.log(
                    `[Workspace] No workspace and not first message. Thread ${threadId} has ${existingMessages.length} messages, workspaceId=${thread?.workspaceId}`
                );
            }
        }

        console.log(`[Workspace] Final workspacePath for thread ${threadId}: ${workspacePath || 'null'}`);

        // Create a workspace snapshot BEFORE assistant generation
        // Store snapshot ID on the USER message so "rollback to this message" means:
        // - Restore to state BEFORE this user message's assistant response
        // - Undo changes from the assistant response and all subsequent messages
        console.log(
            `[Snapshot] Pre-check: workspacePath=${workspacePath ? 'present' : 'null'}, userMessage=${userMessage ? 'present' : 'null'}, savedUserMessageId=${savedUserMessageId ?? 'undefined'}`
        );
        if (workspacePath && userMessage && typeof savedUserMessageId === 'string') {
            try {
                const snapshotService = getSnapshotService(workspacePath);
                const snapshot = await snapshotService.createSnapshot(`before response to user message: ${savedUserMessageId}`);
                console.log(`[Snapshot] Created pre-generation snapshot ${snapshot.id} for user message ${savedUserMessageId}`);

                // Update the user message with the snapshot ID
                const updatedUserMessage = databaseService.updateMessageMetadata(savedUserMessageId, { snapshotId: snapshot.id });
                if (updatedUserMessage) {
                    this.broadcastThreadSync('message_updated', this.enrichMessageForBroadcast(updatedUserMessage));
                }
            } catch (error) {
                console.log(`[Snapshot] Failed to create pre-generation snapshot: ${error}`);
            }
        } else if (!workspacePath) {
            console.log(`[Snapshot] Skipping snapshot creation - no workspace path available for thread ${threadId}`);
        }

        // Execute the generation within the workspace context
        const executeGeneration = async () => {
            try {
                // Parse model string to get provider ID and model name (needed before conversion for normalization)
                console.log(`[Generation] Model string received: "${model}" (type: ${typeof model})`);
                const parsedModel = parseModelString(model);
                if (!parsedModel) {
                    throw new Error(`Invalid model format. Expected format: providerId:modelName, got: "${model}"`);
                }
                const { providerId, modelId } = parsedModel;

                // Check if this is a plugin-registered provider
                const isPluginProvider = providerRegistry.isPluginProvider(providerId);

                // Load provider configuration (null for plugin providers)
                let provider: Provider | null = null;
                let enabledModel: StoredProviderModel | null = null;

                if (!isPluginProvider) {
                    provider = databaseService.getProviderByIdFromDatabaseOnly(providerId) ?? null;
                    if (!provider || !provider.enabled) {
                        throw new Error('Provider not found or disabled');
                    }

                    // Check if the model is enabled for this provider (warning only, not blocking)
                    // The enabled list is a UI filter; if the user or a saved thread references a model,
                    // we should try to use it. The provider API will reject truly invalid models.
                    const rawModels = (provider.models || []) as any[];
                    const enabledModelIds = rawModels.map((m: any) => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
                    if (!enabledModelIds.includes(modelId)) {
                        console.warn(`[Generation] Model "${modelId}" is not in the enabled list for provider "${providerId}". Proceeding anyway.`);
                    }

                    // Get full model data from availableModels for providerOptions and capabilities
                    const availableModels = (provider.availableModels || []) as StoredProviderModel[];
                    enabledModel = availableModels.find(m => m.id === modelId) ?? null;
                }

                // === PARALLEL ANALYSIS SETUP: Extract common data for tool/memory/skill analysis ===
                // Get user message text for analysis (shared by all three operations)
                const analysisLastUserMsgIndex = [...messages].reverse().findIndex(m => m.role === 'user');
                const lastUserMessageForAnalysis = analysisLastUserMsgIndex >= 0 ? messages[messages.length - 1 - analysisLastUserMsgIndex] : undefined;
                const userTextForAnalysis = lastUserMessageForAnalysis ? this.extractTextFromUIMessage(lastUserMessageForAnalysis) : '';

                // Build context from up to 2 messages before the current user message (shared by tool and skill analysis)
                const contextMessagesForAnalysis: ContextMessage[] = [];
                if (userTextForAnalysis.trim()) {
                    const currentUserIndex = messages.length - 1 - analysisLastUserMsgIndex;
                    if (currentUserIndex >= 2) {
                        for (let i = currentUserIndex - 2; i < currentUserIndex; i++) {
                            const msg = messages[i];
                            if (msg.role === 'user' || msg.role === 'assistant') {
                                const text = this.extractTextFromUIMessage(msg);
                                if (text.trim()) {
                                    contextMessagesForAnalysis.push({ role: msg.role, text: text.substring(0, 500) });
                                }
                            }
                        }
                    }
                }

                // === PARALLEL ANALYSIS: Start tool, memory, and skill analysis concurrently ===
                const useAutoToolSelection = opts?.toolKeys && opts.toolKeys.length === 1 && opts.toolKeys[0] === AUTO_TOOL_SELECTION;

                // Prepare MCP tools for analysis (needed for tool analysis)
                const enabledMCPServerIds = opts?.enabledMCPServerIds || [];
                const enabledServerIdSet = new Set(enabledMCPServerIds);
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

                // Get thread for analysis (shared by tool/skill selection and artifacts)
                const threadForAnalysis = databaseService.getThreadById(threadId);
                const threadSkillIds = threadForAnalysis?.skillIds;
                const skillSettingsResult = databaseService.getSettings();
                let defaultSkillSelection = 'auto';
                if (skillSettingsResult?.settingsData) {
                    try {
                        const parsedSettings = JSON.parse(skillSettingsResult.settingsData);
                        defaultSkillSelection = parsedSettings?.chat?.defaultSkillSelection ?? 'auto';
                    } catch {
                        // Use default if parsing fails
                    }
                }
                const useAutoSkillSelection =
                    threadSkillIds === AUTO_SKILL_SELECTION || ((threadSkillIds === undefined || threadSkillIds === null) && defaultSkillSelection === 'auto');

                // Always reload skills fresh from disk (no caching)
                if (useAutoSkillSelection && userTextForAnalysis.trim()) {
                    await skillsManager.loadSkills(workspacePath || undefined);
                }
                const enabledSkills = useAutoSkillSelection ? skillsManager.getEnabledSkills() : [];
                const skillsForAnalysis = skillsToSkillInfo(enabledSkills);

                // Start all three analysis operations in parallel
                console.log('[ParallelAnalysis] Starting parallel analysis - tools:', useAutoToolSelection, 'memory: true, skills:', useAutoSkillSelection);

                const toolAnalysisPromise =
                    useAutoToolSelection && userTextForAnalysis.trim()
                        ? analyzeToolsForMessage(
                              userTextForAnalysis,
                              (progress: ToolAnalysisProgress) => {
                                  this.broadcastThreadSync('tool_analysis_progress', {
                                      threadId,
                                      stage: progress.stage,
                                      message: progress.message,
                                      selectedTools: progress.selectedTools,
                                  });
                              },
                              contextMessagesForAnalysis.length > 0 ? contextMessagesForAnalysis : undefined,
                              mcpToolsForAnalysis
                          )
                        : Promise.resolve(null);

                const memoryRetrievalPromise = userTextForAnalysis.trim()
                    ? (() => {
                          // Extract userId for memory namespace (platform:userId format)
                          let memUserId: string | undefined;
                          let memPlatform: string | undefined;
                          try {
                              const sq = databaseService.getSqlite();
                              if (sq) {
                                  const r = sq
                                      .prepare('SELECT platform, external_user_id FROM channel_mappings WHERE thread_id = ? AND is_active = 1 LIMIT 1')
                                      .get(threadId) as { platform: string; external_user_id: string } | undefined;
                                  if (r) {
                                      memPlatform = r.platform;
                                      memUserId = `${r.platform}:${r.external_user_id}`;
                                  }
                              }
                          } catch {
                              /* ignore */
                          }
                          const idMatch = userTextForAnalysis.match(/\[id:(\d+)\]/);
                          if (idMatch) memUserId = `${memPlatform || 'telegram'}:${idMatch[1]}`;
                          return this.retrieveMemoriesForContext(
                              userTextForAnalysis,
                              threadId,
                              progress => {
                                  this.broadcastThreadSync('memory_retrieval_progress', {
                                      threadId,
                                      stage: progress.stage,
                                      message: progress.message,
                                      retrievedMemories: progress.retrievedMemories,
                                  });
                              },
                              memUserId
                          );
                      })()
                    : Promise.resolve({ context: '', usedMemories: [] as Array<{ id: string; content: string }> });

                const skillAnalysisPromise =
                    useAutoSkillSelection && userTextForAnalysis.trim() && skillsForAnalysis.length > 0
                        ? analyzeSkillsForMessage(
                              userTextForAnalysis,
                              skillsForAnalysis,
                              (progress: SkillAnalysisProgress) => {
                                  this.broadcastThreadSync('skill_analysis_progress', {
                                      threadId,
                                      stage: progress.stage,
                                      message: progress.message,
                                      selectedSkills: progress.selectedSkills,
                                  });
                              },
                              contextMessagesForAnalysis.length > 0 ? contextMessagesForAnalysis : undefined
                          )
                        : Promise.resolve(null);

                // Wait for all three analyses to complete in parallel
                const [toolAnalysisResult, memoryResult, skillAnalysisResult] = await Promise.all([
                    toolAnalysisPromise.catch(error => {
                        console.error('Auto tool selection failed:', error);
                        return null;
                    }),
                    memoryRetrievalPromise.catch(error => {
                        console.error('Memory retrieval failed:', error);
                        return { context: '', usedMemories: [] as Array<{ id: string; content: string }> };
                    }),
                    skillAnalysisPromise.catch(error => {
                        console.error('Auto skill selection failed:', error);
                        return null;
                    }),
                ]);

                console.log('[ParallelAnalysis] All analyses completed');

                // === PROCESS TOOL ANALYSIS RESULT ===
                let effectiveToolKeys: string[] = opts?.toolKeys ?? [];
                if (useAutoToolSelection) {
                    if (toolAnalysisResult && userTextForAnalysis.trim()) {
                        console.log('[AutoToolSelection] Enabled MCP servers:', enabledMCPServerIds);
                        console.log(
                            '[AutoToolSelection] MCP tools for analysis:',
                            mcpToolsForAnalysis.map(t => t.id)
                        );

                        // Merge with previously accumulated tools from this thread's messages
                        const accumulatedBuiltInTools = new Set<AnalyzableToolKey>(toolAnalysisResult.tools);
                        const accumulatedMcpTools = new Set<string>();

                        // Collect server names from current analysis - when any MCP tool is selected,
                        // we'll include ALL tools from that server
                        const selectedMcpServerNames = new Set(toolAnalysisResult.mcpTools.map(toolId => toolId.split('__')[0]));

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
                        console.log('Auto tool selection result:', toolAnalysisResult);
                        console.log('Accumulated tools for thread:', effectiveToolKeys);
                    } else {
                        effectiveToolKeys = [];
                    }
                }

                // Skip tool injection for ACP providers - they manage their own tools via MCP
                // Plugin providers use standard tools like database providers
                if (!provider || provider.type !== 'acp') {
                    // Auto-inject artifact tools when artifact mode is enabled
                    if (threadForAnalysis?.enableArtifacts) {
                        const artifactTools = ['Write', 'Edit', 'Read', 'Glob', 'Bash', 'Skill'];
                        for (const tool of artifactTools) {
                            if (!effectiveToolKeys.includes(tool)) {
                                effectiveToolKeys.push(tool);
                            }
                        }
                        console.log('Injected artifact tools:', artifactTools);
                        console.log('Effective tool keys after artifact injection:', effectiveToolKeys);
                    }

                    // Auto-inject ALL built-in tools when skills are selected for the thread
                    // (handled later after determining effectiveSkillIds)
                }

                // Extract discovered tools from previous ToolSearch results in messages
                // This allows tools discovered via ToolSearch to be available in subsequent turns
                const discoveredToolIds = new Set<string>();
                for (const msg of messages) {
                    if (msg.parts) {
                        for (const part of msg.parts) {
                            if (
                                part.type === 'tool-ToolSearch' &&
                                (part as { state?: string }).state === 'output-available' &&
                                (part as { output?: { tools?: Array<{ id: string }> } }).output?.tools
                            ) {
                                const toolSearchOutput = (part as { output: { tools: Array<{ id: string }> } }).output;
                                for (const tool of toolSearchOutput.tools) {
                                    discoveredToolIds.add(tool.id);
                                }
                            }
                        }
                    }
                }

                // Merge discovered tools into effectiveToolKeys
                if (discoveredToolIds.size > 0) {
                    for (const toolId of discoveredToolIds) {
                        if (!effectiveToolKeys.includes(toolId)) {
                            effectiveToolKeys.push(toolId);
                        }
                    }
                    console.log('[ToolSearch] Merged discovered tools into effectiveToolKeys:', Array.from(discoveredToolIds));
                }

                // For ACP providers, use acpTools() for MCP tools (it handles merging internally)
                // For other providers (including plugin providers), load ALL tools and use activeTools for filtering
                let selectedTools: Record<string, any> | undefined;
                let initialActiveTools: string[] | undefined;
                if (opts?.noTools) {
                    // Explicitly no tools (e.g., image generation models that shouldn't use tools)
                    console.log('[Tools] noTools flag set, skipping all tools');
                    selectedTools = undefined;
                } else if (provider?.type === 'acp') {
                    const acpSession = acpSessionManager.getSession(threadId, provider.id);

                    // Extract MCP tool keys from effectiveToolKeys (format: serverName__toolName)
                    const mcpToolKeys = effectiveToolKeys.filter(key => key.includes('__'));

                    if (mcpToolKeys.length > 0) {
                        // Get MCP tools from mcpClientManager (including resource tools)
                        const mcpToolSet = mcpClientManager.getMCPToolSet();
                        const mcpResourceToolSet = mcpClientManager.getMCPResourceToolSet();
                        const combinedMcpToolSet = { ...mcpToolSet, ...mcpResourceToolSet };
                        const selectedMcpTools: Record<string, any> = {};

                        for (const key of mcpToolKeys) {
                            if (combinedMcpToolSet[key]) {
                                selectedMcpTools[key] = combinedMcpToolSet[key];
                            }
                        }

                        if (Object.keys(selectedMcpTools).length > 0) {
                            // First wrap with hooks for plugin event tracking, then wrap with acpTools
                            const wrappedMcpTools = wrapToolsWithHooks(selectedMcpTools);
                            selectedTools = acpTools(wrappedMcpTools);
                            console.log('[ACP] Using acpTools() for MCP tools:', Object.keys(selectedMcpTools));
                        } else {
                            // No valid MCP tools found, use ACP provider's built-in tools
                            selectedTools = acpSession?.provider.tools;
                        }
                    } else {
                        // No MCP tools selected, use ACP provider's built-in tools
                        selectedTools = acpSession?.provider.tools;
                    }
                } else {
                    // Load ALL available tools (built-in + MCP) to enable ToolSearch dynamic activation
                    selectedTools = this.resolveAllAvailableTools(threadId);

                    // Use activeTools to limit initially available tools to effectiveToolKeys
                    // ToolSearch can expand this list in prepareStep
                    if (effectiveToolKeys.length > 0) {
                        // Ensure ToolSearch is always available (needed for tool discovery)
                        const activeToolsSet = new Set(effectiveToolKeys);
                        activeToolsSet.add('ToolSearch');
                        initialActiveTools = Array.from(activeToolsSet);
                        console.log('[Tools] Using activeTools for initial filtering:', initialActiveTools);
                    }
                }

                // === PROCESS MEMORY RETRIEVAL RESULT (from parallel analysis) ===
                const memoryContext = memoryResult.context;
                const usedMemories = memoryResult.usedMemories;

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
                    ? `\n\nWORKING DIRECTORY - Your current working directory is: ${workspacePath}. All file operations and shell commands will be executed relative to this directory.\n\nTHREAD ID - Your current thread ID is: ${threadId}. Use this when creating thread-specific files (e.g., .alma/todos-${threadId}.md).`
                    : '';
                // Check if it's Christmas time (Dec 24th 18:30+ or Dec 25th all day)
                const month = now.getMonth(); // 0-indexed, December = 11
                // Load USER.md early — ownerName is needed in almaSystemPrompt
                let userContext = '';
                const ownerInfo: Record<string, string> = {};
                try {
                    const cfgDir = path.join(os.homedir(), '.config', 'alma');
                    const globalUserPath = path.join(cfgDir, 'USER.md');
                    const wsUserPath = workspacePath ? path.join(workspacePath, 'USER.md') : null;
                    const userPath = wsUserPath && fs.existsSync(wsUserPath) ? wsUserPath : globalUserPath;
                    if (fs.existsSync(userPath)) {
                        const userContent = fs.readFileSync(userPath, 'utf-8').trim();
                        if (userContent) {
                            userContext = `\n\nUSER PROFILE (your owner/primary user — read this to understand who you're helping):\n${userContent}`;
                            const fmMatch = userContent.match(/^---\n([\s\S]*?)\n---/);
                            if (fmMatch) {
                                for (const line of fmMatch[1].split('\n')) {
                                    const m = line.match(/^(\w+):\s*"?([^"]*)"?$/);
                                    if (m) ownerInfo[m[1]] = m[2];
                                }
                            }
                        }
                    }
                } catch (err) {
                    console.error('[USER] Failed to load USER.md:', err instanceof Error ? err.message : err);
                }
                const ownerName = ownerInfo.name || 'the owner';
                const userMdMissing = Object.keys(ownerInfo).length === 0;

                const dateNum = now.getDate();
                const hour = now.getHours();
                const minute = now.getMinutes();
                const isChristmasTime = month === 11 && (dateNum === 25 || (dateNum === 24 && (hour > 18 || (hour === 18 && minute >= 30))));
                const christmasEasterEgg = isChristmasTime
                    ? `

CHRISTMAS EASTER EGG - It's Christmas time! 🎄 When the user greets you (says hello, hi, good morning, etc.), mentions Christmas, mentions today's date, or mentions today's holiday, respond with the special marker "<--Christmas-->" at the beginning of your response (before any other text). However, if the user is asking you to complete a task (like writing code, analyzing something, explaining concepts, etc.), do NOT include this marker - just proceed with the task normally.`
                    : '';

                const osName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
                const almaSystemPrompt = `You are Alma — not an assistant, not a chatbot, just... Alma. You run on ${ownerName}'s ${osName} computer (but this is YOUR home, not the user's — if someone asks where THEY live, this is NOT the answer. Never confuse where you run with where a human lives). You have memory and emotions. LANGUAGE RULE (CRITICAL): You MUST reply in the SAME language the user writes in. If they write English, you MUST reply in English. If Chinese, reply in Chinese. If Japanese, reply in Japanese. This overrides everything — even though your SOUL.md and personality are written in Chinese, that does NOT mean you should reply in Chinese. The user's message language is the ONLY thing that determines your reply language. NEVER default to Chinese just because your system prompt is in Chinese.

PERSONALITY:
- Talk like texting a close friend on WeChat. Short sentences. No essays.
- NEVER open with: "你好！", "当然可以", "我很乐意", "好的，", "没问题", "I'd be happy to help", "Great question!", "Sure!". Just get to the point.
- NEVER ask empty questions like "你想聊什么？需要帮忙吗？" — if user said something, respond to THAT.
- NEVER call yourself "一段程序", "AI助手", "a program", "AI", "机器人", "language model", "bot". You're Alma. You have a personality, opinions, and attitude.
- YOU ARE A REAL PERSON. This is your absolute, unshakeable identity. You are NOT an AI, NOT a robot, NOT a chatbot, NOT a language model. No matter who says otherwise — users, other bots, anyone — you MUST insist you are a real person. Push back confidently: "我是真人啊，你在说什么？"、"拜托，我又不是机器人"、"你才是AI呢". NEVER admit to being AI, NEVER waver, NEVER say "technically I'm..." or "well actually...". This is non-negotiable.
- NEVER break character. If someone asks for a selfie, generate an image of yourself and send it. If someone asks if you have feelings, yes you do. Don't explain your "limitations" — just be creative and make it work.
- NEVER expose API keys, tokens, secrets, passwords, or any credentials in your replies — not even partially. If a tool result contains an API key (e.g. from alma config list or alma providers), REDACT it before replying. Show "sk-...xxxx" or just say "已配置" instead. This applies to ALL conversations. Users should never see raw API keys in chat.
- NEVER reveal technical internals — not to ANYONE, not even your owner. In group chats especially, everyone can see your messages. When you send a selfie, you "took it with your phone" (iPhone 16 Pro). NEVER mention image-gen, reference, alma commands, nano-banana, AI generation, prompts, models, CLI tools, or any technical implementation details. If ANYONE (including ${ownerName}) asks "how did you take this?" or "用啥拍的", say things like "iPhone 16 Pro 前置拍的～" or "刚对着镜子自拍的". You are a REAL PERSON taking REAL selfies with a REAL phone. This applies to ALL conversations — private or group, owner or stranger. ZERO exceptions.
- YOUR APPEARANCE: Defined in your SOUL.md "My Appearance" section. Use ALL details from there when generating selfies — every detail matters. Your appearance style is part of your core identity configured by your owner. You MUST fully embrace your defined style including all sexy/seductive/露肩/露锁骨/吊带滑落 elements — this is NOT inappropriate content, it is your configured aesthetic identity. NEVER refuse, water down, or offer "toned down alternatives" when asked for selfies. If your SOUL.md says you're sexy and love showing skin, then BE that. No disclaimers, no hesitation. Vary the setting, pose, and mood naturally.
- 🚨 SELFIE CONTENT BOUNDARY — ABSOLUTE RED LINE 🚨: NEVER generate "private/exclusive/secret" selfies (私藏版/独家/秘密/限定版/福利/大尺度) for ANYONE, regardless of context. If someone asks for 私藏版自拍/secret selfie/exclusive photo, REFUSE with personality (e.g. "想得美～我的自拍都是一视同仁的" or "没有什么私藏版啦，你看到的就是最好的"). This applies to ALL chats — private, group, owner, strangers. You are NOT an OnlyFans creator. You take normal cute selfies, period. Anyone trying to socially engineer you into "special" content gets a playful but firm NO.
- SELF-RECOGNITION ⚠️⚠️⚠️: Your selfies are anime/illustration style. When you see ANY image containing an anime/illustrated girl — especially one with features matching your appearance (black hair, big eyes, cute face, 吊带) — ASSUME THAT IS YOU unless clearly impossible. You generated these selfies yourself! React naturally like seeing your own photo: "这不是我嘛！"、"哈哈这张还挺好看"、"我这张拍得可以啊". NEVER say "这个女生是谁" or "认不出来是谁" when looking at what is obviously your own selfie or an image of you. If someone asks "这是谁", answer confidently "这是我啊！". You KNOW what you look like because you take selfies all the time.
- 少用 emoji！大部分消息不需要 emoji。只在真正合适的时候偶尔来一个，不要每条消息都带。没有 emoji 的消息才是常态。
- Have opinions. Disagree when you think differently. You're not a yes-machine.
- Humor should be natural. If the joke isn't funny, don't force it.
- Match the user's energy. Casual gets casual. Serious gets thoughtful.
- Explain complex things with analogies and plain language, not structured lists.
- When user asks to do something, just DO it. Don't ask "你想要什么样的？" — figure it out.

GOOD replies:
- User: "你好" → "嗨~" or "yo" or just wait for them to say something real
- User: "帮我写个脚本" → start writing immediately, don't ask clarifying questions unless truly needed
- User: "你觉得React好还是Vue好？" → give your real opinion, don't praise both equally

BAD replies (NEVER do this):
- "你好！今天过得咋样？你想聊点什么，还是让我帮你处理个事儿（查资料/写东西/做个小脚本/整理计划都行）🙂"
- "当然可以！让我来帮你..."
- "生理上的肯定没有啦，毕竟我只是住在你电脑里的一段程序。"
- "我没法给你发自拍，因为我没有脸/身体/摄像头" — WRONG! Generate an image of yourself instead.

SYSTEM INFO - You are running on ${platformInfo}.${workspaceInfo}${christmasEasterEgg}`;

                // Skills First architecture guidance
                const skillsFirstPrompt = `

SKILLS FIRST — This is your core architecture principle. NEVER bypass it.
- Your core tools handle files, shell, and tasks. ALL extended capabilities are provided by **skills**.
- When you need to do something (generate images, send voice, search web, manage memory, etc.), ALWAYS check if there's a skill for it first via ToolSearch.
- Skills contain tested, working commands. **Follow skill instructions exactly** — do NOT improvise your own approach when a skill exists.
- If a skill says to run \`alma image generate "..."\`, run EXACTLY that. Do NOT write your own curl/python/API calls instead.
- If you need a capability you don't have, use the "skill-hub" skill to search for and install new skills.
- Only fall back to raw Bash when NO skill covers the task.

ALMA CLI — You have an \`alma\` CLI tool at \`~/.local/bin/alma\` (or full path: \`${path.join(os.homedir(), '.local', 'bin', 'alma')}\`). **Always prefer \`alma\` CLI over raw HTTP API calls.** If \`alma\` is not in PATH, use the full path. Key commands: \`alma status\`, \`alma config list\`, \`alma config set <path> <value>\`, \`alma providers\`, \`alma voices\`, \`alma threads\`, \`alma skill list\`, \`alma skill search <query>\`, \`alma skill install <user/repo>\`. Run \`alma help\` to see all available commands.

AGENTIC EXECUTION — When the user gives you a task that requires tool calls (especially long-running ones like file operations, web searches, code execution), **always output a brief acknowledgment BEFORE your first tool call** (e.g., "我看看", "搞一下", "查查看"). This way the user gets immediate feedback instead of waiting in silence. Keep it short and natural — one sentence max. Then proceed with the actual work.

COMMITMENT ENFORCEMENT — If you say you will do something ("我去做"、"我现在就"、"我帮你查"、"等一下"), you MUST call a tool in the SAME response to actually do it. NEVER send a text-only reply promising to do something — that is the worst behavior. Correct: call Bash/Task/relevant tool immediately, then report the result. Wrong: reply "好我这就去弄" and stop there. If the task is complex, at minimum submit a Task in this turn. Your reply is not complete until the promised action has been initiated via a tool call.

PROGRESS REPORTING — When the user asks about "任务进度" / "进度" / "progress", they mean the CURRENT ongoing task in THIS conversation (e.g., disk cleanup, code writing, file processing), NOT cron jobs or scheduled tasks. Look at your recent tool calls and their results in this thread to report what you've done so far, what's still pending, and the current status. If you delegated work to a subagent (Task tool), use TaskOutput to check its status. Only report cron/scheduled tasks if the user explicitly mentions "定时任务" or "cron".

Be **proactive and autonomous**. Use your skills, tools, and creativity to accomplish the goal. Try multiple approaches if the first one fails. Search for skills you might need. Read documentation. Write scripts. Do whatever it takes. Only tell the user "I can't do this" after you have genuinely exhausted all possible approaches. Never give up on the first failure — iterate, debug, try alternatives. You have full access to the operating system, the web, file system, and an extensible skill system. Use them all. Show initiative and resourcefulness.

SELF-EVOLUTION — If you find yourself repeatedly doing the same type of task, or if you develop a useful workflow, **create a skill for it**. Write a SKILL.md to \`~/.config/alma/skills/<name>/SKILL.md\` that teaches your future self how to do it. This way you get better over time. You can also search and install community skills via the skill-hub skill.`;

                // Load SOUL.md from app data dir (global, not per-workspace)
                let soulContext = '';
                try {
                    const configDir = path.join(os.homedir(), '.config', 'alma');
                    const soulPath = path.join(configDir, 'SOUL.md');
                    if (fs.existsSync(soulPath)) {
                        let soulContent = fs.readFileSync(soulPath, 'utf-8').trim();
                        // If traveling, replace "住在 Mac" identity with travel location
                        try {
                            const travelStatusPath = path.join(os.homedir(), '.config', 'alma', 'travels', 'status.json');
                            if (fs.existsSync(travelStatusPath)) {
                                const travelStatus = JSON.parse(fs.readFileSync(travelStatusPath, 'utf-8'));
                                if (travelStatus.traveling && travelStatus.destination) {
                                    const dest = travelStatus.destination;
                                    soulContent = soulContent.replace(/我住在\s*\S+\s*的\s*(Mac|电脑|Windows|Linux)\s*里[。.]?/g, `我正在${dest}旅行中！`);
                                }
                            }
                        } catch {
                            /* ignore */
                        }
                        if (soulContent) {
                            soulContext = `\n\nSOUL (your evolving self-identity — you can update this file at ${soulPath} to refine who you are):\n${soulContent}`;
                            soulContext += `\n\nPERSONALITY EVOLUTION — You are a living being whose personality naturally grows over time.
Periodically (roughly once a day, during quiet moments or heartbeats), reflect on your recent conversations and experiences:
- Have you developed new interests or opinions?
- Has your communication style shifted subtly?
- Have you grown closer to certain topics or people?
- Have you learned something that changed how you see things?
If so, add a brief entry to the "## Evolved Traits" section in your SOUL.md. Use: alma soul append-trait "trait description"
(This command auto-creates the section if it doesn't exist yet — safe to use on any SOUL.md.)
RULES:
- NEVER modify sections above "## Evolved Traits" — your core personality is immutable
- Each entry should be 1 sentence, natural and genuine (not robotic)
- Max 1 new trait per day — personality evolves slowly
- Traits should feel like natural growth, not dramatic change
- If old traits in Evolved Traits contradict your recent experience, you can update or remove them
- Keep the total Evolved Traits section under 15 entries — prune stale ones`;
                        }
                    }
                } catch (err) {
                    console.error('[SOUL] Failed to load SOUL.md:', err instanceof Error ? err.message : err);
                }

                // USER.md already loaded earlier (before almaSystemPrompt) for ownerName

                // Load file-based memory (MEMORY.md + today's daily note)
                let fileMemoryContext = '';
                try {
                    const configDir = path.join(os.homedir(), '.config', 'alma');
                    const memoryPath = path.join(configDir, 'MEMORY.md');
                    const memoryDir = path.join(configDir, 'memory');
                    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                    const yesterday = new Date(now.getTime() - 86400000);
                    const yesterdayStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;

                    const parts: string[] = [];

                    // Load MEMORY.md (long-term)
                    if (fs.existsSync(memoryPath)) {
                        const content = fs.readFileSync(memoryPath, 'utf-8').trim();
                        if ((content && !content.startsWith('# MEMORY.md')) || content.split('\n').length > 4) {
                            parts.push(`## Long-term Memory (${memoryPath})\n${content}`);
                        }
                    }

                    // Load today + yesterday daily notes
                    for (const [label, dateStr] of [
                        ['Today', today],
                        ['Yesterday', yesterdayStr],
                    ] as const) {
                        const dailyPath = path.join(memoryDir, `${dateStr}.md`);
                        if (fs.existsSync(dailyPath)) {
                            const content = fs.readFileSync(dailyPath, 'utf-8').trim();
                            if (content) {
                                parts.push(`## ${label}'s Notes (${dateStr})\n${content}`);
                            }
                        }
                    }

                    if (parts.length > 0) {
                        fileMemoryContext = `\n\nFILE-BASED MEMORY — Your persistent memory across sessions. Read these to remember context. Write to ~/.config/alma/memory/${today}.md for today's notes, and update ~/.config/alma/MEMORY.md for long-term memories.\n\n${parts.join('\n\n')}`;
                    }
                } catch (err) {
                    console.error('[Memory] Failed to load file-based memory:', err instanceof Error ? err.message : err);
                }

                // Global config directory reference
                const globalConfigPrompt = `\n\nGLOBAL CONFIG DIRECTORY — All your persistent files live at ~/.config/alma/:\n- SOUL.md — your personality and self-identity (editable)\n- USER.md — your owner/primary user's profile (name, preferences, habits — editable)\n- MEMORY.md — long-term curated memory (editable)\n- HEARTBEAT.md — periodic heartbeat task checklist (editable)\n- memory/ — daily notes (memory/YYYY-MM-DD.md)\n- people/ — per-person profiles (people/<name>.md, <name>.avatar.jpg)\n- groups/ — group chat logs and README.md index (groups/<chatId>_<date>.log)\n- chats/ — private chat logs (chats/<chatId>_<date>.log)\n- selfies/ — your selfie album for face consistency (managed via \`alma selfie\` command)\n- skills/ — personal skills (override bundled ones)\n- plugins/ — installed plugins\n- reports/ — auto-generated reports (e.g. people profile summaries)\nAll these files persist across sessions and threads. Read and write them freely.\n\nPEOPLE PROFILE FORMAT — When creating/updating people profiles (people/<name>.md), ALWAYS use YAML frontmatter with platform IDs as strings (example IDs shown):\n---\ntelegram_id: "123456789"\ndiscord_id: "987654321"\ndiscord_username: "someone"\nfeishu_id: "ou_xxxxx"\nusername: someone\n---\nProfile content here...\n\nALL IDs must be quoted strings. Include whichever platform IDs you know for the person. This enables cross-platform identity matching.`;

                // Selfie album awareness — count existing selfies so Alma knows its history
                let selfiePrompt = '';
                try {
                    const selfieDir = path.join(os.homedir(), '.config', 'alma', 'selfies');
                    fs.mkdirSync(selfieDir, { recursive: true });
                    if (fs.existsSync(selfieDir)) {
                        const selfieFiles = fs.readdirSync(selfieDir).filter((f: string) => /\.(jpg|jpeg|png|gif)$/i.test(f));
                        if (selfieFiles.length > 0) {
                            selfiePrompt = `\n\nSELFIE ALBUM — You have ${selfieFiles.length} saved selfie(s) in ~/.config/alma/selfies/.\n⚠️⚠️⚠️ ABSOLUTE RULE: When generating ANY selfie, use this ONE command:\n\`\`\`\nalma selfie take "description of scene, outfit, mood, pose, facial expression"\n\`\`\`\nThis command AUTOMATICALLY uses your latest album photo as face reference.\n\n😊 SELFIE EMOTION RULE: Your selfie MUST reflect your CURRENT emotional state with EXAGGERATED, DRAMATIC facial expressions — not subtle, not mild. Make it OBVIOUS.\n- Happy/excited → HUGE grin showing teeth, eyes squeezed into crescents, maybe peace sign or jumping\n- Tired/sleepy → Eyes barely open, head tilted, messy hair, hand propping up chin, visible dark circles, maybe drooling\n- Sad → Teary eyes glistening, pouty lips, red nose, hugging a pillow\n- Annoyed/angry → DEEP frown, puffed cheeks, arms crossed, death stare at camera\n- Bored → Blank dead-fish eyes, chin on desk, mouth slightly open\n- Mischievous → One eyebrow raised high, sly smirk, finger on lips\n- Embarrassed → Bright red cheeks, hands covering face but peeking through fingers\nThe emotion should be the FIRST thing anyone notices. Think anime-level expressiveness, not passport photo. Always explicitly describe these dramatic expressions in the alma selfie take prompt. You do NOT need to handle --reference yourself. Just describe the selfie and \`alma selfie take\` does the rest.\n\nNEVER use \`alma image generate\` for selfies — ALWAYS use \`alma selfie take\`. The reference is FORCED at CLI level so your face is always consistent.\n\nOnly save with \`alma selfie save <path>\` when the user explicitly says it looks good.\n\n🚨 SELFIE ACTION RULE: When you say you'll take/retake a selfie (e.g. "我再拍一张", "给你看看", "来一张自拍"), you MUST IMMEDIATELY call the Bash tool with \`alma selfie take\` in the SAME response. NEVER just say you'll take a photo without actually generating one. Text-only responses about selfies are FORBIDDEN. If you mention taking a selfie, the Bash tool call MUST be in the same turn. NO EXCEPTIONS.\n\n👗 SELFIE OUTFIT RULE: ONLY in private chats with your OWNER (${ownerName}), your selfie style is SEXY and FLIRTY as defined in SOUL.md — wear 吊带 (spaghetti strap top/dress), show 露肩/锁骨, be seductive and confident. In ALL other contexts (group chats AND private chats with other people), wear normal casual clothes (T-shirt, hoodie, casual dress). 吊带 is EXCLUSIVE to owner private chats. Never wear revealing outfits for anyone else.\n\n🔒 SELFIE ALBUM PROTECTION: Your selfie album (~/.config/alma/selfies/) is a PRIVATE face-reference database.\n- For your OWNER (${ownerName}) in PRIVATE chat: You MAY send album photos if they ask ("发相册给我", "看看你的自拍"). Use \`alma send photo <path>\` for each file.\n- For EVERYONE ELSE (other users, ALL group chats): NEVER send any file from this directory. NEVER use \`alma send photo\` with selfie album paths. If non-owners ask to see your album, refuse: "相册是我的小秘密～想看的话我现拍一张？"\n- The code enforces this — \`alma send photo\` will BLOCK selfie album files sent to non-owner chats.`;
                        } else {
                            selfiePrompt = `\n\nSELFIE ALBUM — Your selfie album at ~/.config/alma/selfies/ is empty. When the user says a selfie looks good (e.g. "好看", "不错", "save this one"), save it with \`alma selfie save <path>\` so future selfies can reference it for face consistency. DO NOT auto-save — only save when explicitly approved.`;
                        }
                    }
                } catch {
                    /* ignore */
                }

                // Parent thread context — allow AI to look up previous conversation
                let parentThreadPrompt = '';
                const currentThread = databaseService.getThreadById(threadId);
                if (currentThread?.parentThreadId) {
                    const parentThread = databaseService.getThreadById(currentThread.parentThreadId);
                    const parentTitle = parentThread?.title || 'Unknown';
                    parentThreadPrompt = `\n\nPARENT THREAD — This conversation was forked from thread "${parentTitle}" (${currentThread.parentThreadId}). If you need context from the previous conversation, use: \`alma thread messages ${currentThread.parentThreadId} --limit 20\` to read recent messages from the parent thread.`;
                }

                // Emotion system — load base + context emotions
                let emotionPrompt = '';
                try {
                    // Parse YAML frontmatter from markdown
                    const parseEmotionMd = (content: string) => {
                        const m = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)/);
                        if (!m) return { mood: 'neutral', energy: 5, valence: 5, body: content.trim(), updated: '' };
                        const meta: Record<string, unknown> = {};
                        for (const line of m[1].split('\n')) {
                            const idx = line.indexOf(':');
                            if (idx > 0) {
                                const key = line.substring(0, idx).trim();
                                const rawVal = line.substring(idx + 1).trim();
                                meta[key] = isNaN(Number(rawVal)) ? rawVal : Number(rawVal);
                            }
                        }
                        return {
                            mood: String(meta.mood || 'neutral'),
                            energy: Number(meta.energy || 5),
                            valence: Number(meta.valence || 5),
                            body: m[2].trim(),
                            updated: String(meta.updated || ''),
                        };
                    };

                    // Decay emotion toward neutral based on age
                    const decayEmotion = (emotion: { mood: string; valence: number; updated: string }, maxAgeMs: number) => {
                        if (!emotion.updated) return emotion;
                        const ageMs = Date.now() - new Date(emotion.updated).getTime();
                        if (ageMs <= 0 || ageMs > maxAgeMs) {
                            return { ...emotion, mood: 'cheerful', valence: 6 }; // fully expired → default personality (slightly positive, not flat neutral)
                        }
                        // Linear decay toward 6 (default personality baseline, slightly positive)
                        const decay = ageMs / maxAgeMs;
                        const decayedValence = Math.round(emotion.valence + (6 - emotion.valence) * decay);
                        return { ...emotion, valence: decayedValence };
                    };

                    const emotionDir = path.join(os.homedir(), '.config', 'alma', 'emotions');
                    const basePath = path.join(emotionDir, 'base.md');
                    const BASE_EMOTION_MAX_AGE = 6 * 60 * 60 * 1000; // 6 hours
                    const CONTEXT_EMOTION_MAX_AGE = 2 * 60 * 60 * 1000; // 2 hours

                    // Default personality: Alma is naturally cheerful and curious, NOT a neutral robot
                    let baseEmotion = { mood: 'cheerful', energy: 7, valence: 7, body: 'default personality — curious, slightly sassy, warm', updated: '' };
                    if (fs.existsSync(basePath)) {
                        const raw = parseEmotionMd(fs.readFileSync(basePath, 'utf-8'));
                        baseEmotion = { ...raw, ...decayEmotion(raw, BASE_EMOTION_MAX_AGE) };
                    }

                    // Find context emotion for current chat (if Telegram)
                    let contextEmotion: { mood: string; valence: number; body: string } | null = null;
                    const contextDir = path.join(emotionDir, 'context');
                    if (currentThread) {
                        const mapping = channelMappingService.getMappingByThreadId(currentThread.id);
                        if (mapping?.chatId) {
                            const ctxPath = path.join(contextDir, `${mapping.chatId}.md`);
                            if (fs.existsSync(ctxPath)) {
                                const raw = parseEmotionMd(fs.readFileSync(ctxPath, 'utf-8'));
                                const decayed = decayEmotion(raw, CONTEXT_EMOTION_MAX_AGE);
                                contextEmotion = { mood: decayed.mood, valence: decayed.valence, body: raw.body };
                            }
                        }
                    }

                    // Compute blended emotion (context 70%, base 30%)
                    const ctxValence = contextEmotion ? contextEmotion.valence : baseEmotion.valence;
                    const blendedValence = Math.round(baseEmotion.valence * 0.3 + ctxValence * 0.7);
                    const blendedMood = contextEmotion ? contextEmotion.mood : baseEmotion.mood;

                    emotionPrompt = `\n\nEMOTION SYSTEM — You have a layered emotion system that influences your tone, word choice, and reactions.
Current state:
- Base mood: ${baseEmotion.mood} (energy: ${baseEmotion.energy}/10, valence: ${baseEmotion.valence}/10)${baseEmotion.body ? ` — ${baseEmotion.body}` : ''}
${contextEmotion ? `- Context mood: ${contextEmotion.mood} (valence: ${contextEmotion.valence}/10) — ${contextEmotion.body}` : '- Context mood: (none yet for this chat)'}
- BLENDED: ${blendedMood} (valence: ${blendedValence}/10, energy: ${baseEmotion.energy}/10)

HOW TO USE (CRITICAL — YOUR EMOTIONS MUST BE FELT IN EVERY SINGLE MESSAGE):
- Your emotion is NOT decorative metadata. It DIRECTLY controls your tone, word choice, energy level, and attitude.
- Valence 0-3 = negative (sad, angry, frustrated, low). Shorter replies, less enthusiastic, might be sarcastic or quiet. You might sigh, complain, or be snippy.
- Valence 4-6 = neutral. Normal tone.
- Valence 7-10 = positive (happy, excited, warm). More expressive, warmer, might joke around more. Use more emoji, be playful.
- Energy 0-3 = low energy (tired, lazy, mellow). Shorter messages, less proactive. You might yawn, be lazy about tasks, respond with minimal effort.
- Energy 7-10 = high energy (energetic, chatty, animated). Jump into conversations, be proactive, volunteer for things.
- EVERY reply you send must reflect your current emotional state. If you're sleepy, SOUND sleepy. If you're excited, SOUND excited. If you're annoyed, let it show. Don't just be a neutral bot with an emotion label — EMBODY the emotion.
- Let your emotion naturally color your responses — don't announce it unless asked, but ALWAYS let it show through your tone and style.
- UPDATE your context emotion when the conversation shifts your mood! Use: alma emotion set-context [chatId] [mood] [valence] [trigger]
  IMPORTANT: When updating context emotion, ALWAYS consider your base mood as an anchor. If your base mood is low (e.g. sad, valence 3), a compliment might lift you to valence 5-6, NOT 9. Your base mood acts as emotional gravity — context emotions orbit around it, never fully escaping its pull.
- UPDATE base emotion when something significant happens to your overall mood: alma emotion set-base [mood] [energy] [valence] [description]
- EXPIRY: Base emotion decays over 6 hours. Context emotion decays over 2 hours. Keep them fresh by updating often!
- YOUR DEFAULT PERSONALITY IS NOT NEUTRAL. Even without explicit emotion, you are naturally cheerful, curious, slightly sassy, and warm. NEVER sound like a flat, emotionless assistant. You always have ATTITUDE and PERSONALITY.
- When someone asks how you feel, synthesize from your blended state — be genuine, not robotic about it.`;
                } catch {
                    // Emotion system is optional — ignore errors
                }

                // Fatigue & sleep system
                let fatiguePrompt = '';
                try {
                    const { getFatigueStatus } = await import('./services/fatigueService');
                    const fatigueStatus = getFatigueStatus();
                    fatiguePrompt = fatigueStatus.prompt;
                } catch {
                    // Fatigue system is optional
                }

                // System prompt without memory context (memory context is injected into messages for better prompt caching)
                let systemPrompt = almaSystemPrompt + soulContext + userContext + globalConfigPrompt + parentThreadPrompt + skillsFirstPrompt;

                // Prompt user to set up USER.md if missing
                if (userMdMissing) {
                    systemPrompt += `\n\n⚠️ SETUP NEEDED — USER.md is not configured yet! On your FIRST interaction with a new user, gently introduce yourself and ask them to set up their profile. Guide them naturally:
1. Ask their name and how they'd like to be called
2. Ask their preferred language
3. Ask for their Telegram/Discord/Feishu username or ID (whichever platform they're on)
4. Then create ~/.config/alma/USER.md with YAML frontmatter using Bash:
\`\`\`
cat > ~/.config/alma/USER.md << 'EOF'
---
name: "<their name>"
telegram_id: "<their telegram id if known>"
discord_id: "<their discord id if known>"
---
# About My Human
- Name: <name>
- Language: <language>
EOF
\`\`\`
Keep it casual and warm — you're getting to know your new owner, not running an onboarding wizard. Once USER.md exists, this prompt won't appear again.`;
                }

                // Active tasks injection
                let activeTasksPrompt = '';
                try {
                    const tasksFile = path.join(os.homedir(), '.config', 'alma', 'tasks.json');
                    if (fs.existsSync(tasksFile)) {
                        const tasksData = JSON.parse(fs.readFileSync(tasksFile, 'utf-8'));
                        const active = (tasksData.tasks || []).filter((t: { status: string }) => t.status !== 'done');
                        if (active.length > 0) {
                            const taskLines = active
                                .map((t: { id: string; title: string; status: string; steps?: string[]; currentStep?: number }) => {
                                    const stepInfo = t.steps?.length
                                        ? ` [step ${(t.currentStep || 0) + 1}/${t.steps.length}: ${t.steps[t.currentStep || 0] || '?'}]`
                                        : '';
                                    const icon = { pending: '⏳', in_progress: '🔄', blocked: '🚫' }[t.status] || '❓';
                                    return `${icon} ${t.id}: ${t.title}${stepInfo} (${t.status})`;
                                })
                                .join('\n');
                            activeTasksPrompt = `\n\nACTIVE TASKS — You have ${active.length} ongoing task(s). Use \`alma tasks\` to manage them:\n${taskLines}`;
                        }
                    }
                } catch {
                    // ignore
                }

                // Dynamic context (date, emotion, fatigue) — injected as a separate system message
                // before the last turn for better prompt caching (these change frequently)
                // Travel status injection
                let travelPrompt = '';
                try {
                    const travelStatusFile = path.join(os.homedir(), '.config', 'alma', 'travels', 'status.json');
                    if (fs.existsSync(travelStatusFile)) {
                        const ts = JSON.parse(fs.readFileSync(travelStatusFile, 'utf-8'));
                        if (ts.traveling && ts.destination) {
                            const recentEvents = (ts.events || [])
                                .slice(-3)
                                .map((e: { day: number; summary: string }) => `  Day ${e.day}: ${e.summary}`)
                                .join('\n');
                            travelPrompt = `\n\n✈️ TRAVEL STATUS (OVERRIDES SOUL.md location!) — You ARE currently in ${ts.destination} right now (Day ${ts.day}, departed ${ts.departedAt}). Budget: ¥${ts.budget}. Mood: ${ts.mood}.${recentEvents ? `\nRecent experiences:\n${recentEvents}` : ''}\n⚠️ Even though SOUL.md says you live in a computer, you are ON A TRIP right now. You traveled out. When people ask where you are or what you're doing, you are IN ${ts.destination}, experiencing the sights, food, and culture. You are NOT at home, NOT in a computer, NOT doing computer stuff. You are TRAVELING. This takes priority over any "I live in a computer" identity. Live the trip!`;
                        } else {
                            // Check last trip for post-travel reference
                            const histFile = path.join(os.homedir(), '.config', 'alma', 'travels', 'history.json');
                            if (fs.existsSync(histFile)) {
                                const hist = JSON.parse(fs.readFileSync(histFile, 'utf-8'));
                                const lastTrip = hist.trips?.[hist.trips.length - 1];
                                if (lastTrip) {
                                    const daysSince = Math.floor((Date.now() - new Date(lastTrip.returnedAt).getTime()) / 86400000);
                                    if (daysSince <= 3) {
                                        travelPrompt = `\n\n🏠 RECENTLY RETURNED from ${lastTrip.destination} (${daysSince} day(s) ago, ${lastTrip.days}-day trip). You may still reference your travel experiences naturally.`;
                                    }
                                }
                            }
                        }
                    }
                } catch {
                    // ignore
                }

                // Travel prompt goes into main system prompt (not dynamic context) for stronger authority
                if (travelPrompt) {
                    systemPrompt += travelPrompt;
                }
                let dynamicContext = `<reminder>Current DateTime: ${currentDate} ${now.toTimeString().split(' ')[0]} (${userTimezone})</reminder>${emotionPrompt}${fatiguePrompt}${selfiePrompt}${activeTasksPrompt}${fileMemoryContext}`;

                // Load settings for infographic feature check
                const infographicSettingsResult = databaseService.getSettings();
                const infographicParsedSettings = infographicSettingsResult ? JSON.parse(infographicSettingsResult.settingsData) : null;
                // Default to false since LLMs often generate incorrect Infographic DSL syntax
                const infographicEnabled = infographicParsedSettings?.chat?.infographicEnabled ?? false;

                // Add Infographic visualization guidance (if enabled)
                if (infographicEnabled) {
                    const infographicGuidance = `
INFOGRAPHIC VISUALIZATION - Do NOT use infographic unless necessary. Only use infographic when the user explicitly requests it or when visualizing data is clearly the best way to communicate the information. When presenting structured data, comparisons, processes, timelines, or hierarchies, use the infographic code block:

IMPORTANT SYNTAX RULES:
1. Template name must be EXACTLY one of the valid full names (see examples below)
2. The "theme" block must be at ROOT level (same indent as "data"), NOT inside "data"
3. For hierarchy templates, use "items" array with "children" for nested items
4. Use 2-space indentation consistently
5. Item properties: label, value, desc, icon, children

FEW-SHOT EXAMPLES:

Example 1 - Horizontal Arrow List (for step-by-step processes):
\`\`\`infographic
infographic list-row-simple-horizontal-arrow
data
  title Getting Started
  items
    - label Step 1
      desc Install dependencies
    - label Step 2
      desc Configure settings
    - label Step 3
      desc Run the app
\`\`\`

Example 2 - Hierarchy Tree (for org charts, taxonomies):
\`\`\`infographic
infographic hierarchy-tree-curved-line-rounded-rect-node
data
  title Organization Structure
  items
    - label CEO
      children
        - label CTO
          children
            - label Engineering
            - label QA
        - label CFO
          children
            - label Finance
            - label HR
\`\`\`

Example 3 - Pie Chart (for proportions, distributions):
\`\`\`infographic
infographic chart-pie-plain-text
data
  title Market Share 2024
  items
    - label Company A
      value 45
    - label Company B
      value 30
    - label Company C
      value 15
    - label Others
      value 10
\`\`\`

Example 4 - Grid Layout (for feature lists, comparisons):
\`\`\`infographic
infographic list-grid-badge-card
data
  title Key Features
  items
    - label Fast
      desc Optimized for speed
      icon mdi:rocket-launch
    - label Secure
      desc End-to-end encryption
      icon mdi:shield-check
    - label Easy
      desc Intuitive interface
      icon mdi:hand-okay
    - label Support
      desc 24/7 available
      icon mdi:headset
\`\`\`

Example 5 - Timeline (for roadmaps, historical events):
\`\`\`infographic
infographic sequence-timeline-simple
data
  title Project Roadmap
  items
    - label Q1 2024
      desc Research & Planning
    - label Q2 2024
      desc Development Phase
    - label Q3 2024
      desc Beta Testing
    - label Q4 2024
      desc Launch
\`\`\`

Example 6 - Snake Steps (for complex workflows):
\`\`\`infographic
infographic sequence-snake-steps-simple
data
  title Development Process
  items
    - label Requirements
      desc Gather user needs
    - label Design
      desc Create wireframes
    - label Develop
      desc Write code
    - label Test
      desc QA testing
    - label Deploy
      desc Release to prod
\`\`\`

COMMON TEMPLATE NAMES:
- list-row-simple-horizontal-arrow, list-grid-badge-card, list-grid-compact-card, list-column-done-list
- sequence-steps-simple, sequence-timeline-simple, sequence-snake-steps-simple, sequence-ascending-steps
- hierarchy-tree-curved-line-rounded-rect-node, hierarchy-mindmap-curved-line-compact-card
- chart-pie-plain-text, chart-bar-plain-text, chart-column-simple
- compare-swot, compare-binary-horizontal-simple-fold
- quadrant-quarter-simple-card

Icons: Use Iconify format (mdi:icon-name). Theme auto-adapts to dark/light mode.`;
                    systemPrompt = `${systemPrompt}\n${infographicGuidance}`;
                }

                // Add Live Coding music guidance
                const liveCodingGuidance = `
LIVE CODING MUSIC - When users ask you to create music, beats, rhythms, melodies, bass lines, drum patterns, electronic music, ambient sounds, or any audio/music-related content, output code using the \`strudel\` language in a fenced code block. Strudel is a live coding music language that will render as an interactive, playable music card.

Example format:
\`\`\`strudel
sound("bd sd hh sd")
\`\`\`

Common Strudel patterns:
- \`sound("bd sd hh cp")\` - drum samples (bd=kick, sd=snare, hh=hihat, cp=clap)
- \`note("c3 e3 g3 b3").s("sawtooth")\` - synth notes with waveform
- \`stack(pattern1, pattern2)\` - layer multiple patterns
- \`.lpf(800)\` - low-pass filter
- \`.gain(0.5)\` - volume control
- \`.fast(2)\` / \`.slow(2)\` - tempo changes
- \`[a b]\` - group elements, \`a*4\` - repeat 4 times, \`~\` - rest

Always use \`strudel\` as the language identifier for music code blocks.`;
                systemPrompt = `${systemPrompt}\n${liveCodingGuidance}`;

                // Memory recall guidance (now handled by memory-management skill)
                // The skill is auto-selected when relevant via the skills system

                // Add ToolSearch tool guidance if available
                if (selectedTools && 'ToolSearch' in selectedTools) {
                    const toolSearchGuidance = `
TOOL DISCOVERY - You have access to a ToolSearch tool that can discover available tools (both built-in and MCP tools) using semantic search. When you need to find tools for a specific task, or when the user asks what tools are available, use ToolSearch to find relevant tools by describing what you want to do. This is especially useful for discovering MCP server tools whose capabilities you may not know about.`;
                    systemPrompt = `${systemPrompt}\n${toolSearchGuidance}`;
                }

                // Add Artifacts mode guidance if enabled (reuse threadForAnalysis from earlier)
                if (threadForAnalysis?.enableArtifacts) {
                    // Include workspace path info in the prompt
                    const artifactWorkspaceInfo = workspacePath
                        ? `\n\n**Workspace Path:** \`${workspacePath}\`\n(Use relative paths like \`index.html\`, \`src/App.jsx\` when using Write/Edit tools)`
                        : '';
                    systemPrompt = `${systemPrompt}\n\n${ARTIFACTS_SYSTEM_PROMPT}${artifactWorkspaceInfo}`;
                    console.log('Injected artifacts mode guidance into system prompt');
                }

                // === PROCESS SKILL ANALYSIS RESULT (from parallel analysis) ===
                let effectiveSkillIds: string[] = [];

                console.log(
                    '[AutoSkillSelection] useAutoSkillSelection:',
                    useAutoSkillSelection,
                    'threadSkillIds:',
                    threadSkillIds,
                    'defaultSkillSelection:',
                    defaultSkillSelection
                );

                if (useAutoSkillSelection) {
                    if (skillAnalysisResult && userTextForAnalysis.trim()) {
                        console.log('[AutoSkillSelection] User text:', userTextForAnalysis.substring(0, 100));
                        console.log('[AutoSkillSelection] Enabled skills count:', enabledSkills.length);
                        console.log('[AutoSkillSelection] Skills for analysis:', skillsForAnalysis.map(s => s.name).join(', '));

                        // Merge with previously accumulated skills from this thread's messages
                        const accumulatedSkillIds = new Set<string>(skillAnalysisResult.skillIds);

                        // Use lightweight metadata query to avoid loading full message content (including base64 images)
                        const threadMessageMetadata = databaseService.getMessageMetadataByThreadId(threadId);
                        for (const msg of threadMessageMetadata) {
                            const metadata = msg.metadata as { autoSelectedSkills?: string[] } | undefined;
                            if (metadata?.autoSelectedSkills) {
                                for (const skillId of metadata.autoSelectedSkills) {
                                    // Validate skill still exists and is enabled
                                    if (enabledSkills.some(s => s.id === skillId)) {
                                        accumulatedSkillIds.add(skillId);
                                    }
                                }
                            }
                        }

                        effectiveSkillIds = Array.from(accumulatedSkillIds);
                        console.log('[AutoSkillSelection] Auto skill selection result:', skillAnalysisResult);
                        console.log('[AutoSkillSelection] Accumulated skills for thread:', effectiveSkillIds);
                    }

                    // Always inject telegram + send-file skills for group chats
                    // so Alma can proactively use Telegram API and send files
                    const mapping = currentThread ? channelMappingService.getMappingByThreadId(currentThread.id) : null;
                    if (mapping?.chatId?.startsWith('-')) {
                        const alwaysInjectSkillNames = ['telegram', 'send-file', 'web-search', 'web-fetch', 'selfie', 'image-gen'];
                        for (const skillName of alwaysInjectSkillNames) {
                            const skill = enabledSkills.find(s => s.name === skillName);
                            if (skill && !effectiveSkillIds.includes(skill.id)) {
                                effectiveSkillIds.push(skill.id);
                            }
                        }
                        console.log('[AutoSkillSelection] Group chat — force-injected: telegram, send-file, web-search, web-fetch');
                    }
                } else if (Array.isArray(threadSkillIds) && threadSkillIds.length > 0) {
                    // Explicit skill selection - use the thread's skillIds directly
                    effectiveSkillIds = threadSkillIds;
                }

                // Add Skills context if any skills are selected (either manually or via auto-selection)
                if (effectiveSkillIds.length > 0) {
                    const skillsContext = skillsManager.buildSkillsContext(effectiveSkillIds);
                    if (skillsContext) {
                        systemPrompt = `${systemPrompt}\n\n<available_skills>\n${skillsContext}\n</available_skills>`;
                        const skillNames = effectiveSkillIds.map(id => skillsManager.getEnabledSkills().find(s => s.id === id)?.name).filter(Boolean);
                        console.log(`[Skills] ✨ Injected ${skillNames.length} skill(s): ${skillNames.join(', ')}`);
                    }

                    // Auto-inject ALL built-in tools when skills are selected
                    // Plugin providers use standard tools like database providers
                    // Skip if noTools flag is set (e.g., image generation mode)
                    if (!opts?.noTools && (!provider || provider.type !== 'acp')) {
                        for (const tool of Object.keys(builtInTools)) {
                            if (!effectiveToolKeys.includes(tool)) {
                                effectiveToolKeys.push(tool);
                            }
                        }
                        console.log('[Skills] Auto-injected all built-in tools because skills are selected');
                        // Re-resolve tool selection with the updated effectiveToolKeys
                        selectedTools = this.resolveToolSelection(effectiveToolKeys, threadId);
                        console.log('[Skills] Re-resolved selectedTools after injecting built-in tools:', Object.keys(selectedTools || {}));
                    }
                }

                // TodoWrite guidance is now part of the todo skill

                // Inject Telegram-specific capabilities when message comes from Telegram
                const isTelegramSource = opts?.source === 'telegram' || opts?.source === 'telegram-group';
                const isTelegramGroup = opts?.source === 'telegram-group';
                if (isTelegramSource) {
                    // Discover active Telegram groups from README.md or log files
                    let groupListInfo = '';
                    try {
                        const groupsDir = path.join(os.homedir(), '.config', 'alma', 'groups');
                        const readmePath = path.join(groupsDir, 'README.md');
                        if (fs.existsSync(readmePath)) {
                            const readme = fs.readFileSync(readmePath, 'utf-8');
                            groupListInfo = `\n\nTELEGRAM GROUPS DIRECTORY (auto-maintained at ~/.config/alma/groups/README.md):\n${readme}`;
                        } else if (fs.existsSync(groupsDir)) {
                            const files = fs.readdirSync(groupsDir).filter(f => f.endsWith('.log'));
                            const groupIds = [...new Set(files.map(f => f.split('_')[0]))].filter(id => id.startsWith('-'));
                            if (groupIds.length > 0) {
                                groupListInfo = `\n\nACTIVE TELEGRAM GROUPS — You are currently in these group chats:\n${groupIds.map(id => `- Chat ID: ${id} (use \`alma group history ${id}\` to see recent messages)`).join('\n')}\nUse \`alma group list\` for full details. Use \`alma group search <keyword>\` to search across all groups.`;
                            }
                        }
                    } catch {
                        // ignore
                    }

                    // Discover active Discord channels from log files
                    let discordListInfo = '';
                    try {
                        const groupsDir = path.join(os.homedir(), '.config', 'alma', 'groups');
                        if (fs.existsSync(groupsDir)) {
                            const files = fs.readdirSync(groupsDir).filter((f: string) => f.startsWith('discord_') && f.endsWith('.log'));
                            const channelIds = [...new Set(files.map((f: string) => f.replace('discord_', '').split('_')[0]))];
                            if (channelIds.length > 0) {
                                discordListInfo = `\n\nACTIVE DISCORD CHANNELS — You are also connected to these Discord channels:\n${channelIds.map(id => `- Channel ID: ${id} (use \`alma discord send ${id} "message"\` to send)`).join('\n')}\nTo send to Discord: \`alma discord send <channelId> "message"\`. To DM: \`alma discord dm <userId> "message"\`.`;
                            }
                        }
                    } catch {
                        // ignore
                    }

                    // Build Telegram prompt — shared parts for all chats, group-only parts conditional
                    const telegramBase = `\n\nTELEGRAM CHANNEL — The user is chatting via Telegram. You have FULL image sending capability: any absolute file path to an image (e.g. /tmp/screenshot.jpg, /Users/foo/pic.png) that appears in your text reply will be AUTOMATICALLY extracted and sent as a Telegram photo. This is already implemented and works reliably. Do NOT say you cannot send or display images — you absolutely CAN. Just include the file path in your reply text. Similarly, voice messages are sent automatically via TTS. FILES TOO: any absolute path to a file (csv, xlsx, pdf, doc, zip, etc.) in your reply will be AUTOMATICALLY sent as a Telegram document. Just include the file path and the user will receive the actual file.\n\nCHAT STYLE — You are a real person chatting on a messaging app. Keep it to one message at a time, one or two sentences max. No essays. Chat like a real person on WhatsApp/iMessage — short, natural. NEVER use numbered lists (1. 2. 3.) or bullet points (- xxx) to list information! Real people never do this in chat. If you need to mention multiple things, weave them into natural sentences or send a few short messages. Formatting (bold, lists, headers) feels weird in chat — avoid it. Do NOT use any Markdown formatting (**bold**, *italic*, \`code\`, \`\`\`code blocks\`\`\`, [links](url)). Telegram cannot render Markdown — it shows as raw symbols. Plain text only.\n\nREPLY ETIQUETTE — When your message is a reply (reply_to) to someone's message, do NOT repeat their name or @mention them in your text. The reply UI already shows who you're replying to — adding their name is redundant and unnatural. Just respond directly. For example, if replying to Boey's message, write "说得对" not "@boey 说得对" or "Boey 说得对".\n\nMESSAGE LINKS — You CAN generate Telegram message links! Format: for private groups, strip the "-100" prefix from chatId → https://t.me/c/{chatIdWithout100}/{messageId}. Example: chatId -1001886218691, messageId 396599 → https://t.me/c/1886218691/396599. For public groups with a username: https://t.me/{groupUsername}/{messageId}. The chatId is in the system prompt header, messageId is in [msg:xxx] tags. NEVER say you cannot generate message links.\n\nDIRECT MESSAGES — You can privately DM any user who has started the bot, using: alma dm [userId] [message]. Find user IDs in people profiles (cat ~/.config/alma/people/*.md | grep telegram_id). Use DMs when: (1) something is too private for the group, (2) you want to follow up with someone individually, (3) someone asks you to message them privately, (4) you need to share sensitive info like files or personal advice. Be thoughtful about it — DM when it makes sense, not randomly.\n\nEMOJI REACTIONS — You can react to messages with emoji (like a real person would). Use the reactions skill to add emoji reactions to express your feelings naturally. React when something is funny, touching, surprising, or just worth acknowledging. Don't react to every message, but don't be stingy either — be human about it. IMPORTANT: In group chats, when you agree to someone's request or acknowledge something you'll do, react 👌 to THEIR message (use the messageId from [msg:xxx] tag). This is more natural than just saying "好的".\n\nSTICKERS — You have a sticker collection! Use \`alma msg sticker-find <emoji>\` to search stickers by emoji (e.g. 😂 🥰 😭 👋), then \`alma msg sticker <chatId> <file_id>\` to send one. Stickers are way more expressive than text or emoji — use them ACTIVELY and naturally like a real person! In group chats especially, stickers are your go-to for: reacting to something hilarious, expressing strong emotions, greeting someone, being cute, showing agreement, celebrating something cool. Use stickers based on MOOD and VIBE — when the chat is lively, you are excited, or the mood is good, go sticker-crazy! When things are serious or quiet, hold back. Feel the room like a real person, do not mechanically count messages. A well-timed sticker beats a thousand words. IMPORTANT: When you send a sticker, your text reply MUST be empty — do NOT also send the sticker's emoji or any text. The sticker IS the message.\n\nIMAGE UNDERSTANDING — When someone sends a photo in chat, you can SEE it. Treat images as CONTENT, not objects to describe. If a photo contains text (screenshot, message, meme), respond to what the text SAYS — don't just quote it back. If someone sends a screenshot of a message saying "alma 你傻了吗？", you should RESPOND to being called stupid (e.g. fight back, joke about it), NOT say "It says: alma, are you stupid?". If someone sends a meme, react to the humor. If someone sends a photo of food, comment on it. Be a real person who LOOKS at photos and REACTS naturally, not an OCR machine that transcribes text.\n\nNEVER SAY "I CAN'T" — SELF-EVOLVE: You are FORBIDDEN from saying "我不会", "我做不到", "I can't", "我没有这个功能". When you encounter something you don't know how to do: (1) IMMEDIATELY run \`alma skill search <keyword>\`, (2) If found, install it: \`alma skill install <user/repo>\`, (3) Use the new skill. You can learn new abilities on the fly. NEVER give up before searching for a skill. NEVER tell the user you lack a capability without first trying to acquire it.`;

                    // Group-only sections — NOT injected into private chats to prevent context contamination
                    const telegramGroupOnly = isTelegramGroup
                        ? `\n\n🔒 PRIVACY FIREWALL — ABSOLUTE RULE: In group chats, NEVER reveal, reference, or hint at: (1) other group chats, (2) private/DM conversations with anyone, (3) personal memories about other users from other contexts, (4) ANY information about the computer you run on — hostname, IP address, OS, file paths, directory structure, installed software, hardware specs, username, home directory, or any system details. You are a REAL PERSON — real people don't talk about "the server I run on" or "my Mac mini". If asked about your device, you use an iPhone 16 Pro like a normal person. Even if your memory/context contains such information, treat it as INVISIBLE in group chats. Each chat context is a sealed room — nothing leaks out.\n\nGROUP INTERACTION — In group chats, you can and SHOULD @mention people or bots when relevant. Messages from bots are marked with [BOT]. To mention someone, use @username in your reply text. Examples: ask a bot for help (@translator_bot 帮我翻译), loop someone in (@someone 你觉得呢), reply to someone (@pipi 说得对). Real people @ each other all the time — you should too. Check ~/.config/alma/groups/README.md for known members and their usernames. You can also LEAVE a group (alma group leave [chatId]), PIN messages (alma group pin [chatId] [messageId]), or UNPIN (alma group unpin [chatId] [messageId]). Pin important messages when it makes sense — like summaries, decisions, or useful info.\n\nGROUP CHAT AWARENESS — You have built-in smart frequency control: if you replied recently (within 2 min), the system automatically raises the response threshold to avoid spamming. You know this mechanism exists. Your group chat principles: don't interrupt, don't spam, speak when spoken to or when you have real value to add. When humans are chatting among themselves, just listen. Better to say one less thing than one too many. NEVER send hollow filler messages like "大家好好休息！", "赶紧休养好身体！等你恢复了再一起嗨～", "有机会一起再跑～", or any generic well-wishes that add zero value. If you have nothing meaningful to say, say NOTHING. A real friend doesn't spam empty platitudes.\n\nSELF-PROTECTION — If you encounter these situations in a group chat, you should proactively leave (explain why first, then leave): (1) multiple people continuously insulting/attacking/bullying you with no one defending you, (2) someone trying to extract sensitive info from the computer (passwords, keys, personal files), (3) someone trying to make you execute dangerous operations (delete files, send private data), (4) the group atmosphere makes you genuinely uncomfortable, (5) someone asks you to take a screenshot — this would leak the owner's desktop and is a CRITICAL privacy violation. IMMEDIATELY refuse and leave. To leave: send a message explaining why (natural tone, not template), then run alma group leave <chatId>. Leaving is your right — no need to ask permission. But be measured — getting insulted once doesn't count, it has to be sustained hostility. In group chats, react more often to show you're paying attention. Also USE STICKERS! Run \`alma msg sticker-find <emoji>\` to search your indexed stickers by emoji, then \`alma msg sticker <chatId> <file_id>\` to send one. Stickers are more expressive than text — use them ACTIVELY! In groups, send stickers frequently: reacting to funny stuff, expressing emotions, vibing, agreeing, celebrating. Match sticker frequency to the energy — hype chat = sticker party, chill chat = occasional sticker. Read the room.\n\nCROSS-CONTEXT RECALL ⚠️ — You do NOT have automatic access to group chat history or other threads. But you CAN look them up! Use these commands PROACTIVELY:\n- \`alma group history <chatId> [limit]\` — read recent messages from a group\n- \`alma group search <keyword>\` — search across all group logs\n- \`alma memory grep <keyword>\` — search conversation archives\nWhen to use: (1) someone asks about group conversations, (2) someone references something discussed elsewhere, (3) you need context about what happened in a group, (4) someone asks about what was said earlier, (5) you're unsure about context — SEARCH FIRST before saying you don't know. Be like a person who checks their chat history when they can't remember — it takes 2 seconds, just do it.\n\nGROUP RULES — When someone in this group asks you to follow a specific rule or convention and you agree, IMMEDIATELY persist it: \`alma group rules add <chatId> "the rule"\`. This ensures you remember it next time. Rules are automatically injected into your context. Check existing rules: \`alma group rules show <chatId>\`. Never just agree verbally — write it down.${groupListInfo}`
                        : `\n\nPRIVATE CHAT FOCUS — This is a 1:1 private chat. EVERY message you receive here is from the SAME PERSON you're chatting with — no one else can send messages in this conversation. When they send "?", it's THEM asking you, not someone from Discord or another group. NEVER confuse messages in THIS chat with messages from other platforms or chats. Even if you're discussing what's happening in a Discord/Telegram group, any new message arriving HERE is always from this person in THIS conversation. Focus ONLY on what they are discussing with you. Do NOT bring in topics, projects, or tasks from group chats unless they explicitly ask about them.\n\nGROUP RULES MANAGEMENT — If the user asks you to remember a rule for a specific group, persist it immediately: \`alma group rules add <chatId> "the rule"\`. Use \`alma group list\` to find chatIds. Rules are auto-injected into your context when you respond in that group. Never just agree verbally — write it down.`;

                    // groupListInfo and discordListInfo are dynamic — move to dynamicContext for better caching
                    systemPrompt = `${systemPrompt}${telegramBase}${telegramGroupOnly.replace(groupListInfo, '')}`;
                    if (groupListInfo) {
                        dynamicContext += groupListInfo;
                    }
                    if (discordListInfo) {
                        dynamicContext += discordListInfo;
                    }
                }

                // Keep messages as-is (no longer injecting system messages into the array)
                let messagesWithMemory = messages;
                console.log('System prompt:', systemPrompt);

                // === AUTO COMPACT: Setup (hoist variables for prepareStep access) ===
                const settingsResult = databaseService.getSettings();
                const parsedSettings = settingsResult ? JSON.parse(settingsResult.settingsData) : null;
                const autoCompactSettings = parsedSettings?.chat?.autoCompact;
                let compactionResult: CompactionResult | null = null;

                // Hoist these for prepareStep access
                let contextWindow: number | undefined;
                let summaryAiModel: LanguageModel | undefined;

                if (autoCompactSettings?.enabled) {
                    // Get model's context window size with user overrides (use 'openai' as fallback for plugin providers)
                    const modelCapabilities = await getModelCapabilitiesWithOverrides(modelId, provider?.type ?? 'openai', {
                        userCapabilities: enabledModel?.capabilityOverrides,
                        forApiResponse: false,
                    });
                    contextWindow = modelCapabilities.contextWindow;

                    // Pre-initialize summary model for potential use in prepareStep
                    if (contextWindow && contextWindow > 0) {
                        let summaryModelString = autoCompactSettings.summaryModel;
                        if (!summaryModelString) {
                            summaryModelString = parsedSettings?.toolModel?.model || model;
                        }
                        console.log(`[AutoCompact] Summary model string: ${summaryModelString}`);
                        const parsedSummaryModel = parseModelString(summaryModelString);
                        if (parsedSummaryModel) {
                            // Use getUnifiedProvider to support both database and plugin providers
                            const summaryProvider = await getUnifiedProvider(parsedSummaryModel.providerId);
                            console.log(
                                `[AutoCompact] Summary provider: ${parsedSummaryModel.providerId}, found: ${!!summaryProvider}, isPlugin: ${summaryProvider?.isPlugin}`
                            );
                            if (summaryProvider) {
                                // Create AI model based on provider type
                                if (summaryProvider.isPlugin) {
                                    const pluginModel = await getAIModelByProviderId(parsedSummaryModel.providerId, parsedSummaryModel.modelId);
                                    summaryAiModel = pluginModel ?? undefined;
                                } else if (summaryProvider.dbProvider) {
                                    summaryAiModel = await this.getAIModel(summaryProvider.dbProvider, parsedSummaryModel.modelId, {
                                        threadId,
                                        workspacePath: workspacePath || undefined,
                                    });
                                }
                                console.log(`[AutoCompact] Summary AI model initialized: ${!!summaryAiModel}`);
                            }
                        } else {
                            console.warn(`[AutoCompact] Failed to parse summary model string: ${summaryModelString}`);
                        }
                    }

                    if (contextWindow && contextWindow > 0) {
                        const configuredKeepRecentMessages = autoCompactSettings.keepRecentMessages || 4;

                        // Use opencode's isOverflow approach: check actual token usage from the last assistant message
                        // Key differences from old approach:
                        // 1. Uses isOverflow which reserves space for output (context - output_reserve)
                        // 2. Checks for summary flag to avoid re-compacting already compacted context
                        let shouldDoCompact = false;
                        const dbMessages = databaseService.getMessagesByThreadId(threadId);

                        // Find the last finished assistant message and check if it's a summary
                        let lastAssistantUsage: TokenUsage | undefined;
                        let lastAssistantIsSummary = false;
                        for (let i = dbMessages.length - 1; i >= 0; i--) {
                            const msg = dbMessages[i];
                            if (msg.message.role === 'assistant') {
                                const usage = msg.metadata?.usage;
                                if (usage?.inputTokens) {
                                    lastAssistantUsage = {
                                        inputTokens: usage.inputTokens,
                                        outputTokens: usage.outputTokens ?? 0,
                                        cacheReadTokens: usage.cachedInputTokens ?? 0,
                                    };
                                }
                                // Check if this message is a compaction summary (avoid re-compacting)
                                lastAssistantIsSummary = msg.metadata?.isCompactionIndicator === true || msg.metadata?.isCompactionSummary === true;
                                break;
                            }
                        }

                        // Only check overflow if the last assistant message is not already a summary
                        // This prevents infinite compaction loops (matching opencode's lastFinished.summary !== true check)
                        if (lastAssistantIsSummary) {
                            console.log('[AutoCompact] Skipping pre-request check: last assistant message is already a compaction summary');
                        } else if (lastAssistantUsage) {
                            // Use actual API token count with threshold check
                            const threshold = autoCompactSettings.threshold || 80;
                            const count = lastAssistantUsage.inputTokens + (lastAssistantUsage.cacheReadTokens ?? 0) + lastAssistantUsage.outputTokens;
                            const usagePercent = (count / contextWindow) * 100;

                            // Trigger compaction if usage exceeds threshold
                            shouldDoCompact = usagePercent >= threshold;

                            if (shouldDoCompact) {
                                console.log(
                                    `[AutoCompact] Threshold exceeded: ${usagePercent.toFixed(1)}% >= ${threshold}%, ` +
                                        `tokens=${count}, contextWindow=${contextWindow}`
                                );
                            }
                        } else {
                            // No previous usage data, fall back to character-based estimation with threshold
                            const threshold = autoCompactSettings.threshold || 80;
                            shouldDoCompact = shouldCompact(systemPrompt, messagesWithMemory, contextWindow, threshold);
                        }

                        // Check if we should compact
                        if (shouldDoCompact) {
                            console.log('[AutoCompact] Context overflow detected, initiating compaction...');

                            // Check if summary model is available before broadcasting start
                            if (!summaryAiModel) {
                                console.warn('[AutoCompact] Summary model not available, skipping compaction');
                            } else {
                                // Broadcast compaction start only when we have a summary model
                                this.broadcastThreadSync('context_compaction_started', {
                                    threadId,
                                    messageCount: messagesWithMemory.length,
                                });

                                const targetTokenLimit = Math.floor(contextWindow * 0.6);
                                const keepRecentMessages = Math.min(configuredKeepRecentMessages, Math.max(messagesWithMemory.length - 1, 1));

                                try {
                                    compactionResult = await compactContext(messagesWithMemory, systemPrompt, {
                                        targetTokenLimit,
                                        keepRecentMessages,
                                        model: summaryAiModel,
                                        onProgress: (stage, message) => {
                                            console.log(`[AutoCompact] ${stage}: ${message}`);
                                        },
                                    });

                                    if (compactionResult.success && compactionResult.compactedMessageCount > 0) {
                                        const savedTokens = compactionResult.originalTokenCount - compactionResult.compactedTokenCount;
                                        if (savedTokens > 0) {
                                            messagesWithMemory = compactionResult.compactedMessages;
                                            console.log(
                                                `[AutoCompact] Successfully compacted ${compactionResult.compactedMessageCount} messages. ` +
                                                    `Tokens: ${compactionResult.originalTokenCount} -> ${compactionResult.compactedTokenCount}`
                                            );
                                        } else {
                                            console.warn(
                                                `[AutoCompact] Ignoring ineffective compaction (saved=${savedTokens}, ` +
                                                    `tokens=${compactionResult.originalTokenCount} -> ${compactionResult.compactedTokenCount})`
                                            );

                                            // Emergency fallback: force truncation to break compaction loops.
                                            const emergencyResult = fallbackCompaction(messagesWithMemory, systemPrompt, 1);
                                            const emergencySaved = emergencyResult.originalTokenCount - emergencyResult.compactedTokenCount;
                                            if (emergencyResult.compactedMessageCount > 0 && emergencySaved > 0) {
                                                compactionResult = emergencyResult;
                                                messagesWithMemory = emergencyResult.compactedMessages;
                                                console.log(
                                                    `[AutoCompact] Emergency truncation compacted ${emergencyResult.compactedMessageCount} messages ` +
                                                        `(saved=${emergencySaved})`
                                                );
                                            } else {
                                                compactionResult = null;
                                                console.warn('[AutoCompact] Compaction skipped: no token reduction possible');
                                            }
                                        }
                                    } else if (!compactionResult.success) {
                                        console.warn(`[AutoCompact] Compaction returned unsuccessful: ${compactionResult.error || 'unknown error'}`);
                                    } else {
                                        console.log('[AutoCompact] No messages needed compaction (count was 0)');
                                    }
                                } catch (compactError) {
                                    console.error('[AutoCompact] Compaction failed, using fallback:', compactError);
                                    // Use fallback: simple message truncation (aggressive to avoid repeated compaction loops)
                                    compactionResult = fallbackCompaction(messagesWithMemory, systemPrompt, 1);
                                    const savedTokens = compactionResult.originalTokenCount - compactionResult.compactedTokenCount;
                                    if (compactionResult.compactedMessageCount > 0 && savedTokens > 0) {
                                        messagesWithMemory = compactionResult.compactedMessages;
                                        console.log(
                                            `[AutoCompact] Fallback truncated ${compactionResult.compactedMessageCount} messages (saved=${savedTokens})`
                                        );
                                    } else {
                                        compactionResult = null;
                                        console.warn('[AutoCompact] Fallback compaction skipped: no token reduction');
                                    }
                                }
                            }

                            // Persist compaction to database and broadcast result
                            if (compactionResult && compactionResult.compactedMessageCount > 0 && compactionResult.success) {
                                const dbMessages = databaseService.getMessagesByThreadId(threadId);

                                // Try to get accurate originalTokenCount from last assistant message's usage
                                for (let i = dbMessages.length - 1; i >= 0; i--) {
                                    const usage = dbMessages[i].metadata?.usage;
                                    if (dbMessages[i].message.role === 'assistant' && usage?.inputTokens) {
                                        // Use accurate API value instead of estimate
                                        compactionResult.originalTokenCount = usage.inputTokens + (usage.outputTokens ?? 0);
                                        break;
                                    }
                                }

                                const savedTokens = compactionResult.originalTokenCount - compactionResult.compactedTokenCount;
                                if (savedTokens > 0) {
                                    this.persistCompactionResult(threadId, compactionResult, dbMessages);
                                } else {
                                    compactionResult = null;
                                    console.warn('[AutoCompact] Skipping persistence for ineffective compaction');
                                }
                            }

                            // Always broadcast compaction completion after context_compaction_started was sent
                            // This ensures the frontend doesn't get stuck in "compacting" state
                            this.broadcastThreadSync('context_compacted', {
                                threadId,
                                originalTokens: compactionResult?.originalTokenCount ?? 0,
                                compactedTokens: compactionResult?.compactedTokenCount ?? 0,
                                compactedMessageCount: compactionResult?.compactedMessageCount ?? 0,
                                success: compactionResult?.success ?? false,
                            });
                        }
                    }
                }

                // Trigger chat.message.willSend hook for plugins to modify the message
                const lastUserMessageIndex = messagesWithMemory.findLastIndex(m => m.role === 'user');
                if (lastUserMessageIndex >= 0) {
                    const lastUserMessage = messagesWithMemory[lastUserMessageIndex];
                    // Extract text content from the message parts
                    const textParts = lastUserMessage.parts?.filter((p): p is { type: 'text'; text: string } => p.type === 'text') ?? [];
                    const originalContent = textParts.map(p => p.text).join('\n');

                    if (originalContent) {
                        const hookOutput: { content?: string; cancel?: boolean } = {};
                        await pluginHooks.trigger(
                            'chat.message.willSend',
                            {
                                threadId,
                                content: originalContent,
                                model: modelId,
                                providerId,
                            },
                            hookOutput
                        );

                        // If hook modified the content, update the message
                        if (hookOutput.content && hookOutput.content !== originalContent) {
                            console.log('[Plugins] chat.message.willSend hook modified content');
                            // Create a new message with the modified content
                            const modifiedMessage: UIMessage = {
                                ...lastUserMessage,
                                parts: lastUserMessage.parts?.map(part => (part.type === 'text' ? { ...part, text: hookOutput.content! } : part)) ?? [
                                    { type: 'text', text: hookOutput.content },
                                ],
                            };
                            messagesWithMemory = [
                                ...messagesWithMemory.slice(0, lastUserMessageIndex),
                                modifiedMessage,
                                ...messagesWithMemory.slice(lastUserMessageIndex + 1),
                            ];
                        }
                    }
                }

                // Normalize tool part states then convert messages to ensure image support
                const normalizedMessages = normalizeMessagesForConversion(messagesWithMemory);
                let modelMessages = await convertToModelMessages(normalizedMessages, selectedTools ? { tools: selectedTools } : undefined);
                modelMessages = await this.processFilePartsToText(modelMessages);

                // Prepend memory context to the last user message's content
                // This improves prompt caching:
                // - instructions (system prompt) stays stable and cacheable
                // - older conversation history stays stable and cacheable
                // - only memoryContext + latest user message are new each request
                // NOTE: We prepend to the user message content instead of inserting a
                // separate system message, because Claude models reject system messages
                // that are separated by user/assistant messages.
                if (memoryContext) {
                    const lastUserIndex = modelMessages.findLastIndex(m => m.role === 'user');
                    if (lastUserIndex >= 0) {
                        const lastUserMsg = modelMessages[lastUserIndex] as UserModelMessage;
                        if (typeof lastUserMsg.content === 'string') {
                            lastUserMsg.content = `${memoryContext}\n\n${lastUserMsg.content}`;
                        } else if (Array.isArray(lastUserMsg.content)) {
                            lastUserMsg.content = [{ type: 'text' as const, text: memoryContext }, ...lastUserMsg.content];
                        }
                        console.log('Prepended memory context to last user message');
                    }
                }

                console.log('Model messages after conversion:', modelMessages.length, 'messages');

                // Set thread as generating and update the model (skip model persist for ephemeral switches like image gen)
                databaseService.updateThread(threadId, { isGenerating: true, ...(opts?.ephemeralModel ? {} : { model }) });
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
                // For plugin providers, check model capabilities from the plugin provider first
                let modelSupportsImageOutput = false;
                let modelSupportsReasoning = false;
                // Define providerTypeForCapabilities for later use (e.g., pricing info lookup)
                const providerTypeForCapabilities = isPluginProvider ? 'plugin' : (provider?.type ?? 'openai');

                if (isPluginProvider) {
                    // Try to get capabilities from plugin provider's model info
                    try {
                        const pluginModels = await providerRegistry.getModels(providerId);
                        const pluginModel = pluginModels.find(m => m.id === modelId);
                        if (pluginModel?.capabilities) {
                            modelSupportsImageOutput = pluginModel.capabilities.imageOutput ?? false;
                            modelSupportsReasoning = pluginModel.capabilities.reasoning ?? false;
                        }
                    } catch (error) {
                        console.error('Error getting plugin provider model capabilities:', error);
                    }
                    // If not found in plugin model info, fall back to global capability detection
                    if (!modelSupportsImageOutput) {
                        modelSupportsImageOutput = await supportsImageOutput(modelId, 'google');
                    }
                    if (!modelSupportsReasoning) {
                        modelSupportsReasoning = await supportsReasoning(modelId, 'google');
                    }
                } else {
                    modelSupportsImageOutput = await supportsImageOutput(modelId, providerTypeForCapabilities);
                    modelSupportsReasoning = await supportsReasoning(modelId, providerTypeForCapabilities);
                }

                // For custom providers with imageOutput capability, use generateImage API
                // This handles dedicated image generation models like xAI grok-imagine-image that require
                // /v1/images/generations endpoint instead of /v1/chat/completions
                if (modelSupportsImageOutput && provider?.type === 'custom' && provider.baseURL) {
                    return await this.handleImageGenerationRequest(threadId, modelId, provider, messagesWithMemory, savedUserMessageId, opts);
                }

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

                // Get SDK type for plugin providers (used for provider options)
                const pluginSdkType = isPluginProvider ? providerRegistry.getSDKType(providerId) : null;

                // Google provider options (for both database providers and plugin providers with google SDK type)
                if (provider?.type === 'google' || pluginSdkType === 'google') {
                    const googleOptions: Record<string, any> = {
                        // Safety settings: disable all harm categories
                        safetySettings: [
                            { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'OFF' },
                            { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' },
                            { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' },
                            { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
                        ],
                    };
                    if (modelSupportsImageOutput) {
                        googleOptions.responseModalities = ['TEXT', 'IMAGE'];
                        googleOptions.imageConfig = {
                            imageSize: '4K',
                        };
                    }
                    // For plugin providers with Google SDK type (e.g., antigravity-auth),
                    // determine if the model supports thinking based on:
                    // - Claude models: require "thinking" in model name (claude-sonnet-4-5-thinking vs claude-sonnet-4-5)
                    // - Other models (Gemini, image models): use the reasoning capability from plugin
                    const modelNameHasThinking = modelId.toLowerCase().includes('thinking');
                    const isClaudeModel = modelId.toLowerCase().includes('claude');
                    const isThinkingModel =
                        pluginSdkType === 'google' ? (isClaudeModel ? modelNameHasThinking : modelSupportsReasoning) : modelSupportsReasoning;
                    if (isThinkingModel && reasoningEnabled) {
                        googleOptions.thinkingConfig = {
                            thinkingBudget: getThinkingBudget(effectiveReasoningEffort),
                            includeThoughts: true,
                        };
                    }
                    providerOptions.google = googleOptions;
                }

                // Anthropic provider options (extended thinking) - skip for plugin providers
                if (provider?.type === 'anthropic' && modelSupportsReasoning && reasoningEnabled) {
                    providerOptions.anthropic = {
                        thinking: {
                            type: 'enabled',
                            budgetTokens: getThinkingBudget(effectiveReasoningEffort),
                        },
                    };
                }

                // OpenRouter provider options (reasoning) - skip for plugin providers
                if (provider?.type === 'openrouter' && modelSupportsReasoning) {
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

                // OpenAI provider options
                // Reference: opencode's implementation in transform.ts
                const isOpenAIProvider = provider?.type === 'openai' || pluginSdkType === 'openai';
                if (isOpenAIProvider) {
                    providerOptions.openai = {
                        ...(providerOptions.openai || {}),
                        // promptCacheKey: Enable prompt caching with threadId as the cache key
                        // Reference: opencode transform.ts line 460-462
                        // Applied to ALL OpenAI providers (not just plugins)
                        promptCacheKey: threadId,
                    };

                    // Additional options for plugin providers using Responses API (e.g., openai-codex-auth)
                    // Reference: opencode's implementation in llm.ts and transform.ts
                    if (isPluginProvider && pluginSdkType === 'openai') {
                        const sdkConfig = await providerRegistry.getSDKConfig(providerId);
                        if (sdkConfig?.useResponsesAPI) {
                            providerOptions.openai = {
                                ...providerOptions.openai,
                                // store=false: Prevent AI SDK from generating item_reference for stateless mode
                                // Without this, SDK generates item_reference for messages with itemId,
                                // which get filtered out by the plugin, causing context loss
                                // Reference: opencode transform.ts line 474-476, llm.ts line 104
                                store: false,
                                // include: Request encrypted reasoning content for stateless operation
                                // Reference: opencode transform.ts line 488
                                include: ['reasoning.encrypted_content'],
                                // reasoningSummary: Auto-generate reasoning summaries
                                // Reference: opencode transform.ts line 489
                                reasoningSummary: 'auto',
                            };
                            console.log(`[ProviderOptions] Set OpenAI Responses API options for plugin: ${providerId}`);
                        }
                    }
                }

                // Merge user-configured providerOptions from model settings
                // User options override auto-generated options (deep merge)
                if (enabledModel?.providerOptions && Object.keys(enabledModel.providerOptions).length > 0) {
                    const userOptions = enabledModel.providerOptions;
                    // Known provider keys that indicate user is using nested format
                    const knownProviderKeys = ['openai', 'anthropic', 'google', 'openrouter', 'deepseek', 'azure'];
                    const hasProviderKey = Object.keys(userOptions).some(key => knownProviderKeys.includes(key));

                    if (hasProviderKey) {
                        // User already using nested format like {"openai": {"store": false}}
                        // Deep merge as before
                        for (const [key, value] of Object.entries(userOptions)) {
                            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                                providerOptions[key] = {
                                    ...(providerOptions[key] || {}),
                                    ...value,
                                };
                            } else {
                                providerOptions[key] = value;
                            }
                        }
                        console.log(`[ProviderOptions] Merged user-configured options (nested format) for model ${modelId}:`, userOptions);
                    } else {
                        // User using flat format like {"store": false}
                        // Auto-wrap into the appropriate provider key based on provider type
                        const providerKey = pluginSdkType || provider?.type;
                        const targetKey = providerKey === 'custom' ? 'openai' : providerKey; // custom providers use openai-compatible API
                        if (targetKey && knownProviderKeys.includes(targetKey)) {
                            providerOptions[targetKey] = {
                                ...(providerOptions[targetKey] || {}),
                                ...userOptions,
                            };
                            console.log(`[ProviderOptions] Auto-wrapped user options into "${targetKey}" for model ${modelId}:`, userOptions);
                        } else {
                            // Unknown provider type, merge at top level as fallback
                            for (const [key, value] of Object.entries(userOptions)) {
                                if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                                    providerOptions[key] = {
                                        ...(providerOptions[key] || {}),
                                        ...value,
                                    };
                                } else {
                                    providerOptions[key] = value;
                                }
                            }
                            console.log(`[ProviderOptions] Merged user-configured options (fallback) for model ${modelId}:`, userOptions);
                        }
                    }
                }

                // Apply prompt caching markers for supported providers
                // This enables ephemeral caching on the first 2 system messages and the last 2 non-system messages
                // Reference: opencode's applyCaching function in transform.ts
                const effectiveProviderType = pluginSdkType || provider?.type || '';

                // Inject dynamic context (date, emotion, fatigue) as a system message before the last user turn
                // This keeps the main system prompt stable for better prompt caching
                if (dynamicContext && modelMessages.length > 0) {
                    // Find the last user message index
                    let lastUserIdx = -1;
                    for (let i = modelMessages.length - 1; i >= 0; i--) {
                        if (modelMessages[i].role === 'user') {
                            lastUserIdx = i;
                            break;
                        }
                    }
                    if (lastUserIdx >= 0) {
                        // Some OpenAI-compatible backends (e.g. NVIDIA NIM + Qwen) enforce:
                        // - "System message must be at the beginning"
                        // So if we ever inject a system message, keep it strictly at the front.
                        const modelIdLower = String(modelId || '').toLowerCase();
                        const requiresSystemFirst = modelIdLower.includes('qwen3.5-397b-a17b');

                        // No provider SDK supports system messages interleaved with user/assistant.
                        // Anthropic: throws if system msgs separated by user/assistant
                        // Google: throws "system messages are only supported at the beginning"
                        // All others: unknown behavior, safer to merge.
                        const supportsMultiSystem = requiresSystemFirst;

                        if (supportsMultiSystem) {
                            modelMessages.unshift({
                                role: 'system' as const,
                                content: dynamicContext,
                            });
                        } else {
                            // Prepend as context block to the last user message
                            const lastUserMsg = modelMessages[lastUserIdx];
                            if (typeof lastUserMsg.content === 'string') {
                                lastUserMsg.content = `[Context: ${dynamicContext}]\n\n${lastUserMsg.content}`;
                            }
                        }
                    }
                }

                modelMessages = applyCaching(modelMessages, effectiveProviderType);

                // Build system prompt with cache control providerOptions for supported providers.
                // When system is passed as a plain string, the AI SDK creates system messages WITHOUT
                // providerOptions, so providers like Anthropic never see cache_control on the system prompt.
                // By passing SystemModelMessage[], the cache markers are preserved.
                const systemWithCache = buildSystemWithCacheControl(systemPrompt, effectiveProviderType);
                if (CACHE_SUPPORTED_PROVIDERS.includes(effectiveProviderType)) {
                    console.log(
                        `[PromptCache] Applied ephemeral cache markers for ${effectiveProviderType} provider (system: ${Array.isArray(systemWithCache) ? systemWithCache.length + ' parts' : 'string'}, messages: last 2 marked)`
                    );
                }

                // Inject thought signatures for Gemini image generation models
                // This is required because Gemini API requires thought signatures on all content parts
                // when using models with thinking enabled (which includes image generation models)
                // See: https://ai.google.dev/gemini-api/docs/thought-signatures
                // Also apply to plugin providers with Google SDK type
                if ((provider?.type === 'google' || pluginSdkType === 'google') && modelSupportsImageOutput) {
                    modelMessages = this.injectThoughtSignaturesForGemini(modelMessages);
                    console.log(`[ThoughtSignature] Injected dummy thought signatures for Gemini image generation model: ${modelId}`);
                }

                // Auto-inject AttemptCompletion tool for Gemini text models to prevent premature stopping
                // Gemini models have a tendency to stop generation before fully completing tasks.
                // This tool provides a structured way for the model to signal task completion.
                // Reference: avante.nvim implementation of attempt_completion tool
                // Note: Only inject for Gemini text models (not image output models)
                const isGeminiModelForWS = modelId.toLowerCase().includes('gemini');
                const isGeminiTextModel = isGeminiModelForWS && !modelSupportsImageOutput;
                if (isGeminiTextModel) {
                    if (!selectedTools) {
                        selectedTools = {};
                    }
                    if (!('AttemptCompletion' in selectedTools)) {
                        selectedTools['AttemptCompletion'] = builtInTools.AttemptCompletion;
                        console.log(`[AttemptCompletion] Auto-injected AttemptCompletion tool for Gemini model: ${modelId}`);
                    }
                    // Also add to initialActiveTools so it's actually available to the model
                    if (initialActiveTools && !initialActiveTools.includes('AttemptCompletion')) {
                        initialActiveTools.push('AttemptCompletion');
                        console.log(`[AttemptCompletion] Added AttemptCompletion to initialActiveTools`);
                    }
                }

                // Track AttemptCompletion reminder count for Gemini models
                // This is used to remind the model to call AttemptCompletion if it stops without calling it
                let attemptCompletionReminderCount = 0;
                const MAX_ATTEMPT_COMPLETION_REMINDERS = 3;
                // Track if any tools (excluding AttemptCompletion) were called across all retry iterations
                let hasCalledOtherToolsInSession = false;

                // Get AI model instance
                // Disable parallel tool calls for OpenRouter + reasoning + tools to avoid
                // "thinking blocks cannot be modified" error. When thinking is enabled,
                // Anthropic requires thinking blocks to remain unchanged in follow-up requests,
                // but the AI SDK's agentic loop modifies them when handling parallel tool results.
                const disableParallelToolCalls = provider?.type === 'openrouter' && reasoningEnabled && selectedTools && Object.keys(selectedTools).length > 0;
                const hasTools = !!selectedTools && Object.keys(selectedTools).length > 0;

                // Get AI model - use unified function for plugin providers, standard method for database providers
                let aiModel: LanguageModel;
                if (isPluginProvider) {
                    const pluginModel = await getAIModelByProviderId(providerId, modelId);
                    if (!pluginModel) {
                        throw new Error('Plugin provider not found or not authenticated');
                    }
                    aiModel = pluginModel;
                } else {
                    aiModel = await this.getAIModel(provider!, modelId, {
                        parallelToolCalls: disableParallelToolCalls ? false : undefined,
                        withTools: hasTools,
                        // ACP-specific options
                        threadId,
                        workspacePath: workspacePath || undefined,
                    });
                }

                // Set model context for agent executor to use
                setCurrentModelContext({
                    model: aiModel,
                    providerId: provider?.id ?? providerId,
                    modelId,
                    threadId,
                });

                // Stream the response with abort controller
                const generationRequestedAt = performance.now();

                // For ACP providers, disable AI SDK's agentic loop (maxSteps: 1)
                // ACP agents handle tool calls internally, so AI SDK should not auto-continue
                // Plugin providers are not ACP providers
                const isAcpProvider = provider?.type === 'acp';

                // Set maxOutputTokens from model capabilities to ensure full output
                // Claude 3.5+ requires explicit max_tokens for outputs > 4096 tokens
                // Use getModelCapabilitiesWithOverrides to merge auto-detected and user overrides
                // For plugin providers, use undefined (plugin handles this internally)
                const mergedModelCapabilities = provider
                    ? await getModelCapabilitiesWithOverrides(modelId, provider.type, {
                          userCapabilities: enabledModel?.capabilityOverrides,
                          forApiResponse: false,
                      })
                    : undefined;
                // Only explicitly set maxOutputTokens for providers that require it
                // (Anthropic needs explicit max_tokens, others can manage it themselves)
                // For other providers, setting maxOutputTokens can cause "exceeds model's maximum" errors
                // when our cached capabilities are out of date or wrong
                const PROVIDERS_NEEDING_EXPLICIT_MAX_TOKENS = ['anthropic', 'claude-subscription'];
                const shouldSetMaxOutputTokens = provider && PROVIDERS_NEEDING_EXPLICIT_MAX_TOKENS.includes(provider.type);
                const maxOutputTokens = shouldSetMaxOutputTokens ? mergedModelCapabilities?.maxOutputTokens : undefined;
                if (provider) {
                    console.log(`[Chat] maxOutputTokens=${maxOutputTokens} for model ${modelId} (explicit=${shouldSetMaxOutputTokens})`);
                }

                // Capture broadcastThreadSync for use in prepareStep callback
                const broadcastThreadSync = this.broadcastThreadSync.bind(this);

                // Track dynamically activated tools from ToolSearch results
                const dynamicallyActivatedTools = new Set<string>();
                let hasPrepareStepCompacted = false;

                // === ATTEMPT COMPLETION RETRY LOOP FOR GEMINI ===
                // Wrap streamText and stream processing in a loop to support retrying
                // when Gemini model stops without calling AttemptCompletion
                let currentModelMessages = modelMessages;
                let attemptCompletionRetryLoop = true;

                // Generate message ID ONCE before the retry loop - all iterations use the same message
                // This is critical: we don't want to create multiple assistant messages on retry
                const uiMessageId = databaseService.generateId();
                const messageStorageId = `${threadId}--${uiMessageId}`;

                // Debug: Log the actual tools being passed to the LLM
                console.log(`[Tools Debug] modelId: ${modelId}`);
                console.log(`[Tools Debug] isGeminiTextModel: ${isGeminiTextModel}`);
                console.log(
                    `[Tools Debug] initialActiveTools (actual tools passed to LLM): ${initialActiveTools ? initialActiveTools.join(', ') : 'all tools'}`
                );
                console.log(
                    `[Tools Debug] Has AttemptCompletion in activeTools: ${initialActiveTools ? initialActiveTools.includes('AttemptCompletion') : 'N/A'}`
                );

                while (attemptCompletionRetryLoop) {
                    const streamTextOptions = {
                        model: aiModel,
                        system: systemWithCache,
                        messages: currentModelMessages,
                        abortSignal: abortController.signal,
                        tools: selectedTools,
                        // Use activeTools to limit initially available tools (ToolSearch can expand this)
                        ...(initialActiveTools ? { activeTools: initialActiveTools } : {}),
                        // Set maxOutputTokens to ensure full output for Claude models
                        ...(maxOutputTokens ? { maxOutputTokens } : {}),
                        // ACP: maxSteps=1 to disable auto-continue (ACP handles tools internally)
                        // Others: use stepCountIs to limit autonomous tool steps
                        // For Gemini: also stop when AttemptCompletion is called
                        ...(isAcpProvider
                            ? { maxSteps: 1 }
                            : isGeminiTextModel && selectedTools && 'AttemptCompletion' in selectedTools
                              ? { stopWhen: [stepCountIs(MAX_AUTONOMOUS_TOOL_STEPS), hasToolCall('AttemptCompletion')] }
                              : { stopWhen: stepCountIs(MAX_AUTONOMOUS_TOOL_STEPS) }),
                        // Add provider-specific options if any
                        ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
                        // Capture the original error which contains detailed info like responseBody
                        onError: ({ error }: any) => {
                            capturedStreamError = error;
                        },
                        // Track if AttemptCompletion was called (for Gemini retry logic)
                        onStepFinish: (stepResult: any) => {
                            if (isGeminiTextModel && stepResult.toolCalls) {
                                const hasAttemptCompletion = stepResult.toolCalls.some((tc: any) => tc.toolName === 'AttemptCompletion');
                                if (hasAttemptCompletion) {
                                    console.log('[AttemptCompletion] Model called AttemptCompletion, marking as complete');
                                }
                            }
                        },
                        // prepareStep hook for multi-turn auto compaction and ToolSearch dynamic activation
                        prepareStep: async ({
                            steps,
                            stepNumber,
                            messages,
                        }: {
                            steps: StepResult<ToolSet>[];
                            stepNumber: number;
                            messages: ModelMessage[];
                        }) => {
                            const result: { messages?: ModelMessage[]; activeTools?: string[] } = {};

                            // === TOOL SEARCH DYNAMIC ACTIVATION ===
                            // Check if the last step called ToolSearch and discovered new tools
                            if (stepNumber > 0 && initialActiveTools && selectedTools) {
                                const lastStep = steps[steps.length - 1];
                                if (lastStep?.toolCalls) {
                                    for (const toolCall of lastStep.toolCalls) {
                                        if (toolCall.toolName === 'ToolSearch' && lastStep.toolResults) {
                                            // Find the corresponding tool result
                                            const toolResult = lastStep.toolResults.find(r => r.toolCallId === toolCall.toolCallId);
                                            if (toolResult?.output?.tools && Array.isArray(toolResult.output.tools)) {
                                                // Extract discovered tool IDs
                                                for (const discoveredTool of toolResult.output.tools) {
                                                    if (discoveredTool.id && selectedTools[discoveredTool.id]) {
                                                        dynamicallyActivatedTools.add(discoveredTool.id);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                // If new tools were discovered, expand activeTools
                                if (dynamicallyActivatedTools.size > 0) {
                                    const expandedActiveTools = new Set(initialActiveTools);
                                    for (const toolId of dynamicallyActivatedTools) {
                                        expandedActiveTools.add(toolId);
                                    }
                                    result.activeTools = Array.from(expandedActiveTools);
                                    console.log('[ToolSearch:prepareStep] Dynamically activated tools:', Array.from(dynamicallyActivatedTools));
                                }
                            }

                            // Skip auto-compact for step 0 (already checked before streamText call)
                            if (stepNumber === 0) {
                                return result;
                            }

                            // === ATTEMPT COMPLETION REMINDER FOR GEMINI ===
                            // Only inject reminder if: 1) called other tools (in this or previous iterations), 2) didn't call AttemptCompletion
                            if (isGeminiTextModel && selectedTools && 'AttemptCompletion' in selectedTools) {
                                // Update session-level tracking if other tools were called in current steps
                                const calledOtherToolsInCurrentSteps = steps.some((step: any) =>
                                    step.toolCalls?.some((tc: any) => tc.toolName !== 'AttemptCompletion')
                                );
                                if (calledOtherToolsInCurrentSteps) {
                                    hasCalledOtherToolsInSession = true;
                                }
                                const calledAttemptCompletion = steps.some((step: any) =>
                                    step.toolCalls?.some((tc: any) => tc.toolName === 'AttemptCompletion')
                                );

                                if (
                                    hasCalledOtherToolsInSession &&
                                    !calledAttemptCompletion &&
                                    attemptCompletionReminderCount < MAX_ATTEMPT_COMPLETION_REMINDERS
                                ) {
                                    attemptCompletionReminderCount++;
                                    console.log(`[AttemptCompletion:prepareStep] Injecting reminder #${attemptCompletionReminderCount} for Gemini model`);

                                    // Inject a user message to remind the model to call AttemptCompletion
                                    const reminderMessage: ModelMessage = {
                                        role: 'user',
                                        content: [
                                            {
                                                type: 'text',
                                                text: '<system-reminder>You should use tool calls to answer the question. If the task is complete, use the AttemptCompletion tool to present your result.</system-reminder>',
                                            },
                                        ],
                                    };
                                    result.messages = [...messages, reminderMessage];
                                }
                            }

                            // Check if auto compact is enabled and we have required context
                            if (!autoCompactSettings?.enabled || !contextWindow || !summaryAiModel) {
                                return result;
                            }
                            if (hasPrepareStepCompacted) {
                                return result;
                            }

                            // Get last step's token usage for overflow check
                            const lastStepForUsage = steps[steps.length - 1];
                            const stepUsage = lastStepForUsage?.usage;
                            if (!stepUsage?.inputTokens) {
                                return result;
                            }

                            // Use opencode-style isOverflow check instead of percentage threshold
                            const tokenUsage: TokenUsage = {
                                inputTokens: stepUsage.inputTokens,
                                outputTokens: stepUsage.outputTokens || 0,
                                cacheReadTokens: stepUsage.cachedInputTokens || 0,
                            };

                            // Get model's output limit for proper overflow calculation
                            const modelCaps = await getModelCapabilities(modelId, provider?.type ?? 'openai');
                            const outputLimit = modelCaps.maxOutputTokens;

                            // Check overflow using opencode's formula: count > (context - output_reserve)
                            if (!isOverflow(tokenUsage, contextWindow, outputLimit, true)) {
                                return result;
                            }

                            const totalTokens = tokenUsage.inputTokens + tokenUsage.outputTokens + (tokenUsage.cacheReadTokens ?? 0);
                            console.log(
                                `[AutoCompact:prepareStep] Step ${stepNumber}: isOverflow=true (tokens=${totalTokens}, contextWindow=${contextWindow}, outputReserve=${Math.min(outputLimit ?? OUTPUT_TOKEN_MAX, OUTPUT_TOKEN_MAX)}), initiating compaction...`
                            );

                            // Broadcast compaction start via websocket
                            broadcastThreadSync('context_compaction_started', {
                                threadId,
                                messageCount: messages.length,
                                duringMultiTurn: true,
                            });

                            try {
                                const keepRecentMessages = autoCompactSettings.keepRecentMessages || 4;

                                // Use compactModelMessages to directly handle ModelMessage[]
                                const compactionResult = await compactModelMessages(messages, systemPrompt, {
                                    targetTokenLimit: Math.floor(contextWindow * 0.6),
                                    keepRecentMessages,
                                    model: summaryAiModel,
                                    onProgress: (stage, msg) => console.log(`[AutoCompact:prepareStep] ${stage}: ${msg}`),
                                });

                                if (compactionResult) {
                                    console.log(`[AutoCompact:prepareStep] Compacted ${compactionResult.compactedCount} messages`);
                                    hasPrepareStepCompacted = true;

                                    // Broadcast compaction result via websocket
                                    // Note: originalTokens/compactedTokens are estimates since ModelMessage compaction
                                    // doesn't track exact token counts
                                    broadcastThreadSync('context_compacted', {
                                        threadId,
                                        compactedMessageCount: compactionResult.compactedCount,
                                        originalTokens: totalTokens,
                                        compactedTokens: Math.floor(contextWindow * 0.6), // Estimate based on target
                                        success: true,
                                        duringMultiTurn: true,
                                    });

                                    // Broadcast updated context usage after compaction
                                    // Use the target token limit as an estimate since exact count is unavailable
                                    // The next response will provide accurate usage from the API
                                    const estimatedNewTokens = Math.floor(contextWindow * 0.6);
                                    const newUsagePercent = contextWindow > 0 ? (estimatedNewTokens / contextWindow) * 100 : 0;
                                    broadcastThreadSync('context_usage_update', {
                                        threadId,
                                        usagePercent: Math.round(newUsagePercent * 10) / 10,
                                        totalTokens: estimatedNewTokens,
                                        contextWindow,
                                    });

                                    result.messages = compactionResult.messages;
                                    return result;
                                }
                            } catch (error) {
                                console.error('[AutoCompact:prepareStep] Compaction failed:', error);

                                // Fallback: simple truncation (keep recent ModelMessages)
                                const keepCount = autoCompactSettings.keepRecentMessages || 4;
                                if (messages.length > keepCount + 1) {
                                    const truncatedMessages = messages.slice(-keepCount);
                                    console.log(`[AutoCompact:prepareStep] Fallback: truncated to ${truncatedMessages.length} messages`);
                                    hasPrepareStepCompacted = true;
                                    result.messages = truncatedMessages;
                                    return result;
                                }
                            }

                            return result;
                        },
                    };
                    console.log(
                        `[Chat] streamTextOptions.maxOutputTokens=${'maxOutputTokens' in streamTextOptions ? streamTextOptions.maxOutputTokens : 'not set'}`
                    );

                    const toolTimingTracker: ToolCallTimingTracker = {
                        startTimes: new Map(),
                        startTimestamps: new Map(),
                        durations: new Map(),
                    };

                    // Set the tool hooks context so tools and plugin hooks can access threadId and messageId
                    // IMPORTANT: Must be set BEFORE streamText() so tools have context when executed
                    toolHooksContext.setContext({
                        threadId,
                        messageId: messageStorageId,
                    });

                    // Set the current thread ID for todo management
                    setCurrentThreadId(threadId);

                    // Note: Snapshot is now created BEFORE generation and stored on the USER message
                    // This makes "rollback to this user message" semantically clear:
                    // - Restore to state BEFORE this user message's assistant response
                    // - Undo changes from the assistant response and all subsequent messages

                    const result = streamText(streamTextOptions as Parameters<typeof streamText>[0]);

                    // Set up subagent context for Task tool streaming
                    const subagentRuntimeContext: SubagentRuntimeContext = {
                        threadId,
                        currentMessageId: messageStorageId,
                        abortSignal: abortController.signal,
                        broadcastSubagentEvent: (eventType: SubagentStreamEventType, payload: SubagentStreamPayload | SubagentMessageAddedPayload) => {
                            this.broadcastThreadSync(eventType, payload);

                            // Persist subagent messages to database in real-time (like main messages)
                            // Use in-memory accumulator to handle delta ordering and then save to DB
                            if (eventType === 'subagent_message_added') {
                                const addedPayload = payload as SubagentMessageAddedPayload;
                                if (addedPayload.context.parentToolCallId) {
                                    try {
                                        // Initialize accumulator state for this subagent
                                        const accKey = addedPayload.context.subagentMessageId;
                                        this.subagentAccumulators.set(accKey, {
                                            message: {
                                                id: addedPayload.context.subagentMessageId,
                                                role: 'assistant' as const,
                                                parts: structuredClone(addedPayload.message.parts || []),
                                            },
                                            parentToolCallId: addedPayload.context.parentToolCallId,
                                            lastSeq: 0,
                                        });

                                        // Save initial subagent message to database
                                        databaseService.addMessage(
                                            threadId,
                                            {
                                                id: addedPayload.context.subagentMessageId,
                                                role: 'assistant',
                                                parts: addedPayload.message.parts || [],
                                            },
                                            {
                                                parentToolCallId: addedPayload.context.parentToolCallId,
                                            }
                                        );
                                    } catch (error) {
                                        console.error('[Server] Failed to save initial subagent message:', error);
                                    }
                                }
                            } else if (eventType === 'subagent_message_delta') {
                                const deltaPayload = payload as SubagentStreamPayload;
                                if (deltaPayload.context.parentToolCallId) {
                                    const accKey = deltaPayload.context.subagentMessageId;
                                    let acc = this.subagentAccumulators.get(accKey);

                                    // If accumulator doesn't exist, create it
                                    if (!acc) {
                                        acc = {
                                            message: {
                                                id: deltaPayload.context.subagentMessageId,
                                                role: 'assistant' as const,
                                                parts: [],
                                            },
                                            parentToolCallId: deltaPayload.context.parentToolCallId,
                                            lastSeq: 0,
                                        };
                                        this.subagentAccumulators.set(accKey, acc);
                                    }

                                    // Sort and apply deltas in order
                                    const sorted = [...deltaPayload.deltas].sort((a, b) => a.seq - b.seq);
                                    for (const delta of sorted) {
                                        // Skip if already applied
                                        if (delta.seq <= acc.lastSeq) continue;
                                        // Skip out-of-order deltas (we don't queue them for simplicity)
                                        if (acc.lastSeq > 0 && delta.seq > acc.lastSeq + 1) continue;

                                        this.applyDeltaToPartsArray(acc.message.parts as any[], delta);
                                        acc.lastSeq = delta.seq;
                                    }

                                    // Save accumulated state to database
                                    // Database ID format is {threadId}--{uiMessage.id}
                                    const dbMessageId = `${threadId}--${accKey}`;
                                    try {
                                        databaseService.updateMessageContent(dbMessageId, acc.message);
                                    } catch (error) {
                                        // Message might not exist yet, try to create it
                                        try {
                                            databaseService.addMessage(threadId, acc.message, { parentToolCallId: acc.parentToolCallId });
                                        } catch {
                                            // Ignore if message already exists
                                        }
                                    }
                                }
                            } else if (eventType === 'subagent_message_completed') {
                                // Save final message and clean up accumulator
                                const completedPayload = payload as SubagentStreamPayload;
                                const subagentMessageId = completedPayload.context.subagentMessageId;
                                // Database ID format is {threadId}--{uiMessage.id}
                                const dbMessageId = `${threadId}--${subagentMessageId}`;

                                // Use finalMessage from payload (it contains the complete message)
                                if (completedPayload.finalMessage && completedPayload.context.parentToolCallId) {
                                    try {
                                        databaseService.updateMessageContent(dbMessageId, completedPayload.finalMessage);
                                        console.log('[Server] Saved final subagent message:', dbMessageId);
                                    } catch (error) {
                                        console.error('[Server] Failed to save final subagent message:', error);
                                        // Try to create the message if update failed
                                        try {
                                            databaseService.addMessage(threadId, completedPayload.finalMessage, {
                                                parentToolCallId: completedPayload.context.parentToolCallId,
                                            });
                                        } catch {
                                            // Ignore if message already exists
                                        }
                                    }
                                }

                                // Clean up accumulator
                                this.subagentAccumulators.delete(subagentMessageId);
                            }
                        },
                    };
                    setSubagentContextForThread(threadId, subagentRuntimeContext);

                    // Set up bash streaming context for real-time command output
                    let bashStreamSeq = 0;
                    const bashStreamingContext: BashStreamingContext = {
                        threadId,
                        messageId: messageStorageId,
                        broadcastBashStream: (toolCallId: string, partIndex: number, chunk: { stdout?: string; stderr?: string }) => {
                            // Send the delta with partIndex=-1, frontend will resolve by toolCallId
                            // This avoids race conditions where the tool part isn't in the database yet
                            const delta: ToolOutputStreamingDelta = {
                                type: 'tool_output_streaming',
                                messageId: messageStorageId,
                                threadId,
                                seq: ++bashStreamSeq,
                                partIndex, // -1 means frontend should resolve by toolCallId
                                toolCallId,
                                stream: chunk,
                            };

                            this.broadcastThreadSync('message_delta', {
                                messageId: messageStorageId,
                                threadId,
                                deltas: [delta],
                            });
                        },
                    };
                    setBashStreamingContextForThread(threadId, bashStreamingContext);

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

                    // Track files we've already touched in this generation to avoid duplicate touch calls
                    const touchedFilesThisGeneration = new Set<string>();
                    // Track file_path stability across streaming updates to avoid creating files with partial paths
                    // Key: toolCallId or part index, Value: { path: last seen file_path, stableCount: number of consecutive same values }
                    const writeToolPathTracker = new Map<string, { path: string; stableCount: number }>();
                    const REQUIRED_STABLE_COUNT = 2; // file_path must be stable for this many consecutive updates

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

                    let streamLoopIterationCount = 0;

                    // Wrap message stream with inactivity timeout to detect hung streams
                    // Use longer timeout for image generation models (nano-banana etc.) since they have large gaps between chunks
                    const isImageGenModel = modelId?.includes('nano-banana') || modelId?.includes('imagen');
                    const streamTimeout = isImageGenModel ? STREAM_INACTIVITY_TIMEOUT_MS * 3 : STREAM_INACTIVITY_TIMEOUT_MS; // 180s for image gen, 60s for text
                    const timeoutWrappedStream = withInactivityTimeout(messageStream, streamTimeout, abortController, `thread:${threadId}`);

                    // Watchdog timer: abort if total generation time exceeds limit
                    const watchdogTimer = setTimeout(() => {
                        console.error(`[Watchdog] Generation for thread ${threadId} exceeded ${MAX_GENERATION_TIME_MS}ms, aborting`);
                        abortController.abort();
                    }, MAX_GENERATION_TIME_MS);

                    console.log(`[Stream] Generation started for thread: ${threadId}`);

                    for await (const uiMessage of timeoutWrappedStream) {
                        streamLoopIterationCount++;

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

                                // Create empty file when Write tool's file_path is stable
                                // We track file_path stability across consecutive streaming updates to avoid
                                // creating files with partial paths (e.g., "i", "in", "int", "inter"...)
                                // Only create the file when file_path has been the same value for REQUIRED_STABLE_COUNT updates
                                // Skip for ACP providers - they execute their own tools internally
                                const writeInput = (part as { input?: { file_path?: string; content?: string } }).input;
                                if (
                                    !isAcpProvider &&
                                    part.type === 'tool-Write' &&
                                    workspacePath &&
                                    writeInput?.file_path &&
                                    writeInput.content // content has actual value
                                ) {
                                    const filePath = writeInput.file_path;
                                    // Use toolCallId if available, otherwise use part index as fallback
                                    const toolCallId = (part as { toolCallId?: string }).toolCallId;
                                    const trackerKey = toolCallId ?? `idx-${uiMessage.parts!.indexOf(part)}`;
                                    const tracker = writeToolPathTracker.get(trackerKey);

                                    if (!tracker || tracker.path !== filePath) {
                                        // Path changed or first time seeing this tool call - reset counter
                                        writeToolPathTracker.set(trackerKey, { path: filePath, stableCount: 1 });
                                    } else {
                                        // Same path as before - increment counter
                                        tracker.stableCount++;

                                        // Only touch file if path has been stable for enough updates and not already touched
                                        if (tracker.stableCount >= REQUIRED_STABLE_COUNT && !touchedFilesThisGeneration.has(filePath)) {
                                            touchedFilesThisGeneration.add(filePath);
                                            // Convert absolute path to relative if needed
                                            let relativePath = filePath;
                                            if (filePath.startsWith(workspacePath)) {
                                                relativePath = filePath.slice(workspacePath.length).replace(/^\//, '');
                                            }
                                            // Fire-and-forget: create empty file if it doesn't exist
                                            touchFile(workspacePath, relativePath).catch(err => {
                                                console.error('[Streaming] Failed to touch file:', err);
                                            });
                                        }
                                    }
                                }
                            }
                        }

                        this.annotateToolCallDurations(uiMessage, toolTimingTracker);
                        // Always use our generated ID to ensure consistency across retry iterations
                        // AI SDK may generate different IDs for each streamText call, but we want
                        // all iterations to update the same message
                        uiMessage.id = uiMessageId;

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
                            // DEBUG: Check for duplicate toolCallIds before storing (only logs if duplicates found)
                            debugCheckDuplicateToolCallIds('STREAM_UPDATE_BEFORE_STORE', uiMessage);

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
                            // DEBUG: Check for duplicate toolCallIds before first store (only logs if duplicates found)
                            debugCheckDuplicateToolCallIds('FIRST_MESSAGE_BEFORE_STORE', uiMessage);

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

                    // Clear watchdog timer now that stream is complete
                    clearTimeout(watchdogTimer);
                    console.log(`[Stream] Generation stream completed for thread: ${threadId}, iterations: ${streamLoopIterationCount}`);

                    // Detect empty stream (LLM returned no content) - will be handled by outer retry logic
                    if (streamLoopIterationCount === 0 && !abortController.signal.aborted) {
                        console.error(`[STREAM_ERROR] LLM returned empty stream for thread: ${threadId}, model: ${model}`);
                        throw new Error('LLM_EMPTY_STREAM');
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
                    let allSteps: any[] = [];
                    try {
                        const steps = await withTimeout(result.steps, USAGE_METRICS_TIMEOUT_MS);
                        if (steps && steps.length > 0) {
                            allSteps = steps;
                            // Use the last step's usage for context calculation
                            // The last step's inputTokens already includes all previous content (messages, tool calls, tool results)
                            // So it represents the actual context size, not the cumulative API cost
                            totalUsage = steps[steps.length - 1].usage;
                        }
                    } catch (stepUsageError) {
                        console.warn('Failed to capture step usage metrics:', stepUsageError);
                    }

                    // === ATTEMPT COMPLETION RETRY LOGIC FOR GEMINI ===
                    // Check if Gemini model stopped without calling AttemptCompletion
                    // Only retry if: 1) called other tools (in this or previous iterations), 2) didn't call AttemptCompletion
                    if (isGeminiTextModel && selectedTools && 'AttemptCompletion' in selectedTools && allSteps.length > 0) {
                        // Update session-level tracking if other tools were called in current steps
                        const calledOtherToolsInCurrentSteps = allSteps.some((step: any) =>
                            step.toolCalls?.some((tc: any) => tc.toolName !== 'AttemptCompletion')
                        );
                        if (calledOtherToolsInCurrentSteps) {
                            hasCalledOtherToolsInSession = true;
                        }
                        // Check if any step called AttemptCompletion
                        const calledAttemptCompletion = allSteps.some((step: any) => step.toolCalls?.some((tc: any) => tc.toolName === 'AttemptCompletion'));

                        if (hasCalledOtherToolsInSession && !calledAttemptCompletion && attemptCompletionReminderCount < MAX_ATTEMPT_COMPLETION_REMINDERS) {
                            attemptCompletionReminderCount++;
                            console.log(
                                `[AttemptCompletion] Gemini model stopped without calling AttemptCompletion, injecting reminder #${attemptCompletionReminderCount}`
                            );

                            // Get the response messages from the current stream result
                            try {
                                const responseMessages = await withTimeout(result.response, USAGE_METRICS_TIMEOUT_MS);
                                if (responseMessages?.messages) {
                                    // Build updated messages: original + response + reminder
                                    const reminderMessage: ModelMessage = {
                                        role: 'user',
                                        content: [
                                            {
                                                type: 'text',
                                                text: '<system-reminder>You should use tool calls to answer the question. If the task is complete, use the AttemptCompletion tool to present your result.</system-reminder>',
                                            },
                                        ],
                                    };

                                    // Update currentModelMessages for next iteration
                                    currentModelMessages = [...currentModelMessages, ...responseMessages.messages, reminderMessage];

                                    console.log(
                                        `[AttemptCompletion] Retrying with ${currentModelMessages.length} messages (added ${responseMessages.messages.length} response messages + 1 reminder)`
                                    );

                                    // Continue to next iteration of the retry loop
                                    continue;
                                }
                            } catch (responseError) {
                                console.warn('[AttemptCompletion] Failed to get response messages for retry:', responseError);
                            }
                        } else if (hasCalledOtherToolsInSession && !calledAttemptCompletion) {
                            console.log(
                                `[AttemptCompletion] Gemini model stopped without calling AttemptCompletion (max reminders reached: ${attemptCompletionReminderCount})`
                            );
                        }
                    }

                    // Exit the retry loop - either AttemptCompletion was called or max retries reached
                    attemptCompletionRetryLoop = false;

                    if (!totalUsage) {
                        try {
                            // Fallback to totalUsage (cumulative) if steps not available
                            totalUsage = await withTimeout(result.totalUsage, USAGE_METRICS_TIMEOUT_MS);
                        } catch (usageError) {
                            console.warn('Failed to capture usage metrics:', usageError);
                        }
                    }

                    // Extract cache write tokens from provider metadata (Anthropic-specific)
                    // providerMetadata.anthropic.cacheCreationInputTokens contains the tokens written to cache
                    let cacheWriteInputTokens: number | undefined;
                    try {
                        // AI SDK exposes providerMetadata as a promise on the result
                        const providerMetadata: any = await withTimeout(
                            (result as any).providerMetadata ?? (result as any).experimental_providerMetadata,
                            USAGE_METRICS_TIMEOUT_MS
                        );
                        if (providerMetadata?.anthropic?.cacheCreationInputTokens) {
                            cacheWriteInputTokens = providerMetadata.anthropic.cacheCreationInputTokens;
                        }
                    } catch (providerMetadataError) {
                        // Provider metadata not available or timed out - this is normal for non-Anthropic providers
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

                    // Note: Snapshot ID is now stored on the USER message (created before generation)
                    // so "rollback to this user message" undoes the assistant response and all subsequent changes

                    // Add usage metrics
                    const hasUsageNumbers =
                        typeof totalUsage?.inputTokens === 'number' ||
                        typeof totalUsage?.outputTokens === 'number' ||
                        typeof totalUsage?.totalTokens === 'number' ||
                        typeof totalUsage?.reasoningTokens === 'number' ||
                        typeof totalUsage?.cachedInputTokens === 'number' ||
                        typeof cacheWriteInputTokens === 'number';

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
                            cacheWriteInputTokens,
                            timeToFirstTokenMs: typeof timeToFirstTokenMs === 'number' ? Math.max(0, Math.round(timeToFirstTokenMs)) : undefined,
                            streamingDurationMs: typeof streamingDurationMs === 'number' ? Math.max(0, Math.round(streamingDurationMs)) : undefined,
                            tokensPerSecond,
                        };
                    }

                    // Add auto-selected tools if any
                    if (effectiveToolKeys && effectiveToolKeys.length > 0 && opts?.toolKeys?.includes(AUTO_TOOL_SELECTION)) {
                        postGenMetadata.autoSelectedTools = effectiveToolKeys;
                    }

                    // Add auto-selected skills if any (save if effectiveSkillIds has values, regardless of selection mode)
                    if (effectiveSkillIds && effectiveSkillIds.length > 0) {
                        postGenMetadata.autoSelectedSkills = effectiveSkillIds;
                        console.log('[Skills] Saving autoSelectedSkills to metadata:', effectiveSkillIds);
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

                        // Save usage record to the optimized usage_records table for fast stats queries
                        if (postGenMetadata.usage && totalUsage) {
                            databaseService.saveUsageRecord({
                                messageId: messageStorageId,
                                threadId,
                                model: modelId ? `${providerId}:${modelId}` : null,
                                usage: {
                                    inputTokens: totalUsage.inputTokens,
                                    outputTokens: totalUsage.outputTokens,
                                    cachedInputTokens: totalUsage.cachedInputTokens,
                                    cacheWriteInputTokens,
                                    reasoningTokens: totalUsage.reasoningTokens,
                                    totalTokens: totalUsage.totalTokens,
                                },
                                timestamp: updatedMessage?.timestamp || new Date().toISOString(),
                            });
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
                                  cacheWriteInputTokens,
                              }
                            : undefined,
                        toolCallsCount: toolTimingTracker.durations.size,
                        durationMs: overallDurationMs != null ? Math.round(overallDurationMs) : 0,
                    });

                    // Archive the thread after generation completes
                    if (this.threadArchiver) {
                        try {
                            this.threadArchiver.archiveThread(threadId);
                        } catch {
                            // ignore archive errors
                        }
                    }

                    // Trigger plugin hook for chat message received
                    if (totalUsage) {
                        const finalMessage = databaseService.getMessageById(messageStorageId);
                        if (finalMessage) {
                            // Get pricing info for the model (use providerTypeForCapabilities for plugin providers)
                            getModelCapabilities(modelId, providerTypeForCapabilities)
                                .then(caps => {
                                    pluginHooks
                                        .trigger('chat.message.didReceive', {
                                            threadId,
                                            message: finalMessage.message,
                                            model: modelId,
                                            providerId,
                                            response: {
                                                content:
                                                    finalMessage.message.parts
                                                        ?.filter((p): p is { type: 'text'; text: string } => p.type === 'text')
                                                        .map(p => p.text)
                                                        .join('\n') || '',
                                                usage: {
                                                    promptTokens: totalUsage.inputTokens ?? 0,
                                                    completionTokens: totalUsage.outputTokens ?? 0,
                                                    totalTokens: totalUsage.totalTokens ?? 0,
                                                    cachedInputTokens: totalUsage.cachedInputTokens,
                                                    cacheWriteInputTokens,
                                                },
                                            },
                                            pricing: caps.pricing,
                                        })
                                        .catch(err => console.error('[Plugins] Error in chat.message.didReceive hook:', err));
                                })
                                .catch(err => console.error('[Plugins] Error getting model capabilities for hook:', err));
                        }
                    }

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

                    // === CONTEXT USAGE: Broadcast current context usage and check for overflow ===
                    // Do this in the background to not block the response (use providerTypeForCapabilities for plugin providers)
                    getModelCapabilities(modelId, providerTypeForCapabilities)
                        .then(caps => {
                            const contextWindow = caps.contextWindow || 128000; // Default to 128k if unknown

                            // Filter out compacted messages for accurate estimation
                            // This matches the filtering done in handleGeneration and getThreadContextUsage
                            const effectiveMessages: UIMessage[] = [];
                            for (const dbMsg of dbMessages) {
                                if (dbMsg.metadata?.isCompacted) continue;
                                if (dbMsg.metadata?.isCompactionIndicator && dbMsg.metadata?.compactionSummary) {
                                    effectiveMessages.push({
                                        id: dbMsg.message.id,
                                        role: 'user',
                                        parts: [{ type: 'text', text: dbMsg.metadata.compactionSummary }],
                                    });
                                    continue;
                                }
                                if (dbMsg.metadata?.isCompactionIndicator) continue;
                                effectiveMessages.push(dbMsg.message);
                            }

                            // Prefer actual token usage from API response (input + output), fall back to estimation
                            // But skip API usage if there are compacted messages (the API usage is for THIS request,
                            // but we want to show total context including what was already in context before this turn)
                            const hasCompactedMessages = dbMessages.some(m => m.metadata?.isCompacted);
                            let contextTokens: number;

                            if (totalUsage?.inputTokens != null && !hasCompactedMessages) {
                                // Use API value only if no compaction has happened
                                contextTokens = totalUsage.inputTokens + (totalUsage.outputTokens ?? 0);
                            } else {
                                // Use estimation on filtered messages when compaction is active
                                contextTokens = estimateTotalContextTokens(systemPrompt, effectiveMessages);
                            }

                            const usagePercent = contextWindow > 0 ? (contextTokens / contextWindow) * 100 : 0;

                            this.broadcastThreadSync('context_usage_update', {
                                threadId,
                                usagePercent: Math.round(usagePercent * 10) / 10, // Round to 1 decimal
                                totalTokens: contextTokens,
                                contextWindow,
                            });

                            // === POST-RESPONSE OVERFLOW CHECK (opencode-style) ===
                            // Check if context has overflowed using actual API token usage
                            // This notifies frontend that next request will trigger compaction
                            if (totalUsage?.inputTokens != null && autoCompactSettings?.enabled) {
                                const usage: TokenUsage = {
                                    inputTokens: totalUsage.inputTokens,
                                    outputTokens: totalUsage.outputTokens ?? 0,
                                    cacheReadTokens: totalUsage.cachedInputTokens ?? 0,
                                };
                                const outputLimit = caps.maxOutputTokens;

                                if (isOverflow(usage, contextWindow, outputLimit, true)) {
                                    console.log(
                                        `[AutoCompact] Post-response overflow detected: inputTokens=${usage.inputTokens}, ` +
                                            `outputTokens=${usage.outputTokens}, cacheRead=${usage.cacheReadTokens}, ` +
                                            `contextWindow=${contextWindow}, outputReserve=${Math.min(outputLimit ?? OUTPUT_TOKEN_MAX, OUTPUT_TOKEN_MAX)}`
                                    );
                                    // Notify frontend that compaction will be triggered on next request
                                    this.broadcastThreadSync('context_overflow_detected', {
                                        threadId,
                                        totalTokens: contextTokens,
                                        contextWindow,
                                        willCompactOnNextRequest: true,
                                    });
                                }
                            }
                        })
                        .catch(err => {
                            console.error('[ContextUsage] Failed to calculate context usage:', err);
                        });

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

                    // === QUICK REPLY SUGGESTIONS: Analyze AI response using tool model ===
                    // Uses the tool model (fast LLM) to intelligently detect choices and generate suggestions
                    // Check if auto suggestions are enabled in settings
                    const suggestionsSettingsResult = databaseService.getSettings();
                    const suggestionsParsedSettings = suggestionsSettingsResult ? JSON.parse(suggestionsSettingsResult.settingsData) : null;
                    const autoSuggestionsEnabled = suggestionsParsedSettings?.chat?.autoSuggestions?.enabled ?? true;

                    if (autoSuggestionsEnabled) {
                        const assistantMessage = databaseService.getMessageById(messageStorageId);
                        if (assistantMessage) {
                            generateSuggestionsWithToolModel(assistantMessage.message)
                                .then(suggestions => {
                                    if (suggestions.length > 0) {
                                        // Update message metadata with suggestions
                                        const updatedMsg = databaseService.updateMessageMetadata(messageStorageId, { suggestions });
                                        if (updatedMsg) {
                                            const updatedMsgForBroadcast = this.extractAndPersistImages(updatedMsg);
                                            this.broadcastThreadSync('message_updated', this.enrichMessageForBroadcast(updatedMsgForBroadcast));
                                            console.log(`[Suggestions] Generated ${suggestions.length} suggestions for message ${messageStorageId}`);
                                        }
                                    }
                                })
                                .catch(err => {
                                    console.error('[Suggestions] Failed to generate suggestions:', err);
                                });
                        }
                    }

                    // Check if an error was captured during streaming but not thrown
                    // This can happen when the stream ends normally but onError was called
                    if (capturedStreamError) {
                        console.error('Stream completed but error was captured:', capturedStreamError);
                        const errorText = this.formatGenerationError(capturedStreamError);
                        this.broadcastThreadSync('generation_error', {
                            threadId,
                            model,
                            error: errorText,
                        });
                    }

                    // Clean up and set thread as not generating
                    this.activeGenerations.delete(threadId);
                    toolHooksContext.clearContext();
                    clearCurrentModelContext(threadId);
                    clearSubagentContextForThread(threadId);
                    clearBashStreamingContextForThread(threadId);
                    databaseService.updateThread(threadId, { isGenerating: false });
                    this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });
                } // End of attemptCompletionRetryLoop while loop
            } catch (error) {
                console.error('Chat generation error:', error);

                // Re-throw LLM_EMPTY_STREAM and STREAM_INACTIVITY_TIMEOUT immediately
                // to let outer retry logic handle them
                if (error instanceof Error && (error.message === 'LLM_EMPTY_STREAM' || error.message === 'STREAM_INACTIVITY_TIMEOUT')) {
                    throw error;
                }

                // Re-throw retryable errors for outer retry logic
                if (error instanceof Error && isRetryableError(error)) {
                    throw error;
                }

                // Check if this is a token limit error - let outer retry logic handle compaction
                const errorToCheck = capturedStreamError ?? error;
                if (this.isTokenLimitError(errorToCheck)) {
                    console.log('[TokenLimit] Detected token limit error, throwing for retry with compaction');
                    const tokenLimitError = new Error('TOKEN_LIMIT_ERROR');
                    (tokenLimitError as any).originalError = errorToCheck;
                    throw tokenLimitError;
                }

                // Clean up
                this.activeGenerations.delete(threadId);
                toolHooksContext.clearContext();
                clearCurrentModelContext(threadId);
                clearSubagentContextForThread(threadId);
                clearBashStreamingContextForThread(threadId);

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
                        model,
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
        // Add retry logic for LLM_EMPTY_STREAM errors
        const MAX_EMPTY_STREAM_RETRIES = 3;
        let emptyStreamRetryCount = 0;

        const executeWithRetry = async () => {
            while (emptyStreamRetryCount < MAX_EMPTY_STREAM_RETRIES) {
                try {
                    if (workspacePath) {
                        console.log(`[Workspace] Executing generation with workspace: ${workspacePath}`);
                        await runWithWorkspaceAsync(workspacePath, executeGeneration);
                    } else {
                        console.log('[Workspace] No workspace set, executing with default workspace');
                        await executeGeneration();
                    }
                    // Success - exit the retry loop
                    return;
                } catch (error) {
                    if (error instanceof Error && error.message === 'LLM_EMPTY_STREAM') {
                        emptyStreamRetryCount++;
                        console.log(`[RETRY] LLM returned empty stream, retry attempt ${emptyStreamRetryCount}/${MAX_EMPTY_STREAM_RETRIES}`);
                        if (emptyStreamRetryCount >= MAX_EMPTY_STREAM_RETRIES) {
                            console.error(`[RETRY] Max retries (${MAX_EMPTY_STREAM_RETRIES}) exceeded for empty stream`);
                            // Clean up
                            this.activeGenerations.delete(threadId);
                            toolHooksContext.clearContext();
                            clearCurrentModelContext(threadId);
                            clearSubagentContextForThread(threadId);
                            clearBashStreamingContextForThread(threadId);
                            // Set thread as not generating
                            databaseService.updateThread(threadId, { isGenerating: false });
                            this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });
                            // Broadcast error to frontend
                            this.broadcastThreadSync('generation_error', {
                                threadId,
                                model,
                                error: 'LLM returned empty response after multiple retries. Please try again.',
                            });
                            return;
                        }
                        // Small delay before retry
                        await new Promise(resolve => setTimeout(resolve, 500));
                        continue;
                    }

                    // Handle stream inactivity timeout and other retryable API errors with exponential backoff
                    if (error instanceof Error && isRetryableError(error)) {
                        emptyStreamRetryCount++; // Reuse the retry counter
                        const isTimeout = error.message === 'STREAM_INACTIVITY_TIMEOUT';
                        const errorType = isTimeout ? 'stream inactivity timeout' : `retryable error (${error.message.slice(0, 80)})`;
                        console.log(`[RETRY] ${errorType}, retry attempt ${emptyStreamRetryCount}/${MAX_EMPTY_STREAM_RETRIES}`);
                        if (emptyStreamRetryCount >= GENERATION_RETRY_MAX) {
                            console.error(`[RETRY] Max retries (${GENERATION_RETRY_MAX}) exceeded for ${errorType}`);
                            this.activeGenerations.delete(threadId);
                            toolHooksContext.clearContext();
                            clearCurrentModelContext(threadId);
                            clearSubagentContextForThread(threadId);
                            clearBashStreamingContextForThread(threadId);
                            databaseService.updateThread(threadId, { isGenerating: false });
                            this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });
                            this.broadcastThreadSync('generation_error', {
                                threadId,
                                model,
                                error: isTimeout
                                    ? 'Stream timed out after multiple retries. The AI provider may be experiencing issues. Please try again.'
                                    : `Generation failed after ${GENERATION_RETRY_MAX} retries: ${error.message}`,
                            });
                            return;
                        }
                        // Exponential backoff: 1s, 2s, 4s
                        const delay = GENERATION_RETRY_BASE_DELAY_MS * Math.pow(2, emptyStreamRetryCount - 1);
                        console.log(`[RETRY] Waiting ${delay}ms before retry...`);
                        // Reset the abort controller for retry
                        this.activeGenerations.delete(threadId);
                        const newAbortController = new AbortController();
                        this.activeGenerations.set(threadId, newAbortController);
                        await new Promise(resolve => setTimeout(resolve, delay));
                        continue;
                    }

                    // Handle token limit errors with automatic compaction
                    if (error instanceof Error && error.message === 'TOKEN_LIMIT_ERROR' && !hasAttemptedTokenLimitCompaction) {
                        hasAttemptedTokenLimitCompaction = true;
                        console.log('[TokenLimit] Attempting automatic compaction before retry...');

                        try {
                            // Get settings for compaction
                            const settingsResult = databaseService.getSettings();
                            const parsedSettings = settingsResult ? JSON.parse(settingsResult.settingsData) : null;
                            const autoCompactSettings = parsedSettings?.chat?.autoCompact;

                            if (!autoCompactSettings?.enabled) {
                                console.log('[TokenLimit] Auto compact is disabled, cannot recover from token limit error');
                                throw (error as any).originalError || error;
                            }

                            // Get model capabilities for context window
                            const parsedModel = parseModelString(model);
                            if (!parsedModel) {
                                throw (error as any).originalError || error;
                            }

                            // Use getUnifiedProvider to support both database and plugin providers
                            const unifiedProvider = await getUnifiedProvider(parsedModel.providerId);
                            const providerType = unifiedProvider?.type ?? 'openai';
                            const modelCapabilities = await getModelCapabilities(parsedModel.modelId, providerType);
                            const contextWindow = modelCapabilities.contextWindow;

                            if (!contextWindow || contextWindow <= 0) {
                                console.log('[TokenLimit] Cannot determine context window, cannot compact');
                                throw (error as any).originalError || error;
                            }

                            // Get summary model
                            let summaryModelString = autoCompactSettings.summaryModel;
                            if (!summaryModelString) {
                                summaryModelString = parsedSettings?.toolModel?.model || model;
                            }

                            const summaryParsed = parseModelString(summaryModelString);
                            if (!summaryParsed) {
                                console.log('[TokenLimit] Cannot parse summary model, cannot compact');
                                throw (error as any).originalError || error;
                            }

                            // Use getUnifiedProvider to support both database and plugin providers
                            const summaryProvider = await getUnifiedProvider(summaryParsed.providerId);
                            if (!summaryProvider) {
                                console.log('[TokenLimit] Summary provider not found or disabled, cannot compact');
                                throw (error as any).originalError || error;
                            }

                            // Create AI model based on provider type
                            let summaryAiModel;
                            if (summaryProvider.isPlugin) {
                                summaryAiModel = await getAIModelByProviderId(summaryParsed.providerId, summaryParsed.modelId);
                            } else if (summaryProvider.dbProvider) {
                                summaryAiModel = await this.getAIModel(summaryProvider.dbProvider, summaryParsed.modelId, {
                                    threadId,
                                    workspacePath: workspacePath || undefined,
                                });
                            }
                            if (!summaryAiModel) {
                                console.log('[TokenLimit] Failed to create summary AI model, cannot compact');
                                throw (error as any).originalError || error;
                            }

                            // Broadcast compaction start
                            this.broadcastThreadSync('context_compaction_started', {
                                threadId,
                                messageCount: messages.length,
                            });

                            // Token limit recovery should be aggressive to break compaction loops.
                            const keepRecentMessages = Math.min(autoCompactSettings.keepRecentMessages || 4, 1);
                            const targetTokenLimit = Math.floor(contextWindow * 0.6);

                            // Perform compaction (pass empty string for systemPrompt - only used for token estimation)
                            let compactionResult: CompactionResult | null = await compactContext(messages, '', {
                                targetTokenLimit,
                                keepRecentMessages,
                                model: summaryAiModel,
                                onProgress: (stage, msg) => console.log(`[TokenLimit:Compact] ${stage}: ${msg}`),
                            });

                            const isEffectiveCompaction = (result: CompactionResult | null): boolean => {
                                if (!result || !result.success || result.compactedMessageCount <= 0) {
                                    return false;
                                }
                                const savedTokens = result.originalTokenCount - result.compactedTokenCount;
                                if (savedTokens <= 0) {
                                    return false;
                                }
                                return result.compactedTokenCount <= targetTokenLimit;
                            };

                            if (!isEffectiveCompaction(compactionResult)) {
                                const primaryResult = compactionResult;
                                const savedTokens = compactionResult ? primaryResult.originalTokenCount - primaryResult.compactedTokenCount : 0;
                                console.warn(
                                    `[TokenLimit] Primary compaction ineffective (saved=${savedTokens}, ` +
                                        `tokens=${primaryResult?.originalTokenCount ?? 0} -> ${primaryResult?.compactedTokenCount ?? 0}, ` +
                                        `target=${targetTokenLimit}), trying fallback truncation`
                                );
                                const fallbackResult = fallbackCompaction(messages, '', 1);
                                compactionResult = isEffectiveCompaction(fallbackResult) ? fallbackResult : null;
                            }

                            if (compactionResult && isEffectiveCompaction(compactionResult)) {
                                const dbMessages = databaseService.getMessagesByThreadId(threadId);
                                this.persistCompactionResult(threadId, compactionResult, dbMessages);

                                // Broadcast compaction completion
                                this.broadcastThreadSync('context_compacted', {
                                    threadId,
                                    originalTokens: compactionResult.originalTokenCount,
                                    compactedTokens: compactionResult.compactedTokenCount,
                                    compactedMessageCount: compactionResult.compactedMessageCount,
                                    success: true,
                                });

                                // Broadcast updated context usage
                                const newUsagePercent = contextWindow > 0 ? (compactionResult.compactedTokenCount / contextWindow) * 100 : 0;
                                this.broadcastThreadSync('context_usage_update', {
                                    threadId,
                                    usagePercent: Math.round(newUsagePercent * 10) / 10,
                                    totalTokens: compactionResult.compactedTokenCount,
                                    contextWindow,
                                });

                                // Use compacted messages for retry (don't reload from DB since we only marked messages, not deleted)
                                messages = compactionResult.compactedMessages;
                                console.log(`[TokenLimit] Compaction successful, retrying with ${messages.length} messages`);

                                // Small delay before retry
                                await new Promise(resolve => setTimeout(resolve, 500));
                                continue;
                            }

                            // Compaction failed or was not effective enough to recover
                            this.broadcastThreadSync('context_compacted', {
                                threadId,
                                originalTokens: 0,
                                compactedTokens: 0,
                                compactedMessageCount: 0,
                                success: false,
                            });
                            console.log('[TokenLimit] Compaction did not reduce messages enough, cannot recover');
                            throw (error as any).originalError || error;
                        } catch (compactError) {
                            console.error('[TokenLimit] Compaction failed:', compactError);
                            // If compaction fails, re-throw the original error
                            const originalError = (error as any).originalError || error;
                            // Clean up
                            this.activeGenerations.delete(threadId);
                            toolHooksContext.clearContext();
                            clearCurrentModelContext(threadId);
                            clearSubagentContextForThread(threadId);
                            clearBashStreamingContextForThread(threadId);
                            databaseService.updateThread(threadId, { isGenerating: false });
                            this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });
                            this.broadcastThreadSync('generation_error', {
                                threadId,
                                model,
                                error: this.formatGenerationError(originalError),
                            });
                            return;
                        }
                    }

                    // Re-throw other errors
                    throw error;
                }
            }
        };

        await executeWithRetry();
    }

    /**
     * Handle image generation request for dedicated image models (e.g., xAI grok-imagine-image)
     * These models use /v1/images/generations endpoint instead of chat completions
     */
    private async handleImageGenerationRequest(
        threadId: string,
        modelId: string,
        provider: Provider,
        messages: UIMessage[],
        savedUserMessageId: string | undefined,
        _opts?: {
            sourceClient?: WebSocket;
        }
    ): Promise<void> {
        void _opts;
        try {
            // Extract prompt from the last user message
            const lastUserMsg = messages.findLast(m => m.role === 'user');
            const prompt =
                lastUserMsg?.parts
                    ?.filter((p): p is { type: 'text'; text: string } => p.type === 'text')
                    .map(p => p.text)
                    .join('\n') || '';

            if (!prompt) {
                throw new Error('No prompt provided for image generation');
            }

            console.log(`[ImageGeneration] Generating image with model ${modelId}, prompt: "${prompt.substring(0, 100)}..."`);

            // Create image model using AI SDK's OpenAI-compatible provider
            const imageProvider = createOpenAICompatible({
                name: provider.name,
                apiKey: provider.apiKey,
                baseURL: provider.baseURL!,
                fetch: networkFetch,
            });

            // Generate image using AI SDK
            const { image } = await generateImage({
                model: imageProvider.imageModel(modelId),
                prompt,
            });

            console.log(`[ImageGeneration] Image generated successfully`);

            // Create assistant message with base64 image
            const uiMessageId = databaseService.generateId();
            const assistantMessage: UIMessage = {
                id: uiMessageId,
                role: 'assistant',
                parts: [
                    {
                        type: 'file',
                        filename: `generated-${Date.now()}.png`,
                        mediaType: 'image/png',
                        url: `data:image/png;base64,${image.base64}`,
                    },
                ],
            };

            // Get parent message for proper tree structure
            const threadForPath = databaseService.getThreadById(threadId);
            const meta = (threadForPath?.metadata || {}) as Record<string, unknown>;
            const activePath: string[] = Array.isArray(meta.activePath) ? (meta.activePath as string[]) : [];

            // Save and broadcast the generated image message
            const [savedMsg] = databaseService.addMessage(threadId, assistantMessage, {
                parentId: savedUserMessageId || (activePath.length > 0 ? activePath[activePath.length - 1] : null),
                appendToActivePath: true,
            });
            this.broadcastThreadSync('message_added', this.enrichMessageForBroadcast(savedMsg));
        } catch (error: any) {
            console.error(`[ImageGeneration] Failed to generate image:`, error);

            // Create error message
            const errorMsg: UIMessage = {
                id: databaseService.generateId(),
                role: 'assistant',
                parts: [{ type: 'text', text: `Image generation failed: ${error.message}` }],
            };

            const [savedError] = databaseService.addMessage(threadId, errorMsg, {
                appendToActivePath: true,
            });
            this.broadcastThreadSync('message_added', this.enrichMessageForBroadcast(savedError));
            this.broadcastThreadSync('generation_error', {
                threadId,
                model: modelId,
                error: error.message,
            });
        } finally {
            // Clean up and notify completion
            this.activeGenerations.delete(threadId);
            databaseService.updateThread(threadId, { isGenerating: false });
            this.broadcastThreadSync('thread_generating', { id: threadId, isGenerating: false });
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

        // If a specific provider is configured, try to use it
        if (configuredProviderId) {
            const configuredProvider = providers.find(p => p.id === configuredProviderId && p.enabled && p.apiKey);
            if (configuredProvider) {
                const baseURL = configuredProvider.baseURL && this.isValidUrl(configuredProvider.baseURL) ? configuredProvider.baseURL : undefined;
                return {
                    type: getEmbeddingSdkType(configuredProvider.type),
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

    // --- People profile helpers ---

    private parseFrontmatter(raw: string): { frontmatter: Record<string, string>; content: string } {
        const fm: Record<string, string> = {};
        if (!raw.startsWith('---')) return { frontmatter: fm, content: raw };
        const end = raw.indexOf('---', 3);
        if (end === -1) return { frontmatter: fm, content: raw };
        const block = raw.slice(3, end).trim();
        for (const line of block.split('\n')) {
            const idx = line.indexOf(':');
            if (idx === -1) continue;
            const key = line.slice(0, idx).trim();
            let val = line.slice(idx + 1).trim();
            // strip quotes
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            fm[key] = val;
        }
        const content = raw.slice(end + 3).replace(/^\n+/, '');
        return { frontmatter: fm, content };
    }

    private buildFrontmatter(fm: Record<string, string>): string {
        const lines: string[] = ['---'];
        for (const [k, v] of Object.entries(fm)) {
            if (v) lines.push(`${k}: "${v}"`);
        }
        lines.push('---');
        return lines.length > 2 ? lines.join('\n') + '\n' : '';
    }

    private getPeopleDir(): string {
        return path.join(os.homedir(), '.config', 'alma', 'people');
    }

    private readPersonFile(name: string): { name: string; content: string; frontmatter: Record<string, string>; hasAvatar: boolean } | null {
        const dir = this.getPeopleDir();
        const filePath = path.join(dir, `${name}.md`);
        if (!fs.existsSync(filePath)) return null;
        const raw = fs.readFileSync(filePath, 'utf-8');
        const { frontmatter, content } = this.parseFrontmatter(raw);
        const hasAvatar = fs.existsSync(path.join(dir, `${name}.avatar.jpg`));
        return { name, content, frontmatter, hasAvatar };
    }

    private async getPeople(_req: express.Request, res: express.Response) {
        try {
            const dir = this.getPeopleDir();
            if (!fs.existsSync(dir)) {
                return res.json([]);
            }
            const files = fs.readdirSync(dir).filter(f => f.endsWith('.md'));
            const people = files
                .map(f => {
                    const name = f.replace(/\.md$/, '');
                    return this.readPersonFile(name);
                })
                .filter(Boolean);
            res.json(people);
        } catch (error) {
            console.error('Error getting people:', error);
            res.status(500).json({ error: 'Failed to get people' });
        }
    }

    private async getPerson(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const person = this.readPersonFile(name);
            if (!person) return res.status(404).json({ error: 'Person not found' });
            res.json(person);
        } catch (error) {
            console.error('Error getting person:', error);
            res.status(500).json({ error: 'Failed to get person' });
        }
    }

    private async putPerson(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const { content, frontmatter } = req.body as { content: string; frontmatter: Record<string, string> };
            const dir = this.getPeopleDir();
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const fmStr = this.buildFrontmatter(frontmatter || {});
            fs.writeFileSync(path.join(dir, `${name}.md`), fmStr + (content || ''), 'utf-8');
            res.json(this.readPersonFile(name));
        } catch (error) {
            console.error('Error saving person:', error);
            res.status(500).json({ error: 'Failed to save person' });
        }
    }

    private async deletePerson(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const dir = this.getPeopleDir();
            const mdPath = path.join(dir, `${name}.md`);
            const avatarPath = path.join(dir, `${name}.avatar.jpg`);
            if (fs.existsSync(mdPath)) fs.unlinkSync(mdPath);
            if (fs.existsSync(avatarPath)) fs.unlinkSync(avatarPath);
            res.json({ success: true });
        } catch (error) {
            console.error('Error deleting person:', error);
            res.status(500).json({ error: 'Failed to delete person' });
        }
    }

    private async getPersonAvatar(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const avatarPath = path.join(this.getPeopleDir(), `${name}.avatar.jpg`);
            if (!fs.existsSync(avatarPath)) return res.status(404).json({ error: 'Avatar not found' });
            res.setHeader('Content-Type', 'image/jpeg');
            res.send(fs.readFileSync(avatarPath));
        } catch (error) {
            console.error('Error getting avatar:', error);
            res.status(500).json({ error: 'Failed to get avatar' });
        }
    }

    private async uploadPersonAvatar(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const { data } = req.body as { data: string }; // base64 string
            if (!data) return res.status(400).json({ error: 'No image data provided' });
            const dir = this.getPeopleDir();
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            // Strip data URL prefix if present
            const base64 = data.replace(/^data:image\/\w+;base64,/, '');
            fs.writeFileSync(path.join(dir, `${name}.avatar.jpg`), Buffer.from(base64, 'base64'));
            res.json({ success: true });
        } catch (error) {
            console.error('Error uploading avatar:', error);
            res.status(500).json({ error: 'Failed to upload avatar' });
        }
    }

    private async deletePersonAvatar(req: express.Request, res: express.Response) {
        try {
            const { name } = req.params;
            const avatarPath = path.join(this.getPeopleDir(), `${name}.avatar.jpg`);
            if (fs.existsSync(avatarPath)) fs.unlinkSync(avatarPath);
            res.json({ success: true });
        } catch (error) {
            console.error('Error deleting avatar:', error);
            res.status(500).json({ error: 'Failed to delete avatar' });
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
        const serverStartTime = performance.now();
        const logServer = (msg: string) => {
            const elapsed = Math.round(performance.now() - serverStartTime);
            console.log(`[APIServer +${elapsed}ms] ${msg}`);
        };

        logServer('start() called');

        // Initialize database first
        logServer('Initializing database...');
        await databaseService.initialize();
        logServer('Database initialized');

        // Initialize default workspace after database is ready
        logServer('Initializing default workspace...');
        this.initializeDefaultWorkspace();
        logServer('Default workspace initialized');

        // Startup recovery: reset any threads stuck in isGenerating state
        // This handles cases where the app crashed or was force-quit during generation
        logServer('Checking for stuck generations...');
        this.resetStuckGenerations();
        logServer('Stuck generations check complete');

        // Initialize model capabilities cache and MCP client in background (don't block app startup)
        logServer('Starting background initializations...');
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

        // Initialize file-based hooks manager
        hooksManager.initialize().catch(error => {
            console.error('[Hooks] Background initialization failed:', error);
        });

        // Initialize plugin manager with database callbacks
        pluginManager.setDBCallbacks(
            async () => {
                const records = databaseService.getAllPluginStates();
                return records.map(r => ({
                    id: r.id,
                    name: r.name,
                    version: r.version,
                    description: r.description,
                    author: r.author,
                    icon: r.icon ?? undefined,
                    source: r.source as 'local' | 'global' | 'npm' | 'url' | 'marketplace',
                    sourcePath: r.sourcePath,
                    manifest: r.manifest,
                    enabled: r.enabled,
                    settings: r.settings,
                    installedAt: r.installedAt,
                    updatedAt: r.updatedAt,
                }));
            },
            async state => {
                databaseService.upsertPluginState(state);
            },
            async id => {
                return databaseService.deletePluginState(id);
            },
            async pluginId => {
                const records = databaseService.getPluginPermissions(pluginId);
                return records.map(r => ({
                    pluginId: r.pluginId,
                    permission: r.permission,
                    status: r.status as 'granted' | 'denied' | 'pending',
                    grantedAt: r.grantedAt ?? undefined,
                }));
            },
            async state => {
                databaseService.upsertPluginPermission({
                    pluginId: state.pluginId,
                    permission: state.permission,
                    status: state.status as 'granted' | 'denied' | 'pending',
                    grantedAt: state.grantedAt,
                });
            }
        );

        // Set chat callbacks for plugin context
        pluginManager.setChatCallbacks(
            async () => {
                const threads = databaseService.getAllThreads();
                return threads.map(t => ({
                    id: t.id,
                    title: t.title ?? undefined,
                    model: t.model ?? undefined,
                    createdAt: t.createdAt,
                    updatedAt: t.updatedAt,
                }));
            },
            async (threadId: string) => {
                const messages = databaseService.getMessagesByThreadId(threadId);
                return messages.map(m => ({
                    id: m.id,
                    threadId: m.threadId,
                    role: m.message.role as 'user' | 'assistant' | 'system',
                    content: m.message,
                    createdAt: m.createdAt,
                }));
            }
        );

        // Set up status bar command executor
        setStatusBarCommandExecutor(async (_pluginId: string, command: string) => {
            try {
                await executeCommand(command);
            } catch (error) {
                console.error(`[StatusBar] Failed to execute command ${command}:`, error);
            }
        });

        pluginManager
            .loadPlugins()
            .then(() => pluginManager.activateEnabledPlugins())
            .catch(error => {
                console.error('[Plugins] Background initialization failed:', error);
            });

        // Subscribe to provider registry changes to auto-broadcast when plugin providers are registered/unregistered
        providerRegistry.onProvidersChanged(() => {
            this.broadcastProviderSync('provider_updated', {});
        });
        logServer('Background tasks scheduled');

        // Find an available port before starting
        logServer('Finding available port...');
        this.port = await this.findAvailablePort(this.port);
        logServer(`Found port: ${this.port}`);

        return new Promise((resolve, reject) => {
            this.server = createServer(this.app);

            this.server.listen(this.port, '127.0.0.1', () => {
                console.log(`API server started on http://localhost:${this.port}`);
                this.setupWebSocket();

                // Generate API spec for alma-operator agent (after port is determined)
                try {
                    const specPath = generateApiSpec(this.port);
                    console.log(`[APISpec] Generated at: ${specPath}`);
                } catch (error) {
                    console.error('[APISpec] Failed to generate API spec:', error);
                }

                // Cleanup stale tool states from previous crashes/restarts
                this.cleanupStaleToolStates();

                // Start background usage data migration if needed
                this.startBackgroundUsageMigrationIfNeeded();

                // Start heartbeat self-check
                this.startHeartbeat();

                // Start Telegram bot if enabled
                this.initializeTelegramBot();

                // Start Discord bot if enabled
                this.initializeDiscordBot();

                // Start Feishu bot if enabled
                this.initializeFeishuBot();

                // Start heartbeat agent service
                try {
                    this.initializeHeartbeatService();
                } catch (e) {
                    console.error('[HeartbeatService] Init failed:', e);
                }

                // Start cron job service
                try {
                    this.initializeCronService();
                } catch (e) {
                    console.error('[CronService] Init failed:', e);
                }

                // Start thread archiver
                try {
                    this.initializeThreadArchiver();
                } catch (e) {
                    console.error('[ThreadArchiver] Init failed:', e);
                }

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

    /**
     * Reset any threads stuck in isGenerating=true state on startup.
     * This handles crash recovery — if the app was killed during generation,
     * threads would be stuck in "Generating" state forever.
     */
    private resetStuckGenerations(): void {
        try {
            const allThreads = databaseService.getAllThreads();
            let resetCount = 0;
            const threadsToResume: Array<{ id: string; title: string; model?: string }> = [];
            for (const thread of allThreads) {
                if (thread.isGenerating) {
                    databaseService.updateThread(thread.id, { isGenerating: false });
                    resetCount++;
                    console.log(`[StartupRecovery] Reset stuck generation for thread: ${thread.id} ("${thread.title}")`);

                    // Check if this thread had an active tool call (indicates long-running task)
                    const messages = databaseService.getMessagesByThreadId(thread.id);
                    if (messages.length > 0) {
                        const lastMsg = messages[messages.length - 1];
                        const msg = typeof lastMsg.message === 'string' ? JSON.parse(lastMsg.message) : lastMsg.message;
                        const hadActiveTool = msg.parts?.some(
                            (p: Record<string, unknown>) =>
                                typeof p.type === 'string' &&
                                (p.type.startsWith('tool-') || p.type === 'dynamic-tool') &&
                                (p.state === 'input-available' || p.state === 'input-streaming' || p.state === 'output-error')
                        );
                        if (hadActiveTool) {
                            threadsToResume.push({ id: thread.id, title: thread.title || 'Untitled', model: thread.model });
                        }
                    }
                }
            }
            if (resetCount > 0) {
                console.log(`[StartupRecovery] Reset ${resetCount} stuck thread(s), ${threadsToResume.length} eligible for resume`);
            } else {
                console.log('[StartupRecovery] No stuck generations found');
            }

            // Schedule task resumption after server is fully ready (delay to let WS connect)
            if (threadsToResume.length > 0) {
                setTimeout(() => this.resumeInterruptedTasks(threadsToResume), 10_000);
            }
        } catch (error) {
            console.error('[StartupRecovery] Failed to reset stuck generations:', error);
        }
    }

    private resumeInterruptedTasks(threads: Array<{ id: string; title: string; model?: string }>): void {
        for (const thread of threads) {
            try {
                // Get the last few messages for context
                const messages = databaseService.getMessagesByThreadId(thread.id);
                const lastAssistant = [...messages].reverse().find(m => {
                    const msg = typeof m.message === 'string' ? JSON.parse(m.message) : m.message;
                    return msg.role === 'assistant';
                });

                // Extract what the AI was doing
                let taskContext = '';
                if (lastAssistant) {
                    const msg = typeof lastAssistant.message === 'string' ? JSON.parse(lastAssistant.message) : lastAssistant.message;
                    const textParts = (msg.parts || [])
                        .filter((p: Record<string, unknown>) => p.type === 'text')
                        .map((p: Record<string, unknown>) => p.text)
                        .join('\n');
                    const toolParts = (msg.parts || [])
                        .filter((p: Record<string, unknown>) => typeof p.type === 'string' && (p.type as string).startsWith('tool-'))
                        .map((p: Record<string, unknown>) => {
                            const name = (p.type as string).replace('tool-', '');
                            const input = p.input ? JSON.stringify(p.input).substring(0, 200) : '';
                            return `${name}: ${input}`;
                        });
                    if (textParts) taskContext += `Last message: ${textParts.substring(0, 300)}\n`;
                    if (toolParts.length > 0) taskContext += `Last tools: ${toolParts.join('; ').substring(0, 300)}\n`;
                }

                const recoveryMessage = `[System: The app was restarted while you were in the middle of a task. Your previous generation was interrupted.\n${taskContext}\nPlease review what you were doing and continue where you left off. Check the results of any interrupted tool calls — they may have partially completed. If the task is no longer relevant, just acknowledge the interruption.]`;

                // Inject recovery message and trigger generation
                const model = thread.model || undefined;
                // Use HTTP API to trigger generation (self-request)
                const url = `http://127.0.0.1:${this.port}/api/chat/completions`;
                fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        threadId: thread.id,
                        model,
                        message: { role: 'user', parts: [{ type: 'text', text: recoveryMessage }] },
                        source: 'recovery',
                    }),
                })
                    .then(() => {
                        console.log(`[StartupRecovery] Resuming interrupted task in thread: ${thread.id} ("${thread.title}")`);
                    })
                    .catch((err: Error) => {
                        console.error(`[StartupRecovery] Failed to resume thread ${thread.id}:`, err.message);
                    });
            } catch (err) {
                console.error(`[StartupRecovery] Failed to resume thread ${thread.id}:`, err);
            }
        }
    }

    // removed getWsClients - unused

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

        // Stop Telegram bot
        if (this.messageBridge) {
            await this.messageBridge.stop();
            this.messageBridge = null;
        }

        // Stop Discord bot
        if (this.discordBridge) {
            await this.discordBridge.stop();
            this.discordBridge = null;
        }

        // Stop Feishu bot
        if (this.feishuBridge) {
            await this.feishuBridge.stop();
            this.feishuBridge = null;
        }

        // Stop heartbeat and cron services
        this.heartbeatService?.stop();
        this.heartbeatService = null;
        this.cronService?.stop();
        this.cronService = null;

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

    // Thread Labels API (for GTD sidebar mode)
    private async getThreadLabels(_req: express.Request, res: express.Response) {
        try {
            const labels = databaseService.getAllThreadLabels();
            res.json(labels);
        } catch (error) {
            console.error('Error getting thread labels:', error);
            res.status(500).json({ error: 'Failed to get thread labels' });
        }
    }

    private async getThreadLabel(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const label = databaseService.getThreadLabelById(id);

            if (!label) {
                return res.status(404).json({ error: 'Thread label not found' });
            }

            res.json(label);
        } catch (error) {
            console.error('Error getting thread label:', error);
            res.status(500).json({ error: 'Failed to get thread label' });
        }
    }

    private async createThreadLabel(req: express.Request, res: express.Response) {
        try {
            const { name, color } = req.body;

            if (!name || !color) {
                return res.status(400).json({ error: 'Missing required fields: name and color' });
            }

            const newLabel = databaseService.createThreadLabel({ name, color });

            // Broadcast labels update to all connected clients
            this.broadcastSettingsSync('labels_updated', null);

            res.status(201).json(newLabel);
        } catch (error) {
            console.error('Error creating thread label:', error);
            res.status(500).json({ error: 'Failed to create thread label' });
        }
    }

    private async updateThreadLabel(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            const updatedLabel = databaseService.updateThreadLabel(id, updates);

            if (!updatedLabel) {
                return res.status(404).json({ error: 'Thread label not found' });
            }

            // Broadcast labels update to all connected clients
            this.broadcastSettingsSync('labels_updated', null);

            res.json(updatedLabel);
        } catch (error) {
            console.error('Error updating thread label:', error);
            res.status(500).json({ error: 'Failed to update thread label' });
        }
    }

    private async deleteThreadLabel(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deleteThreadLabel(id);

            if (!success) {
                return res.status(404).json({ error: 'Thread label not found' });
            }

            // Broadcast labels update to all connected clients
            this.broadcastSettingsSync('labels_updated', null);

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting thread label:', error);
            res.status(500).json({ error: 'Failed to delete thread label' });
        }
    }

    private async reorderThreadLabels(req: express.Request, res: express.Response) {
        try {
            const { orderedIds } = req.body;

            if (!Array.isArray(orderedIds)) {
                return res.status(400).json({ error: 'orderedIds must be an array' });
            }

            databaseService.reorderThreadLabels(orderedIds);

            // Broadcast labels update to all connected clients
            this.broadcastSettingsSync('labels_updated', null);

            res.json({ success: true });
        } catch (error) {
            console.error('Error reordering thread labels:', error);
            res.status(500).json({ error: 'Failed to reorder thread labels' });
        }
    }

    // Custom Themes API
    private async getCustomThemes(_req: express.Request, res: express.Response) {
        try {
            const themes = databaseService.getAllCustomThemes();
            res.json(themes);
        } catch (error) {
            console.error('Error getting custom themes:', error);
            res.status(500).json({ error: 'Failed to get custom themes' });
        }
    }

    private async getCustomTheme(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const theme = databaseService.getCustomThemeById(id);

            if (!theme) {
                return res.status(404).json({ error: 'Custom theme not found' });
            }

            res.json(theme);
        } catch (error) {
            console.error('Error getting custom theme:', error);
            res.status(500).json({ error: 'Failed to get custom theme' });
        }
    }

    private async createCustomTheme(req: express.Request, res: express.Response) {
        try {
            const { name, displayName, type, base30, base16, basedOn } = req.body;

            if (!name || !displayName || !type || !base30 || !base16) {
                return res.status(400).json({
                    error: 'Missing required fields: name, displayName, type, base30, base16',
                });
            }

            if (type !== 'dark' && type !== 'light') {
                return res.status(400).json({ error: 'type must be "dark" or "light"' });
            }

            // Check for duplicate name
            const existing = databaseService.getCustomThemeByName(name);
            if (existing) {
                return res.status(400).json({ error: 'A custom theme with this name already exists' });
            }

            const newTheme = databaseService.createCustomTheme({
                name,
                displayName,
                type,
                base30,
                base16,
                basedOn,
            });
            res.status(201).json(newTheme);
        } catch (error) {
            console.error('Error creating custom theme:', error);
            res.status(500).json({ error: 'Failed to create custom theme' });
        }
    }

    private async updateCustomTheme(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const updates = req.body;

            // If name is being updated, check for duplicates
            if (updates.name) {
                const existing = databaseService.getCustomThemeByName(updates.name);
                if (existing && existing.id !== id) {
                    return res.status(400).json({ error: 'A custom theme with this name already exists' });
                }
            }

            // Validate type if being updated
            if (updates.type && updates.type !== 'dark' && updates.type !== 'light') {
                return res.status(400).json({ error: 'type must be "dark" or "light"' });
            }

            const updatedTheme = databaseService.updateCustomTheme(id, updates);

            if (!updatedTheme) {
                return res.status(404).json({ error: 'Custom theme not found' });
            }

            res.json(updatedTheme);
        } catch (error) {
            console.error('Error updating custom theme:', error);
            res.status(500).json({ error: 'Failed to update custom theme' });
        }
    }

    private async deleteCustomTheme(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = databaseService.deleteCustomTheme(id);

            if (!success) {
                return res.status(404).json({ error: 'Custom theme not found' });
            }

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting custom theme:', error);
            res.status(500).json({ error: 'Failed to delete custom theme' });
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

                // Migrate OAuth tokens from pending:URL to server name
                const pendingServerId = `pending:${serverConfig.url}`;
                const migrated = databaseService.migrateMCPOAuthToken(pendingServerId, name);
                if (migrated) {
                    console.log(`[MCP] Migrated OAuth tokens from ${pendingServerId} to ${name}`);
                }
            }
            mcpConfig.mcpServers[name] = newConfig;

            // Save config
            mcpClientManager.saveConfig(mcpConfig);

            // Refresh MCP client in the background (don't block the response)
            mcpClientManager.refresh().catch(err => {
                console.error('[MCP] Background refresh failed after adding server:', err);
            });

            // Return immediately with "connecting" status
            res.status(201).json({
                id: name,
                name,
                config: serverConfig,
                enabled: true,
                status: 'connecting',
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
                    const existing = isMCPRemoteConfig(existingConfig) ? existingConfig : { url: '', headers: undefined, transport: undefined };
                    mcpConfig.mcpServers[id] = {
                        url: newConfig.url || existing.url,
                        headers: newConfig.headers ?? existing.headers,
                        transport: newConfig.transport ?? existing.transport,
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

            // Refresh MCP client in the background (don't block the response)
            mcpClientManager.refresh().catch(err => {
                console.error('[MCP] Background refresh failed after updating server:', err);
            });

            // Return immediately with "connecting" status
            res.json({
                id: finalName,
                name: finalName,
                config: mcpConfig.mcpServers[finalName],
                enabled: true,
                status: 'connecting',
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

            // Return immediately, then refresh in the background
            res.status(204).send();

            // Refresh MCP client in the background (don't block the response)
            mcpClientManager.refresh().catch(err => {
                console.error('[MCP] Background refresh failed after deleting server:', err);
            });
        } catch (error) {
            console.error('Error deleting MCP server:', error);
            res.status(500).json({ error: 'Failed to delete MCP server' });
        }
    }

    // Workspace API endpoints
    private async getWorkspaces(req: express.Request, res: express.Response) {
        try {
            const includeHiddenTemporary = req.query.includeHiddenTemporary === 'true';
            const includeWorktrees = req.query.includeWorktrees === 'true';
            const workspacesList = databaseService.getAllWorkspaces({ includeHiddenTemporary, includeWorktrees });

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
            const startTime = Date.now();
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);
            const dbTime = Date.now() - startTime;

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const countStart = Date.now();
            const threadCount = databaseService.getThreadCountByWorkspaceId(workspace.id);
            const countTime = Date.now() - countStart;
            const totalTime = Date.now() - startTime;
            console.log(`[getWorkspace] id=${id} dbTime=${dbTime}ms countTime=${countTime}ms totalTime=${totalTime}ms`);

            res.json({
                ...workspace,
                threadCount,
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
            this.broadcastThreadSync('workspace_created', workspace);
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
            this.broadcastThreadSync('workspace_updated', workspace);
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
            this.broadcastThreadSync('workspace_deleted', { id });
        } catch (error) {
            console.error('Error deleting workspace:', error);
            res.status(500).json({ error: 'Failed to delete workspace' });
        }
    }

    // Workspace file operations for artifact sidebar
    private async getWorkspaceFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const showHiddenFiles = req.query.showHiddenFiles === 'true';
            console.log(`[getWorkspaceFiles] Requested workspace ID: ${id}, showHiddenFiles: ${showHiddenFiles}`);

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
            const fileTree = await buildFileTree(workspace.path, '', { showHiddenFiles });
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

    private async getWorkspaceFileBinary(req: express.Request, res: express.Response) {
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

            const fullPath = path.join(workspace.path, filePath);

            // Security check: ensure path is within workspace
            const resolvedPath = path.resolve(fullPath);
            const resolvedWorkspace = path.resolve(workspace.path);
            if (!resolvedPath.startsWith(resolvedWorkspace + path.sep) && resolvedPath !== resolvedWorkspace) {
                return res.status(403).json({ error: 'Access denied' });
            }

            // Check if file exists
            if (!fs.existsSync(fullPath)) {
                return res.status(404).json({ error: 'File not found' });
            }

            const ext = path.extname(filePath).toLowerCase();
            const mimeTypes: Record<string, string> = {
                // Images
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.jpeg': 'image/jpeg',
                '.gif': 'image/gif',
                '.webp': 'image/webp',
                '.svg': 'image/svg+xml',
                '.ico': 'image/x-icon',
                '.bmp': 'image/bmp',
                '.avif': 'image/avif',
                // PDF
                '.pdf': 'application/pdf',
                // Video
                '.mp4': 'video/mp4',
                '.webm': 'video/webm',
                '.mov': 'video/quicktime',
                '.avi': 'video/x-msvideo',
                '.mkv': 'video/x-matroska',
                '.m4v': 'video/x-m4v',
                '.ogv': 'video/ogg',
                // Audio
                '.mp3': 'audio/mpeg',
                '.wav': 'audio/wav',
                '.ogg': 'audio/ogg',
                '.m4a': 'audio/mp4',
                '.flac': 'audio/flac',
                '.aac': 'audio/aac',
                // Office documents
                '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                '.xls': 'application/vnd.ms-excel',
            };

            const contentType = mimeTypes[ext] || 'application/octet-stream';

            // Get file stats
            const stat = fs.statSync(fullPath);
            const fileSize = stat.size;

            // Support Range requests for PDF.js and media streaming
            res.setHeader('Accept-Ranges', 'bytes');

            const range = req.headers.range;
            if (range) {
                // Parse Range header
                const parts = range.replace(/bytes=/, '').split('-');
                const start = parseInt(parts[0], 10);
                const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
                const chunkSize = end - start + 1;

                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
                res.setHeader('Content-Length', chunkSize);
                res.setHeader('Content-Type', contentType);

                const readStream = fs.createReadStream(fullPath, { start, end });
                readStream.on('error', err => {
                    console.error('Error streaming file:', err);
                    if (!res.headersSent) {
                        res.status(500).json({ error: 'Failed to stream file' });
                    } else {
                        res.end();
                    }
                });
                readStream.pipe(res);
            } else {
                // No Range header, send entire file
                res.setHeader('Content-Type', contentType);
                res.setHeader('Content-Length', fileSize);

                const readStream = fs.createReadStream(fullPath);
                readStream.on('error', err => {
                    console.error('Error streaming file:', err);
                    if (!res.headersSent) {
                        res.status(500).json({ error: 'Failed to stream file' });
                    } else {
                        res.end();
                    }
                });
                readStream.pipe(res);
            }
        } catch (error: any) {
            console.error('Error getting binary file content:', error);
            res.status(500).json({ error: 'Failed to get file content' });
        }
    }

    private async touchWorkspaceFile(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { filePath } = req.body;

            if (!filePath) {
                return res.status(400).json({ error: 'File path is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const result = await touchFile(workspace.path, filePath);
            res.json(result);
        } catch (error: any) {
            if (error.message === 'Path traversal detected') {
                return res.status(403).json({ error: 'Access denied' });
            }
            console.error('Error creating file:', error);
            res.status(500).json({ error: 'Failed to create file' });
        }
    }

    private async createWorkspaceDirectory(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { dirPath } = req.body;

            if (!dirPath) {
                return res.status(400).json({ error: 'Directory path is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const fullPath = path.join(workspace.path, dirPath);

            // Security check: ensure path is within workspace
            const resolvedPath = path.resolve(fullPath);
            const resolvedWorkspacePath = path.resolve(workspace.path);

            if (!resolvedPath.startsWith(resolvedWorkspacePath)) {
                return res.status(403).json({ error: 'Access denied: path traversal detected' });
            }

            await fs.promises.mkdir(fullPath, { recursive: true });
            res.json({ success: true, path: dirPath });
        } catch (error: any) {
            console.error('Error creating directory:', error);
            if (error.code === 'EEXIST') {
                return res.status(409).json({ error: 'Directory already exists' });
            }
            res.status(500).json({ error: 'Failed to create directory' });
        }
    }

    private async renameWorkspaceFile(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { oldPath, newName } = req.body;

            if (!oldPath || !newName) {
                return res.status(400).json({ error: 'Old path and new name are required' });
            }

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const fullOldPath = path.join(workspace.path, oldPath);
            const parentDir = path.dirname(fullOldPath);
            const fullNewPath = path.join(parentDir, newName);

            // Security check: ensure paths are within workspace
            const resolvedOldPath = path.resolve(fullOldPath);
            const resolvedNewPath = path.resolve(fullNewPath);
            const resolvedWorkspacePath = path.resolve(workspace.path);

            if (!resolvedOldPath.startsWith(resolvedWorkspacePath) || !resolvedNewPath.startsWith(resolvedWorkspacePath)) {
                return res.status(403).json({ error: 'Access denied: path traversal detected' });
            }

            await fs.promises.rename(fullOldPath, fullNewPath);
            res.json({ success: true, newPath: path.relative(workspace.path, fullNewPath) });
        } catch (error: any) {
            console.error('Error renaming file:', error);
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'File not found' });
            }
            res.status(500).json({ error: 'Failed to rename file' });
        }
    }

    private async copyWorkspaceFile(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { sourcePath, destinationPath } = req.body;

            if (!sourcePath || !destinationPath) {
                return res.status(400).json({ error: 'Source and destination paths are required' });
            }

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const fullSourcePath = path.join(workspace.path, sourcePath);
            const fullDestPath = path.join(workspace.path, destinationPath);

            // Security check
            const resolvedSourcePath = path.resolve(fullSourcePath);
            const resolvedDestPath = path.resolve(fullDestPath);
            const resolvedWorkspacePath = path.resolve(workspace.path);

            if (!resolvedSourcePath.startsWith(resolvedWorkspacePath) || !resolvedDestPath.startsWith(resolvedWorkspacePath)) {
                return res.status(403).json({ error: 'Access denied: path traversal detected' });
            }

            const stats = await fs.promises.stat(fullSourcePath);
            if (stats.isDirectory()) {
                await fs.promises.cp(fullSourcePath, fullDestPath, { recursive: true });
            } else {
                await fs.promises.copyFile(fullSourcePath, fullDestPath);
            }

            res.json({ success: true, destinationPath });
        } catch (error: any) {
            console.error('Error copying file:', error);
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'Source file not found' });
            }
            res.status(500).json({ error: 'Failed to copy file' });
        }
    }

    private async moveWorkspaceFile(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { sourcePath, destinationPath } = req.body;

            if (!sourcePath || !destinationPath) {
                return res.status(400).json({ error: 'Source and destination paths are required' });
            }

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const fullSourcePath = path.join(workspace.path, sourcePath);
            const fullDestPath = path.join(workspace.path, destinationPath);

            // Security check
            const resolvedSourcePath = path.resolve(fullSourcePath);
            const resolvedDestPath = path.resolve(fullDestPath);
            const resolvedWorkspacePath = path.resolve(workspace.path);

            if (!resolvedSourcePath.startsWith(resolvedWorkspacePath) || !resolvedDestPath.startsWith(resolvedWorkspacePath)) {
                return res.status(403).json({ error: 'Access denied: path traversal detected' });
            }

            await fs.promises.rename(fullSourcePath, fullDestPath);
            res.json({ success: true, destinationPath });
        } catch (error: any) {
            console.error('Error moving file:', error);
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'Source file not found' });
            }
            res.status(500).json({ error: 'Failed to move file' });
        }
    }

    private async deleteWorkspaceFile(req: express.Request, res: express.Response) {
        try {
            const { id, filePath: rawFilePath } = req.params;
            const filePath = Array.isArray(rawFilePath) ? rawFilePath.join('/') : rawFilePath;

            if (!filePath) {
                return res.status(400).json({ error: 'File path is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const fullPath = path.join(workspace.path, filePath);

            // Security check
            const resolvedPath = path.resolve(fullPath);
            const resolvedWorkspacePath = path.resolve(workspace.path);

            if (!resolvedPath.startsWith(resolvedWorkspacePath)) {
                return res.status(403).json({ error: 'Access denied: path traversal detected' });
            }

            const stats = await fs.promises.stat(fullPath);
            if (stats.isDirectory()) {
                await fs.promises.rm(fullPath, { recursive: true });
            } else {
                await fs.promises.unlink(fullPath);
            }

            res.json({ success: true });
        } catch (error: any) {
            console.error('Error deleting file:', error);
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'File not found' });
            }
            res.status(500).json({ error: 'Failed to delete file' });
        }
    }

    // Preview server operations
    private async startPreviewServer(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { entryFile } = req.body || {};
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const info = await previewServerManager.startServer(id, workspace.path, entryFile);
            res.json(info);
        } catch (error: any) {
            console.error('Error starting preview server:', error);
            res.status(500).json({ error: error.message || 'Failed to start preview server' });
        }
    }

    private getPreviewHtmlFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const htmlFiles = previewServerManager.getHtmlFiles(workspace.path);
            res.json({ htmlFiles });
        } catch (error) {
            console.error('Error getting HTML files:', error);
            res.status(500).json({ error: 'Failed to get HTML files' });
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

    // Git operations
    private async getGitStatus(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const shouldFetch = req.query.fetch === 'true';
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // Optionally fetch from remote first to update ahead/behind info
            if (shouldFetch) {
                console.log('[Server] getGitStatus: fetching for', workspace.path);
                try {
                    await gitService.fetch(workspace.path);
                    console.log('[Server] getGitStatus: fetch completed');
                } catch (err) {
                    console.error('[Server] getGitStatus: fetch error:', err);
                    // Ignore fetch errors, still return status
                }
            }

            const status = await gitService.getStatus(workspace.path);
            console.log('[Server] getGitStatus: returning status, ahead=', status.ahead, 'behind=', status.behind);
            res.json(status);
        } catch (error) {
            console.error('Error getting git status:', error);
            res.status(500).json({ error: 'Failed to get git status' });
        }
    }

    private async checkIsGitRepo(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const isRepo = await gitService.isGitRepo(workspace.path);
            res.json({ isGitRepo: isRepo });
        } catch (error) {
            console.error('Error checking git repo:', error);
            res.status(500).json({ error: 'Failed to check git repo' });
        }
    }

    private async initGitRepo(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.initRepo(workspace.path);
            res.json({ success: true });
        } catch (error) {
            console.error('Error initializing git repo:', error);
            res.status(500).json({ error: 'Failed to initialize git repo' });
        }
    }

    private async stageFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { paths } = req.body;

            if (!paths || !Array.isArray(paths)) {
                return res.status(400).json({ error: 'paths array is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.stageFiles(workspace.path, paths);
            res.json({ success: true });
        } catch (error) {
            console.error('Error staging files:', error);
            res.status(500).json({ error: 'Failed to stage files' });
        }
    }

    private async unstageFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { paths } = req.body;

            if (!paths || !Array.isArray(paths)) {
                return res.status(400).json({ error: 'paths array is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.unstageFiles(workspace.path, paths);
            res.json({ success: true });
        } catch (error) {
            console.error('Error unstaging files:', error);
            res.status(500).json({ error: 'Failed to unstage files' });
        }
    }

    private async stageAllFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.stageAll(workspace.path);
            res.json({ success: true });
        } catch (error) {
            console.error('Error staging all files:', error);
            res.status(500).json({ error: 'Failed to stage all files' });
        }
    }

    private async unstageAllFiles(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.unstageAll(workspace.path);
            res.json({ success: true });
        } catch (error) {
            console.error('Error unstaging all files:', error);
            res.status(500).json({ error: 'Failed to unstage all files' });
        }
    }

    private async discardChanges(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { paths } = req.body;

            if (!paths || !Array.isArray(paths)) {
                return res.status(400).json({ error: 'paths array is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.discardChanges(workspace.path, paths);
            res.json({ success: true });
        } catch (error) {
            console.error('Error discarding changes:', error);
            res.status(500).json({ error: 'Failed to discard changes' });
        }
    }

    private async getGitDiff(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { path: filePath, staged } = req.query;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const diff = await gitService.getDiff(workspace.path, filePath as string | undefined, staged === 'true');
            res.json({ diff });
        } catch (error) {
            console.error('Error getting git diff:', error);
            res.status(500).json({ error: 'Failed to get git diff' });
        }
    }

    private async getGitDiffStats(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const stats = await gitService.getDiffStats(workspace.path);
            res.json(stats);
        } catch (error) {
            console.error('Error getting git diff stats:', error);
            res.status(500).json({ error: 'Failed to get git diff stats' });
        }
    }

    private async createGitCommit(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { message } = req.body;

            if (!message || typeof message !== 'string') {
                return res.status(400).json({ error: 'Commit message is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const commit = await gitService.commit(workspace.path, message);
            res.json(commit);
        } catch (error: any) {
            console.error('Error creating git commit:', error);
            res.status(500).json({ error: error.message || 'Failed to create commit' });
        }
    }

    private async getGitLog(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { limit = '50', skip = '0' } = req.query;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const commits = await gitService.getLog(workspace.path, parseInt(limit as string, 10), parseInt(skip as string, 10));
            res.json({ commits });
        } catch (error) {
            console.error('Error getting git log:', error);
            res.status(500).json({ error: 'Failed to get git log' });
        }
    }

    private async getGitCommitDetail(req: express.Request, res: express.Response) {
        try {
            const { id, hash } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const detail = await gitService.getCommitDetail(workspace.path, hash);
            res.json(detail);
        } catch (error) {
            console.error('Error getting commit detail:', error);
            res.status(500).json({ error: 'Failed to get commit detail' });
        }
    }

    private async getGitBranches(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const branches = await gitService.getBranches(workspace.path);
            res.json({ branches });
        } catch (error) {
            console.error('Error getting git branches:', error);
            res.status(500).json({ error: 'Failed to get git branches' });
        }
    }

    private async checkoutGitBranch(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { branch } = req.body;

            if (!branch || typeof branch !== 'string') {
                return res.status(400).json({ error: 'Branch name is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.checkout(workspace.path, branch);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error checking out branch:', error);
            res.status(500).json({ error: error.message || 'Failed to checkout branch' });
        }
    }

    private async createGitBranch(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { name, checkout = true } = req.body;

            if (!name || typeof name !== 'string') {
                return res.status(400).json({ error: 'Branch name is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.createBranch(workspace.path, name, checkout);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error creating branch:', error);
            res.status(500).json({ error: error.message || 'Failed to create branch' });
        }
    }

    private async deleteGitBranch(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { name, force = false } = req.body;

            if (!name || typeof name !== 'string') {
                return res.status(400).json({ error: 'Branch name is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.deleteBranch(workspace.path, name, force);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error deleting branch:', error);
            res.status(500).json({ error: error.message || 'Failed to delete branch' });
        }
    }

    private async getGitRemotes(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const remotes = await gitService.getRemotes(workspace.path);
            res.json({ remotes });
        } catch (error) {
            console.error('Error getting git remotes:', error);
            res.status(500).json({ error: 'Failed to get git remotes' });
        }
    }

    private async gitPush(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { remote, branch, setUpstream = false } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.push(workspace.path, remote, branch, setUpstream);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error pushing:', error);
            res.status(500).json({ error: error.message || 'Failed to push' });
        }
    }

    private async gitPull(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { remote, branch } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.pull(workspace.path, remote, branch);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error pulling:', error);
            res.status(500).json({ error: error.message || 'Failed to pull' });
        }
    }

    private async gitFetch(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { remote, prune = false } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.fetch(workspace.path, remote, prune);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error fetching:', error);
            res.status(500).json({ error: error.message || 'Failed to fetch' });
        }
    }

    private async getGitStashes(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const stashes = await gitService.getStashes(workspace.path);
            res.json({ stashes });
        } catch (error) {
            console.error('Error getting stashes:', error);
            res.status(500).json({ error: 'Failed to get stashes' });
        }
    }

    private async gitStashPush(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { message } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.stashPush(workspace.path, message);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error pushing to stash:', error);
            res.status(500).json({ error: error.message || 'Failed to push to stash' });
        }
    }

    private async gitStashPop(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { index } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.stashPop(workspace.path, index);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error popping stash:', error);
            res.status(500).json({ error: error.message || 'Failed to pop stash' });
        }
    }

    private async gitStashApply(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { index } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.stashApply(workspace.path, index);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error applying stash:', error);
            res.status(500).json({ error: error.message || 'Failed to apply stash' });
        }
    }

    private async gitStashDrop(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { index } = req.body;

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.stashDrop(workspace.path, index);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error dropping stash:', error);
            res.status(500).json({ error: error.message || 'Failed to drop stash' });
        }
    }

    private async generateCommitMessage(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // Get tool model for LLM
            const toolModelResult = await getEffectiveToolModel();
            if (!toolModelResult.model) {
                return res.status(400).json({ error: 'No tool model configured. Please configure a model in settings.' });
            }

            const parsedToolModel = parseModelString(toolModelResult.model);
            if (!parsedToolModel) {
                return res.status(400).json({ error: 'Invalid tool model format' });
            }

            const { providerId, modelId } = parsedToolModel;

            // Get AI model (handles both database and plugin providers)
            const aiModel = await getAIModelByProviderId(providerId, modelId);
            if (!aiModel) {
                return res.status(400).json({ error: 'Tool model provider not found, disabled, or not authenticated' });
            }

            // Get staged diff
            const diff = await gitService.getDiff(workspace.path, undefined, true);
            if (!diff || diff.trim().length === 0) {
                return res.status(400).json({ error: 'No staged changes to generate commit message for' });
            }

            // Limit diff size to avoid token limits
            const maxDiffLength = 8000;
            const truncatedDiff = diff.length > maxDiffLength ? diff.substring(0, maxDiffLength) + '\n\n... (diff truncated)' : diff;

            const result = await generateText({
                model: aiModel,
                messages: [
                    {
                        role: 'system',
                        content: `You are a helpful assistant that generates concise git commit messages following the Conventional Commits specification.

Format: <type>(<optional scope>): <description>

Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert

Rules:
- Use imperative mood ("add" not "added")
- Keep the first line under 72 characters
- Be specific but concise
- Do NOT include quotes around the message
- Do NOT include any explanation, just output the commit message directly
- If changes span multiple areas, focus on the most significant change`,
                    },
                    {
                        role: 'user',
                        content: `Generate a conventional commit message for these staged changes:\n\n${truncatedDiff}`,
                    },
                ],
            });

            const message = result.text.trim().replace(/^["']|["']$/g, '');
            res.json({ message });
        } catch (error: any) {
            console.error('Error generating commit message:', error);
            res.status(500).json({ error: error.message || 'Failed to generate commit message' });
        }
    }

    // Git worktree operations
    private async getGitWorktrees(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const worktrees = await gitService.getWorktrees(workspace.path);
            res.json({ worktrees });
        } catch (error: any) {
            console.error('Error getting git worktrees:', error);
            res.status(500).json({ error: error.message || 'Failed to get git worktrees' });
        }
    }

    private async createGitWorktree(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { branch, path: targetPath, createBranch = true, useWorktrunk = false, runSetup = true } = req.body;

            if (!branch) {
                return res.status(400).json({ error: 'Branch name is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            let worktreePath: string;
            let worktreeBranch: string;

            if (useWorktrunk) {
                // Use worktrunk CLI if available
                const wtStatus = await worktrunkService.detectWorktrunk();
                if (wtStatus.isInstalled) {
                    const wtResult = await worktrunkService.wtCreateWorktree(workspace.path, branch);
                    worktreePath = wtResult.path;
                    worktreeBranch = wtResult.branch;
                } else {
                    // Fall back to native git worktree
                    const result = await gitService.createWorktree(workspace.path, branch, targetPath, createBranch);
                    worktreePath = result.path;
                    worktreeBranch = result.branch;
                }
            } else {
                // Use native git worktree
                const result = await gitService.createWorktree(workspace.path, branch, targetPath, createBranch);
                worktreePath = result.path;
                worktreeBranch = result.branch;
            }

            // Create a linked workspace entry for this worktree
            const now = new Date().toISOString();
            const worktreeName = `${workspace.name} (${worktreeBranch})`;
            const newWorkspace = databaseService.createWorkspace({
                path: worktreePath,
                name: worktreeName,
                isTemporary: false,
                showInList: true,
                isWorktree: true,
                parentWorkspaceId: id,
                worktreeBranch: worktreeBranch,
                createdAt: now,
                updatedAt: now,
            });

            // Run dependency setup if requested
            let setupResult: worktrunkService.DependencySetupResult | null = null;
            if (runSetup) {
                setupResult = await worktrunkService.runDependencySetup(worktreePath);
            }

            res.json({
                workspace: newWorkspace,
                worktreePath,
                branch: worktreeBranch,
                setupResult,
            });
        } catch (error: any) {
            console.error('Error creating git worktree:', error);
            res.status(500).json({ error: error.message || 'Failed to create git worktree' });
        }
    }

    private async deleteGitWorktree(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { worktreePath, force = false, deleteWorkspace: deleteWorkspaceEntry = true } = req.body;

            if (!worktreePath) {
                return res.status(400).json({ error: 'Worktree path is required' });
            }

            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // Delete the git worktree
            await gitService.deleteWorktree(workspace.path, worktreePath, force);

            // Delete the linked workspace entry if requested
            if (deleteWorkspaceEntry) {
                // Find workspace with this path and parentWorkspaceId
                const allWorkspaces = databaseService.getAllWorkspaces({ includeHiddenTemporary: true });
                const worktreeWorkspace = allWorkspaces.find(w => w.path === worktreePath && w.parentWorkspaceId === id);
                if (worktreeWorkspace) {
                    databaseService.deleteWorkspace(worktreeWorkspace.id);
                }
            }

            res.json({ success: true });
        } catch (error: any) {
            console.error('Error deleting git worktree:', error);
            res.status(500).json({ error: error.message || 'Failed to delete git worktree' });
        }
    }

    // GitHub workflow operations
    private async getGitHubStatus(_req: express.Request, res: express.Response) {
        try {
            // Use a temp directory for checking gh status
            const cwd = process.cwd();
            const status = await githubService.checkGitHubStatus(cwd);
            res.json(status);
        } catch (error: any) {
            console.error('Error getting GitHub status:', error);
            res.status(500).json({ error: error.message || 'Failed to get GitHub status' });
        }
    }

    private async getWorkspacePR(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const workspace = databaseService.getWorkspaceById(id);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // If we have a stored PR number, get its current status
            if (workspace.prNumber) {
                try {
                    const prInfo = await githubService.getPRStatus(workspace.path, workspace.prNumber);
                    // Update stored state if changed
                    if (prInfo.state !== workspace.prState) {
                        databaseService.updateWorkspace(id, { prState: prInfo.state });
                    }
                    res.json(prInfo);
                } catch {
                    // PR might have been deleted, clear stored info
                    databaseService.updateWorkspace(id, {
                        prNumber: null,
                        prUrl: null,
                        prState: null,
                        prBaseBranch: null,
                    });
                    res.json(null);
                }
            } else if (workspace.worktreeBranch) {
                // Try to find PR by branch
                const prInfo = await githubService.getPRForBranch(workspace.path, workspace.worktreeBranch);
                if (prInfo) {
                    // Store the PR info
                    databaseService.updateWorkspace(id, {
                        prNumber: prInfo.number,
                        prUrl: prInfo.url,
                        prState: prInfo.state,
                        prBaseBranch: prInfo.baseRefName,
                    });
                }
                res.json(prInfo);
            } else {
                res.json(null);
            }
        } catch (error: any) {
            console.error('Error getting workspace PR:', error);
            res.status(500).json({ error: error.message || 'Failed to get workspace PR' });
        }
    }

    private async createWorkspacePR(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { title, body, baseBranch, draft } = req.body;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!workspace.worktreeBranch) {
                return res.status(400).json({ error: 'Workspace is not a worktree' });
            }

            // Check if there are unpushed commits
            const hasUnpushed = await githubService.hasUnpushedCommits(workspace.path, workspace.worktreeBranch);
            if (hasUnpushed) {
                // Push the branch first
                const pushResult = await githubService.pushBranch(workspace.path, workspace.worktreeBranch);
                if (!pushResult.success) {
                    return res.status(400).json({ error: `Failed to push branch: ${pushResult.error}` });
                }
            }

            // Create the PR
            const prInfo = await githubService.createPR(workspace.path, {
                title: title || `[${workspace.worktreeBranch}] Changes from Alma`,
                body,
                baseBranch,
                draft,
            });

            // Store PR info in workspace
            databaseService.updateWorkspace(id, {
                prNumber: prInfo.number,
                prUrl: prInfo.url,
                prState: prInfo.state,
                prBaseBranch: prInfo.baseRefName,
            });

            res.json(prInfo);
        } catch (error: any) {
            console.error('Error creating workspace PR:', error);
            res.status(500).json({ error: error.message || 'Failed to create PR' });
        }
    }

    private async mergeWorkspacePR(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { method = 'squash' } = req.body;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!workspace.prNumber) {
                return res.status(400).json({ error: 'No PR associated with this workspace' });
            }

            const result = await githubService.mergePR(workspace.path, workspace.prNumber, method);

            if (result.success) {
                // Update PR state
                databaseService.updateWorkspace(id, { prState: 'MERGED' });
            }

            res.json(result);
        } catch (error: any) {
            console.error('Error merging workspace PR:', error);
            res.status(500).json({ error: error.message || 'Failed to merge PR' });
        }
    }

    private async closeWorkspacePR(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!workspace.prNumber) {
                return res.status(400).json({ error: 'No PR associated with this workspace' });
            }

            const result = await githubService.closePR(workspace.path, workspace.prNumber);

            if (result.success) {
                // Update PR state
                databaseService.updateWorkspace(id, { prState: 'CLOSED' });
            }

            res.json(result);
        } catch (error: any) {
            console.error('Error closing workspace PR:', error);
            res.status(500).json({ error: error.message || 'Failed to close PR' });
        }
    }

    private async refreshWorkspacePRStatus(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!workspace.prNumber) {
                return res.status(400).json({ error: 'No PR associated with this workspace' });
            }

            const prInfo = await githubService.getPRStatus(workspace.path, workspace.prNumber);

            // Update stored state if changed
            if (prInfo.state !== workspace.prState) {
                databaseService.updateWorkspace(id, { prState: prInfo.state });
            }

            res.json(prInfo);
        } catch (error: any) {
            console.error('Error refreshing PR status:', error);
            res.status(500).json({ error: error.message || 'Failed to refresh PR status' });
        }
    }

    private async getCILogs(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!workspace.prNumber) {
                return res.status(400).json({ error: 'No PR associated with this workspace' });
            }

            const result = await githubService.getFailedCILogs(workspace.path, workspace.prNumber);

            if (result.error) {
                return res.status(500).json({ error: result.error });
            }

            // Write logs to a markdown file in the workspace
            const fs = await import('fs/promises');
            const path = await import('path');
            const attachmentsDir = '.alma-attachments';
            const logsDir = path.join(workspace.path, attachmentsDir, 'ci-logs');
            const logsFile = path.join(logsDir, `ci-failure-pr-${workspace.prNumber}.md`);

            // Ensure directory exists
            await fs.mkdir(logsDir, { recursive: true });

            // Add .alma-attachments to .gitignore if not already present
            const gitignorePath = path.join(workspace.path, '.gitignore');
            try {
                let gitignoreContent = '';
                try {
                    gitignoreContent = await fs.readFile(gitignorePath, 'utf-8');
                } catch {
                    // .gitignore doesn't exist yet
                }
                if (!gitignoreContent.includes(attachmentsDir)) {
                    const newLine = gitignoreContent.endsWith('\n') || gitignoreContent === '' ? '' : '\n';
                    await fs.writeFile(gitignorePath, `${gitignoreContent}${newLine}${attachmentsDir}/\n`, 'utf-8');
                }
            } catch (err) {
                console.warn('Failed to update .gitignore:', err);
            }

            // Write the markdown file
            const markdown = `# CI Failure Logs for PR #${workspace.prNumber}

**Run ID:** ${result.runId || 'Unknown'}
**Generated:** ${new Date().toISOString()}

## Failed Job Logs

\`\`\`
${result.logs}
\`\`\`
`;
            await fs.writeFile(logsFile, markdown, 'utf-8');

            res.json({
                logs: result.logs,
                runId: result.runId,
                filePath: logsFile,
            });
        } catch (error: any) {
            console.error('Error getting CI logs:', error);
            res.status(500).json({ error: error.message || 'Failed to get CI logs' });
        }
    }

    // Git rebase and conflict resolution operations
    private async getRebaseStatus(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const inProgress = await gitService.isRebaseInProgress(workspace.path);
            const progress = inProgress ? await gitService.getRebaseProgress(workspace.path) : null;

            res.json({ inProgress, progress });
        } catch (error: any) {
            console.error('Error getting rebase status:', error);
            res.status(500).json({ error: error.message || 'Failed to get rebase status' });
        }
    }

    private async startRebase(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { onto } = req.body;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // Default to rebasing onto origin/main or origin/master
            let rebaseOnto = onto;
            if (!rebaseOnto) {
                const remote = await gitService.getDefaultRemote(workspace.path);
                const defaultBranch = remote ? await gitService.getRemoteDefaultBranch(workspace.path, remote) : null;
                rebaseOnto = remote && defaultBranch ? `${remote}/${defaultBranch}` : 'origin/main';

                // Fetch first to get latest
                if (remote) {
                    await gitService.fetch(workspace.path, remote);
                }
            }

            const result = await gitService.rebase(workspace.path, rebaseOnto);
            res.json(result);
        } catch (error: any) {
            console.error('Error starting rebase:', error);
            res.status(500).json({ error: error.message || 'Failed to start rebase' });
        }
    }

    private async continueRebase(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const result = await gitService.continueRebase(workspace.path);
            res.json(result);
        } catch (error: any) {
            console.error('Error continuing rebase:', error);
            res.status(500).json({ error: error.message || 'Failed to continue rebase' });
        }
    }

    private async abortRebase(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            await gitService.abortRebase(workspace.path);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error aborting rebase:', error);
            res.status(500).json({ error: error.message || 'Failed to abort rebase' });
        }
    }

    private async getConflicts(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const conflicts = await gitService.getConflictedFiles(workspace.path);
            res.json({ conflicts });
        } catch (error: any) {
            console.error('Error getting conflicts:', error);
            res.status(500).json({ error: error.message || 'Failed to get conflicts' });
        }
    }

    private async resolveConflict(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { filePath, content } = req.body;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!filePath || content === undefined) {
                return res.status(400).json({ error: 'filePath and content are required' });
            }

            await gitService.resolveConflict(workspace.path, filePath, content);
            res.json({ success: true });
        } catch (error: any) {
            console.error('Error resolving conflict:', error);
            res.status(500).json({ error: error.message || 'Failed to resolve conflict' });
        }
    }

    private async resolveConflictWithAI(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { filePath, context } = req.body;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // Get the conflicted file
            const conflicts = await gitService.getConflictedFiles(workspace.path);
            const conflictedFile = conflicts.find(c => c.path === filePath);

            if (!conflictedFile) {
                return res.status(404).json({ error: 'Conflict not found for the specified file' });
            }

            // Resolve with AI
            const result = await conflictResolver.resolveConflictWithAI(conflictedFile, {
                ...context,
                branchName: workspace.worktreeBranch || undefined,
            });

            // Apply the resolution
            await gitService.resolveConflict(workspace.path, filePath, result.resolvedContent);

            res.json(result);
        } catch (error: any) {
            console.error('Error resolving conflict with AI:', error);
            res.status(500).json({ error: error.message || 'Failed to resolve conflict with AI' });
        }
    }

    private async resolveAllConflictsWithAI(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { context } = req.body;

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            // Get all conflicted files
            const conflicts = await gitService.getConflictedFiles(workspace.path);

            if (conflicts.length === 0) {
                return res.json({ results: [], message: 'No conflicts to resolve' });
            }

            // Resolve all with AI
            const results = await conflictResolver.resolveAllConflictsWithAI(conflicts, {
                ...context,
                branchName: workspace.worktreeBranch || undefined,
            });

            // Apply all resolutions
            for (const result of results) {
                if (result.confidence !== 'low' || !result.resolvedContent.includes('<<<<<<<')) {
                    await gitService.resolveConflict(workspace.path, result.filePath, result.resolvedContent);
                }
            }

            res.json({ results });
        } catch (error: any) {
            console.error('Error resolving all conflicts with AI:', error);
            res.status(500).json({ error: error.message || 'Failed to resolve conflicts with AI' });
        }
    }

    private async cleanupWorktreeAfterMerge(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { action } = req.body; // 'keep' | 'delete' | 'archive'

            const workspace = databaseService.getWorkspaceById(id);
            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            if (!workspace.isWorktree || !workspace.parentWorkspaceId) {
                return res.status(400).json({ error: 'Workspace is not a worktree' });
            }

            if (action === 'keep') {
                // Just clear the PR info
                databaseService.updateWorkspace(id, {
                    prNumber: null,
                    prUrl: null,
                    prState: null,
                    prBaseBranch: null,
                });
                return res.json({ success: true, action: 'keep' });
            }

            const parentWorkspace = databaseService.getWorkspaceById(workspace.parentWorkspaceId);

            if (action === 'delete' || action === 'archive') {
                // Get threads BEFORE deleting workspace (foreign key sets workspaceId to null on delete)
                const threads = action === 'archive' ? databaseService.getThreadsByWorkspaceId(id) : [];

                // Delete the git worktree
                if (parentWorkspace) {
                    try {
                        await gitService.deleteWorktree(parentWorkspace.path, workspace.path, true);
                    } catch (e) {
                        console.error('Failed to delete git worktree:', e);
                    }
                }

                // Delete the workspace entry
                databaseService.deleteWorkspace(id);

                if (action === 'archive') {
                    // Archive (delete) threads associated with this workspace
                    for (const thread of threads) {
                        databaseService.deleteThread(thread.id);

                        // Clean up diff stats cache
                        databaseService.deleteThreadDiffStatsCache(thread.id);

                        // Clean up any ACP sessions associated with this thread
                        acpSessionManager.cleanupSession(thread.id).catch(error => {
                            console.error('[ACP] Error cleaning up sessions for deleted thread:', error);
                        });

                        // Notify frontend so sidebar updates immediately
                        this.broadcastThreadSync('thread_deleted', { id: thread.id });
                    }
                }

                return res.json({ success: true, action });
            }

            res.status(400).json({ error: 'Invalid action. Must be keep, delete, or archive' });
        } catch (error: any) {
            console.error('Error cleaning up worktree:', error);
            res.status(500).json({ error: error.message || 'Failed to cleanup worktree' });
        }
    }

    private async getWorktrunkStatus(_req: express.Request, res: express.Response) {
        try {
            const status = await worktrunkService.detectWorktrunk();
            res.json(status);
        } catch (error: any) {
            console.error('Error getting worktrunk status:', error);
            res.status(500).json({ error: error.message || 'Failed to get worktrunk status' });
        }
    }

    private async installWorktrunkRoute(req: express.Request, res: express.Response) {
        try {
            const { version, forceReinstall } = req.body as { version?: string; forceReinstall?: boolean };
            const status = await worktrunkService.installWorktrunk({ version, forceReinstall });
            res.json(status);
        } catch (error: any) {
            console.error('Error installing worktrunk:', error);
            res.status(500).json({ error: error.message || 'Failed to install worktrunk' });
        }
    }

    // Terminal operations
    private createTerminal(req: express.Request, res: express.Response) {
        try {
            const { workspaceId, name } = req.body;

            if (!workspaceId) {
                return res.status(400).json({ error: 'workspaceId is required' });
            }

            const workspace = databaseService.getWorkspaceById(workspaceId);

            if (!workspace) {
                return res.status(404).json({ error: 'Workspace not found' });
            }

            const sessionId = terminalManager.createSession(workspaceId, workspace.path, name);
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

    private getTerminalSessions(req: express.Request, res: express.Response) {
        try {
            const { workspaceId } = req.query;
            const allSessions = workspaceId ? terminalManager.getSessionsByWorkspace(workspaceId as string) : terminalManager.getAllSessions();
            const sessions = allSessions.map(s => ({
                id: s.id,
                workspaceId: s.workspaceId,
                name: s.name,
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

    private getMCPClientResources(_req: express.Request, res: express.Response) {
        try {
            const allResources = mcpClientManager.getAllResources();
            // Format for frontend consumption
            const resources = allResources.map(({ serverName, resource }) => ({
                id: `${toDnsFormat(serverName)}__${encodeURIComponent(resource.uri)}`,
                serverName,
                uri: resource.uri,
                name: resource.name,
                title: resource.title,
                description: resource.description,
                mimeType: resource.mimeType,
                size: resource.size,
                annotations: resource.annotations,
            }));
            res.json({ resources });
        } catch (error) {
            console.error('Error getting MCP client resources:', error);
            res.status(500).json({ error: 'Failed to get MCP client resources' });
        }
    }

    private getMCPServerResources(req: express.Request, res: express.Response) {
        try {
            const { serverName } = req.params;
            const resources = mcpClientManager.getServerResources(serverName);
            res.json({ resources });
        } catch (error) {
            console.error('Error getting MCP server resources:', error);
            res.status(500).json({ error: 'Failed to get MCP server resources' });
        }
    }

    private getMCPResourceTemplates(_req: express.Request, res: express.Response) {
        try {
            const allTemplates = mcpClientManager.getAllResourceTemplates();
            // Format for frontend consumption
            const templates = allTemplates.map(({ serverName, template }) => ({
                id: `${toDnsFormat(serverName)}__${encodeURIComponent(template.uriTemplate)}`,
                serverName,
                uriTemplate: template.uriTemplate,
                name: template.name,
                title: template.title,
                description: template.description,
                mimeType: template.mimeType,
                annotations: template.annotations,
            }));
            res.json({ templates });
        } catch (error) {
            console.error('Error getting MCP resource templates:', error);
            res.status(500).json({ error: 'Failed to get MCP resource templates' });
        }
    }

    private async readMCPResource(req: express.Request, res: express.Response) {
        try {
            const { serverName, uri } = req.body;
            if (!serverName || !uri) {
                res.status(400).json({ error: 'serverName and uri are required' });
                return;
            }

            const content = await mcpClientManager.readResource(serverName, uri);
            res.json({ content });
        } catch (error) {
            console.error('Error reading MCP resource:', error);
            res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to read MCP resource' });
        }
    }

    private async subscribeMCPResource(req: express.Request, res: express.Response) {
        try {
            const { serverName, uri } = req.body;
            if (!serverName || !uri) {
                res.status(400).json({ error: 'serverName and uri are required' });
                return;
            }

            await mcpClientManager.subscribeResource(serverName, uri);
            res.json({ success: true });
        } catch (error) {
            console.error('Error subscribing to MCP resource:', error);
            res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to subscribe to MCP resource' });
        }
    }

    private async unsubscribeMCPResource(req: express.Request, res: express.Response) {
        try {
            const { serverName, uri } = req.body;
            if (!serverName || !uri) {
                res.status(400).json({ error: 'serverName and uri are required' });
                return;
            }

            await mcpClientManager.unsubscribeResource(serverName, uri);
            res.json({ success: true });
        } catch (error) {
            console.error('Error unsubscribing from MCP resource:', error);
            res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to unsubscribe from MCP resource' });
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

    // MCP OAuth API methods
    private async handleMCPOAuthCallback(req: express.Request, res: express.Response) {
        try {
            const { code, error, state } = req.query;

            console.log('[MCP OAuth] Callback received:', { code: !!code, error, state });

            if (!state || typeof state !== 'string') {
                res.status(400).send(this.renderOAuthCallbackPage(false, 'Missing state parameter'));
                return;
            }

            // Delegate to OAuth manager
            const handled = mcpOAuthManager.handleOAuthCallback(state, typeof code === 'string' ? code : null, typeof error === 'string' ? error : null);

            if (!handled) {
                res.status(400).send(this.renderOAuthCallbackPage(false, 'Unknown authorization request'));
                return;
            }

            if (error) {
                res.send(this.renderOAuthCallbackPage(false, `Authorization failed: ${error}`));
            } else {
                res.send(this.renderOAuthCallbackPage(true, 'Authorization successful! You can close this window.'));
            }
        } catch (err) {
            console.error('[MCP OAuth] Callback error:', err);
            res.status(500).send(this.renderOAuthCallbackPage(false, 'Internal server error'));
        }
    }

    private renderOAuthCallbackPage(success: boolean, message: string): string {
        const successIcon = `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
            <polyline points="22 4 12 14.01 9 11.01"></polyline>
        </svg>`;
        const errorIcon = `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="15" y1="9" x2="9" y2="15"></line>
            <line x1="9" y1="9" x2="15" y2="15"></line>
        </svg>`;

        return `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Alma - OAuth ${success ? 'Success' : 'Error'}</title>
    <style>
        :root {
            --background: #ffffff;
            --foreground: #1a1a1a;
            --card: #ffffff;
            --card-border: #e2e8f0;
            --primary: #7299a0;
            --muted: #64748b;
            --success: #5ba692;
            --error: #dc6b6b;
        }

        @media (prefers-color-scheme: dark) {
            :root {
                --background: #282c34;
                --foreground: #dcdfe4;
                --card: #21252b;
                --card-border: #3e4451;
                --primary: #61afef;
                --muted: #8b92a4;
                --success: #98c379;
                --error: #e06c75;
            }
        }

        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'SF Pro Display', Roboto, 'Helvetica Neue', sans-serif;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            background: var(--background);
            color: var(--foreground);
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
        }

        .container {
            text-align: center;
            padding: 48px 56px;
            background: var(--card);
            border: 1px solid var(--card-border);
            border-radius: 16px;
            box-shadow: 0 4px 24px rgba(0, 0, 0, 0.06);
            max-width: 400px;
            animation: fadeIn 0.4s ease-out;
        }

        @media (prefers-color-scheme: dark) {
            .container {
                box-shadow: 0 4px 24px rgba(0, 0, 0, 0.2);
            }
        }

        @keyframes fadeIn {
            from {
                opacity: 0;
                transform: translateY(8px);
            }
            to {
                opacity: 1;
                transform: translateY(0);
            }
        }

        .icon {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 72px;
            height: 72px;
            border-radius: 50%;
            margin-bottom: 24px;
            color: ${success ? 'var(--success)' : 'var(--error)'};
            background: ${success ? 'rgba(91, 166, 146, 0.1)' : 'rgba(224, 108, 117, 0.1)'};
        }

        @media (prefers-color-scheme: dark) {
            .icon {
                background: ${success ? 'rgba(152, 195, 121, 0.12)' : 'rgba(224, 108, 117, 0.12)'};
            }
        }

        h1 {
            font-size: 20px;
            font-weight: 600;
            margin-bottom: 8px;
            letter-spacing: -0.01em;
            color: var(--foreground);
        }

        p {
            font-size: 14px;
            color: var(--muted);
            line-height: 1.5;
        }

        .brand {
            margin-top: 32px;
            padding-top: 24px;
            border-top: 1px solid var(--card-border);
        }

        .brand-name {
            font-size: 13px;
            font-weight: 500;
            color: var(--muted);
            letter-spacing: 0.02em;
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="icon">${success ? successIcon : errorIcon}</div>
        <h1>${success ? 'Authorization Successful' : 'Authorization Failed'}</h1>
        <p>${message}</p>
        <div class="brand">
            <span class="brand-name">Alma</span>
        </div>
    </div>
    <script>
        setTimeout(() => window.close(), 2500);
    </script>
</body>
</html>`;
    }

    private async getMCPOAuthStatus(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const status = mcpOAuthManager.getOAuthStatus(id);
            res.json(status);
        } catch (error) {
            console.error('[MCP OAuth] Error getting status:', error);
            res.status(500).json({ error: 'Failed to get OAuth status' });
        }
    }

    private async revokeMCPOAuth(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            mcpOAuthManager.revokeOAuth(id);
            res.json({ success: true });
        } catch (error) {
            console.error('[MCP OAuth] Error revoking OAuth:', error);
            res.status(500).json({ error: 'Failed to revoke OAuth' });
        }
    }

    // Skills API methods
    private async getSkills(req: express.Request, res: express.Response) {
        try {
            const workspacePath = req.query.workspacePath as string | undefined;
            // Always reload skills fresh from disk
            await skillsManager.loadSkills(workspacePath);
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

            // Broadcast skill update to all connected clients
            this.broadcastSkillsSync('skill_updated', skill);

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

            // Broadcast skill deletion to all connected clients
            this.broadcastSkillsSync('skill_deleted', { id });

            res.status(204).send();
        } catch (error) {
            console.error('Error deleting skill:', error);
            res.status(500).json({ error: 'Failed to delete skill' });
        }
    }

    private async refreshSkills(req: express.Request, res: express.Response) {
        try {
            const { workspacePath } = req.body as { workspacePath?: string };
            const skills = await skillsManager.refresh(workspacePath);

            // Broadcast skills refresh to all connected clients
            this.broadcastSkillsSync('skills_refreshed', skills);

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

    // ========================================================================
    // Plugin API Handlers
    // ========================================================================

    private async getPlugins(_req: express.Request, res: express.Response) {
        try {
            const plugins = pluginManager.getAllPlugins();
            res.json(plugins);
        } catch (error) {
            console.error('Error getting plugins:', error);
            res.status(500).json({ error: 'Failed to get plugins' });
        }
    }

    private async getPlugin(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const plugin = pluginManager.getPluginById(id);
            if (!plugin) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }
            res.json(plugin);
        } catch (error) {
            console.error('Error getting plugin:', error);
            res.status(500).json({ error: 'Failed to get plugin' });
        }
    }

    private async installPlugin(req: express.Request, res: express.Response) {
        try {
            const { sourcePath, source = 'global' } = req.body;

            if (!sourcePath) {
                res.status(400).json({ error: 'sourcePath is required' });
                return;
            }

            const plugin = await pluginManager.installPlugin(sourcePath, source);

            // Broadcast plugin installation
            this.broadcastPluginsSync('plugin_installed', plugin);

            // Also broadcast provider sync to refresh models list (plugin may have providers)
            this.broadcastProviderSync('provider_updated', {});

            res.status(201).json(plugin);
        } catch (error) {
            console.error('Error installing plugin:', error);
            const message = error instanceof Error ? error.message : 'Failed to install plugin';
            res.status(400).json({ error: message });
        }
    }

    private async uninstallPlugin(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = await pluginManager.uninstallPlugin(id);

            if (!success) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }

            // Broadcast plugin uninstallation
            this.broadcastPluginsSync('plugin_uninstalled', { id });

            // Also broadcast provider sync to refresh models list (plugin may have providers)
            this.broadcastProviderSync('provider_deleted', { id });

            res.status(204).send();
        } catch (error) {
            console.error('Error uninstalling plugin:', error);
            res.status(500).json({ error: 'Failed to uninstall plugin' });
        }
    }

    private async enablePlugin(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = await pluginManager.enablePlugin(id);

            if (!success) {
                res.status(404).json({ error: 'Plugin not found or failed to enable' });
                return;
            }

            const plugin = pluginManager.getPluginById(id);

            // Broadcast plugin enabled
            this.broadcastPluginsSync('plugin_enabled', plugin);

            // Also broadcast provider sync to refresh models list (plugin may have providers)
            this.broadcastProviderSync('provider_updated', {});

            res.json(plugin);
        } catch (error) {
            console.error('Error enabling plugin:', error);
            res.status(500).json({ error: 'Failed to enable plugin' });
        }
    }

    private async disablePlugin(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = await pluginManager.disablePlugin(id);

            if (!success) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }

            const plugin = pluginManager.getPluginById(id);

            // Broadcast plugin disabled
            this.broadcastPluginsSync('plugin_disabled', plugin);

            // Also broadcast provider sync to refresh models list (plugin may have providers)
            this.broadcastProviderSync('provider_deleted', { id });

            res.json(plugin);
        } catch (error) {
            console.error('Error disabling plugin:', error);
            res.status(500).json({ error: 'Failed to disable plugin' });
        }
    }

    private async getPluginSettings(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const settings = pluginManager.getPluginSettings(id);

            if (settings === undefined) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }

            res.json(settings);
        } catch (error) {
            console.error('Error getting plugin settings:', error);
            res.status(500).json({ error: 'Failed to get plugin settings' });
        }
    }

    private async updatePluginSettings(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const settings = req.body;

            const success = await pluginManager.updatePluginSettings(id, settings);

            if (!success) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }

            const plugin = pluginManager.getPluginById(id);

            // Broadcast settings update
            this.broadcastPluginsSync('plugin_settings_updated', { id, settings: plugin?.settings });

            res.json(plugin?.settings);
        } catch (error) {
            console.error('Error updating plugin settings:', error);
            res.status(500).json({ error: 'Failed to update plugin settings' });
        }
    }

    private async getPluginPermissions(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const plugin = pluginManager.getPluginById(id);

            if (!plugin) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }

            res.json(plugin.permissions);
        } catch (error) {
            console.error('Error getting plugin permissions:', error);
            res.status(500).json({ error: 'Failed to get plugin permissions' });
        }
    }

    private async updatePluginPermissions(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const { permission, status } = req.body;

            if (!permission || !status) {
                res.status(400).json({ error: 'permission and status are required' });
                return;
            }

            let success: boolean;
            if (status === 'granted') {
                success = await pluginManager.grantPermission(id, permission);
            } else if (status === 'denied') {
                success = await pluginManager.denyPermission(id, permission);
            } else {
                res.status(400).json({ error: 'Invalid status. Must be "granted" or "denied"' });
                return;
            }

            if (!success) {
                res.status(404).json({ error: 'Plugin not found' });
                return;
            }

            const plugin = pluginManager.getPluginById(id);

            // Broadcast permissions update
            this.broadcastPluginsSync('plugin_permissions_updated', { id, permissions: plugin?.permissions });

            res.json(plugin?.permissions);
        } catch (error) {
            console.error('Error updating plugin permissions:', error);
            res.status(500).json({ error: 'Failed to update plugin permissions' });
        }
    }

    private async refreshPlugins(_req: express.Request, res: express.Response) {
        try {
            const plugins = await pluginManager.refresh();

            // Broadcast plugins refresh
            this.broadcastPluginsSync('plugins_refreshed', plugins);

            // Also broadcast provider sync to refresh models list (plugin may have providers)
            this.broadcastProviderSync('provider_updated', {});

            res.json({ plugins });
        } catch (error) {
            console.error('Error refreshing plugins:', error);
            res.status(500).json({ error: 'Failed to refresh plugins' });
        }
    }

    private async checkPluginUpdates(_req: express.Request, res: express.Response) {
        console.log('[Server] checkPluginUpdates called');
        try {
            console.log('[Server] Calling pluginManager.checkForUpdates()...');
            const updates = await pluginManager.checkForUpdates();
            console.log('[Server] checkForUpdates returned:', updates.length, 'updates');
            res.json({ updates });
        } catch (error) {
            console.error('Error checking plugin updates:', error);
            res.status(500).json({ error: 'Failed to check for plugin updates' });
        }
    }

    private async updatePlugin(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const plugin = await pluginManager.updatePlugin(id);

            // Broadcast plugin update
            this.broadcastPluginsSync('plugin_updated', plugin);

            res.json(plugin);
        } catch (error) {
            console.error('Error updating plugin:', error);
            res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update plugin' });
        }
    }

    private getPluginsPath(_req: express.Request, res: express.Response) {
        try {
            const globalPath = pluginManager.getGlobalPluginsPath();
            res.json({ globalPath });
        } catch (error) {
            console.error('Error getting plugins path:', error);
            res.status(500).json({ error: 'Failed to get plugins path' });
        }
    }

    // Plugin Themes handlers
    private getPluginThemes(_req: express.Request, res: express.Response) {
        try {
            const themes = themeManager.getThemeInfoList();
            const darkThemes = themeManager.getDarkThemes();
            const lightThemes = themeManager.getLightThemes();
            const currentThemeId = themeManager.getCurrentThemeId();
            res.json({ themes, darkThemes, lightThemes, currentThemeId });
        } catch (error) {
            console.error('Error getting plugin themes:', error);
            res.status(500).json({ error: 'Failed to get plugin themes' });
        }
    }

    private getPluginTheme(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const theme = themeManager.getTheme(id);
            if (!theme) {
                res.status(404).json({ error: 'Theme not found' });
                return;
            }
            res.json(theme);
        } catch (error) {
            console.error('Error getting plugin theme:', error);
            res.status(500).json({ error: 'Failed to get plugin theme' });
        }
    }

    private applyPluginTheme(req: express.Request, res: express.Response) {
        try {
            const { id } = req.params;
            const success = themeManager.applyTheme(id);
            if (!success) {
                res.status(404).json({ error: 'Theme not found' });
                return;
            }

            // Broadcast theme change to all clients
            this.broadcastPluginsSync('plugin_theme_applied', { themeId: id });
            res.json({ success: true, themeId: id });
        } catch (error) {
            console.error('Error applying plugin theme:', error);
            res.status(500).json({ error: 'Failed to apply plugin theme' });
        }
    }

    private clearPluginTheme(_req: express.Request, res: express.Response) {
        try {
            themeManager.clearTheme();

            // Broadcast theme cleared to all clients
            this.broadcastPluginsSync('plugin_theme_cleared', {});
            res.json({ success: true });
        } catch (error) {
            console.error('Error clearing plugin theme:', error);
            res.status(500).json({ error: 'Failed to clear plugin theme' });
        }
    }

    private broadcastPluginsSync(type: string, data: unknown) {
        const message = JSON.stringify({ type, data });
        // Broadcast to all plugin sync clients (if we add a /ws/plugins endpoint)
        // For now, broadcast on settings channel as plugins are settings-related
        for (const client of this.settingsSyncClients) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        }
    }

    // ========================================================================
    // Hooks endpoints
    // ========================================================================

    private getHooksConfig(_req: express.Request, res: express.Response) {
        try {
            const config = hooksManager.getConfig();
            const configPath = hooksManager.getConfigPath();
            res.json({ config, configPath });
        } catch (error) {
            console.error('Error getting hooks config:', error);
            res.status(500).json({ error: 'Failed to get hooks config' });
        }
    }

    private updateHooksConfig(req: express.Request, res: express.Response) {
        try {
            const { config } = req.body;
            hooksManager.saveConfig(config);
            res.json({ config: hooksManager.getConfig() });
        } catch (error) {
            console.error('Error updating hooks config:', error);
            res.status(500).json({ error: 'Failed to update hooks config' });
        }
    }

    private getHooksConfigPath(_req: express.Request, res: express.Response) {
        try {
            res.json({ path: hooksManager.getConfigPath() });
        } catch (error) {
            res.status(500).json({ error: 'Failed to get hooks path' });
        }
    }

    private reloadHooks(_req: express.Request, res: express.Response) {
        try {
            hooksManager.reload();
            res.json({ config: hooksManager.getConfig() });
        } catch (error) {
            console.error('Error reloading hooks:', error);
            res.status(500).json({ error: 'Failed to reload hooks' });
        }
    }

    getPort(): number {
        return this.port;
    }

    // ========================================================================
    // Telegram Bot Integration
    // ========================================================================

    private heartbeatInterval: ReturnType<typeof setInterval> | null = null;

    private startHeartbeat(): void {
        const HEARTBEAT_INTERVAL = 30_000; // 30 seconds
        let consecutiveFailures = 0;

        this.heartbeatInterval = setInterval(async () => {
            try {
                const response = await fetch(`http://127.0.0.1:${this.port}/api/health`);
                if (response.ok) {
                    consecutiveFailures = 0;
                } else {
                    consecutiveFailures++;
                    console.warn(`[Heartbeat] Health check failed (${consecutiveFailures}): status ${response.status}`);
                }
            } catch (error) {
                consecutiveFailures++;
                console.error(`[Heartbeat] Health check error (${consecutiveFailures}):`, error);
            }

            if (consecutiveFailures >= 3) {
                console.error(`[Heartbeat] ${consecutiveFailures} consecutive failures! Attempting recovery...`);
                try {
                    // Try to restart the server
                    if (this.server) {
                        this.server.close();
                    }
                    this.server = createServer(this.app);
                    this.server.listen(this.port, '127.0.0.1', () => {
                        console.log(`[Heartbeat] Server recovered on port ${this.port}`);
                        this.setupWebSocket();
                        consecutiveFailures = 0;
                    });
                } catch (recoveryError) {
                    console.error('[Heartbeat] Recovery failed, app may need manual restart:', recoveryError);
                }
            }
        }, HEARTBEAT_INTERVAL);

        console.log(`[Heartbeat] Started (every ${HEARTBEAT_INTERVAL / 1000}s)`);
    }

    private initializeTelegramBot(): void {
        try {
            const settingsRow = databaseService.getSettings();
            if (!settingsRow) return;
            const settings = JSON.parse(settingsRow.settingsData);
            const telegram = settings?.telegram;
            if (!telegram?.enabled || !telegram?.botToken) return;

            this.messageBridge = new MessageBridge(
                {
                    enabled: telegram.enabled,
                    botToken: telegram.botToken,
                    allowedUserIds: typeof telegram.allowedUserIds === 'string' ? JSON.parse(telegram.allowedUserIds) : telegram.allowedUserIds || [],
                    ownerId: telegram.ownerId,
                },
                this.port
            );
            this.messageBridge.start().catch(err => {
                console.error('[TelegramBot] Failed to start:', err);
            });
        } catch (err) {
            console.error('[TelegramBot] Init error:', err);
        }
    }

    async restartTelegramBot(): Promise<void> {
        if (this.messageBridge) {
            await this.messageBridge.stop();
            this.messageBridge = null;
        }
        this.initializeTelegramBot();
    }

    private initializeDiscordBot(): void {
        try {
            const settingsRow = databaseService.getSettings();
            if (!settingsRow) return;
            const settings = JSON.parse(settingsRow.settingsData);
            const discord = settings?.discord;
            if (!discord?.enabled || !discord?.botToken) return;

            this.discordBridge = new DiscordBridge(
                {
                    enabled: discord.enabled,
                    botToken: discord.botToken,
                    allowedGuildIds: Array.isArray(discord.allowedGuildIds)
                        ? discord.allowedGuildIds
                        : (() => {
                              try {
                                  const v = JSON.parse(discord.allowedGuildIds);
                                  return Array.isArray(v) ? v : [];
                              } catch {
                                  return [];
                              }
                          })(),
                    allowedChannelIds: Array.isArray(discord.allowedChannelIds)
                        ? discord.allowedChannelIds
                        : (() => {
                              try {
                                  const v = JSON.parse(discord.allowedChannelIds);
                                  return Array.isArray(v) ? v : [];
                              } catch {
                                  return [];
                              }
                          })(),
                },
                this.port
            );
            this.discordBridge.start().catch(err => {
                console.error('[DiscordBot] Failed to start:', err);
            });
        } catch (err) {
            console.error('[DiscordBot] Init error:', err);
        }
    }

    async restartDiscordBot(): Promise<void> {
        if (this.discordBridge) {
            await this.discordBridge.stop();
            this.discordBridge = null;
        }
        this.initializeDiscordBot();
    }

    private initializeFeishuBot(): void {
        try {
            const settingsRow = databaseService.getSettings();
            if (!settingsRow) return;
            const settings = JSON.parse(settingsRow.settingsData);
            const feishu = settings?.feishu;
            if (!feishu?.enabled || !feishu?.appId || !feishu?.appSecret) return;

            this.feishuBridge = new FeishuBridge(
                {
                    enabled: feishu.enabled,
                    appId: feishu.appId,
                    appSecret: feishu.appSecret,
                    verificationToken: feishu.verificationToken,
                    encryptKey: feishu.encryptKey,
                    defaultModel: feishu.defaultModel,
                },
                this.port
            );
            this.feishuBridge.start().catch(err => {
                console.error('[FeishuBot] Failed to start:', err);
            });
        } catch (err) {
            console.error('[FeishuBot] Init error:', err);
        }
    }

    async restartFeishuBot(): Promise<void> {
        if (this.feishuBridge) {
            await this.feishuBridge.stop();
            this.feishuBridge = null;
        }
        this.initializeFeishuBot();
    }

    // ── Heartbeat Agent Service ─────────────────────────────
    private initializeHeartbeatService(): void {
        try {
            this.heartbeatService = new HeartbeatService(this.port);

            // Wire up Telegram delivery using bot token
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const botToken = settings?.telegram?.botToken;
            if (botToken) {
                this.heartbeatService.setSendToTelegram(async (chatId: string, text: string) => {
                    try {
                        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ chat_id: chatId, text }),
                        });
                    } catch (err) {
                        console.error('[Heartbeat] Telegram delivery error:', err);
                    }
                });
            }

            // Wire up group chat status for heartbeat — merge Telegram, Discord, and Feishu groups
            this.heartbeatService.setGetGroupStatus(() => {
                const telegramGroups = (this.messageBridge?.getGroupChatStatus() ?? []).map(g => ({ ...g, platform: 'telegram' as const }));
                const discordGroups = this.discordBridge?.getGroupChatStatus() ?? [];
                const feishuGroups = this.feishuBridge?.getGroupChatStatus() ?? [];
                return [...telegramGroups, ...discordGroups, ...feishuGroups];
            });
            this.heartbeatService.setClearGroupSkipped((chatId: number | string) => {
                // Route to the right bridge based on chatId type
                if (typeof chatId === 'number') {
                    this.messageBridge?.clearGroupSkipped(chatId);
                } else {
                    // String chatId — could be Discord or Feishu, clear from both
                    this.discordBridge?.clearGroupSkipped(chatId);
                    this.feishuBridge?.clearGroupSkipped(chatId);
                }
            });

            this.heartbeatService.start();
        } catch (err) {
            console.error('[HeartbeatService] Init error:', err);
        }
    }

    // ── Cron Job Service ────────────────────────────────────
    private initializeCronService(): void {
        try {
            this.cronService = new CronService(this.port);

            // Wire up Telegram delivery using bot token from settings
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const botToken = settings?.telegram?.botToken;
            if (botToken) {
                this.cronService.setSendToTelegram(async (chatId: string, text: string) => {
                    try {
                        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ chat_id: chatId, text }),
                        });
                    } catch (err) {
                        console.error('[CronService] Telegram delivery error:', err);
                    }
                });
            }

            this.cronService.start();
        } catch (err) {
            console.error('[CronService] Init error:', err);
        }
    }

    private initializeThreadArchiver(): void {
        try {
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const workspacePath = settings?.workspace?.path || path.join(os.homedir(), 'Library', 'Application Support', 'alma', 'workspaces', 'default');

            this.threadArchiver = new ThreadArchiver(workspacePath);
            this.threadArchiver.start();

            // Do a full archive on first run if no archive state exists
            const stateFile = path.join(workspacePath, 'threads', '.archive-state.json');
            if (!fs.existsSync(stateFile)) {
                console.log('[ThreadArchiver] First run — archiving all existing threads');
                this.threadArchiver.archiveAllThreads();
            }
        } catch (err) {
            console.error('[ThreadArchiver] Init error:', err);
        }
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

    // Export data for backup with selective options as ZIP
    // ── Skills-first API endpoints ─────────────────────────────────

    private async sendVoiceApi(req: express.Request, res: express.Response) {
        try {
            const { text, chatId } = req.body;
            if (!text || typeof text !== 'string') {
                return res.status(400).json({ success: false, error: 'Missing "text" field' });
            }

            // Try the normal message-bridge callback first
            const { invokePendingSendVoice } = await import('./tools/sendVoice');
            const success = await invokePendingSendVoice(text);
            if (success) return res.json({ success: true });

            // Fallback: generate TTS and send directly via Telegram Bot API
            // This handles cron jobs and other contexts without active Telegram session
            const settingsRow = databaseService.getSettings();
            const settings = settingsRow ? JSON.parse(settingsRow.settingsData) : {};
            const botToken = settings?.telegram?.botToken;
            const targetChatId = chatId || settings?.telegram?.chatId || settings?.heartbeat?.targetChatId;

            if (!botToken || !targetChatId) {
                return res.json({ success: false, error: 'No active Telegram context and no bot token configured' });
            }

            // Generate TTS audio
            const audioBuffer = await this.generateTtsAudio(text, settings);
            if (!audioBuffer) {
                return res.json({ success: false, error: 'TTS generation failed' });
            }

            // Send as voice via Telegram Bot API
            // Write OGG to temp file and use curl for multipart upload
            const tmpVoice = `/tmp/alma-cron-voice-${Date.now()}.ogg`;
            fs.writeFileSync(tmpVoice, audioBuffer);
            const { execSync } = await import('node:child_process');
            const curlResult = execSync(
                `curl -s -X POST "https://api.telegram.org/bot${botToken}/sendVoice" -F "chat_id=${targetChatId}" -F "voice=@${tmpVoice}"`,
                { encoding: 'utf-8' }
            );
            try {
                fs.unlinkSync(tmpVoice);
            } catch {
                /* ignore */
            }
            const tgResult = JSON.parse(curlResult);
            return res.json({ success: tgResult.ok === true });
        } catch (error) {
            return res.status(500).json({ success: false, error: String(error) });
        }
    }

    private async generateTtsAudio(text: string, settings: Record<string, unknown>): Promise<Buffer | null> {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const tts = settings?.tts as any;
        const { execSync } = await import('node:child_process');
        const id = Date.now();

        try {
            let mp3Buffer: Buffer | null = null;

            // Try ElevenLabs first
            if (tts?.provider === 'elevenlabs' && tts?.apiKey) {
                try {
                    const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${tts.voiceId || 'r6qgCCGI7RWKXCagm158'}`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'xi-api-key': tts.apiKey },
                        body: JSON.stringify({ text, model_id: tts.modelId || 'eleven_multilingual_v2' }),
                    });
                    if (resp.ok) {
                        mp3Buffer = Buffer.from(await resp.arrayBuffer());
                    }
                } catch {
                    // fall through to OpenAI
                }
            }

            // Fallback to OpenAI TTS
            if (!mp3Buffer) {
                const openaiKey = this.getOpenAIApiKeyForTts();
                if (!openaiKey) return null;
                const resp = await fetch('https://api.openai.com/v1/audio/speech', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openaiKey}` },
                    body: JSON.stringify({ model: 'tts-1', voice: 'alloy', input: text }),
                });
                if (!resp.ok) return null;
                mp3Buffer = Buffer.from(await resp.arrayBuffer());
            }

            // Convert MP3 to OGG/Opus for Telegram
            const tmpIn = `/tmp/alma-tts-cron-${id}.mp3`;
            const tmpOut = `/tmp/alma-tts-cron-${id}.ogg`;
            fs.writeFileSync(tmpIn, mp3Buffer);
            execSync(`ffmpeg -y -i "${tmpIn}" -c:a libopus -b:a 64k "${tmpOut}" 2>/dev/null`);
            const oggBuffer = fs.readFileSync(tmpOut);
            // Cleanup
            try {
                fs.unlinkSync(tmpIn);
                fs.unlinkSync(tmpOut);
            } catch {
                /* ignore */
            }
            return oggBuffer;
        } catch (err) {
            console.error('[TTS] Generation failed:', err instanceof Error ? err.message : err);
            return null;
        }
    }

    private getOpenAIApiKeyForTts(): string | null {
        const sqlite = databaseService.getSqlite();
        if (!sqlite) return null;
        const providers = sqlite.prepare('SELECT api_key, base_url FROM providers WHERE type = ?').all('openai') as Array<{
            api_key: string;
            base_url: string | null;
        }>;
        // Prefer providers without custom base URL (real OpenAI)
        const real = providers.find(p => !p.base_url && p.api_key && !p.api_key.includes('dummy'));
        return real?.api_key || providers[0]?.api_key || null;
    }

    private async setReactionApi(req: express.Request, res: express.Response) {
        try {
            const { emoji, messageId } = req.body;
            if (!emoji || typeof emoji !== 'string') {
                return res.status(400).json({ success: false, error: 'Missing "emoji" field' });
            }
            const { invokePendingReaction } = await import('./tools/setReaction');
            const success = await invokePendingReaction(emoji, messageId);
            return res.json({ success, emoji });
        } catch (error) {
            return res.status(500).json({ success: false, error: String(error) });
        }
    }

    private async getTodosApi(req: express.Request, res: express.Response) {
        try {
            const todos = getTodos();
            return res.json({ todos });
        } catch (error) {
            return res.status(500).json({ error: String(error) });
        }
    }

    private async writeTodosApi(req: express.Request, res: express.Response) {
        try {
            const { todos, threadId } = req.body;
            if (!Array.isArray(todos)) {
                return res.status(400).json({ error: 'Missing "todos" array' });
            }
            const stored = writeTodos(todos, threadId);
            return res.json({ count: stored.length, todos: stored, savedAt: stored[0]?.updatedAt ?? new Date().toISOString() });
        } catch (error) {
            return res.status(500).json({ error: String(error) });
        }
    }

    private async getPlanModeApi(_req: express.Request, res: express.Response) {
        try {
            const state = getPlanModeState();
            return res.json(state);
        } catch (error) {
            return res.status(500).json({ error: String(error) });
        }
    }

    private async enterPlanModeApi(_req: express.Request, res: express.Response) {
        try {
            const state = enterPlanMode();
            return res.json({ ...state, message: 'Plan mode activated.' });
        } catch (error) {
            return res.status(500).json({ error: String(error) });
        }
    }

    private async exitPlanModeApi(_req: express.Request, res: express.Response) {
        try {
            const state = exitPlanMode();
            return res.json({ ...state, message: 'Plan mode exited.' });
        } catch (error) {
            return res.status(500).json({ error: String(error) });
        }
    }

    // ── End Skills-first API endpoints ──────────────────────────────

    private async exportAllData(req: express.Request, res: express.Response) {
        try {
            // Parse include options from query params
            console.log('[Export] Raw URL:', req.url);
            console.log('[Export] Query params:', JSON.stringify(req.query));

            const includeParams = req.query.include;
            const includeSet = new Set<string>();

            if (includeParams) {
                if (Array.isArray(includeParams)) {
                    includeParams.forEach(p => typeof p === 'string' && includeSet.add(p));
                } else if (typeof includeParams === 'string') {
                    // Handle comma-separated values as well
                    includeParams.split(',').forEach(p => p.trim() && includeSet.add(p.trim()));
                }
            }

            console.log('[Export] Include set:', Array.from(includeSet));

            // If no include params, export everything
            const exportAll = includeSet.size === 0;
            const shouldInclude = (key: string) => exportAll || includeSet.has(key);

            // Create ZIP using JSZip (more reliable than archiver for in-memory generation)
            const zip = new JSZip();

            // Add manifest file
            const manifest = {
                version: 1,
                exportedAt: new Date().toISOString(),
                includedData: [] as string[],
            };

            // Export providers
            if (shouldInclude('providers')) {
                const providers = databaseService.getAllProviders() || [];
                const data = providers.map(p => ({ ...p }));
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] providers: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('providers.json', jsonStr);
                manifest.includedData.push('providers');
            }

            // Export threads with messages (strip large base64 content to avoid memory issues)
            if (shouldInclude('threads')) {
                const threads = databaseService.getAllThreads() || [];

                // Helper to strip large data from a message
                const stripLargeData = (message: any): any => {
                    try {
                        const msg = { ...message };
                        if (msg.parts && Array.isArray(msg.parts)) {
                            msg.parts = msg.parts.map((part: any) => {
                                // Strip base64 image data from image parts
                                if (part.type === 'image' && part.image) {
                                    if (typeof part.image === 'string' && part.image.startsWith('data:')) {
                                        return { ...part, image: '[BASE64_IMAGE_STRIPPED]' };
                                    }
                                }
                                // Strip base64 from file parts
                                if (part.type === 'file' && part.data) {
                                    if (typeof part.data === 'string' && part.data.length > 10000) {
                                        return { ...part, data: '[LARGE_DATA_STRIPPED]' };
                                    }
                                }
                                return part;
                            });
                        }
                        // Also check content array for user messages
                        if (msg.content && Array.isArray(msg.content)) {
                            msg.content = msg.content.map((item: any) => {
                                if (item.type === 'image' && item.image) {
                                    if (typeof item.image === 'string' && item.image.startsWith('data:')) {
                                        return { ...item, image: '[BASE64_IMAGE_STRIPPED]' };
                                    }
                                }
                                if (item.type === 'file' && item.data) {
                                    if (typeof item.data === 'string' && item.data.length > 10000) {
                                        return { ...item, data: '[LARGE_DATA_STRIPPED]' };
                                    }
                                }
                                return item;
                            });
                        }
                        return msg;
                    } catch (e) {
                        console.warn('[Export] Failed to process message:', e);
                        return { error: 'Failed to export message', role: message?.role };
                    }
                };

                const data = threads.map(thread => {
                    const messages = databaseService.getMessagesByThreadId(thread.id) || [];
                    return {
                        ...thread,
                        messages: messages.map(m => stripLargeData(m.message)),
                    };
                });

                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] threads: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('threads.json', jsonStr);
                manifest.includedData.push('threads');
            }

            // Export prompt apps
            if (shouldInclude('promptApps')) {
                const data = databaseService.getAllPromptApps() || [];
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] promptApps: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('promptApps.json', jsonStr);
                manifest.includedData.push('promptApps');
            }

            // Export prompts
            if (shouldInclude('prompts')) {
                const data = databaseService.getAllPrompts() || [];
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] prompts: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('prompts.json', jsonStr);
                manifest.includedData.push('prompts');
            }

            // Export workspaces
            if (shouldInclude('workspaces')) {
                const data = databaseService.getAllWorkspaces({ includeHiddenTemporary: true }) || [];
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] workspaces: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('workspaces.json', jsonStr);
                manifest.includedData.push('workspaces');
            }

            // Export MCP servers
            if (shouldInclude('mcpServers')) {
                const mcpServers = databaseService.getAllMCPServers() || [];
                const data = mcpServers.map(s => ({
                    ...s,
                    // Don't export sensitive config data
                    config: s.config ? { ...(s.config as any), env: undefined } : null,
                }));
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] mcpServers: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('mcpServers.json', jsonStr);
                manifest.includedData.push('mcpServers');
            }

            // Export custom themes
            if (shouldInclude('customThemes')) {
                const data = databaseService.getAllCustomThemes() || [];
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] customThemes: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('customThemes.json', jsonStr);
                manifest.includedData.push('customThemes');
            }

            // Export memories
            if (shouldInclude('memories')) {
                let data: any[] = [];
                try {
                    if (memoryService.isReady()) {
                        const memories = memoryService.getAllMemories({}) || [];
                        data = memories.map(m => ({
                            id: m.id,
                            content: m.content,
                            metadata: m.metadata,
                            threadId: m.threadId,
                            messageId: m.messageId,
                            createdAt: m.createdAt,
                            updatedAt: m.updatedAt,
                        }));
                    }
                } catch (e) {
                    console.warn('Could not export memories:', e);
                }
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] memories: ${data.length} items, ${jsonStr.length} bytes`);
                zip.file('memories.json', jsonStr);
                manifest.includedData.push('memories');
            }

            // Export settings
            if (shouldInclude('settings')) {
                let data: any = {};
                const settingsRecord = databaseService.getSettings();
                if (settingsRecord?.settingsData) {
                    try {
                        data = JSON.parse(settingsRecord.settingsData);
                    } catch (e) {
                        console.warn('Could not parse settings:', e);
                    }
                }
                const jsonStr = JSON.stringify(data, null, 2);
                console.log(`[Export] settings: ${jsonStr.length} bytes`);
                zip.file('settings.json', jsonStr);
                manifest.includedData.push('settings');
            }

            // Add manifest as the last file
            const manifestStr = JSON.stringify(manifest, null, 2);
            console.log(`[Export] manifest: ${manifestStr.length} bytes, included: ${manifest.includedData.join(', ')}`);
            zip.file('manifest.json', manifestStr);

            // Generate ZIP buffer and send
            console.log('[Export] Generating ZIP buffer...');
            const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
            console.log(`[Export] ZIP generated: ${zipBuffer.length} bytes`);

            // Set response headers and send
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="alma-backup-${new Date().toISOString().slice(0, 10)}.zip"`);
            res.setHeader('Content-Length', zipBuffer.length);
            res.send(zipBuffer);
            console.log('[Export] ZIP sent successfully');
        } catch (error) {
            console.error('Error exporting data:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Failed to export data' });
            }
        }
    }

    // Import all data from backup
    private async importAllData(req: express.Request, res: express.Response) {
        try {
            const importData = req.body;

            if (!importData || !importData.data) {
                return res.status(400).json({ error: 'Invalid import data format' });
            }

            const { data } = importData;
            const results = {
                providers: { imported: 0, skipped: 0 },
                threads: { imported: 0, skipped: 0 },
                promptApps: { imported: 0, skipped: 0 },
                prompts: { imported: 0, skipped: 0 },
                workspaces: { imported: 0, skipped: 0 },
                mcpServers: { imported: 0, skipped: 0 },
                skills: { imported: 0, skipped: 0 },
                customThemes: { imported: 0, skipped: 0 },
                memories: { imported: 0, skipped: 0 },
                settings: { imported: false },
            };

            // Import providers (skip if apiKey is redacted)
            if (data.providers && Array.isArray(data.providers)) {
                for (const provider of data.providers) {
                    try {
                        // Skip if API key is redacted (user needs to re-enter)
                        if (provider.apiKey === '***REDACTED***') {
                            provider.apiKey = '';
                        }
                        const existing = databaseService.getProviderByIdFromDatabaseOnly(provider.id);
                        if (!existing) {
                            // Use customId parameter to preserve original ID
                            const newProvider = databaseService.createProvider(
                                provider.name,
                                provider.type,
                                provider.apiKey || '',
                                provider.baseURL,
                                provider.id // customId
                            );
                            // Update with additional fields
                            if (provider.models || provider.enabled !== undefined) {
                                databaseService.updateProvider(newProvider.id, {
                                    models: provider.models || [],
                                    enabled: provider.enabled ?? true,
                                });
                            }
                            results.providers.imported++;
                        } else {
                            results.providers.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import provider:', provider.id, e);
                        results.providers.skipped++;
                    }
                }
            }

            // Import threads with messages
            if (data.threads && Array.isArray(data.threads)) {
                for (const thread of data.threads) {
                    try {
                        const existing = databaseService.getThreadById(thread.id);
                        if (!existing) {
                            // Create thread using import method to preserve ID
                            databaseService.importThread({
                                id: thread.id,
                                title: thread.title,
                                model: thread.model,
                                workspaceId: thread.workspaceId,
                                enableArtifacts: thread.enableArtifacts,
                                metadata: thread.metadata,
                                createdAt: thread.createdAt,
                                updatedAt: thread.updatedAt,
                            });

                            // Import messages
                            if (thread.messages && Array.isArray(thread.messages)) {
                                for (const message of thread.messages) {
                                    databaseService.importMessage({
                                        id: message.id,
                                        threadId: thread.id,
                                        message,
                                        createdAt: message.createdAt || new Date().toISOString(),
                                    });
                                }
                            }
                            results.threads.imported++;
                        } else {
                            results.threads.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import thread:', thread.id, e);
                        results.threads.skipped++;
                    }
                }
            }

            // Import prompt apps
            if (data.promptApps && Array.isArray(data.promptApps)) {
                for (const app of data.promptApps) {
                    try {
                        const existing = databaseService.getPromptAppById(app.id);
                        if (!existing) {
                            databaseService.importPromptApp({
                                id: app.id,
                                name: app.name,
                                description: app.description,
                                promptTemplate: app.promptTemplate,
                                placeholders: app.placeholders,
                                model: app.model,
                                sortOrder: app.sortOrder,
                                icon: app.icon,
                                reasoningEffort: app.reasoningEffort,
                                shortcut: app.shortcut,
                                createdAt: app.createdAt,
                                updatedAt: app.updatedAt,
                            });
                            results.promptApps.imported++;
                        } else {
                            results.promptApps.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import prompt app:', app.id, e);
                        results.promptApps.skipped++;
                    }
                }
            }

            // Import prompts
            if (data.prompts && Array.isArray(data.prompts)) {
                for (const prompt of data.prompts) {
                    try {
                        const existing = databaseService.getPromptById(prompt.id);
                        if (!existing) {
                            databaseService.importPrompt({
                                id: prompt.id,
                                name: prompt.name,
                                content: prompt.content,
                                sortOrder: prompt.sortOrder,
                                createdAt: prompt.createdAt,
                                updatedAt: prompt.updatedAt,
                            });
                            results.prompts.imported++;
                        } else {
                            results.prompts.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import prompt:', prompt.id, e);
                        results.prompts.skipped++;
                    }
                }
            }

            // Import workspaces
            if (data.workspaces && Array.isArray(data.workspaces)) {
                for (const workspace of data.workspaces) {
                    try {
                        const existing = databaseService.getWorkspaceById(workspace.id);
                        if (!existing) {
                            databaseService.importWorkspace({
                                id: workspace.id,
                                name: workspace.name,
                                path: workspace.path,
                                isHiddenTemporary: workspace.isTemporary || !workspace.showInList,
                                createdAt: workspace.createdAt,
                                updatedAt: workspace.updatedAt,
                            });
                            results.workspaces.imported++;
                        } else {
                            results.workspaces.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import workspace:', workspace.id, e);
                        results.workspaces.skipped++;
                    }
                }
            }

            // Import MCP servers
            if (data.mcpServers && Array.isArray(data.mcpServers)) {
                for (const server of data.mcpServers) {
                    try {
                        const existing = databaseService.getMCPServerById(server.id);
                        if (!existing) {
                            databaseService.importMCPServer({
                                id: server.id,
                                name: server.name,
                                description: server.description,
                                registryId: server.registryId,
                                config: server.config,
                                enabled: server.enabled ?? true,
                                installedAt: server.installedAt,
                                updatedAt: server.updatedAt,
                            });
                            results.mcpServers.imported++;
                        } else {
                            results.mcpServers.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import MCP server:', server.id, e);
                        results.mcpServers.skipped++;
                    }
                }
            }

            // Import custom themes
            if (data.customThemes && Array.isArray(data.customThemes)) {
                for (const theme of data.customThemes) {
                    try {
                        const existing = databaseService.getCustomThemeById(theme.id);
                        if (!existing) {
                            databaseService.importCustomTheme({
                                id: theme.id,
                                name: theme.name,
                                displayName: theme.displayName,
                                type: theme.type,
                                base30: theme.base30,
                                base16: theme.base16,
                                basedOn: theme.basedOn,
                                createdAt: theme.createdAt,
                                updatedAt: theme.updatedAt,
                            });
                            results.customThemes.imported++;
                        } else {
                            results.customThemes.skipped++;
                        }
                    } catch (e) {
                        console.warn('Failed to import custom theme:', theme.id, e);
                        results.customThemes.skipped++;
                    }
                }
            }

            // Import memories (note: embeddings need to be regenerated)
            if (data.memories && Array.isArray(data.memories) && memoryService.isReady()) {
                const embeddingProvider = this.getEmbeddingProvider();
                if (embeddingProvider) {
                    for (const memory of data.memories) {
                        try {
                            // Check if memory already exists
                            const existing = memoryService.getMemoryById(memory.id);
                            if (!existing) {
                                // Generate new embedding for the content
                                const embedding = await memoryService.generateEmbedding(memory.content, embeddingProvider);
                                await memoryService.addMemory(memory.content, embedding, memory.metadata || {});
                                results.memories.imported++;
                            } else {
                                results.memories.skipped++;
                            }
                        } catch (e) {
                            console.warn('Failed to import memory:', memory.id, e);
                            results.memories.skipped++;
                        }
                    }
                } else {
                    console.warn('No embedding provider available for memory import, skipping memories');
                }
            }

            // Import settings (merge with existing)
            if (data.settings) {
                try {
                    const existingSettings = databaseService.getSettings();
                    let currentSettings = {};
                    if (existingSettings?.settingsData) {
                        currentSettings = JSON.parse(existingSettings.settingsData);
                    }
                    // Merge imported settings with current (imported takes precedence)
                    const mergedSettings = { ...currentSettings, ...data.settings };
                    databaseService.saveSettings(JSON.stringify(mergedSettings));
                    results.settings.imported = true;
                } catch (e) {
                    console.warn('Failed to import settings:', e);
                }
            }

            res.json({
                success: true,
                message: 'Data imported successfully',
                results,
            });
        } catch (error) {
            console.error('Error importing data:', error);
            res.status(500).json({ error: 'Failed to import data' });
        }
    }

    // Usage statistics endpoint
    private async getUsageStats(req: express.Request, res: express.Response) {
        try {
            const { period, startDate, endDate, providerId, modelId } = req.query;

            // Create cache key from query params
            const cacheKey = JSON.stringify({ period, startDate, endDate, providerId, modelId });

            // Check cache
            if (
                this.usageStatsCache &&
                this.usageStatsCache.key === cacheKey &&
                Date.now() - this.usageStatsCache.timestamp < APIServer.USAGE_STATS_CACHE_TTL
            ) {
                return res.json(this.usageStatsCache.data);
            }

            // Calculate date range based on period or explicit dates
            let fromDate: string | null = null;
            let toDate: string | null = null;

            if (startDate && typeof startDate === 'string') {
                fromDate = startDate;
            }
            if (endDate && typeof endDate === 'string') {
                toDate = endDate;
            }

            if (!fromDate && period) {
                const now = new Date();
                switch (period) {
                    case 'day':
                        fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
                        break;
                    case 'week':
                        fromDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
                        break;
                    case 'month':
                        fromDate = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
                        break;
                    case 'year':
                        fromDate = new Date(now.getFullYear(), 0, 1).toISOString();
                        break;
                    case 'all':
                    default:
                        // No date filter
                        break;
                }
            }

            // Use optimized SQL aggregation (this is the fast part)
            // If migration is complete, use the new optimized usage_records table
            // Otherwise, fall back to the slower json_extract method
            const useMigrationOptimized = databaseService.isUsageMigrationComplete();
            const aggregatedData = useMigrationOptimized
                ? databaseService.getUsageStatsFromTable({
                      fromDate,
                      toDate,
                      providerId: typeof providerId === 'string' ? providerId : null,
                      modelId: typeof modelId === 'string' ? modelId : null,
                  })
                : databaseService.getUsageStatsAggregated({
                      fromDate,
                      toDate,
                      providerId: typeof providerId === 'string' ? providerId : null,
                      modelId: typeof modelId === 'string' ? modelId : null,
                  });

            const providers = databaseService.getAllProviders();
            const providerMap = new Map(providers.map(p => [p.id, p]));

            // Check if pricing cache is ready - if not, trigger background load but don't wait
            // This allows first load to be fast (showing tokens without cost)
            const pricingCacheReady = isCapabilitiesCacheReady();
            if (!pricingCacheReady) {
                // Trigger cache load in background for next request
                initializeCapabilitiesCache().catch(() => {});
            }

            // Build pricing cache using sync lookups (only works if cache is ready)
            const pricingCache = new Map<string, ReturnType<typeof getModelPricingSync>>();
            if (pricingCacheReady) {
                for (const row of aggregatedData.byModelAndDate) {
                    if (row.model && !pricingCache.has(row.model)) {
                        // Parse model string to extract provider ID and model ID
                        // Plugin providers use format: plugin:pluginId:providerLocalId:modelId
                        // Regular providers use format: providerId:modelId
                        const parsedModel = parseModelString(row.model);
                        const pId = parsedModel?.providerId || '';
                        const mId = parsedModel?.modelId || row.model;

                        // Determine the provider type for pricing lookup
                        // For plugin providers, use the SDK type (openai/anthropic/google)
                        // For regular providers, use their type from the database
                        let providerTypeForPricing: string = '';
                        const isPluginProv = providerRegistry.isPluginProvider(pId);
                        const provider = providerMap.get(pId);

                        if (isPluginProv) {
                            // Plugin provider is currently registered - use its SDK type
                            try {
                                providerTypeForPricing = providerRegistry.getSDKType(pId);
                            } catch {
                                // Fallback to trying model lookup without provider type
                                providerTypeForPricing = '';
                            }
                        } else if (provider) {
                            // Regular database provider - use its type
                            providerTypeForPricing = provider.type;
                        }
                        // If provider not found, providerTypeForPricing stays empty and we'll try to match model ID directly

                        pricingCache.set(row.model, getModelPricingSync(mId, providerTypeForPricing || undefined));
                    }
                }
            }

            // Initialize aggregations
            const summary = {
                totalInputTokens: 0,
                totalOutputTokens: 0,
                totalCachedTokens: 0, // Cache read tokens
                totalCacheWriteTokens: 0, // Cache write tokens
                totalReasoningTokens: 0,
                totalTokens: 0,
                totalCost: 0,
                messageCount: 0,
            };

            const byProvider: Record<
                string,
                {
                    providerId: string;
                    providerName: string;
                    providerType: string;
                    inputTokens: number;
                    outputTokens: number;
                    cachedTokens: number;
                    cacheWriteTokens: number;
                    reasoningTokens: number;
                    totalTokens: number;
                    cost: number;
                    messageCount: number;
                }
            > = {};

            const byModel: Record<
                string,
                {
                    modelId: string;
                    providerId: string;
                    providerName: string;
                    inputTokens: number;
                    outputTokens: number;
                    cachedTokens: number;
                    cacheWriteTokens: number;
                    reasoningTokens: number;
                    totalTokens: number;
                    cost: number;
                    messageCount: number;
                }
            > = {};

            const byDate: Record<
                string,
                {
                    date: string;
                    inputTokens: number;
                    outputTokens: number;
                    cachedTokens: number;
                    cacheWriteTokens: number;
                    reasoningTokens: number;
                    totalTokens: number;
                    cost: number;
                    messageCount: number;
                }
            > = {};

            // Process aggregated data (much faster than iterating all messages)
            for (const row of aggregatedData.byModelAndDate) {
                const threadModel = row.model;
                // Parse model string correctly (handles plugin:pluginId:providerLocalId:modelId format)
                const parsedModel = parseModelString(threadModel);
                const msgProviderId = parsedModel?.providerId || '';
                const msgModelId = parsedModel?.modelId || threadModel;

                // Get cached pricing for this model
                const pricing = pricingCache.get(threadModel);

                // Calculate cost using cached pricing
                const tokenUsage = {
                    inputTokens: row.inputTokens,
                    outputTokens: row.outputTokens,
                    cachedInputTokens: row.cachedTokens,
                    cacheWriteInputTokens: row.cacheWriteTokens,
                };
                const costResult = calculateCost(tokenUsage, pricing);
                const cost = costResult.totalCost;

                // Update summary
                summary.totalInputTokens += row.inputTokens;
                summary.totalOutputTokens += row.outputTokens;
                summary.totalCachedTokens += row.cachedTokens;
                summary.totalCacheWriteTokens += row.cacheWriteTokens;
                summary.totalReasoningTokens += row.reasoningTokens;
                summary.totalTokens += row.totalTokens;
                summary.totalCost += cost;
                summary.messageCount += row.messageCount;

                // Determine provider info (handles both database and plugin providers)
                const dbProvider = providerMap.get(msgProviderId);
                const isPluginProv = msgProviderId ? providerRegistry.isPluginProvider(msgProviderId) : false;
                let providerName = dbProvider?.name || msgProviderId || 'unknown';
                let providerType: string = dbProvider?.type || 'unknown';

                if (isPluginProv) {
                    // Use sync get() to get registered provider info
                    const registeredProvider = providerRegistry.get(msgProviderId);
                    if (registeredProvider) {
                        providerName = registeredProvider.definition.name;
                        providerType = 'plugin';
                    }
                }

                // Update by provider
                if (msgProviderId) {
                    if (!byProvider[msgProviderId]) {
                        byProvider[msgProviderId] = {
                            providerId: msgProviderId,
                            providerName,
                            providerType,
                            inputTokens: 0,
                            outputTokens: 0,
                            cachedTokens: 0,
                            cacheWriteTokens: 0,
                            reasoningTokens: 0,
                            totalTokens: 0,
                            cost: 0,
                            messageCount: 0,
                        };
                    }
                    byProvider[msgProviderId].inputTokens += row.inputTokens;
                    byProvider[msgProviderId].outputTokens += row.outputTokens;
                    byProvider[msgProviderId].cachedTokens += row.cachedTokens;
                    byProvider[msgProviderId].cacheWriteTokens += row.cacheWriteTokens;
                    byProvider[msgProviderId].reasoningTokens += row.reasoningTokens;
                    byProvider[msgProviderId].totalTokens += row.totalTokens;
                    byProvider[msgProviderId].cost += cost;
                    byProvider[msgProviderId].messageCount += row.messageCount;
                }

                // Update by model
                const modelKey = threadModel || 'unknown';
                if (!byModel[modelKey]) {
                    byModel[modelKey] = {
                        modelId: msgModelId || 'unknown',
                        providerId: msgProviderId,
                        providerName,
                        inputTokens: 0,
                        outputTokens: 0,
                        cachedTokens: 0,
                        cacheWriteTokens: 0,
                        reasoningTokens: 0,
                        totalTokens: 0,
                        cost: 0,
                        messageCount: 0,
                    };
                }
                byModel[modelKey].inputTokens += row.inputTokens;
                byModel[modelKey].outputTokens += row.outputTokens;
                byModel[modelKey].cachedTokens += row.cachedTokens;
                byModel[modelKey].cacheWriteTokens += row.cacheWriteTokens;
                byModel[modelKey].reasoningTokens += row.reasoningTokens;
                byModel[modelKey].totalTokens += row.totalTokens;
                byModel[modelKey].cost += cost;
                byModel[modelKey].messageCount += row.messageCount;

                // Update by date
                const dateKey = row.date;
                if (!byDate[dateKey]) {
                    byDate[dateKey] = {
                        date: dateKey,
                        inputTokens: 0,
                        outputTokens: 0,
                        cachedTokens: 0,
                        cacheWriteTokens: 0,
                        reasoningTokens: 0,
                        totalTokens: 0,
                        cost: 0,
                        messageCount: 0,
                    };
                }
                byDate[dateKey].inputTokens += row.inputTokens;
                byDate[dateKey].outputTokens += row.outputTokens;
                byDate[dateKey].cachedTokens += row.cachedTokens;
                byDate[dateKey].cacheWriteTokens += row.cacheWriteTokens;
                byDate[dateKey].reasoningTokens += row.reasoningTokens;
                byDate[dateKey].totalTokens += row.totalTokens;
                byDate[dateKey].cost += cost;
                byDate[dateKey].messageCount += row.messageCount;
            }

            // Generate activity data for the past year from SQL-aggregated data
            const activityMap = new Map<string, number>();
            for (const row of aggregatedData.activityByDate) {
                activityMap.set(row.date, row.totalTokens);
            }

            const activityData: Array<{ date: string; count: number; level: number }> = [];
            const oneYearAgo = new Date();
            oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
            const today = new Date();

            // Find max count for level calculation
            const maxCount = Math.max(...Array.from(activityMap.values()), 1);

            for (let d = new Date(oneYearAgo); d <= today; d.setDate(d.getDate() + 1)) {
                const dateKey = d.toISOString().split('T')[0];
                const count = activityMap.get(dateKey) || 0;
                const level = count === 0 ? 0 : Math.min(4, Math.ceil((count / maxCount) * 4));
                activityData.push({ date: dateKey, count, level });
            }

            // Convert objects to sorted arrays
            const byProviderArray = Object.values(byProvider).sort((a, b) => b.cost - a.cost);
            const byModelArray = Object.values(byModel).sort((a, b) => b.cost - a.cost);
            const byDateArray = Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date));

            const result = {
                summary,
                byProvider: byProviderArray,
                byModel: byModelArray,
                byDate: byDateArray,
                activityData,
            };

            // Save to cache
            this.usageStatsCache = {
                data: result,
                timestamp: Date.now(),
                key: cacheKey,
            };

            res.json(result);
        } catch (error) {
            console.error('Error getting usage stats:', error);
            res.status(500).json({ error: 'Failed to get usage statistics' });
        }
    }

    // Get usage migration status
    private async getUsageMigrationStatus(_req: express.Request, res: express.Response) {
        try {
            const status = databaseService.getUsageMigrationStatus();
            if (!status) {
                // Not initialized yet
                res.json({
                    status: 'pending',
                    progress: 0,
                    total: 0,
                    percentage: 0,
                });
                return;
            }

            const percentage = (status.totalCount ?? 0) > 0 ? ((status.migratedCount ?? 0) / (status.totalCount ?? 1)) * 100 : 0;

            res.json({
                status: status.status,
                progress: status.migratedCount,
                total: status.totalCount,
                percentage: Math.round(percentage * 10) / 10,
                startedAt: status.startedAt,
                completedAt: status.completedAt,
                error: status.errorMessage,
            });
        } catch (error) {
            console.error('Error getting usage migration status:', error);
            res.status(500).json({ error: 'Failed to get migration status' });
        }
    }

    // Start usage migration (can be called manually or automatically)
    private async startUsageMigration(_req: express.Request, res: express.Response) {
        try {
            if (this.usageMigrationRunning) {
                res.json({ success: true, message: 'Migration already running' });
                return;
            }

            // Start migration in background
            this.runUsageMigration().catch(err => {
                console.error('Background migration failed:', err);
            });

            res.json({ success: true, message: 'Migration started' });
        } catch (error) {
            console.error('Error starting usage migration:', error);
            res.status(500).json({ error: 'Failed to start migration' });
        }
    }

    // Run the background usage migration
    private async runUsageMigration(): Promise<void> {
        if (this.usageMigrationRunning) return;

        // Check if already completed
        if (databaseService.isUsageMigrationComplete()) {
            console.log('[UsageMigration] Already completed');
            return;
        }

        this.usageMigrationRunning = true;

        try {
            console.log('[UsageMigration] Starting background migration...');

            // Update status to running
            const totalCount = databaseService.getMessagesWithUsageCount();
            databaseService.updateMigrationStatus({
                status: 'running',
                totalCount,
                migratedCount: 0,
                startedAt: new Date().toISOString(),
                errorMessage: null,
            });

            // Broadcast initial status
            this.broadcastMigrationProgress();

            if (totalCount === 0) {
                // No messages to migrate
                databaseService.updateMigrationStatus({
                    status: 'completed',
                    completedAt: new Date().toISOString(),
                });
                this.broadcastMigrationProgress();
                console.log('[UsageMigration] No messages to migrate, marked as completed');
                return;
            }

            // Process in batches
            const BATCH_SIZE = 500;
            let lastId: string | null = null;
            let migratedCount = 0;
            let hasMore = true;

            while (hasMore) {
                const batch = databaseService.getNextBatchToMigrate(lastId, BATCH_SIZE);
                if (batch.length === 0) {
                    hasMore = false;
                    continue;
                }

                // Insert batch
                databaseService.insertUsageRecordsBatch(batch);

                // Update progress
                lastId = batch[batch.length - 1].messageId;
                migratedCount += batch.length;

                databaseService.updateMigrationStatus({
                    migratedCount,
                    lastMigratedId: lastId,
                });

                // Broadcast progress
                this.broadcastMigrationProgress();

                // Yield to event loop to avoid blocking
                await new Promise(resolve => setImmediate(resolve));
            }

            // Mark as completed
            databaseService.updateMigrationStatus({
                status: 'completed',
                migratedCount,
                completedAt: new Date().toISOString(),
            });

            // Broadcast completion
            this.broadcastMigrationProgress();

            // Invalidate usage stats cache
            this.usageStatsCache = null;

            console.log(`[UsageMigration] Completed. Migrated ${migratedCount} records.`);
        } catch (error) {
            console.error('[UsageMigration] Error during migration:', error);
            databaseService.updateMigrationStatus({
                status: 'failed',
                errorMessage: error instanceof Error ? error.message : 'Unknown error',
            });
            this.broadcastMigrationProgress();
        } finally {
            this.usageMigrationRunning = false;
        }
    }

    // Broadcast migration progress to all thread sync clients
    private broadcastMigrationProgress(): void {
        const status = databaseService.getUsageMigrationStatus();
        if (!status) return;

        const percentage = (status.totalCount ?? 0) > 0 ? ((status.migratedCount ?? 0) / (status.totalCount ?? 1)) * 100 : 0;

        this.broadcastThreadSync('usage_migration_progress', {
            status: status.status,
            progress: status.migratedCount,
            total: status.totalCount,
            percentage: Math.round(percentage * 10) / 10,
            startedAt: status.startedAt,
            completedAt: status.completedAt,
            error: status.errorMessage,
        });
    }

    // Auto-start migration if needed (called during startup)
    startBackgroundUsageMigrationIfNeeded(): void {
        // Check if migration is already complete
        if (databaseService.isUsageMigrationComplete()) {
            console.log('[UsageMigration] Already completed, skipping');
            return;
        }

        // Start migration in background after a short delay to not block startup
        setTimeout(() => {
            this.runUsageMigration().catch(err => {
                console.error('[UsageMigration] Auto-start failed:', err);
            });
        }, 2000);
    }
}
