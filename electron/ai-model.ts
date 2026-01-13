/**
 * Shared AI model creation utilities.
 * This module provides a unified way to create AI models for different providers.
 */

import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAihubmix } from '@aihubmix/ai-sdk-provider';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createAzure } from '@ai-sdk/azure';
import { type Provider } from './database-sqlite';
import { networkFetch, wrapFetchWithProxy } from './network';
import { copilotService, COPILOT_REQUEST_HEADERS } from './copilot-service';
import { claudeSubscriptionService } from './claude-subscription-service';
import { providerRegistry } from './plugins/providerRegistry';

/**
 * Create an AI model instance for the given provider and model ID.
 * This is a shared utility used by tool-analysis, bash-analyzer, and other modules.
 */
export async function getAIModel(provider: Provider, modelId: string) {
    switch (provider.type) {
        case 'openai': {
            const openai = createOpenAI({
                apiKey: provider.apiKey,
                baseURL: provider.baseURL || undefined,
                fetch: networkFetch,
            });
            return openai(modelId);
        }
        case 'anthropic': {
            const anthropic = createAnthropic({
                apiKey: provider.apiKey,
                baseURL: provider.baseURL || undefined,
                fetch: networkFetch,
            });
            return anthropic(modelId);
        }
        case 'google': {
            const google = createGoogleGenerativeAI({
                apiKey: provider.apiKey,
                baseURL: provider.baseURL || undefined,
                fetch: networkFetch,
            });
            return google(modelId);
        }
        case 'openrouter': {
            const openrouter = createOpenRouter({
                apiKey: provider.apiKey,
                baseURL: provider.baseURL || undefined,
                fetch: networkFetch,
            });
            return openrouter(modelId);
        }
        case 'deepseek': {
            const deepseek = createDeepSeek({
                apiKey: provider.apiKey,
                baseURL: provider.baseURL || undefined,
                fetch: networkFetch,
            });
            return deepseek(modelId);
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
            return aihubmix(modelId);
        }
        case 'azure': {
            if (!provider.baseURL) {
                throw new Error('Base URL (Azure resource endpoint) is required for Azure provider');
            }
            const azure = createAzure({
                resourceName: provider.baseURL.replace(/^https?:\/\//, '').replace(/\.openai\.azure\.com.*$/, ''),
                apiKey: provider.apiKey,
                apiVersion: provider.isResponseAPI ? undefined : provider.apiVersion || '2024-08-01-preview',
                useDeploymentBasedUrls: !provider.isResponseAPI,
                fetch: networkFetch,
            });
            return azure(modelId);
        }
        case 'copilot': {
            // GitHub Copilot uses OpenAI-compatible API with dynamic token
            const copilotToken = await copilotService.getToken();
            const copilot = createOpenAICompatible({
                name: 'github-copilot',
                apiKey: copilotToken.token,
                baseURL: 'https://api.githubcopilot.com',
                headers: COPILOT_REQUEST_HEADERS,
                fetch: networkFetch,
            });
            return copilot(modelId);
        }
        case 'moonshot': {
            // Moonshot uses OpenAI-compatible API
            const moonshotBaseURL = provider.baseURL || 'https://api.moonshot.cn/v1';
            const moonshot = createOpenAICompatible({
                name: 'moonshot',
                apiKey: provider.apiKey,
                baseURL: moonshotBaseURL,
                fetch: networkFetch,
            });
            return moonshot(modelId);
        }
        case 'claude-subscription': {
            // Claude Subscription (Pro/Max) uses OAuth tokens with Anthropic API
            const claudeSubscriptionFetch: typeof fetch = async (input, init) => {
                const accessToken = await claudeSubscriptionService.getAccessToken();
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
                const headers: Record<string, string> = {
                    ...(init?.headers as Record<string, string>),
                    authorization: `Bearer ${accessToken}`,
                    'anthropic-beta': mergedBetas,
                };
                delete headers['x-api-key'];
                headers['user-agent'] = 'ai-sdk/anthropic/2.0.50 ai-sdk/provider-utils/3.0.18 runtime/bun/1.3.5';

                // Modify body to prepend Claude Code system message
                let modifiedInit = init;
                if (init?.body) {
                    try {
                        const bodyStr = typeof init.body === 'string' ? init.body : String(init.body);
                        const bodyObj = JSON.parse(bodyStr);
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
                                { type: 'text', text: bodyObj.system },
                            ];
                        }
                        modifiedInit = { ...init, body: JSON.stringify(bodyObj) };
                    } catch {
                        // Ignore parse errors
                    }
                }
                return fetch(input, { ...modifiedInit, headers });
            };
            const anthropic = createAnthropic({
                apiKey: '',
                fetch: claudeSubscriptionFetch,
                headers: {
                    'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
                },
            });
            return anthropic(modelId);
        }
        case 'zai-coding-plan': {
            // Z.AI Coding Plan uses OpenAI-compatible API
            // Coding Plan uses dedicated coding endpoint: https://api.z.ai/api/coding/paas/v4
            const zaiBaseURL = provider.baseURL || 'https://api.z.ai/api/coding/paas/v4';
            const zai = createOpenAICompatible({
                name: 'zai-coding-plan',
                apiKey: provider.apiKey,
                baseURL: zaiBaseURL,
                fetch: networkFetch,
            });
            return zai(modelId);
        }
        case 'custom': {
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

            const openai = createOpenAICompatible({
                name: provider.name,
                apiKey: provider.apiKey,
                baseURL: provider.baseURL!,
                fetch: customFetch,
            });
            return openai(modelId);
        }
        default:
            throw new Error(`Unsupported provider type: ${provider.type}`);
    }
}

/**
 * Create an AI model instance for a plugin-registered provider.
 * Uses the plugin's getSDKConfig() to get { apiKey, baseURL, fetch } and creates
 * a model using the appropriate AI SDK based on the provider's sdkType.
 *
 * For OpenAI SDK type, uses either Chat Completions API or Responses API
 * based on the sdkConfig.useResponsesAPI flag.
 */
async function getAIModelForPluginProvider(providerId: string, modelId: string) {
    // Get SDK config and type from plugin provider
    const sdkConfig = await providerRegistry.getSDKConfig(providerId);
    const sdkType = providerRegistry.getSDKType(providerId);

    console.log(
        `[AIModel] Creating model for plugin provider: ${providerId}, model: ${modelId}, sdkType: ${sdkType}, useResponsesAPI: ${sdkConfig.useResponsesAPI}`
    );

    // Create model using the appropriate SDK based on provider's sdkType
    // The custom fetch wrapper handles OAuth headers, request transformation, etc.
    switch (sdkType) {
        case 'google': {
            // Google Generative AI SDK (Gemini format)
            const google = createGoogleGenerativeAI({
                apiKey: sdkConfig.apiKey,
                baseURL: sdkConfig.baseURL,
                fetch: wrapFetchWithProxy(sdkConfig.fetch),
                headers: sdkConfig.headers,
            });
            return google(modelId);
        }

        case 'anthropic': {
            // Anthropic SDK
            const anthropic = createAnthropic({
                apiKey: sdkConfig.apiKey,
                baseURL: sdkConfig.baseURL,
                fetch: wrapFetchWithProxy(sdkConfig.fetch),
                headers: sdkConfig.headers,
            });
            return anthropic(modelId);
        }

        case 'openai':
        default: {
            // OpenAI SDK (default)
            const openai = createOpenAI({
                apiKey: sdkConfig.apiKey,
                baseURL: sdkConfig.baseURL,
                fetch: wrapFetchWithProxy(sdkConfig.fetch),
                headers: sdkConfig.headers,
            });
            // Use Responses API if explicitly requested by the plugin
            // (e.g., for Codex providers that require /responses endpoint)
            if (sdkConfig.useResponsesAPI) {
                return openai.responses(modelId);
            }
            return openai(modelId);
        }
    }
}

/**
 * Check if a provider ID is a plugin-registered provider.
 */
export function isPluginProvider(providerId: string): boolean {
    return providerRegistry.isPluginProvider(providerId);
}

/**
 * Get provider type by provider ID.
 * Returns the SDK type for plugin providers, or the database provider type.
 *
 * @param providerId - The provider ID
 * @returns The provider type string, or null if provider not found/disabled/not authenticated
 */
export async function getProviderTypeById(providerId: string): Promise<string | null> {
    if (isPluginProvider(providerId)) {
        // Plugin provider - check if authenticated first
        const isAuth = await providerRegistry.isAuthenticated(providerId);
        if (!isAuth) {
            return null;
        }
        return providerRegistry.getSDKType(providerId);
    } else {
        // Database provider
        const { databaseService } = await import('./database-sqlite');
        const provider = databaseService.getProviderById(providerId);
        if (!provider || !provider.enabled) {
            return null;
        }
        return provider.type;
    }
}

/**
 * Unified function to get an AI model by provider ID.
 * Automatically handles both database providers and plugin providers.
 *
 * @param providerId - The provider ID (can be database provider ID or plugin provider ID like "plugin:xxx:yyy")
 * @param modelId - The model ID to use
 * @returns The AI model instance, or null if provider not found/disabled/not authenticated
 */
export async function getAIModelByProviderId(providerId: string, modelId: string) {
    console.log(`[AIModel] getAIModelByProviderId called: providerId=${providerId}, modelId=${modelId}, isPlugin=${isPluginProvider(providerId)}`);
    if (isPluginProvider(providerId)) {
        // Plugin provider - check authentication first
        const isAuth = await providerRegistry.isAuthenticated(providerId);
        console.log(`[AIModel] Plugin provider authentication check: ${isAuth}`);
        if (!isAuth) {
            return null;
        }
        return getAIModelForPluginProvider(providerId, modelId);
    } else {
        // Database provider
        const { databaseService } = await import('./database-sqlite');
        const provider = databaseService.getProviderById(providerId);
        if (!provider || !provider.enabled) {
            return null;
        }
        return getAIModel(provider, modelId);
    }
}
