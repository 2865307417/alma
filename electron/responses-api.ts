/**
 * OpenAI Responses API to Chat Completions API Converter
 * Adapted from huggingface/responses.js
 *
 * This module provides a proxy that converts OpenAI Responses API requests
 * to Chat Completions API requests, enabling compatibility with providers
 * that only support the Chat Completions API (like Moonshot).
 */

import { z } from 'zod';
import OpenAI from 'openai';
import type { ChatCompletionCreateParamsStreaming, ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { FunctionParameters } from 'openai/resources/shared';
import type { Request, Response as ExpressResponse } from 'express';

// ============================================================================
// Types
// ============================================================================

interface ResponseUsage {
    input_tokens: number;
    input_tokens_details: { cached_tokens: number };
    output_tokens: number;
    output_tokens_details: { reasoning_tokens: number };
    total_tokens: number;
}

interface ResponseError {
    code: string;
    message: string;
}

interface ResponseObject {
    created_at: number;
    error: ResponseError | null;
    id: string;
    instructions: string | null;
    max_output_tokens: number | null;
    metadata: Record<string, string> | null;
    model: string;
    object: 'response';
    output: ResponseOutputItem[];
    status: 'in_progress' | 'completed' | 'failed' | 'incomplete';
    text?: { format: { type: string } };
    tool_choice: string | { type: string; name: string };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools: any[];
    temperature: number;
    top_p: number;
    usage: ResponseUsage;
}

interface ResponseOutputMessage {
    id: string;
    type: 'message';
    role: 'assistant';
    status: 'in_progress' | 'completed' | 'incomplete';
    content: ResponseContentPart[];
}

interface ResponseContentPartText {
    type: 'output_text';
    text: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    annotations: any[];
}

interface ResponseReasoningItem {
    id: string;
    type: 'reasoning';
    status: 'in_progress' | 'completed';
    content: ReasoningTextContent[];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    summary: any[];
}

interface ReasoningTextContent {
    type: 'reasoning_text';
    text: string;
}

interface ResponseFunctionToolCall {
    type: 'function_call';
    id: string;
    call_id: string;
    name: string;
    arguments: string;
    status?: 'in_progress' | 'completed' | 'incomplete';
}

type ResponseContentPart = ResponseContentPartText | { type: 'refusal'; refusal: string };
type ResponseOutputItem = ResponseOutputMessage | ResponseReasoningItem | ResponseFunctionToolCall;

interface ResponseStreamEvent {
    type: string;
    sequence_number: number;
    response?: ResponseObject;
    output_index?: number;
    content_index?: number;
    item_id?: string;
    item?: ResponseOutputItem;
    part?: ResponseContentPart | ReasoningTextContent;
    delta?: string;
    text?: string;
    arguments?: string;
}

// ============================================================================
// Schemas
// ============================================================================

const inputContentSchema = z.array(
    z.union([
        z.object({
            type: z.literal('input_text'),
            text: z.string(),
        }),
        z.object({
            type: z.literal('input_image'),
            image_url: z.string(),
        }),
    ])
);

export const createResponseParamsSchema = z.object({
    include: z.array(z.string()).optional(),
    input: z.union([
        z.string(),
        z.array(
            z.union([
                z.object({
                    content: z.union([z.string(), inputContentSchema]),
                    role: z.enum(['user', 'assistant', 'system', 'developer']),
                    type: z.enum(['message']).default('message'),
                }),
                z.object({
                    role: z.enum(['user', 'system', 'developer']),
                    status: z.enum(['in_progress', 'completed', 'incomplete']).nullable().default(null),
                    content: inputContentSchema,
                    type: z.enum(['message']).default('message'),
                }),
                z.object({
                    id: z.string().optional(),
                    role: z.enum(['assistant']),
                    status: z.enum(['in_progress', 'completed', 'incomplete']).optional(),
                    type: z.enum(['message']).default('message'),
                    content: z.array(
                        z.union([
                            z.object({
                                type: z.literal('output_text'),
                                text: z.string(),
                                annotations: z.array(z.record(z.string(), z.any())).nullable().optional(),
                                logprobs: z.array(z.record(z.string(), z.any())).nullable().optional(),
                            }),
                            z.object({
                                type: z.literal('refusal'),
                                refusal: z.string(),
                            }),
                        ])
                    ),
                }),
                z.object({
                    type: z.literal('function_call'),
                    id: z.string().optional(),
                    call_id: z.string(),
                    name: z.string(),
                    arguments: z.string(),
                    status: z.enum(['in_progress', 'completed', 'incomplete']).optional(),
                }),
                z.object({
                    call_id: z.string(),
                    output: z.string(),
                    type: z.literal('function_call_output'),
                    id: z.string().optional(),
                    status: z.enum(['in_progress', 'completed', 'incomplete']).optional(),
                }),
                // Catch-all for other input types (item_reference, reasoning, etc.)
                z
                    .object({
                        type: z.string(),
                    })
                    .passthrough(),
            ])
        ),
    ]),
    instructions: z.string().nullable().default(null),
    max_output_tokens: z.number().int().min(0).nullable().default(null),
    metadata: z
        .record(z.string().max(64), z.string().max(512))
        .refine(val => Object.keys(val).length <= 16, {
            message: 'Must have at most 16 items',
        })
        .nullable()
        .default(null),
    model: z.string(),
    reasoning: z
        .object({
            effort: z.enum(['low', 'medium', 'high']).default('medium'),
            summary: z.enum(['auto', 'concise', 'detailed']).nullable().default(null),
        })
        .optional(),
    stream: z.boolean().default(false),
    temperature: z.number().min(0).max(2).default(1),
    text: z
        .object({
            format: z.union([
                z.object({
                    type: z.literal('text'),
                }),
                z.object({
                    type: z.literal('json_object'),
                }),
                z.object({
                    type: z.literal('json_schema'),
                    name: z
                        .string()
                        .max(64, 'Must be at most 64 characters')
                        .regex(/^[a-zA-Z0-9_-]+$/, 'Only letters, numbers, underscores, and dashes are allowed'),
                    description: z.string().optional(),
                    schema: z.record(z.string(), z.any()),
                    strict: z.boolean().default(false),
                }),
            ]),
        })
        .optional(),
    tool_choice: z
        .union([
            z.enum(['auto', 'none', 'required']),
            z.object({
                type: z.literal('function'),
                name: z.string(),
            }),
        ])
        .optional(),
    tools: z
        .array(
            z.union([
                // Function tool
                z.object({
                    name: z.string(),
                    parameters: z.record(z.string(), z.any()).optional(),
                    strict: z.boolean().optional(),
                    type: z.literal('function'),
                    description: z.string().optional(),
                }),
                // Other tool types (web_search, code_interpreter, etc.) - pass through
                z
                    .object({
                        type: z.string(),
                    })
                    .passthrough(),
            ])
        )
        .optional(),
    top_p: z.number().min(0).max(1).default(1),
});

export type CreateResponseParams = z.infer<typeof createResponseParamsSchema>;

// ============================================================================
// Utilities
// ============================================================================

let idCounter = 0;
function generateUniqueId(prefix: string): string {
    idCounter++;
    return `${prefix}_${Date.now()}_${idCounter.toString(36)}`;
}

const SEQUENCE_NUMBER_PLACEHOLDER = -1;

// ============================================================================
// Main Handler
// ============================================================================

export async function handleResponsesApiRequest(req: Request, res: ExpressResponse, openaiBaseUrl: string, apiKey: string): Promise<void> {
    const startTime = Date.now();
    console.log(`[Responses API] Request started at ${startTime}`);
    console.log(`[Responses API] Raw request body:`, JSON.stringify(req.body).slice(0, 2000));
    // Log each input item's type and role for debugging
    if (Array.isArray(req.body?.input)) {
        console.log(`[Responses API] Input items (${req.body.input.length}):`);
        req.body.input.forEach((item: { type?: string; role?: string }, i: number) => {
            console.log(`  [${i}] type=${item.type}, role=${item.role}`);
        });
    }

    // Validate request body
    const parseResult = createResponseParamsSchema.safeParse(req.body);
    if (!parseResult.success) {
        console.error(`[Responses API] Validation failed:`, JSON.stringify(parseResult.error.issues, null, 2));
        // Log more details for union errors
        for (const issue of parseResult.error.issues) {
            if (issue.code === 'invalid_union' && 'unionErrors' in issue) {
                console.error(`[Responses API] Union error details at path [${issue.path.join('.')}]:`, JSON.stringify(issue.unionErrors, null, 2));
            }
        }
        res.status(400).json({
            error: {
                message: 'Invalid request body',
                details: parseResult.error.issues,
            },
        });
        return;
    }
    console.log(`[Responses API] Validation took ${Date.now() - startTime}ms`);

    const body = parseResult.data;
    console.log(`[Responses API] Request body:`, JSON.stringify(body).slice(0, 500));

    // Run all requests as stream internally
    const events = runCreateResponseStream(body, openaiBaseUrl, apiKey);

    // Return in the correct format depending on the user 'stream' flag
    if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('Cache-Control', 'no-cache');
        res.flushHeaders(); // 立即发送响应头
        console.log(`[Responses API] Headers sent at ${Date.now() - startTime}ms`);
        for await (const event of events) {
            console.debug(`[Responses API] Event #${event.sequence_number}: ${event.type}`);
            res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
        res.end();
    } else {
        console.debug('[Responses API] Non-stream request');
        for await (const event of events) {
            if (event.type === 'response.completed' || event.type === 'response.failed') {
                console.debug(`[Responses API] ${event.type}`);
                res.json(event.response);
            }
        }
    }
}

// ============================================================================
// Stream Logic
// ============================================================================

async function* runCreateResponseStream(body: CreateResponseParams, openaiBaseUrl: string, apiKey: string): AsyncGenerator<ResponseStreamEvent> {
    let sequenceNumber = 0;

    // Prepare response object
    const responseObject: ResponseObject = {
        created_at: Math.floor(Date.now() / 1000),
        error: null,
        id: generateUniqueId('resp'),
        instructions: body.instructions,
        max_output_tokens: body.max_output_tokens,
        metadata: body.metadata,
        model: body.model,
        object: 'response',
        output: [],
        status: 'in_progress',
        text: body.text,
        tool_choice: body.tool_choice ?? 'auto',
        tools: body.tools ?? [],
        temperature: body.temperature,
        top_p: body.top_p,
        usage: {
            input_tokens: 0,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 0,
        },
    };

    // Response created event
    yield {
        type: 'response.created',
        response: responseObject,
        sequence_number: sequenceNumber++,
    };

    // Response in progress event
    yield {
        type: 'response.in_progress',
        response: responseObject,
        sequence_number: sequenceNumber++,
    };

    try {
        for await (const event of innerRunStream(body, responseObject, openaiBaseUrl, apiKey)) {
            yield { ...event, sequence_number: sequenceNumber++ };
        }
    } catch (error) {
        console.error('[Responses API] Error in stream:', error);
        const message =
            typeof error === 'object' && error && 'message' in error && typeof (error as { message: unknown }).message === 'string'
                ? (error as { message: string }).message
                : 'An error occurred in stream';

        responseObject.status = 'failed';
        responseObject.error = {
            code: 'server_error',
            message,
        };
        yield {
            type: 'response.failed',
            response: responseObject,
            sequence_number: sequenceNumber++,
        };
        return;
    }

    // Response completed event
    responseObject.status = 'completed';
    yield {
        type: 'response.completed',
        response: responseObject,
        sequence_number: sequenceNumber++,
    };
}

async function* innerRunStream(
    body: CreateResponseParams,
    responseObject: ResponseObject,
    openaiBaseUrl: string,
    apiKey: string
): AsyncGenerator<ResponseStreamEvent> {
    // Prepare tools for the LLM (only function tools are supported)
    let tools: ChatCompletionTool[] | undefined = [];
    if (body.tools) {
        for (const tool of body.tools) {
            if (tool.type === 'function' && 'name' in tool) {
                const funcTool = tool as {
                    type: 'function';
                    name: string;
                    parameters?: Record<string, unknown>;
                    description?: string;
                    strict?: boolean;
                };
                tools.push({
                    type: 'function',
                    function: {
                        name: funcTool.name,
                        parameters: (funcTool.parameters || {}) as FunctionParameters,
                        description: funcTool.description,
                        strict: funcTool.strict,
                    },
                });
            }
            // Non-function tools (web_search, code_interpreter, etc.) are ignored
            // as they are not supported by standard Chat Completions API
        }
    }
    if (tools.length === 0) {
        tools = undefined;
    }

    // Convert input to Chat Completion format
    const messages: ChatCompletionMessageParam[] = body.instructions ? [{ role: 'system', content: body.instructions }] : [];

    if (Array.isArray(body.input)) {
        messages.push(
            ...body.input
                .map((item): ChatCompletionMessageParam | undefined => {
                    switch (item.type) {
                        case 'function_call':
                            return {
                                role: 'assistant',
                                content: null,
                                tool_calls: [
                                    {
                                        id: item.call_id,
                                        type: 'function',
                                        function: {
                                            name: item.name,
                                            arguments: item.arguments,
                                        },
                                    },
                                ],
                            };
                        case 'function_call_output':
                            return {
                                role: 'tool',
                                content: item.output,
                                tool_call_id: item.call_id,
                            };
                        case 'message':
                        case undefined: {
                            const role = item.role === 'developer' ? 'system' : item.role;
                            if (role === 'assistant' || role === 'user' || role === 'system') {
                                const content =
                                    typeof item.content === 'string'
                                        ? item.content
                                        : item.content
                                              .map(c => {
                                                  if ('text' in c && c.type === 'input_text') {
                                                      return { type: 'text' as const, text: c.text };
                                                  }
                                                  if ('text' in c && c.type === 'output_text') {
                                                      return c.text ? { type: 'text' as const, text: c.text } : undefined;
                                                  }
                                                  if (c.type === 'input_image') {
                                                      return {
                                                          type: 'image_url' as const,
                                                          image_url: { url: c.image_url },
                                                      };
                                                  }
                                                  if (c.type === 'refusal') {
                                                      return undefined;
                                                  }
                                                  return undefined;
                                              })
                                              .filter((x): x is NonNullable<typeof x> => x !== undefined);

                                const flatContent = Array.isArray(content) && content.length === 1 && content[0].type === 'text' ? content[0].text : content;

                                return {
                                    role,
                                    content: flatContent,
                                } as ChatCompletionMessageParam;
                            }
                            return undefined;
                        }
                        default:
                            return undefined;
                    }
                })
                .filter((m): m is ChatCompletionMessageParam => m !== undefined)
        );
    } else {
        messages.push({ role: 'user', content: body.input });
    }

    // Prepare Chat Completion payload
    const payload: ChatCompletionCreateParamsStreaming = {
        model: body.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: body.max_output_tokens === null ? undefined : body.max_output_tokens,
        response_format: body.text?.format
            ? body.text.format.type === 'json_schema'
                ? {
                      type: 'json_schema',
                      json_schema: {
                          description: body.text.format.description,
                          name: body.text.format.name,
                          schema: body.text.format.schema,
                          strict: false,
                      },
                  }
                : { type: body.text.format.type }
            : undefined,
        reasoning_effort: body.reasoning?.effort,
        temperature: body.temperature,
        tool_choice:
            typeof body.tool_choice === 'string'
                ? body.tool_choice
                : body.tool_choice
                  ? {
                        type: 'function',
                        function: { name: body.tool_choice.name },
                    }
                  : undefined,
        tools,
        top_p: body.top_p,
    };

    // Call the LLM
    for await (const event of handleOneTurnStream(payload, responseObject, openaiBaseUrl, apiKey)) {
        yield event;
    }
}

interface DeltaWithReasoning {
    content?: string | null;
    reasoning?: string | null;
    reasoning_content?: string | null;
    tool_calls?: Array<{
        index: number;
        id?: string;
        function?: {
            name?: string;
            arguments?: string;
        };
    }>;
}

async function* handleOneTurnStream(
    payload: ChatCompletionCreateParamsStreaming,
    responseObject: ResponseObject,
    openaiBaseUrl: string,
    apiKey: string
): AsyncGenerator<ResponseStreamEvent> {
    const client = new OpenAI({
        baseURL: openaiBaseUrl,
        apiKey: apiKey,
    });

    const stream = await client.chat.completions.create(payload);
    const previousInputTokens = responseObject.usage?.input_tokens ?? 0;
    const previousOutputTokens = responseObject.usage?.output_tokens ?? 0;
    const previousTotalTokens = responseObject.usage?.total_tokens ?? 0;
    let currentTextMode: 'text' | 'reasoning' = 'text';

    for await (const chunk of stream) {
        if (chunk.usage) {
            responseObject.usage = {
                input_tokens: previousInputTokens + chunk.usage.prompt_tokens,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens: previousOutputTokens + chunk.usage.completion_tokens,
                output_tokens_details: { reasoning_tokens: 0 },
                total_tokens: previousTotalTokens + chunk.usage.total_tokens,
            };
        }

        if (!chunk.choices[0]) {
            continue;
        }

        const delta = chunk.choices[0].delta as DeltaWithReasoning;
        const reasoningText = delta.reasoning ?? delta.reasoning_content;

        if (delta.content || reasoningText) {
            const currentOutputItem = responseObject.output.at(-1);

            // Handle mode switching between text and reasoning
            if (reasoningText) {
                if (currentTextMode === 'text' && currentOutputItem) {
                    for await (const event of closeLastOutputItem(responseObject)) {
                        yield event;
                    }
                }
                currentTextMode = 'reasoning';
            } else if (delta.content) {
                if (currentTextMode === 'reasoning' && currentOutputItem) {
                    for await (const event of closeLastOutputItem(responseObject)) {
                        yield event;
                    }
                }
                currentTextMode = 'text';
            }

            // Create new output item if needed
            if (currentTextMode === 'text') {
                if (currentOutputItem?.type !== 'message' || (currentOutputItem as ResponseOutputMessage)?.status !== 'in_progress') {
                    const outputObject: ResponseOutputMessage = {
                        id: generateUniqueId('msg'),
                        type: 'message',
                        role: 'assistant',
                        status: 'in_progress',
                        content: [],
                    };
                    responseObject.output.push(outputObject);

                    yield {
                        type: 'response.output_item.added',
                        output_index: responseObject.output.length - 1,
                        item: outputObject,
                        sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                    };
                }
            } else if (currentTextMode === 'reasoning') {
                if (currentOutputItem?.type !== 'reasoning' || (currentOutputItem as ResponseReasoningItem)?.status !== 'in_progress') {
                    const outputObject: ResponseReasoningItem = {
                        id: generateUniqueId('rs'),
                        type: 'reasoning',
                        status: 'in_progress',
                        content: [],
                        summary: [],
                    };
                    responseObject.output.push(outputObject);

                    yield {
                        type: 'response.output_item.added',
                        output_index: responseObject.output.length - 1,
                        item: outputObject,
                        sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                    };
                }
            }

            // Handle content
            if (currentTextMode === 'text') {
                const currentOutputMessage = responseObject.output.at(-1) as ResponseOutputMessage;
                if (currentOutputMessage.content.length === 0) {
                    const contentPart: ResponseContentPartText = {
                        type: 'output_text',
                        text: '',
                        annotations: [],
                    };
                    currentOutputMessage.content.push(contentPart);

                    yield {
                        type: 'response.content_part.added',
                        item_id: currentOutputMessage.id,
                        output_index: responseObject.output.length - 1,
                        content_index: currentOutputMessage.content.length - 1,
                        part: contentPart,
                        sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                    };
                }

                const contentPart = currentOutputMessage.content.at(-1) as ResponseContentPartText;
                contentPart.text += delta.content;
                yield {
                    type: 'response.output_text.delta',
                    item_id: currentOutputMessage.id,
                    output_index: responseObject.output.length - 1,
                    content_index: currentOutputMessage.content.length - 1,
                    delta: delta.content as string,
                    sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                };
            } else if (currentTextMode === 'reasoning') {
                const currentReasoningItem = responseObject.output.at(-1) as ResponseReasoningItem;
                if (currentReasoningItem.content.length === 0) {
                    const contentPart: ReasoningTextContent = {
                        type: 'reasoning_text',
                        text: '',
                    };
                    currentReasoningItem.content.push(contentPart);

                    yield {
                        type: 'response.content_part.added',
                        item_id: currentReasoningItem.id,
                        output_index: responseObject.output.length - 1,
                        content_index: currentReasoningItem.content.length - 1,
                        part: contentPart,
                        sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                    };
                }

                const contentPart = currentReasoningItem.content.at(-1) as ReasoningTextContent;
                contentPart.text += reasoningText;
                yield {
                    type: 'response.reasoning_text.delta',
                    item_id: currentReasoningItem.id,
                    output_index: responseObject.output.length - 1,
                    content_index: currentReasoningItem.content.length - 1,
                    delta: reasoningText as string,
                    sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                };
            }
        } else if (delta.tool_calls && delta.tool_calls.length > 0) {
            const toolCall = delta.tool_calls[0];
            let currentOutputItem = responseObject.output.at(-1);

            if (toolCall.function?.name) {
                // New tool call
                const newOutputObject: ResponseFunctionToolCall = {
                    type: 'function_call',
                    id: generateUniqueId('fc'),
                    call_id: toolCall.id ?? generateUniqueId('call'),
                    name: toolCall.function.name,
                    arguments: '',
                };

                responseObject.output.push(newOutputObject);
                yield {
                    type: 'response.output_item.added',
                    output_index: responseObject.output.length - 1,
                    item: newOutputObject,
                    sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                };
            }

            if (toolCall.function?.arguments) {
                currentOutputItem = responseObject.output.at(-1) as ResponseFunctionToolCall;
                currentOutputItem.arguments += toolCall.function.arguments;
                yield {
                    type: 'response.function_call_arguments.delta',
                    item_id: currentOutputItem.id,
                    output_index: responseObject.output.length - 1,
                    delta: toolCall.function.arguments,
                    sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
                };
            }
        }
    }

    // Close the last output item
    for await (const event of closeLastOutputItem(responseObject)) {
        yield event;
    }
}

async function* closeLastOutputItem(responseObject: ResponseObject): AsyncGenerator<ResponseStreamEvent> {
    const lastOutputItem = responseObject.output.at(-1);
    if (!lastOutputItem) return;

    if (lastOutputItem.type === 'message') {
        const contentPart = lastOutputItem.content.at(-1);
        if (contentPart?.type === 'output_text') {
            yield {
                type: 'response.output_text.done',
                item_id: lastOutputItem.id,
                output_index: responseObject.output.length - 1,
                content_index: lastOutputItem.content.length - 1,
                text: contentPart.text,
                sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
            };

            yield {
                type: 'response.content_part.done',
                item_id: lastOutputItem.id,
                output_index: responseObject.output.length - 1,
                content_index: lastOutputItem.content.length - 1,
                part: contentPart,
                sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
            };
        }

        lastOutputItem.status = 'completed';
        yield {
            type: 'response.output_item.done',
            output_index: responseObject.output.length - 1,
            item: lastOutputItem,
            sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
        };
    } else if (lastOutputItem.type === 'reasoning') {
        const contentPart = lastOutputItem.content.at(-1);
        if (contentPart) {
            yield {
                type: 'response.reasoning_text.done',
                item_id: lastOutputItem.id,
                output_index: responseObject.output.length - 1,
                content_index: lastOutputItem.content.length - 1,
                text: contentPart.text,
                sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
            };

            yield {
                type: 'response.content_part.done',
                item_id: lastOutputItem.id,
                output_index: responseObject.output.length - 1,
                content_index: lastOutputItem.content.length - 1,
                part: contentPart,
                sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
            };
        }

        lastOutputItem.status = 'completed';
        yield {
            type: 'response.output_item.done',
            output_index: responseObject.output.length - 1,
            item: lastOutputItem,
            sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
        };
    } else if (lastOutputItem.type === 'function_call') {
        yield {
            type: 'response.function_call_arguments.done',
            item_id: lastOutputItem.id,
            output_index: responseObject.output.length - 1,
            arguments: lastOutputItem.arguments,
            sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
        };

        lastOutputItem.status = 'completed';
        yield {
            type: 'response.output_item.done',
            output_index: responseObject.output.length - 1,
            item: lastOutputItem,
            sequence_number: SEQUENCE_NUMBER_PLACEHOLDER,
        };
    }
}
