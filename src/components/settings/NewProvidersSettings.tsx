import { useState, useEffect, useCallback, useMemo, useDeferredValue, useRef, memo } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, DebouncedInput } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { apiClient, ProviderConfig, ProviderModel, ModelWithCapabilities, ModelCapabilities } from '@/services';
import { useI18n, useAnalytics, AnalyticsEvents } from '@/hooks';
import { useProvidersWithSync } from '@/hooks/useProvidersWithSync';
import { useMCPServers } from '@/hooks/useMCPServers';
import { cn } from '@/lib/utils';
import {
    Search,
    Trash2,
    RefreshCw,
    Eye,
    EyeOff,
    ImageIcon,
    Wrench,
    Brain,
    MessageSquare,
    ExternalLink,
    Plus,
    Download,
    Loader2,
    CheckCircle2,
    XCircle,
    Zap,
    Terminal,
    Settings2,
    Check,
    ChevronsUpDown,
} from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { ProviderLogo } from '@/components/ui/provider-logo';
import { GithubCopilotSettings } from './GithubCopilotSettings';
import { Checkbox } from '@/components/ui/checkbox';

// ACP authentication method options per command
interface ACPAuthMethod {
    id: string;
    name: string;
    description: string;
}

const ACP_AUTH_METHODS: Record<string, ACPAuthMethod[]> = {
    // Claude Code ACP handles auth externally via `claude /login` - no ACP authenticate method needed
    'claude-code-acp': [],
    gemini: [
        { id: 'google-account', name: 'Google Account', description: 'Login with your Google account' },
        { id: 'gemini-api-key', name: 'Gemini API Key', description: 'Requires GEMINI_API_KEY env var' },
    ],
    'codex-acp': [
        { id: 'chatgpt', name: 'ChatGPT Login', description: 'Use your ChatGPT login (requires paid subscription)' },
        { id: 'codex-api-key', name: 'Codex API Key', description: 'Requires CODEX_API_KEY env var' },
        { id: 'openai-api-key', name: 'OpenAI API Key', description: 'Requires OPENAI_API_KEY env var' },
    ],
};

// Get auth methods for a given ACP command, with fallback for custom commands
function getACPAuthMethods(acpCommand: string | null | undefined): ACPAuthMethod[] {
    if (!acpCommand) return [];
    return ACP_AUTH_METHODS[acpCommand] || [];
}

interface ProviderWithModels extends Omit<ProviderConfig, 'availableModels'> {
    availableModels: ProviderModel[];
    availableModelsWithCapabilities: ModelWithCapabilities[];
    isLoadingModels: boolean;
    modelsError?: string;
    modelsErrorDetails?: string;
}

// Helper function to get capability badges for a model
function getModelCapabilityBadges(capabilities: ModelCapabilities | undefined) {
    if (!capabilities) return [];

    const badges: Array<{ key: string; label: string; icon: React.ReactNode; color: string; tooltip: string }> = [];

    // Subtle, muted style that works well in both light and dark modes
    const badgeStyle = 'bg-muted/60 text-muted-foreground/80 border border-border/40';

    if (capabilities.vision) {
        badges.push({
            key: 'vision',
            label: 'Vision',
            icon: <Eye className="h-3 w-3 opacity-70" />,
            color: badgeStyle,
            tooltip: 'Supports image input',
        });
    }

    if (capabilities.imageOutput) {
        badges.push({
            key: 'image-gen',
            label: 'Image',
            icon: <ImageIcon className="h-3 w-3 opacity-70" />,
            color: badgeStyle,
            tooltip: 'Can generate images',
        });
    }

    if (capabilities.functionCalling) {
        badges.push({
            key: 'tools',
            label: 'Tools',
            icon: <Wrench className="h-3 w-3 opacity-70" />,
            color: badgeStyle,
            tooltip: 'Supports function calling',
        });
    }

    if (capabilities.reasoning) {
        badges.push({
            key: 'reasoning',
            label: 'Reasoning',
            icon: <Brain className="h-3 w-3 opacity-70" />,
            color: badgeStyle,
            tooltip: 'Extended thinking/reasoning',
        });
    }

    if (capabilities.contextWindow) {
        const ctxLabel =
            capabilities.contextWindow >= 1000000
                ? `${Math.round(capabilities.contextWindow / 1000000)}M`
                : `${Math.round(capabilities.contextWindow / 1000)}K`;
        badges.push({
            key: 'context',
            label: ctxLabel,
            icon: <MessageSquare className="h-3 w-3 opacity-70" />,
            color: badgeStyle,
            tooltip: `${capabilities.contextWindow.toLocaleString()} token context window`,
        });
    }

    return badges;
}

const PREDEFINED_PROVIDERS = [
    {
        id: 'openai',
        name: 'OpenAI',
        type: 'openai' as const,
        description: 'OpenAI GPT models including GPT-4 and GPT-3.5',
        baseURL: 'https://api.openai.com/v1',
        models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-3.5-turbo'],
    },
    {
        id: 'anthropic',
        name: 'Anthropic',
        type: 'anthropic' as const,
        description: 'Claude models from Anthropic',
        baseURL: '',
        models: ['claude-3-5-sonnet-20241022', 'claude-3-7-sonnet-20250219', 'claude-3-5-haiku-20241022', 'claude-3-7-sonnet-latest'],
    },
    {
        id: 'gemini',
        name: 'Google Gemini',
        type: 'google' as const,
        description: 'Google Gemini AI models',
        baseURL: '',
        models: ['gemini-1.5-pro', 'gemini-1.5-flash', 'gemini-1.0-pro'],
    },
    {
        id: 'aihubmix',
        name: 'AiHubMix',
        type: 'aihubmix' as const,
        descriptionKey: 'providers.aihubmix.description',
        baseURL: 'https://aihubmix.com/v1',
        models: ['gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet-20241022', 'gemini-1.5-pro', 'deepseek-chat'],
    },
    {
        id: 'deepseek',
        name: 'DeepSeek',
        type: 'deepseek' as const,
        description: 'DeepSeek AI models with reasoning capabilities',
        baseURL: 'https://api.deepseek.com',
        models: ['deepseek-chat', 'deepseek-reasoner'],
    },
    {
        id: 'moonshot',
        name: 'Moonshot',
        type: 'moonshot' as const,
        description: 'Moonshot AI (Kimi) models with long context support',
        baseURL: 'https://api.moonshot.cn/v1',
        models: [],
    },
    {
        id: 'openrouter',
        name: 'OpenRouter',
        type: 'openrouter' as const,
        description: 'Access hundreds of AI models through OpenRouter unified API',
        baseURL: 'https://openrouter.ai/api/v1',
        models: ['openai/gpt-4o', 'openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'google/gemini-pro-1.5', 'meta-llama/llama-3.2-90b-instruct'],
    },
    {
        id: 'azure',
        name: 'Azure OpenAI',
        type: 'azure' as const,
        description: 'Microsoft Azure OpenAI Service with enterprise features',
        baseURL: '', // User needs to provide their Azure resource endpoint
        models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4', 'gpt-4-turbo', 'gpt-35-turbo'],
        requiresBaseURL: true, // Azure requires the resource endpoint URL
    },
    {
        id: 'copilot',
        name: 'GitHub Copilot',
        type: 'copilot' as const,
        description: 'Access AI models through your GitHub Copilot subscription (requires OAuth)',
        baseURL: 'https://api.githubcopilot.com',
        models: ['gpt-4o', 'gpt-4o-mini', 'claude-3.5-sonnet', 'claude-sonnet-4', 'o1', 'o1-mini', 'o3-mini'],
        isOAuth: true, // Special flag to indicate OAuth-based authentication
    },
    // ACP (Agent Communication Protocol) Providers
    {
        id: 'claude-code-acp',
        name: 'Claude Code (ACP)',
        type: 'acp' as const,
        description: 'Claude Code agent via ACP protocol - spawns local Claude Code process',
        baseURL: '',
        acpCommand: 'claude-code-acp',
        acpArgs: [] as string[],
        models: [],
        isACP: true, // Flag to indicate ACP-based provider (no API key needed)
    },
    {
        id: 'gemini-acp',
        name: 'Gemini CLI (ACP)',
        type: 'acp' as const,
        description: 'Gemini CLI agent via ACP protocol - spawns local Gemini process',
        baseURL: '',
        acpCommand: 'gemini',
        acpArgs: ['--experimental-acp'] as string[],
        models: [],
        isACP: true,
    },
    {
        id: 'codex-acp',
        name: 'Codex CLI (ACP)',
        type: 'acp' as const,
        description: 'OpenAI Codex CLI agent via ACP protocol - spawns local Codex process',
        baseURL: '',
        acpCommand: 'codex-acp',
        acpArgs: [] as string[],
        models: [],
        isACP: true,
    },
] as const;

const PREDEFINED_PROVIDER_ORDER = PREDEFINED_PROVIDERS.reduce<Record<string, number>>((acc, provider, index) => {
    acc[provider.id] = index;
    return acc;
}, {});

const PROVIDER_API_KEY_LINKS: Record<string, { url: string; label: string }> = {
    openai: { url: 'https://platform.openai.com/api-keys', label: 'OpenAI API Keys' },
    anthropic: { url: 'https://console.anthropic.com/settings/keys', label: 'Anthropic Console' },
    gemini: { url: 'https://aistudio.google.com/apikey', label: 'Google AI Studio' },
    deepseek: { url: 'https://platform.deepseek.com/api_keys', label: 'DeepSeek Platform' },
    moonshot: { url: 'https://platform.moonshot.cn/console/api-keys', label: 'Moonshot Console' },
    aihubmix: { url: 'https://aihubmix.com/?aff=pb1N', label: 'AiHubMix' },
    openrouter: { url: 'https://openrouter.ai/keys', label: 'OpenRouter Keys' },
    azure: { url: 'https://portal.azure.com/#view/Microsoft_Azure_ProjectOxford/CognitiveServicesHub/~/OpenAI', label: 'Azure OpenAI Portal' },
};

// Virtualized models list component for better performance
interface VirtualModelsListProps {
    models: ProviderModel[];
    enabledModels: ProviderModel[];
    modelsWithCapabilities: ModelWithCapabilities[];
    onToggle: (modelId: string, enabled: boolean) => void;
    onDelete?: (modelId: string) => void;
    onEditOptions?: (model: ProviderModel) => void;
}

const VirtualModelsList = memo(function VirtualModelsList({
    models,
    enabledModels,
    modelsWithCapabilities,
    onToggle,
    onDelete,
    onEditOptions,
}: VirtualModelsListProps) {
    const parentRef = useRef<HTMLDivElement>(null);

    const virtualizer = useVirtualizer({
        count: models.length,
        getScrollElement: () => parentRef.current,
        estimateSize: () => 48,
        overscan: 5,
    });

    return (
        <div ref={parentRef} className="max-h-64 overflow-y-auto border rounded-md">
            <div
                style={{
                    height: `${virtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative',
                }}
            >
                {virtualizer.getVirtualItems().map(virtualRow => {
                    const model = models[virtualRow.index];
                    const isEnabled = enabledModels.some(m => m.id === model.id);
                    const modelWithCaps = modelsWithCapabilities.find(m => m.id === model.id);
                    const isManual = modelWithCaps?.isManual;
                    const badges = getModelCapabilityBadges(modelWithCaps?.capabilities);

                    return (
                        <div
                            key={model.id}
                            style={{
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                width: '100%',
                                height: `${virtualRow.size}px`,
                                transform: `translateY(${virtualRow.start}px)`,
                            }}
                        >
                            <div className="flex items-center gap-3 px-3 py-2 h-full border-b hover:bg-muted/50">
                                <div className="flex flex-col gap-1 min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm font-mono truncate">{model.name && model.name !== model.id ? model.name : model.id}</span>
                                        {isManual && (
                                            <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 shrink-0">
                                                Manual
                                            </Badge>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                        {badges.map(badge =>
                                            badge.key === 'context' ? (
                                                <Tooltip key={badge.key}>
                                                    <TooltipTrigger asChild>
                                                        <span className="text-[10px] text-muted-foreground/70 hover:text-muted-foreground">{badge.label}</span>
                                                    </TooltipTrigger>
                                                    <TooltipContent side="top">
                                                        <p>{badge.tooltip}</p>
                                                    </TooltipContent>
                                                </Tooltip>
                                            ) : (
                                                <Tooltip key={badge.key}>
                                                    <TooltipTrigger asChild>
                                                        <span className="text-muted-foreground/70 hover:text-muted-foreground">{badge.icon}</span>
                                                    </TooltipTrigger>
                                                    <TooltipContent side="top">
                                                        <p>{badge.tooltip}</p>
                                                    </TooltipContent>
                                                </Tooltip>
                                            )
                                        )}
                                        <span className="text-[10px] text-muted-foreground/50 font-mono ml-auto">{model.id}</span>
                                    </div>
                                </div>
                                <div className="flex items-center gap-1 flex-shrink-0">
                                    {isEnabled && onEditOptions && (
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={() => {
                                                        const enabledModel = enabledModels.find(m => m.id === model.id);
                                                        if (enabledModel) onEditOptions(enabledModel);
                                                    }}
                                                    className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground"
                                                >
                                                    <Settings2 className="h-3.5 w-3.5" />
                                                </Button>
                                            </TooltipTrigger>
                                            <TooltipContent side="top">
                                                <p>Provider Options</p>
                                            </TooltipContent>
                                        </Tooltip>
                                    )}
                                    {isManual && onDelete && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => onDelete(model.id)}
                                            className="h-6 w-6 p-0 text-muted-foreground hover:text-destructive"
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </Button>
                                    )}
                                    <Switch checked={isEnabled} onCheckedChange={enabled => onToggle(model.id, enabled)} />
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
});

// Model Combobox component for selecting models from linked provider
interface ModelComboboxProps {
    models: ProviderModel[];
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
}

function ModelCombobox({ models, value, onChange, placeholder }: ModelComboboxProps) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button variant="outline" role="combobox" aria-expanded={open} className="w-full h-8 justify-between text-sm font-normal">
                    <span className="truncate">{value || <span className="text-muted-foreground">{placeholder}</span>}</span>
                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[300px] p-0" align="start">
                <Command>
                    <CommandInput placeholder="Search models..." />
                    <CommandList>
                        <CommandEmpty>No model found.</CommandEmpty>
                        <CommandGroup>
                            {models.map(model => (
                                <CommandItem
                                    key={model.id}
                                    value={model.id}
                                    onSelect={currentValue => {
                                        onChange(currentValue);
                                        setOpen(false);
                                    }}
                                >
                                    <Check className={cn('mr-2 h-4 w-4', value === model.id ? 'opacity-100' : 'opacity-0')} />
                                    <span className="truncate">{model.name || model.id}</span>
                                </CommandItem>
                            ))}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}

export function NewProvidersSettings() {
    const { t } = useI18n();
    const { track } = useAnalytics();
    const { providers: rawProviders } = useProvidersWithSync();
    const { mcpServers } = useMCPServers();
    const [providers, setProviders] = useState<ProviderWithModels[]>([]);
    const [activeTab, setActiveTab] = useState('openai');
    const [showCustomDialog, setShowCustomDialog] = useState(false);
    const [customProvider, setCustomProvider] = useState({ name: '', baseURL: '', apiKey: '' });
    const [showCustomACPDialog, setShowCustomACPDialog] = useState(false);
    const [customACPProvider, setCustomACPProvider] = useState({ name: '', acpCommand: '', acpArgs: '' });
    const [searchQuery, setSearchQuery] = useState('');
    const [providerSearchQuery, setProviderSearchQuery] = useState('');
    const deferredProviderSearchQuery = useDeferredValue(providerSearchQuery);
    const customProvidersList = useMemo(() => providers.filter(p => p.type === 'custom'), [providers]);
    const customACPProvidersList = useMemo(() => providers.filter(p => p.type === 'acp' && !PREDEFINED_PROVIDERS.some(pp => pp.id === p.id)), [providers]);
    // Providers that support Anthropic-compatible API (can be used as API source for Claude Code ACP)
    const anthropicCompatibleProviders = useMemo(
        () => providers.filter(p => ['anthropic', 'openrouter', 'moonshot', 'aihubmix'].includes(p.type) && p.enabled && p.apiKey),
        [providers]
    );
    // Providers that support OpenAI-compatible API (can be used as API source for Codex ACP)
    const openaiCompatibleProviders = useMemo(
        () => providers.filter(p => ['openai', 'openrouter', 'aihubmix', 'deepseek', 'azure', 'moonshot', 'custom'].includes(p.type) && p.enabled && p.apiKey),
        [providers]
    );

    // Model options editing state
    const [editingModelOptions, setEditingModelOptions] = useState<{ providerId: string; model: ProviderModel } | null>(null);
    const [modelOptionsJson, setModelOptionsJson] = useState('');
    const [modelOptionsError, setModelOptionsError] = useState<string | null>(null);

    // Fetch models from provider API and store in database
    const fetchProviderModels = useCallback(async (providerId: string) => {
        setProviders(prev => prev.map(p => (p.id === providerId ? { ...p, isLoadingModels: true, modelsError: undefined } : p)));

        try {
            const response = await apiClient.fetchProviderModels(providerId);
            const modelsWithCapabilities: ModelWithCapabilities[] =
                response.models || response.data.map(id => ({ id, name: id, capabilities: {}, isManual: false }));

            setProviders(prev =>
                prev.map(p =>
                    p.id === providerId
                        ? {
                              ...p,
                              availableModels: modelsWithCapabilities.map(m => ({ id: m.id, name: m.name, isManual: m.isManual })),
                              availableModelsWithCapabilities: modelsWithCapabilities,
                              isLoadingModels: false,
                              modelsError: undefined,
                              modelsErrorDetails: undefined,
                          }
                        : p
                )
            );
        } catch (error) {
            console.error('Failed to fetch models:', error);
            const errorWithDetails = error as Error & { details?: string };
            setProviders(prev =>
                prev.map(p =>
                    p.id === providerId
                        ? {
                              ...p,
                              isLoadingModels: false,
                              modelsError: error instanceof Error ? error.message : 'Failed to fetch models',
                              modelsErrorDetails: errorWithDetails.details,
                          }
                        : p
                )
            );
        }
    }, []);

    // Transform raw providers to include model data from database
    // No auto-loading - user must click Fetch button to load models from provider API
    useEffect(() => {
        setProviders(prevTransformedProviders => {
            const transformedProviders = rawProviders.map(provider => {
                const transformed = prevTransformedProviders.find(p => p.id === provider.id);

                // Initialize from provider.availableModels stored in database
                const storedAvailableModels = provider.availableModels || [];
                const defaultModelsWithCapabilities = storedAvailableModels.map(m => ({
                    id: m.id,
                    name: m.name || m.id,
                    capabilities: m.capabilities || {},
                    isManual: m.isManual,
                }));

                return {
                    ...provider,
                    models: provider.models || [],
                    availableModels: provider.availableModels || [],
                    availableModelsWithCapabilities: transformed?.availableModelsWithCapabilities || defaultModelsWithCapabilities,
                    isLoadingModels: transformed?.isLoadingModels || false,
                    modelsError: transformed?.modelsError,
                    modelsErrorDetails: transformed?.modelsErrorDetails,
                };
            });
            return transformedProviders;
        });
    }, [rawProviders]);

    // Reset model search query when switching providers
    useEffect(() => {
        setSearchQuery('');
    }, [activeTab]);

    // Auto-fill ACP command from predefined provider if empty
    useEffect(() => {
        providers.forEach(provider => {
            if (provider.type === 'acp' && !provider.acpCommand) {
                const predefined = PREDEFINED_PROVIDERS.find(p => p.id === provider.id);
                if (predefined && 'acpCommand' in predefined && predefined.acpCommand) {
                    handleAcpCommandChange(provider.id, predefined.acpCommand);
                    // Also fill args if empty
                    if ((!provider.acpArgs || provider.acpArgs.length === 0) && 'acpArgs' in predefined && predefined.acpArgs) {
                        handleAcpArgsChange(provider.id, predefined.acpArgs as string[]);
                    }
                }
            }
        });
    }, [providers]);

    const getProviderForPredefined = useCallback(
        (predefinedProvider: (typeof PREDEFINED_PROVIDERS)[number]) => {
            // First try to match by id (for predefined providers that were created with their predefined id)
            const byId = providers.find(p => p.id === predefinedProvider.id);
            if (byId) return byId;

            // For ACP providers, only match by ID (no fallback) since multiple ACP providers exist
            if (predefinedProvider.type === 'acp') {
                return undefined;
            }

            // Fallback: match by type for legacy providers or providers without matching id
            // Only match if baseURL is empty/default OR matches the predefined baseURL
            return providers.find(p => p.type === predefinedProvider.type && (!p.baseURL || p.baseURL === predefinedProvider.baseURL));
        },
        [providers]
    );

    const sortedPredefinedProviders = useMemo(
        () =>
            [...PREDEFINED_PROVIDERS].sort((a, b) => {
                const providerA = getProviderForPredefined(a);
                const providerB = getProviderForPredefined(b);
                const aEnabled = providerA?.enabled ? 1 : 0;
                const bEnabled = providerB?.enabled ? 1 : 0;

                if (aEnabled === bEnabled) {
                    return PREDEFINED_PROVIDER_ORDER[a.id] - PREDEFINED_PROVIDER_ORDER[b.id];
                }

                return bEnabled - aEnabled;
            }),
        [getProviderForPredefined]
    );

    const sortedCustomProviders = useMemo(
        () =>
            [...customProvidersList].sort((a, b) => {
                if (a.enabled === b.enabled) {
                    return a.name.localeCompare(b.name);
                }
                return a.enabled ? -1 : 1;
            }),
        [customProvidersList]
    );

    const sortedCustomACPProviders = useMemo(
        () =>
            [...customACPProvidersList].sort((a, b) => {
                if (a.enabled === b.enabled) {
                    return a.name.localeCompare(b.name);
                }
                return a.enabled ? -1 : 1;
            }),
        [customACPProvidersList]
    );

    const sidebarProviders = useMemo(() => {
        const normalizedProviderSearch = deferredProviderSearchQuery.trim().toLowerCase();
        const filteredPredefinedProviders = sortedPredefinedProviders.filter(provider => {
            if (!normalizedProviderSearch) return true;
            return provider.name.toLowerCase().includes(normalizedProviderSearch);
        });
        const filteredCustomProviders = sortedCustomProviders.filter(provider => {
            if (!normalizedProviderSearch) return true;
            return provider.name.toLowerCase().includes(normalizedProviderSearch);
        });
        const filteredCustomACPProviders = sortedCustomACPProviders.filter(provider => {
            if (!normalizedProviderSearch) return true;
            return provider.name.toLowerCase().includes(normalizedProviderSearch);
        });

        return [
            ...filteredPredefinedProviders.map(provider => ({
                type: 'predefined' as const,
                id: provider.id,
                label: provider.name,
                providerType: provider.type,
                providerDef: provider,
                providerInstance: getProviderForPredefined(provider),
            })),
            ...filteredCustomProviders.map(provider => ({
                type: 'custom' as const,
                id: provider.id,
                label: provider.name,
                providerType: 'custom' as const,
                providerInstance: provider,
            })),
            ...filteredCustomACPProviders.map(provider => ({
                type: 'customACP' as const,
                id: provider.id,
                label: provider.name,
                providerType: 'acp' as const,
                providerInstance: provider,
            })),
        ].sort((a, b) => {
            const aEnabled = a.providerInstance?.enabled ? 1 : 0;
            const bEnabled = b.providerInstance?.enabled ? 1 : 0;
            if (aEnabled !== bEnabled) {
                return bEnabled - aEnabled;
            }

            // Type priority: predefined > custom > customACP
            const typeOrder = { predefined: 0, custom: 1, customACP: 2 };
            if (a.type !== b.type) {
                return typeOrder[a.type] - typeOrder[b.type];
            }

            if (a.type === 'predefined' && b.type === 'predefined') {
                return PREDEFINED_PROVIDER_ORDER[a.id] - PREDEFINED_PROVIDER_ORDER[b.id];
            }

            return a.label.localeCompare(b.label);
        });
    }, [deferredProviderSearchQuery, sortedPredefinedProviders, sortedCustomProviders, sortedCustomACPProviders, getProviderForPredefined]);

    const handleProviderToggle = async (providerId: string, enabled: boolean) => {
        try {
            await apiClient.updateProvider(providerId, { enabled });
            // Track built-in provider activation
            if (enabled) {
                const provider = providers.find(p => p.id === providerId);
                if (provider && provider.type !== 'custom') {
                    track(AnalyticsEvents.PROVIDER_BUILTIN_ACTIVATED, {
                        provider_id: providerId,
                        provider_type: provider.type,
                    });
                }
            }
        } catch (error) {
            console.error('Failed to toggle provider:', error);
        }
    };

    const handleApiKeyChange = async (providerId: string, apiKey: string) => {
        try {
            await apiClient.updateProvider(providerId, { apiKey });
        } catch (error) {
            console.error('Failed to update API key:', error);
        }
    };

    const handleBaseURLChange = async (providerId: string, baseURL: string) => {
        try {
            // Use null instead of undefined to ensure empty string is sent to backend
            await apiClient.updateProvider(providerId, { baseURL: baseURL || null });
        } catch (error) {
            console.error('Failed to update base URL:', error);
        }
    };

    const handleApiVersionChange = async (providerId: string, apiVersion: string) => {
        try {
            await apiClient.updateProvider(providerId, { apiVersion: apiVersion || null });
        } catch (error) {
            console.error('Failed to update API version:', error);
        }
    };

    const handleIsResponseAPIChange = async (providerId: string, isResponseAPI: boolean) => {
        try {
            await apiClient.updateProvider(providerId, { isResponseAPI });
        } catch (error) {
            console.error('Failed to update Response API setting:', error);
        }
    };

    // ACP Provider handlers
    const handleAcpCommandChange = async (providerId: string, acpCommand: string) => {
        try {
            await apiClient.updateProvider(providerId, { acpCommand: acpCommand || null });
        } catch (error) {
            console.error('Failed to update ACP command:', error);
        }
    };

    const handleAcpArgsChange = async (providerId: string, acpArgs: string[]) => {
        try {
            await apiClient.updateProvider(providerId, { acpArgs });
        } catch (error) {
            console.error('Failed to update ACP args:', error);
        }
    };

    const handleAcpMcpServerIdsChange = async (providerId: string, acpMcpServerIds: string[]) => {
        try {
            await apiClient.updateProvider(providerId, { acpMcpServerIds });
        } catch (error) {
            console.error('Failed to update ACP MCP server IDs:', error);
        }
    };

    const handleAcpAuthMethodIdChange = async (providerId: string, acpAuthMethodId: string | null) => {
        try {
            await apiClient.updateProvider(providerId, { acpAuthMethodId });
        } catch (error) {
            console.error('Failed to update ACP auth method ID:', error);
        }
    };

    const handleAcpApiProviderIdChange = async (providerId: string, acpApiProviderId: string | null) => {
        try {
            await apiClient.updateProvider(providerId, { acpApiProviderId });
        } catch (error) {
            console.error('Failed to update ACP API provider ID:', error);
        }
    };

    const handleAcpModelMappingChange = async (
        providerId: string,
        field: 'defaultModel' | 'opusModel' | 'sonnetModel' | 'haikuModel' | 'subagentModel',
        value: string
    ) => {
        const provider = providers.find(p => p.id === providerId);
        const currentMapping = provider?.acpModelMapping || {};
        const newMapping = { ...currentMapping, [field]: value || undefined };
        // Remove empty fields
        Object.keys(newMapping).forEach(key => {
            if (!newMapping[key as keyof typeof newMapping]) {
                delete newMapping[key as keyof typeof newMapping];
            }
        });
        try {
            await apiClient.updateProvider(providerId, {
                acpModelMapping: Object.keys(newMapping).length > 0 ? newMapping : null,
            });
        } catch (error) {
            console.error('Failed to update ACP model mapping:', error);
        }
    };

    const handleProviderNameChange = async (providerId: string, name: string) => {
        try {
            await apiClient.updateProvider(providerId, { name });
        } catch (error) {
            console.error('Failed to update provider name:', error);
        }
    };

    const handleModelToggle = async (providerId: string, modelId: string, enabled: boolean) => {
        // Update local state immediately for responsive UI
        let updatedModels: ProviderModel[] = [];
        setProviders(prev =>
            prev.map(p => {
                if (p.id === providerId) {
                    if (enabled) {
                        // Get model info from availableModels to preserve display name
                        const modelInfo = p.availableModels.find(m => m.id === modelId);
                        const modelName = modelInfo?.name || modelId;
                        updatedModels = [...p.models, { id: modelId, name: modelName }];
                    } else {
                        updatedModels = p.models.filter(m => m.id !== modelId);
                    }
                    return { ...p, models: updatedModels };
                }
                return p;
            })
        );

        // Save to backend
        try {
            await apiClient.updateProviderModels(providerId, updatedModels);
        } catch (error) {
            console.error('Failed to update provider models:', error);
            // Revert local state on error
            setProviders(prev =>
                prev.map(p => {
                    if (p.id === providerId) {
                        if (enabled) {
                            // Revert: remove the model we just added
                            return { ...p, models: p.models.filter(m => m.id !== modelId) };
                        } else {
                            // Revert: add back the model we just removed
                            const modelInfo = p.availableModels.find(m => m.id === modelId);
                            const modelName = modelInfo?.name || modelId;
                            return { ...p, models: [...p.models, { id: modelId, name: modelName }] };
                        }
                    }
                    return p;
                })
            );
        }
    };

    // Handle opening model options editor
    const handleEditModelOptions = (providerId: string, model: ProviderModel) => {
        setEditingModelOptions({ providerId, model });
        setModelOptionsJson(model.providerOptions ? JSON.stringify(model.providerOptions, null, 2) : '{\n  \n}');
        setModelOptionsError(null);
    };

    // Handle saving model options
    const handleSaveModelOptions = async () => {
        if (!editingModelOptions) return;

        const { providerId, model } = editingModelOptions;

        // Parse and validate JSON
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let parsedOptions: Record<string, any> | undefined;
        const trimmedJson = modelOptionsJson.trim();
        if (trimmedJson && trimmedJson !== '{}' && trimmedJson !== '{\n  \n}') {
            try {
                parsedOptions = JSON.parse(trimmedJson);
                if (typeof parsedOptions !== 'object' || Array.isArray(parsedOptions)) {
                    setModelOptionsError('Provider options must be a JSON object');
                    return;
                }
            } catch (e) {
                setModelOptionsError('Invalid JSON syntax');
                return;
            }
        }

        // Update the model with new providerOptions
        const provider = providers.find(p => p.id === providerId);
        if (!provider) return;

        const updatedModels = provider.models.map(m => (m.id === model.id ? { ...m, providerOptions: parsedOptions } : m));

        // Update local state
        setProviders(prev => prev.map(p => (p.id === providerId ? { ...p, models: updatedModels } : p)));

        // Save to backend
        try {
            await apiClient.updateProviderModels(providerId, updatedModels);
            setEditingModelOptions(null);
        } catch (error) {
            console.error('Failed to update model options:', error);
            setModelOptionsError('Failed to save options');
        }
    };

    const createPredefinedProvider = async (predefinedProvider: {
        id: string;
        name: string;
        type: 'openai' | 'anthropic' | 'google' | 'aihubmix' | 'openrouter' | 'deepseek' | 'copilot' | 'azure' | 'moonshot' | 'custom' | 'acp';
        baseURL: string;
        // ACP-specific optional fields
        acpCommand?: string;
        acpArgs?: string[];
    }) => {
        try {
            await apiClient.createProvider({
                id: predefinedProvider.id,
                name: predefinedProvider.name,
                type: predefinedProvider.type,
                apiKey: predefinedProvider.type === 'acp' ? 'acp-provider' : '', // ACP providers don't need API keys
                baseURL: predefinedProvider.baseURL || undefined,
                models: [],
                enabled: predefinedProvider.type === 'acp' ? true : false, // ACP providers can start enabled
                // ACP-specific fields
                ...(predefinedProvider.type === 'acp' && {
                    acpCommand: predefinedProvider.acpCommand || undefined,
                    acpArgs: predefinedProvider.acpArgs || [],
                }),
            });
        } catch (error) {
            console.error('Failed to create provider:', error);
        }
    };

    const createCustomProvider = async () => {
        if (!customProvider.name.trim() || !customProvider.baseURL.trim() || !customProvider.apiKey.trim()) {
            return;
        }

        try {
            await apiClient.createProvider({
                name: customProvider.name.trim(),
                type: 'custom',
                apiKey: customProvider.apiKey.trim(),
                baseURL: customProvider.baseURL.trim(),
                models: [],
                enabled: true,
            });
            // Track custom provider creation
            track(AnalyticsEvents.PROVIDER_CUSTOM_ADDED, {
                provider_name: customProvider.name.trim(),
            });
            setCustomProvider({ name: '', baseURL: '', apiKey: '' });
            setShowCustomDialog(false);
        } catch (error) {
            console.error('Failed to create custom provider:', error);
        }
    };

    const createCustomACPProvider = async () => {
        if (!customACPProvider.name.trim() || !customACPProvider.acpCommand.trim()) {
            return;
        }

        try {
            await apiClient.createProvider({
                name: customACPProvider.name.trim(),
                type: 'acp',
                apiKey: 'acp-provider', // ACP providers don't need API keys
                baseURL: '',
                models: [],
                enabled: true,
                acpCommand: customACPProvider.acpCommand.trim(),
                acpArgs: customACPProvider.acpArgs.split(' ').filter(Boolean),
            });
            setCustomACPProvider({ name: '', acpCommand: '', acpArgs: '' });
            setShowCustomACPDialog(false);
        } catch (error) {
            console.error('Failed to create custom ACP provider:', error);
        }
    };

    const deleteProvider = async (providerId: string) => {
        if (!confirm(t('settings.providers.deleteProviderConfirm'))) return;

        try {
            await apiClient.deleteProvider(providerId);
        } catch (error) {
            console.error('Failed to delete provider:', error);
        }
    };

    const deferredSearchQuery = useDeferredValue(searchQuery);
    const filteredModels = useCallback(
        (availableModels: ProviderModel[], enabledModels: ProviderModel[]) => {
            // Merge availableModels with enabledModels that are not in availableModels
            // This ensures enabled models that are no longer available (e.g., after BaseURL change) can still be shown and disabled
            const availableModelIds = new Set(availableModels.map(m => m.id));
            const orphanedEnabledModels = enabledModels.filter(m => !availableModelIds.has(m.id));
            const mergedModels = [...availableModels, ...orphanedEnabledModels];

            const filtered = mergedModels.filter(model => model.id.toLowerCase().includes(deferredSearchQuery.toLowerCase()));

            // Sort models: enabled models first, then disabled models
            return filtered.sort((a, b) => {
                const aEnabled = enabledModels.some(m => m.id === a.id);
                const bEnabled = enabledModels.some(m => m.id === b.id);

                if (aEnabled && !bEnabled) return -1;
                if (!aEnabled && bEnabled) return 1;
                return a.id.localeCompare(b.id); // Alphabetical order within same group
            });
        },
        [deferredSearchQuery]
    );

    const [showApiKey, setShowApiKey] = useState<Record<string, boolean>>({});
    const [manualModelInput, setManualModelInput] = useState<Record<string, { id: string; name: string }>>({});
    const [testingProvider, setTestingProvider] = useState<Record<string, boolean>>({});
    const [testResult, setTestResult] = useState<Record<string, { success: boolean; error?: string; latencyMs?: number } | null>>({});

    const handleAddManualModel = async (providerId: string) => {
        const input = manualModelInput[providerId];
        const modelId = input?.id?.trim();
        const modelName = input?.name?.trim() || modelId;
        if (!modelId) return;

        const provider = providers.find(p => p.id === providerId);
        if (!provider) return;

        // Check if model already exists
        const existingAvailableModels = provider.availableModels || [];
        if (existingAvailableModels.some(m => m.id === modelId)) {
            setManualModelInput(prev => ({ ...prev, [providerId]: { id: '', name: '' } }));
            return;
        }

        // Add new manual model to availableModels
        const newModel = { id: modelId, name: modelName, isManual: true };
        const updatedAvailableModels = [...existingAvailableModels, newModel];

        // Update provider's availableModels via API
        try {
            await apiClient.updateProvider(providerId, { availableModels: updatedAvailableModels });

            // Update local state
            setProviders(prev =>
                prev.map(p =>
                    p.id === providerId
                        ? {
                              ...p,
                              availableModels: updatedAvailableModels,
                              availableModelsWithCapabilities: [
                                  ...p.availableModelsWithCapabilities,
                                  { id: modelId, name: modelName, capabilities: {}, isManual: true },
                              ],
                          }
                        : p
                )
            );
            setManualModelInput(prev => ({ ...prev, [providerId]: { id: '', name: '' } }));
        } catch (error) {
            console.error('Failed to add model:', error);
        }
    };

    const handleDeleteManualModel = async (providerId: string, modelId: string) => {
        const provider = providers.find(p => p.id === providerId);
        if (!provider) return;

        // Only allow deleting manual models
        const modelToDelete = provider.availableModelsWithCapabilities.find(m => m.id === modelId);
        if (!modelToDelete?.isManual) return;

        // Remove model from availableModels
        const updatedAvailableModels = provider.availableModels.filter(m => m.id !== modelId);

        // Also remove from enabled models if it was enabled
        const updatedEnabledModels = provider.models.filter(m => m.id !== modelId);

        try {
            await apiClient.updateProvider(providerId, {
                availableModels: updatedAvailableModels,
                models: updatedEnabledModels,
            });

            // Update local state
            setProviders(prev =>
                prev.map(p =>
                    p.id === providerId
                        ? {
                              ...p,
                              availableModels: updatedAvailableModels,
                              availableModelsWithCapabilities: p.availableModelsWithCapabilities.filter(m => m.id !== modelId),
                              models: updatedEnabledModels,
                          }
                        : p
                )
            );
        } catch (error) {
            console.error('Failed to delete model:', error);
        }
    };

    const getProviderStatusMeta = (provider?: ProviderWithModels) => {
        if (!provider) {
            return { label: 'Not configured', dotClass: 'bg-gray-300 dark:bg-gray-600' };
        }
        if (provider.enabled) {
            return { label: 'Active', dotClass: 'bg-primary' };
        }
        return { label: 'Disabled', dotClass: 'bg-gray-300 dark:bg-gray-600' };
    };

    const toggleApiKeyVisibility = (providerId: string) => {
        setShowApiKey(prev => ({ ...prev, [providerId]: !prev[providerId] }));
    };

    const handleTestProvider = async (providerId: string) => {
        setTestingProvider(prev => ({ ...prev, [providerId]: true }));
        setTestResult(prev => ({ ...prev, [providerId]: null }));

        try {
            const result = await apiClient.testProvider(providerId);
            setTestResult(prev => ({ ...prev, [providerId]: result }));
        } catch (error) {
            setTestResult(prev => ({
                ...prev,
                [providerId]: {
                    success: false,
                    error: error instanceof Error ? error.message : 'Test failed',
                },
            }));
        } finally {
            setTestingProvider(prev => ({ ...prev, [providerId]: false }));
        }
    };

    return (
        <div className="flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden pl-1 pt-1">
            <div className="mb-6 flex items-center gap-3 flex-shrink-0">
                <div className="relative flex min-w-[8rem] max-w-[16rem] flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                    <Input
                        placeholder={t('settings.providers.searchProvidersPlaceholder') || 'Search providers...'}
                        value={providerSearchQuery}
                        onChange={e => setProviderSearchQuery(e.target.value)}
                        className="pl-10"
                    />
                </div>
                <div className="ml-auto flex-shrink-0 flex gap-2">
                    <Button variant="outline" onClick={() => setShowCustomACPDialog(true)}>
                        <Terminal className="h-4 w-4 mr-1.5" />
                        Add Custom ACP Provider
                    </Button>
                    <Button onClick={() => setShowCustomDialog(true)}>Add Custom Provider</Button>
                </div>
            </div>

            <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                <Tabs
                    value={activeTab}
                    orientation="vertical"
                    onValueChange={setActiveTab}
                    className="flex h-full min-h-0 min-w-0 w-full flex-row items-stretch gap-6"
                >
                    <TabsList className="flex max-h-full min-h-0 w-64 flex-shrink-0 flex-col gap-2 overflow-y-auto rounded-xl border border-border/50 bg-white/60 dark:bg-background p-2 shadow-sm">
                        {sidebarProviders.map(item => {
                            const statusMeta = getProviderStatusMeta(item.providerInstance);
                            return (
                                <TabsTrigger
                                    key={item.id}
                                    value={item.id}
                                    className="w-full justify-between rounded-lg border bg-white/70 dark:bg-background px-3 py-3 text-left data-[state=active]:border-primary data-[state=active]:bg-primary/10"
                                >
                                    <div className="flex w-full items-center gap-3">
                                        <ProviderLogo providerType={item.providerType} className="size-5 text-foreground/60" />
                                        <div className="flex flex-1 min-w-0 items-center gap-2 text-sm font-semibold">
                                            <span className="truncate">{item.label}</span>
                                            {item.type === 'custom' && (
                                                <Badge variant="secondary" className="ml-auto shrink-0 text-[10px] uppercase tracking-wide">
                                                    Custom
                                                </Badge>
                                            )}
                                            {item.type === 'customACP' && (
                                                <Badge variant="secondary" className="ml-auto shrink-0 text-[10px] uppercase tracking-wide">
                                                    ACP
                                                </Badge>
                                            )}
                                        </div>
                                        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
                                    </div>
                                </TabsTrigger>
                            );
                        })}
                    </TabsList>

                    {sortedPredefinedProviders.map(predefinedProvider => {
                        const provider = getProviderForPredefined(predefinedProvider);
                        const isActive = activeTab === predefinedProvider.id;

                        return (
                            <TabsContent
                                key={predefinedProvider.id}
                                value={predefinedProvider.id}
                                className="mt-0 flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                                forceMount={isActive ? true : undefined}
                            >
                                {isActive && (
                                    <Card className="flex h-full w-full flex-col overflow-hidden p-6">
                                        <div className="flex items-start justify-between">
                                            <div>
                                                <h3 className="flex items-center gap-2 text-lg font-medium">
                                                    {predefinedProvider.name}
                                                    <Badge variant={provider?.enabled ? 'default' : 'secondary'}>
                                                        {provider?.enabled ? 'Active' : 'Inactive'}
                                                    </Badge>
                                                </h3>
                                                <p className="mt-1 text-sm text-gray-600">
                                                    {'descriptionKey' in predefinedProvider
                                                        ? t(predefinedProvider.descriptionKey)
                                                        : predefinedProvider.description}
                                                </p>
                                                {provider && testResult[provider.id] && (
                                                    <p
                                                        className={`mt-2 text-sm break-all ${testResult[provider.id]?.success ? 'text-emerald-600/70' : 'text-red-600'}`}
                                                    >
                                                        {testResult[provider.id]?.success
                                                            ? `${t('providers.connectionSuccess')}${testResult[provider.id]?.latencyMs ? ` (${testResult[provider.id]?.latencyMs}ms)` : ''}`
                                                            : `${t('providers.connectionFailed')}: ${testResult[provider.id]?.error || 'Unknown error'}`}
                                                    </p>
                                                )}
                                            </div>
                                            <div className="flex items-center gap-2 pt-1">
                                                {!provider ? (
                                                    <Button onClick={() => createPredefinedProvider(predefinedProvider)}>Enable Provider</Button>
                                                ) : (
                                                    <>
                                                        <TooltipProvider>
                                                            <Tooltip>
                                                                <TooltipTrigger asChild>
                                                                    <Button
                                                                        variant="outline"
                                                                        size="sm"
                                                                        onClick={() => handleTestProvider(provider.id)}
                                                                        disabled={
                                                                            provider.type === 'acp'
                                                                                ? !provider.acpCommand || testingProvider[provider.id]
                                                                                : !provider.apiKey || testingProvider[provider.id]
                                                                        }
                                                                    >
                                                                        {testingProvider[provider.id] ? (
                                                                            <Loader2 className="h-4 w-4 animate-spin" />
                                                                        ) : testResult[provider.id]?.success ? (
                                                                            <CheckCircle2 className="h-4 w-4 text-emerald-600/70" />
                                                                        ) : testResult[provider.id]?.success === false ? (
                                                                            <XCircle className="h-4 w-4 text-red-500" />
                                                                        ) : (
                                                                            <Zap className="h-4 w-4" />
                                                                        )}
                                                                    </Button>
                                                                </TooltipTrigger>
                                                                <TooltipContent>
                                                                    <p>{t('providers.testConnection')}</p>
                                                                </TooltipContent>
                                                            </Tooltip>
                                                        </TooltipProvider>
                                                        <Switch
                                                            checked={provider.enabled}
                                                            onCheckedChange={enabled => handleProviderToggle(provider.id, enabled)}
                                                        />
                                                    </>
                                                )}
                                            </div>
                                        </div>

                                        {provider && (
                                            <div className="flex-1 min-h-0 overflow-hidden">
                                                <div className="h-full space-y-4 overflow-y-auto p-1 pb-3 pr-3">
                                                    {/* GitHub Copilot uses OAuth instead of API key */}
                                                    {predefinedProvider.type === 'copilot' ? (
                                                        <GithubCopilotSettings
                                                            providerId={provider.id}
                                                            isAuthed={!!provider.apiKey}
                                                            onAuthSuccess={() => {
                                                                // After successful auth, set a placeholder API key
                                                                // The actual token is managed by copilotService
                                                                handleApiKeyChange(provider.id, 'copilot-oauth-token');
                                                                fetchProviderModels(provider.id);
                                                            }}
                                                            onLogout={() => {
                                                                handleApiKeyChange(provider.id, '');
                                                            }}
                                                        />
                                                    ) : predefinedProvider.type === 'acp' ? (
                                                        /* ACP providers use local CLI commands instead of API keys */
                                                        <div className="space-y-4">
                                                            {/* ACP Command */}
                                                            <div>
                                                                <label className="block text-sm font-medium mb-2">
                                                                    <Terminal className="h-4 w-4 inline mr-1.5" />
                                                                    Command
                                                                </label>
                                                                <DebouncedInput
                                                                    value={provider.acpCommand || ''}
                                                                    onChange={value => handleAcpCommandChange(provider.id, value)}
                                                                    placeholder={
                                                                        ('acpCommand' in predefinedProvider ? predefinedProvider.acpCommand : '') ||
                                                                        'e.g., claude-code-acp, gemini, codex'
                                                                    }
                                                                />
                                                                <p className="text-xs text-muted-foreground mt-1.5">The CLI command to spawn the ACP agent</p>
                                                            </div>

                                                            {/* ACP Arguments */}
                                                            <div>
                                                                <label className="block text-sm font-medium mb-2">Arguments</label>
                                                                <DebouncedInput
                                                                    value={(provider.acpArgs || []).join(' ')}
                                                                    onChange={value => handleAcpArgsChange(provider.id, value.split(' ').filter(Boolean))}
                                                                    placeholder={
                                                                        ('acpArgs' in predefinedProvider
                                                                            ? (predefinedProvider.acpArgs as string[]).join(' ')
                                                                            : '') || 'e.g., --acp --experimental-acp'
                                                                    }
                                                                />
                                                                <p className="text-xs text-muted-foreground mt-1.5">Command line arguments (space-separated)</p>
                                                            </div>

                                                            {/* ACP Auth Method */}
                                                            {(() => {
                                                                const authMethods = getACPAuthMethods(provider.acpCommand);
                                                                if (authMethods.length === 0) return null;
                                                                return (
                                                                    <div>
                                                                        <label className="block text-sm font-medium mb-2">Authentication Method</label>
                                                                        <Select
                                                                            value={provider.acpAuthMethodId || 'none'}
                                                                            onValueChange={value =>
                                                                                handleAcpAuthMethodIdChange(provider.id, value === 'none' ? null : value)
                                                                            }
                                                                        >
                                                                            <SelectTrigger>
                                                                                <SelectValue placeholder="Select authentication method" />
                                                                            </SelectTrigger>
                                                                            <SelectContent>
                                                                                <SelectItem value="none">None (skip authentication)</SelectItem>
                                                                                {authMethods.map(method => (
                                                                                    <SelectItem key={method.id} value={method.id}>
                                                                                        {method.name}
                                                                                    </SelectItem>
                                                                                ))}
                                                                            </SelectContent>
                                                                        </Select>
                                                                        <p className="text-xs text-muted-foreground mt-1.5">
                                                                            {authMethods.find(m => m.id === provider.acpAuthMethodId)?.description ||
                                                                                'Select an authentication method for this ACP agent'}
                                                                        </p>
                                                                    </div>
                                                                );
                                                            })()}

                                                            {/* API Provider for Claude Code ACP (Anthropic-compatible) */}
                                                            {provider.acpCommand === 'claude-code-acp' && (
                                                                <div>
                                                                    <label className="block text-sm font-medium mb-2">API Provider</label>
                                                                    <Select
                                                                        value={provider.acpApiProviderId || 'none'}
                                                                        onValueChange={value =>
                                                                            handleAcpApiProviderIdChange(provider.id, value === 'none' ? null : value)
                                                                        }
                                                                    >
                                                                        <SelectTrigger>
                                                                            <SelectValue placeholder="Select API provider" />
                                                                        </SelectTrigger>
                                                                        <SelectContent>
                                                                            <SelectItem value="none">None (use Anthropic directly via claude login)</SelectItem>
                                                                            {anthropicCompatibleProviders.map(p => (
                                                                                <SelectItem key={p.id} value={p.id}>
                                                                                    {p.name} ({p.type})
                                                                                </SelectItem>
                                                                            ))}
                                                                        </SelectContent>
                                                                    </Select>
                                                                    <p className="text-xs text-muted-foreground mt-1.5">
                                                                        {provider.acpApiProviderId
                                                                            ? "Uses this provider's API key and base URL for Claude Code"
                                                                            : 'Run `claude login` to authenticate with Anthropic directly'}
                                                                    </p>
                                                                    {anthropicCompatibleProviders.length === 0 && (
                                                                        <p className="text-xs text-amber-600 mt-1">
                                                                            No compatible providers configured. Add an Anthropic, OpenRouter, Moonshot, or
                                                                            AiHubMix provider first.
                                                                        </p>
                                                                    )}
                                                                </div>
                                                            )}

                                                            {/* Model Mapping for Claude Code ACP with third-party providers */}
                                                            {provider.acpCommand === 'claude-code-acp' &&
                                                                provider.acpApiProviderId &&
                                                                (() => {
                                                                    const linkedProvider = anthropicCompatibleProviders.find(
                                                                        p => p.id === provider.acpApiProviderId
                                                                    );
                                                                    // Only show for non-Anthropic providers
                                                                    if (!linkedProvider || linkedProvider.type === 'anthropic') return null;
                                                                    return (
                                                                        <div className="space-y-3 p-3 border rounded-md bg-muted/30">
                                                                            <label className="block text-sm font-medium">Model Mapping</label>
                                                                            <p className="text-xs text-muted-foreground -mt-1">
                                                                                Map Claude model tiers to {linkedProvider.name} models
                                                                            </p>
                                                                            {linkedProvider.type === 'aihubmix' && (
                                                                                <p className="text-xs text-amber-600 -mt-1">
                                                                                    Note: Use Claude model names (e.g., claude-sonnet-4-20250514) as Claude Code
                                                                                    uses the Anthropic API.
                                                                                </p>
                                                                            )}
                                                                            <div className="grid grid-cols-2 gap-3">
                                                                                <div>
                                                                                    <label className="block text-xs text-muted-foreground mb-1">
                                                                                        Default Model
                                                                                    </label>
                                                                                    <ModelCombobox
                                                                                        models={linkedProvider.availableModels}
                                                                                        value={provider.acpModelMapping?.defaultModel || ''}
                                                                                        onChange={value =>
                                                                                            handleAcpModelMappingChange(provider.id, 'defaultModel', value)
                                                                                        }
                                                                                        placeholder="Select default model"
                                                                                    />
                                                                                </div>
                                                                                <div>
                                                                                    <label className="block text-xs text-muted-foreground mb-1">
                                                                                        Opus Model
                                                                                    </label>
                                                                                    <ModelCombobox
                                                                                        models={linkedProvider.availableModels}
                                                                                        value={provider.acpModelMapping?.opusModel || ''}
                                                                                        onChange={value =>
                                                                                            handleAcpModelMappingChange(provider.id, 'opusModel', value)
                                                                                        }
                                                                                        placeholder="Select opus model"
                                                                                    />
                                                                                </div>
                                                                                <div>
                                                                                    <label className="block text-xs text-muted-foreground mb-1">
                                                                                        Sonnet Model
                                                                                    </label>
                                                                                    <ModelCombobox
                                                                                        models={linkedProvider.availableModels}
                                                                                        value={provider.acpModelMapping?.sonnetModel || ''}
                                                                                        onChange={value =>
                                                                                            handleAcpModelMappingChange(provider.id, 'sonnetModel', value)
                                                                                        }
                                                                                        placeholder="Select sonnet model"
                                                                                    />
                                                                                </div>
                                                                                <div>
                                                                                    <label className="block text-xs text-muted-foreground mb-1">
                                                                                        Haiku Model
                                                                                    </label>
                                                                                    <ModelCombobox
                                                                                        models={linkedProvider.availableModels}
                                                                                        value={provider.acpModelMapping?.haikuModel || ''}
                                                                                        onChange={value =>
                                                                                            handleAcpModelMappingChange(provider.id, 'haikuModel', value)
                                                                                        }
                                                                                        placeholder="Select haiku model"
                                                                                    />
                                                                                </div>
                                                                                <div className="col-span-2">
                                                                                    <label className="block text-xs text-muted-foreground mb-1">
                                                                                        Subagent Model
                                                                                    </label>
                                                                                    <ModelCombobox
                                                                                        models={linkedProvider.availableModels}
                                                                                        value={provider.acpModelMapping?.subagentModel || ''}
                                                                                        onChange={value =>
                                                                                            handleAcpModelMappingChange(provider.id, 'subagentModel', value)
                                                                                        }
                                                                                        placeholder="Select subagent model"
                                                                                    />
                                                                                </div>
                                                                            </div>
                                                                        </div>
                                                                    );
                                                                })()}

                                                            {/* API Provider for Codex ACP (OpenAI-compatible) */}
                                                            {provider.acpCommand === 'codex-acp' && (
                                                                <div>
                                                                    <label className="block text-sm font-medium mb-2">API Provider</label>
                                                                    <Select
                                                                        value={provider.acpApiProviderId || 'none'}
                                                                        onValueChange={value =>
                                                                            handleAcpApiProviderIdChange(provider.id, value === 'none' ? null : value)
                                                                        }
                                                                    >
                                                                        <SelectTrigger>
                                                                            <SelectValue placeholder="Select API provider" />
                                                                        </SelectTrigger>
                                                                        <SelectContent>
                                                                            <SelectItem value="none">None (use built-in authentication)</SelectItem>
                                                                            {openaiCompatibleProviders.map(p => (
                                                                                <SelectItem key={p.id} value={p.id}>
                                                                                    {p.name} ({p.type})
                                                                                </SelectItem>
                                                                            ))}
                                                                        </SelectContent>
                                                                    </Select>
                                                                    <p className="text-xs text-muted-foreground mt-1.5">
                                                                        {provider.acpApiProviderId
                                                                            ? "Uses this provider's API key and base URL for Codex"
                                                                            : 'Uses built-in Codex authentication method'}
                                                                    </p>
                                                                    {openaiCompatibleProviders.length === 0 && (
                                                                        <p className="text-xs text-amber-600 mt-1">
                                                                            No compatible providers configured. Add an OpenAI, OpenRouter, or other
                                                                            OpenAI-compatible provider first.
                                                                        </p>
                                                                    )}
                                                                </div>
                                                            )}

                                                            {/* MCP Servers Selection */}
                                                            {mcpServers.length > 0 && (
                                                                <div>
                                                                    <label className="block text-sm font-medium mb-2">MCP Servers</label>
                                                                    <div className="border rounded-md p-3 space-y-2 max-h-40 overflow-y-auto">
                                                                        {mcpServers.map(server => (
                                                                            <div key={server.id} className="flex items-center gap-2">
                                                                                <Checkbox
                                                                                    id={`acp-mcp-${provider.id}-${server.id}`}
                                                                                    checked={(provider.acpMcpServerIds || []).includes(server.id)}
                                                                                    onCheckedChange={checked => {
                                                                                        const currentIds = provider.acpMcpServerIds || [];
                                                                                        const newIds = checked
                                                                                            ? [...currentIds, server.id]
                                                                                            : currentIds.filter(id => id !== server.id);
                                                                                        handleAcpMcpServerIdsChange(provider.id, newIds);
                                                                                    }}
                                                                                />
                                                                                <label
                                                                                    htmlFor={`acp-mcp-${provider.id}-${server.id}`}
                                                                                    className="text-sm cursor-pointer flex-1"
                                                                                >
                                                                                    {server.name}
                                                                                </label>
                                                                                {!server.enabled && (
                                                                                    <Badge variant="secondary" className="text-xs">
                                                                                        Disabled
                                                                                    </Badge>
                                                                                )}
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                    <p className="text-xs text-muted-foreground mt-1.5">
                                                                        Select MCP servers the ACP agent can access
                                                                    </p>
                                                                </div>
                                                            )}

                                                            <div className="text-xs text-muted-foreground bg-muted/50 rounded-md p-3 space-y-2">
                                                                <p className="font-medium">Installation:</p>
                                                                <p>ACP providers spawn local CLI processes. Install the required CLI first:</p>
                                                                <ul className="list-disc list-inside space-y-1 ml-1">
                                                                    <li>
                                                                        <strong>Claude Code:</strong>{' '}
                                                                        <code className="bg-muted px-1 rounded">npm i -g @zed-industries/claude-code-acp</code>
                                                                    </li>
                                                                    <li>
                                                                        <strong>Gemini CLI:</strong>{' '}
                                                                        <code className="bg-muted px-1 rounded">npm i -g @google/gemini-cli</code>
                                                                    </li>
                                                                    <li>
                                                                        <strong>Codex CLI:</strong>{' '}
                                                                        <code className="bg-muted px-1 rounded">npm i -g @zed-industries/codex-acp</code>
                                                                    </li>
                                                                </ul>
                                                            </div>
                                                        </div>
                                                    ) : (
                                                        <div>
                                                            <label className="block text-sm font-medium mb-2">API Key</label>
                                                            <div className="flex items-center gap-2">
                                                                <Input
                                                                    type={showApiKey[provider.id] ? 'text' : 'password'}
                                                                    value={provider.apiKey}
                                                                    onChange={e => handleApiKeyChange(provider.id, e.target.value)}
                                                                    placeholder="Enter your API key"
                                                                    className="flex-1"
                                                                />
                                                                <Button variant="outline" size="sm" onClick={() => toggleApiKeyVisibility(provider.id)}>
                                                                    {showApiKey[provider.id] ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                                                </Button>
                                                            </div>
                                                            {PROVIDER_API_KEY_LINKS[predefinedProvider.id] && (
                                                                <div className="text-xs text-muted-foreground mt-1.5">
                                                                    <p>
                                                                        Get your API key from{' '}
                                                                        <a
                                                                            href={PROVIDER_API_KEY_LINKS[predefinedProvider.id].url}
                                                                            onClick={e => {
                                                                                e.preventDefault();
                                                                                window.systemFile?.openExternal(
                                                                                    PROVIDER_API_KEY_LINKS[predefinedProvider.id].url
                                                                                );
                                                                            }}
                                                                            className="text-primary hover:underline inline-flex items-center gap-1 cursor-pointer"
                                                                        >
                                                                            {PROVIDER_API_KEY_LINKS[predefinedProvider.id].label}
                                                                            <ExternalLink className="h-3 w-3" />
                                                                        </a>
                                                                    </p>
                                                                    {predefinedProvider.id === 'aihubmix' && (
                                                                        <p className="mt-1 text-muted-foreground/80">
                                                                            {t('providers.aihubmix.affiliateNoteBefore')}
                                                                            <a
                                                                                href={PROVIDER_API_KEY_LINKS.aihubmix.url}
                                                                                onClick={e => {
                                                                                    e.preventDefault();
                                                                                    window.systemFile?.openExternal(PROVIDER_API_KEY_LINKS.aihubmix.url);
                                                                                }}
                                                                                className="text-primary hover:underline cursor-pointer inline-flex items-center gap-0.5"
                                                                            >
                                                                                {t('providers.aihubmix.affiliateLinkText')}
                                                                                <ExternalLink className="h-3 w-3" />
                                                                            </a>
                                                                            {t('providers.aihubmix.affiliateNoteAfter')}
                                                                        </p>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}

                                                    {(predefinedProvider.type === 'openai' ||
                                                        predefinedProvider.type === 'anthropic' ||
                                                        predefinedProvider.type === 'google') && (
                                                        <div>
                                                            <label className="block text-sm font-medium mb-2">Base URL (Optional)</label>
                                                            <DebouncedInput
                                                                value={provider.baseURL || ''}
                                                                onChange={value => handleBaseURLChange(provider.id, value)}
                                                                placeholder={
                                                                    predefinedProvider.type === 'openai'
                                                                        ? 'https://api.openai.com/v1'
                                                                        : predefinedProvider.type === 'anthropic'
                                                                          ? 'https://api.anthropic.com/v1'
                                                                          : 'https://generativelanguage.googleapis.com/v1beta'
                                                                }
                                                            />
                                                            <p className="text-xs text-gray-500 mt-1">
                                                                Leave empty to use the default{' '}
                                                                {predefinedProvider.type === 'openai'
                                                                    ? 'OpenAI'
                                                                    : predefinedProvider.type === 'anthropic'
                                                                      ? 'Anthropic'
                                                                      : 'Google Gemini'}{' '}
                                                                API endpoint
                                                            </p>
                                                        </div>
                                                    )}

                                                    {predefinedProvider.type === 'azure' && (
                                                        <>
                                                            <div>
                                                                <label className="block text-sm font-medium mb-2">API Host</label>
                                                                <DebouncedInput
                                                                    value={provider.baseURL || ''}
                                                                    onChange={value => handleBaseURLChange(provider.id, value)}
                                                                    placeholder="https://your-resource-name.openai.azure.com"
                                                                />
                                                                <p className="text-xs text-gray-500 mt-1">Your Azure OpenAI resource endpoint URL</p>
                                                            </div>
                                                            <div className="flex items-center justify-between py-2">
                                                                <div>
                                                                    <label className="block text-sm font-medium">Response API</label>
                                                                    <p className="text-xs text-gray-500 mt-0.5">
                                                                        Use Azure OpenAI Responses API instead of Chat Completions API
                                                                    </p>
                                                                </div>
                                                                <Switch
                                                                    checked={provider.isResponseAPI || false}
                                                                    onCheckedChange={checked => handleIsResponseAPIChange(provider.id, checked)}
                                                                />
                                                            </div>
                                                            {!provider.isResponseAPI && (
                                                                <div>
                                                                    <label className="block text-sm font-medium mb-2">API Version</label>
                                                                    <DebouncedInput
                                                                        value={provider.apiVersion || ''}
                                                                        onChange={value => handleApiVersionChange(provider.id, value)}
                                                                        placeholder="2024-08-01-preview"
                                                                    />
                                                                    <p className="text-xs text-gray-500 mt-1">
                                                                        Leave empty to use default (2024-08-01-preview)
                                                                    </p>
                                                                </div>
                                                            )}
                                                        </>
                                                    )}

                                                    {predefinedProvider.type === 'moonshot' && (
                                                        <div>
                                                            <label className="block text-sm font-medium mb-2">
                                                                {t('providers.moonshot.region') || 'Region'}
                                                            </label>
                                                            <Select
                                                                value={provider.baseURL === 'https://api.moonshot.ai/v1' ? 'international' : 'china'}
                                                                onValueChange={value => {
                                                                    if (value === 'china') {
                                                                        handleBaseURLChange(provider.id, 'https://api.moonshot.cn/v1');
                                                                    } else if (value === 'international') {
                                                                        handleBaseURLChange(provider.id, 'https://api.moonshot.ai/v1');
                                                                    }
                                                                }}
                                                            >
                                                                <SelectTrigger className="w-full">
                                                                    <SelectValue />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    <SelectItem value="china">
                                                                        {t('providers.moonshot.regionChina') || 'China (api.moonshot.cn)'}
                                                                    </SelectItem>
                                                                    <SelectItem value="international">
                                                                        {t('providers.moonshot.regionInternational') || 'International (api.moonshot.ai)'}
                                                                    </SelectItem>
                                                                </SelectContent>
                                                            </Select>
                                                            <p className="text-xs text-gray-500 mt-1">
                                                                {t('providers.moonshot.regionHint') ||
                                                                    'Select China for mainland China users, International for users outside China'}
                                                            </p>
                                                        </div>
                                                    )}

                                                    {provider.apiKey && (
                                                        <div>
                                                            <div className="flex items-center justify-between mb-3">
                                                                <label className="block text-sm font-medium">
                                                                    {predefinedProvider.type === 'azure' ? 'Deployments' : 'Models'}
                                                                </label>
                                                                {predefinedProvider.type !== 'azure' && (
                                                                    <Button
                                                                        variant="outline"
                                                                        size="sm"
                                                                        onClick={() => fetchProviderModels(provider.id)}
                                                                        disabled={provider.isLoadingModels}
                                                                    >
                                                                        {provider.isLoadingModels ? (
                                                                            <Loader2 className="h-4 w-4 animate-spin" />
                                                                        ) : (
                                                                            <Download className="h-4 w-4" />
                                                                        )}
                                                                        Fetch
                                                                    </Button>
                                                                )}
                                                            </div>

                                                            {/* Manual deployment/model input for Azure and ACP */}
                                                            {(predefinedProvider.type === 'azure' || predefinedProvider.type === 'acp') && (
                                                                <div className="mb-3">
                                                                    <div className="flex gap-2">
                                                                        <Input
                                                                            placeholder={
                                                                                predefinedProvider.type === 'azure'
                                                                                    ? 'Deployment name (e.g., gpt-4o)'
                                                                                    : 'Model ID (e.g., opus, gpt-5-codex-low)'
                                                                            }
                                                                            value={manualModelInput[provider.id]?.id || ''}
                                                                            onChange={e =>
                                                                                setManualModelInput(prev => ({
                                                                                    ...prev,
                                                                                    [provider.id]: { ...prev[provider.id], id: e.target.value },
                                                                                }))
                                                                            }
                                                                            onKeyDown={e => {
                                                                                if (e.key === 'Enter') {
                                                                                    handleAddManualModel(provider.id);
                                                                                }
                                                                            }}
                                                                            className="flex-1"
                                                                        />
                                                                        <Input
                                                                            placeholder="Display Name (optional)"
                                                                            value={manualModelInput[provider.id]?.name || ''}
                                                                            onChange={e =>
                                                                                setManualModelInput(prev => ({
                                                                                    ...prev,
                                                                                    [provider.id]: { ...prev[provider.id], name: e.target.value },
                                                                                }))
                                                                            }
                                                                            onKeyDown={e => {
                                                                                if (e.key === 'Enter') {
                                                                                    handleAddManualModel(provider.id);
                                                                                }
                                                                            }}
                                                                            className="flex-1"
                                                                        />
                                                                        <Button
                                                                            variant="outline"
                                                                            size="sm"
                                                                            onClick={() => handleAddManualModel(provider.id)}
                                                                            disabled={!manualModelInput[provider.id]?.id?.trim()}
                                                                        >
                                                                            <Plus className="h-4 w-4" />
                                                                            Add
                                                                        </Button>
                                                                    </div>
                                                                    <p className="text-xs text-gray-500 mt-1">
                                                                        {predefinedProvider.type === 'azure'
                                                                            ? 'Add your Azure OpenAI deployment names'
                                                                            : 'Manually add model IDs if auto-discovery fails'}
                                                                    </p>
                                                                </div>
                                                            )}

                                                            {(provider.availableModels.length > 0 || provider.models.length > 0) && (
                                                                <div className="mb-3">
                                                                    <div className="relative">
                                                                        <Search className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                                                                        <Input
                                                                            placeholder={
                                                                                predefinedProvider.type === 'azure'
                                                                                    ? 'Search deployments...'
                                                                                    : 'Search models...'
                                                                            }
                                                                            value={searchQuery}
                                                                            onChange={e => setSearchQuery(e.target.value)}
                                                                            className="pl-10"
                                                                        />
                                                                    </div>
                                                                </div>
                                                            )}

                                                            {provider.isLoadingModels && (
                                                                <div className="flex items-center justify-center py-8">
                                                                    <RefreshCw className="h-6 w-6 animate-spin text-gray-400" />
                                                                    <span className="ml-2 text-gray-600">Loading models...</span>
                                                                </div>
                                                            )}

                                                            {provider.modelsError && (
                                                                <div className="text-red-600 text-sm py-4">
                                                                    <div>Error: {provider.modelsError}</div>
                                                                    {provider.modelsErrorDetails && (
                                                                        <div className="mt-1 text-xs text-red-500 whitespace-pre-wrap break-all">
                                                                            {provider.modelsErrorDetails}
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            )}

                                                            {!provider.isLoadingModels &&
                                                                (provider.availableModels.length > 0 || provider.models.length > 0) && (
                                                                    <div className="space-y-2">
                                                                        <p className="text-xs text-gray-500">
                                                                            Showing {filteredModels(provider.availableModels, provider.models).length}{' '}
                                                                            {predefinedProvider.type === 'azure' ? 'deployments' : 'models'} (enabled first)
                                                                        </p>
                                                                        <TooltipProvider>
                                                                            <VirtualModelsList
                                                                                models={filteredModels(provider.availableModels, provider.models)}
                                                                                enabledModels={provider.models}
                                                                                modelsWithCapabilities={provider.availableModelsWithCapabilities}
                                                                                onToggle={(modelId, enabled) =>
                                                                                    handleModelToggle(provider.id, modelId, enabled)
                                                                                }
                                                                                onDelete={modelId => handleDeleteManualModel(provider.id, modelId)}
                                                                                onEditOptions={model => handleEditModelOptions(provider.id, model)}
                                                                            />
                                                                        </TooltipProvider>
                                                                    </div>
                                                                )}

                                                            {!provider.isLoadingModels &&
                                                                provider.availableModels.length === 0 &&
                                                                provider.models.length === 0 &&
                                                                !provider.modelsError &&
                                                                predefinedProvider.type !== 'azure' && (
                                                                    <div className="text-center py-8 text-gray-500">
                                                                        <p>No models available</p>
                                                                        <p className="text-xs mt-1">Please check your API key and try refreshing</p>
                                                                    </div>
                                                                )}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        )}
                                    </Card>
                                )}
                            </TabsContent>
                        );
                    })}

                    {sortedCustomProviders.map(provider => {
                        const isActive = activeTab === provider.id;
                        return (
                            <TabsContent
                                key={provider.id}
                                value={provider.id}
                                className="mt-0 flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                                forceMount={isActive ? true : undefined}
                            >
                                {isActive && (
                                    <Card className="flex h-full w-full flex-col overflow-hidden p-6">
                                        <div className="flex items-start justify-between gap-4">
                                            <div className="min-w-0 flex-1">
                                                <h3 className="flex items-center gap-2 text-lg font-medium">
                                                    {provider.name}
                                                    <Badge variant="secondary" className="text-[10px] uppercase">
                                                        Custom
                                                    </Badge>
                                                    <Badge variant={provider.enabled ? 'default' : 'secondary'}>
                                                        {provider.enabled ? 'Active' : 'Inactive'}
                                                    </Badge>
                                                </h3>
                                                <p className="mt-1 text-sm text-gray-600 truncate" title={provider.baseURL || undefined}>
                                                    {provider.baseURL}
                                                </p>
                                                {testResult[provider.id] && (
                                                    <p
                                                        className={`mt-2 text-sm break-all ${testResult[provider.id]?.success ? 'text-emerald-600/70' : 'text-red-600'}`}
                                                    >
                                                        {testResult[provider.id]?.success
                                                            ? `${t('providers.connectionSuccess')}${testResult[provider.id]?.latencyMs ? ` (${testResult[provider.id]?.latencyMs}ms)` : ''}`
                                                            : `${t('providers.connectionFailed')}: ${testResult[provider.id]?.error || 'Unknown error'}`}
                                                    </p>
                                                )}
                                            </div>
                                            <div className="flex items-center gap-2 flex-shrink-0">
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    onClick={() => deleteProvider(provider.id)}
                                                    className="text-red-600 hover:text-red-700"
                                                >
                                                    <Trash2 className="h-4 w-4" />
                                                </Button>
                                                <TooltipProvider>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <Button
                                                                variant="outline"
                                                                size="sm"
                                                                onClick={() => handleTestProvider(provider.id)}
                                                                disabled={!provider.apiKey || !provider.baseURL || testingProvider[provider.id]}
                                                            >
                                                                {testingProvider[provider.id] ? (
                                                                    <Loader2 className="h-4 w-4 animate-spin" />
                                                                ) : testResult[provider.id]?.success ? (
                                                                    <CheckCircle2 className="h-4 w-4 text-emerald-600/70" />
                                                                ) : testResult[provider.id]?.success === false ? (
                                                                    <XCircle className="h-4 w-4 text-red-500" />
                                                                ) : (
                                                                    <Zap className="h-4 w-4" />
                                                                )}
                                                            </Button>
                                                        </TooltipTrigger>
                                                        <TooltipContent>
                                                            <p>{t('providers.testConnection')}</p>
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </TooltipProvider>
                                                <Switch checked={provider.enabled} onCheckedChange={enabled => handleProviderToggle(provider.id, enabled)} />
                                            </div>
                                        </div>

                                        <div className="flex-1 min-h-0 overflow-hidden mt-6">
                                            <div className="h-full space-y-4 overflow-y-auto p-1 pb-3 pr-3">
                                                <div>
                                                    <label className="block text-sm font-medium mb-2">Provider Name</label>
                                                    <Input
                                                        value={provider.name}
                                                        onChange={e => handleProviderNameChange(provider.id, e.target.value)}
                                                        placeholder="Provider name"
                                                    />
                                                </div>

                                                <div>
                                                    <label className="block text-sm font-medium mb-2">Base URL</label>
                                                    <DebouncedInput
                                                        value={provider.baseURL || ''}
                                                        onChange={value => handleBaseURLChange(provider.id, value)}
                                                        placeholder="https://api.example.com/v1"
                                                    />
                                                </div>

                                                <div>
                                                    <label className="block text-sm font-medium mb-2">API Key</label>
                                                    <div className="flex items-center gap-2">
                                                        <Input
                                                            type={showApiKey[provider.id] ? 'text' : 'password'}
                                                            value={provider.apiKey}
                                                            onChange={e => handleApiKeyChange(provider.id, e.target.value)}
                                                            placeholder="Enter your API key"
                                                            className="flex-1"
                                                        />
                                                        <Button variant="outline" size="sm" onClick={() => toggleApiKeyVisibility(provider.id)}>
                                                            {showApiKey[provider.id] ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                                                        </Button>
                                                    </div>
                                                </div>

                                                {provider.apiKey && (
                                                    <div>
                                                        <div className="flex items-center justify-between mb-3">
                                                            <label className="block text-sm font-medium">Models</label>
                                                            <Button
                                                                variant="outline"
                                                                size="sm"
                                                                onClick={() => fetchProviderModels(provider.id)}
                                                                disabled={provider.isLoadingModels}
                                                            >
                                                                {provider.isLoadingModels ? (
                                                                    <Loader2 className="h-4 w-4 animate-spin" />
                                                                ) : (
                                                                    <Download className="h-4 w-4" />
                                                                )}
                                                                Fetch
                                                            </Button>
                                                        </div>

                                                        {/* Manual model input */}
                                                        <div className="mb-3">
                                                            <div className="flex gap-2">
                                                                <Input
                                                                    placeholder="Model ID (e.g., gpt-4o)"
                                                                    value={manualModelInput[provider.id]?.id || ''}
                                                                    onChange={e =>
                                                                        setManualModelInput(prev => ({
                                                                            ...prev,
                                                                            [provider.id]: { ...prev[provider.id], id: e.target.value },
                                                                        }))
                                                                    }
                                                                    onKeyDown={e => {
                                                                        if (e.key === 'Enter') {
                                                                            handleAddManualModel(provider.id);
                                                                        }
                                                                    }}
                                                                    className="flex-1"
                                                                />
                                                                <Input
                                                                    placeholder="Display Name (optional)"
                                                                    value={manualModelInput[provider.id]?.name || ''}
                                                                    onChange={e =>
                                                                        setManualModelInput(prev => ({
                                                                            ...prev,
                                                                            [provider.id]: { ...prev[provider.id], name: e.target.value },
                                                                        }))
                                                                    }
                                                                    onKeyDown={e => {
                                                                        if (e.key === 'Enter') {
                                                                            handleAddManualModel(provider.id);
                                                                        }
                                                                    }}
                                                                    className="flex-1"
                                                                />
                                                                <Button
                                                                    variant="outline"
                                                                    size="sm"
                                                                    onClick={() => handleAddManualModel(provider.id)}
                                                                    disabled={!manualModelInput[provider.id]?.id?.trim()}
                                                                >
                                                                    <Plus className="h-4 w-4" />
                                                                    Add
                                                                </Button>
                                                            </div>
                                                            <p className="text-xs text-gray-500 mt-1">Add models manually or use Fetch to load from API</p>
                                                        </div>

                                                        {(provider.availableModels.length > 0 || provider.models.length > 0) && (
                                                            <div className="mb-3">
                                                                <div className="relative">
                                                                    <Search className="absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
                                                                    <Input
                                                                        placeholder="Search models..."
                                                                        value={searchQuery}
                                                                        onChange={e => setSearchQuery(e.target.value)}
                                                                        className="pl-10"
                                                                    />
                                                                </div>
                                                            </div>
                                                        )}

                                                        {provider.isLoadingModels && (
                                                            <div className="flex items-center justify-center py-8">
                                                                <RefreshCw className="h-6 w-6 animate-spin text-gray-400" />
                                                                <span className="ml-2 text-gray-600">Fetching models...</span>
                                                            </div>
                                                        )}

                                                        {provider.modelsError && (
                                                            <div className="text-red-600 text-sm py-4">
                                                                <div>Error: {provider.modelsError}</div>
                                                                {provider.modelsErrorDetails && (
                                                                    <div className="mt-1 text-xs text-red-500 whitespace-pre-wrap break-all">
                                                                        {provider.modelsErrorDetails}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )}

                                                        {!provider.isLoadingModels && (provider.availableModels.length > 0 || provider.models.length > 0) && (
                                                            <div className="space-y-2">
                                                                <p className="text-xs text-gray-500">
                                                                    Showing {filteredModels(provider.availableModels, provider.models).length} models (enabled
                                                                    models shown first)
                                                                </p>
                                                                <TooltipProvider>
                                                                    <VirtualModelsList
                                                                        models={filteredModels(provider.availableModels, provider.models)}
                                                                        enabledModels={provider.models}
                                                                        modelsWithCapabilities={provider.availableModelsWithCapabilities}
                                                                        onToggle={(modelId, enabled) => handleModelToggle(provider.id, modelId, enabled)}
                                                                        onDelete={modelId => handleDeleteManualModel(provider.id, modelId)}
                                                                        onEditOptions={model => handleEditModelOptions(provider.id, model)}
                                                                    />
                                                                </TooltipProvider>
                                                            </div>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    </Card>
                                )}
                            </TabsContent>
                        );
                    })}

                    {sortedCustomACPProviders.map(provider => {
                        const isActive = activeTab === provider.id;
                        return (
                            <TabsContent
                                key={provider.id}
                                value={provider.id}
                                className="mt-0 flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                                forceMount={isActive ? true : undefined}
                            >
                                {isActive && (
                                    <Card className="flex h-full w-full flex-col overflow-hidden p-6">
                                        <div className="flex items-start justify-between gap-4">
                                            <div className="min-w-0 flex-1">
                                                <h3 className="flex items-center gap-2 text-lg font-medium">
                                                    {provider.name}
                                                    <Badge variant="secondary" className="text-[10px] uppercase">
                                                        ACP
                                                    </Badge>
                                                    <Badge variant={provider.enabled ? 'default' : 'secondary'}>
                                                        {provider.enabled ? 'Active' : 'Inactive'}
                                                    </Badge>
                                                </h3>
                                                <p className="mt-1 text-sm text-gray-600">
                                                    {provider.acpCommand} {(provider.acpArgs || []).join(' ')}
                                                </p>
                                                {testResult[provider.id] && (
                                                    <p
                                                        className={`mt-2 text-sm break-all ${testResult[provider.id]?.success ? 'text-emerald-600/70' : 'text-red-600'}`}
                                                    >
                                                        {testResult[provider.id]?.success
                                                            ? `${t('providers.connectionSuccess')}${testResult[provider.id]?.latencyMs ? ` (${testResult[provider.id]?.latencyMs}ms)` : ''}`
                                                            : `${t('providers.connectionFailed')}: ${testResult[provider.id]?.error || 'Unknown error'}`}
                                                    </p>
                                                )}
                                            </div>
                                            <div className="flex items-center gap-2 flex-shrink-0">
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    onClick={() => deleteProvider(provider.id)}
                                                    className="text-red-600 hover:text-red-700"
                                                >
                                                    <Trash2 className="h-4 w-4" />
                                                </Button>
                                                <TooltipProvider>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <Button
                                                                variant="outline"
                                                                size="sm"
                                                                onClick={() => handleTestProvider(provider.id)}
                                                                disabled={!provider.acpCommand || testingProvider[provider.id]}
                                                            >
                                                                {testingProvider[provider.id] ? (
                                                                    <Loader2 className="h-4 w-4 animate-spin" />
                                                                ) : testResult[provider.id]?.success ? (
                                                                    <CheckCircle2 className="h-4 w-4 text-emerald-600/70" />
                                                                ) : testResult[provider.id]?.success === false ? (
                                                                    <XCircle className="h-4 w-4 text-red-500" />
                                                                ) : (
                                                                    <Zap className="h-4 w-4" />
                                                                )}
                                                            </Button>
                                                        </TooltipTrigger>
                                                        <TooltipContent>
                                                            <p>{t('providers.testConnection')}</p>
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </TooltipProvider>
                                                <Switch checked={provider.enabled} onCheckedChange={enabled => handleProviderToggle(provider.id, enabled)} />
                                            </div>
                                        </div>

                                        <div className="flex-1 min-h-0 overflow-hidden mt-6">
                                            <div className="h-full space-y-4 overflow-y-auto p-1 pb-3 pr-3">
                                                <div>
                                                    <label className="block text-sm font-medium mb-2">Provider Name</label>
                                                    <Input
                                                        value={provider.name}
                                                        onChange={e => handleProviderNameChange(provider.id, e.target.value)}
                                                        placeholder="Provider name"
                                                    />
                                                </div>

                                                <div>
                                                    <label className="block text-sm font-medium mb-2">
                                                        <Terminal className="h-4 w-4 inline mr-1.5" />
                                                        Command
                                                    </label>
                                                    <DebouncedInput
                                                        value={provider.acpCommand || ''}
                                                        onChange={value => handleAcpCommandChange(provider.id, value)}
                                                        placeholder="e.g., claude-code-acp, gemini, codex"
                                                    />
                                                    <p className="text-xs text-muted-foreground mt-1.5">The CLI command to spawn the ACP agent</p>
                                                </div>

                                                <div>
                                                    <label className="block text-sm font-medium mb-2">Arguments</label>
                                                    <DebouncedInput
                                                        value={(provider.acpArgs || []).join(' ')}
                                                        onChange={value => handleAcpArgsChange(provider.id, value.split(' ').filter(Boolean))}
                                                        placeholder="e.g., --acp --experimental-acp"
                                                    />
                                                    <p className="text-xs text-muted-foreground mt-1.5">Command line arguments (space-separated)</p>
                                                </div>

                                                {/* ACP Auth Method - show options based on command */}
                                                {(() => {
                                                    const authMethods = getACPAuthMethods(provider.acpCommand);
                                                    // For custom providers, show all available methods if command not recognized
                                                    const allMethods =
                                                        authMethods.length > 0
                                                            ? authMethods
                                                            : Object.values(ACP_AUTH_METHODS)
                                                                  .flat()
                                                                  .filter((m, i, arr) => arr.findIndex(x => x.id === m.id) === i);
                                                    if (allMethods.length === 0) return null;
                                                    return (
                                                        <div>
                                                            <label className="block text-sm font-medium mb-2">Authentication Method</label>
                                                            <Select
                                                                value={provider.acpAuthMethodId || 'none'}
                                                                onValueChange={value =>
                                                                    handleAcpAuthMethodIdChange(provider.id, value === 'none' ? null : value)
                                                                }
                                                            >
                                                                <SelectTrigger>
                                                                    <SelectValue placeholder="Select authentication method" />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    <SelectItem value="none">None (skip authentication)</SelectItem>
                                                                    {allMethods.map(method => (
                                                                        <SelectItem key={method.id} value={method.id}>
                                                                            {method.name}
                                                                        </SelectItem>
                                                                    ))}
                                                                </SelectContent>
                                                            </Select>
                                                            <p className="text-xs text-muted-foreground mt-1.5">
                                                                {allMethods.find(m => m.id === provider.acpAuthMethodId)?.description ||
                                                                    'Select an authentication method for this ACP agent'}
                                                            </p>
                                                        </div>
                                                    );
                                                })()}

                                                {/* API Provider for Claude Code ACP (Anthropic-compatible) */}
                                                {provider.acpCommand === 'claude-code-acp' && (
                                                    <div>
                                                        <label className="block text-sm font-medium mb-2">API Provider</label>
                                                        <Select
                                                            value={provider.acpApiProviderId || 'none'}
                                                            onValueChange={value => handleAcpApiProviderIdChange(provider.id, value === 'none' ? null : value)}
                                                        >
                                                            <SelectTrigger>
                                                                <SelectValue placeholder="Select API provider" />
                                                            </SelectTrigger>
                                                            <SelectContent>
                                                                <SelectItem value="none">None (use Anthropic directly via claude login)</SelectItem>
                                                                {anthropicCompatibleProviders.map(p => (
                                                                    <SelectItem key={p.id} value={p.id}>
                                                                        {p.name} ({p.type})
                                                                    </SelectItem>
                                                                ))}
                                                            </SelectContent>
                                                        </Select>
                                                        <p className="text-xs text-muted-foreground mt-1.5">
                                                            {provider.acpApiProviderId
                                                                ? "Uses this provider's API key and base URL for Claude Code"
                                                                : 'Run `claude login` to authenticate with Anthropic directly'}
                                                        </p>
                                                        {anthropicCompatibleProviders.length === 0 && (
                                                            <p className="text-xs text-amber-600 mt-1">
                                                                No compatible providers configured. Add an Anthropic, OpenRouter, Moonshot, or AiHubMix provider
                                                                first.
                                                            </p>
                                                        )}
                                                    </div>
                                                )}

                                                {/* Model Mapping for Claude Code ACP with third-party providers (Custom ACP) */}
                                                {provider.acpCommand === 'claude-code-acp' &&
                                                    provider.acpApiProviderId &&
                                                    (() => {
                                                        const linkedProvider = anthropicCompatibleProviders.find(p => p.id === provider.acpApiProviderId);
                                                        // Only show for non-Anthropic providers
                                                        if (!linkedProvider || linkedProvider.type === 'anthropic') return null;
                                                        return (
                                                            <div className="space-y-3 p-3 border rounded-md bg-muted/30">
                                                                <label className="block text-sm font-medium">Model Mapping</label>
                                                                <p className="text-xs text-muted-foreground -mt-1">
                                                                    Map Claude model tiers to {linkedProvider.name} models
                                                                </p>
                                                                {linkedProvider.type === 'aihubmix' && (
                                                                    <p className="text-xs text-amber-600 -mt-1">
                                                                        Note: Use Claude model names (e.g., claude-sonnet-4-20250514) as Claude Code uses the
                                                                        Anthropic API.
                                                                    </p>
                                                                )}
                                                                <div className="grid grid-cols-2 gap-3">
                                                                    <div>
                                                                        <label className="block text-xs text-muted-foreground mb-1">Default Model</label>
                                                                        <ModelCombobox
                                                                            models={linkedProvider.availableModels}
                                                                            value={provider.acpModelMapping?.defaultModel || ''}
                                                                            onChange={value => handleAcpModelMappingChange(provider.id, 'defaultModel', value)}
                                                                            placeholder="Select default model"
                                                                        />
                                                                    </div>
                                                                    <div>
                                                                        <label className="block text-xs text-muted-foreground mb-1">Opus Model</label>
                                                                        <ModelCombobox
                                                                            models={linkedProvider.availableModels}
                                                                            value={provider.acpModelMapping?.opusModel || ''}
                                                                            onChange={value => handleAcpModelMappingChange(provider.id, 'opusModel', value)}
                                                                            placeholder="Select opus model"
                                                                        />
                                                                    </div>
                                                                    <div>
                                                                        <label className="block text-xs text-muted-foreground mb-1">Sonnet Model</label>
                                                                        <ModelCombobox
                                                                            models={linkedProvider.availableModels}
                                                                            value={provider.acpModelMapping?.sonnetModel || ''}
                                                                            onChange={value => handleAcpModelMappingChange(provider.id, 'sonnetModel', value)}
                                                                            placeholder="Select sonnet model"
                                                                        />
                                                                    </div>
                                                                    <div>
                                                                        <label className="block text-xs text-muted-foreground mb-1">Haiku Model</label>
                                                                        <ModelCombobox
                                                                            models={linkedProvider.availableModels}
                                                                            value={provider.acpModelMapping?.haikuModel || ''}
                                                                            onChange={value => handleAcpModelMappingChange(provider.id, 'haikuModel', value)}
                                                                            placeholder="Select haiku model"
                                                                        />
                                                                    </div>
                                                                    <div className="col-span-2">
                                                                        <label className="block text-xs text-muted-foreground mb-1">Subagent Model</label>
                                                                        <ModelCombobox
                                                                            models={linkedProvider.availableModels}
                                                                            value={provider.acpModelMapping?.subagentModel || ''}
                                                                            onChange={value => handleAcpModelMappingChange(provider.id, 'subagentModel', value)}
                                                                            placeholder="Select subagent model"
                                                                        />
                                                                    </div>
                                                                </div>
                                                            </div>
                                                        );
                                                    })()}

                                                {/* API Provider for Codex ACP (OpenAI-compatible) */}
                                                {provider.acpCommand === 'codex-acp' && (
                                                    <div>
                                                        <label className="block text-sm font-medium mb-2">API Provider</label>
                                                        <Select
                                                            value={provider.acpApiProviderId || 'none'}
                                                            onValueChange={value => handleAcpApiProviderIdChange(provider.id, value === 'none' ? null : value)}
                                                        >
                                                            <SelectTrigger>
                                                                <SelectValue placeholder="Select API provider" />
                                                            </SelectTrigger>
                                                            <SelectContent>
                                                                <SelectItem value="none">None (use built-in authentication)</SelectItem>
                                                                {openaiCompatibleProviders.map(p => (
                                                                    <SelectItem key={p.id} value={p.id}>
                                                                        {p.name} ({p.type})
                                                                    </SelectItem>
                                                                ))}
                                                            </SelectContent>
                                                        </Select>
                                                        <p className="text-xs text-muted-foreground mt-1.5">
                                                            {provider.acpApiProviderId
                                                                ? "Uses this provider's API key and base URL for Codex"
                                                                : 'Uses built-in Codex authentication method'}
                                                        </p>
                                                        {openaiCompatibleProviders.length === 0 && (
                                                            <p className="text-xs text-amber-600 mt-1">
                                                                No compatible providers configured. Add an OpenAI, OpenRouter, or other OpenAI-compatible
                                                                provider first.
                                                            </p>
                                                        )}
                                                    </div>
                                                )}

                                                {mcpServers.length > 0 && (
                                                    <div>
                                                        <label className="block text-sm font-medium mb-2">MCP Servers</label>
                                                        <div className="border rounded-md p-3 space-y-2 max-h-40 overflow-y-auto">
                                                            {mcpServers.map(server => (
                                                                <div key={server.id} className="flex items-center gap-2">
                                                                    <Checkbox
                                                                        id={`acp-mcp-${provider.id}-${server.id}`}
                                                                        checked={(provider.acpMcpServerIds || []).includes(server.id)}
                                                                        onCheckedChange={checked => {
                                                                            const currentIds = provider.acpMcpServerIds || [];
                                                                            const newIds = checked
                                                                                ? [...currentIds, server.id]
                                                                                : currentIds.filter(id => id !== server.id);
                                                                            handleAcpMcpServerIdsChange(provider.id, newIds);
                                                                        }}
                                                                    />
                                                                    <label
                                                                        htmlFor={`acp-mcp-${provider.id}-${server.id}`}
                                                                        className="text-sm cursor-pointer flex-1"
                                                                    >
                                                                        {server.name}
                                                                    </label>
                                                                    {!server.enabled && (
                                                                        <Badge variant="secondary" className="text-xs">
                                                                            Disabled
                                                                        </Badge>
                                                                    )}
                                                                </div>
                                                            ))}
                                                        </div>
                                                        <p className="text-xs text-muted-foreground mt-1.5">Select MCP servers the ACP agent can access</p>
                                                    </div>
                                                )}

                                                {/* Models section for Custom ACP providers */}
                                                <div>
                                                    <div className="flex items-center justify-between mb-2">
                                                        <label className="block text-sm font-medium">Models</label>
                                                        <Button
                                                            variant="outline"
                                                            size="sm"
                                                            onClick={() => fetchProviderModels(provider.id)}
                                                            disabled={provider.isLoadingModels}
                                                        >
                                                            {provider.isLoadingModels ? (
                                                                <Loader2 className="h-4 w-4 animate-spin" />
                                                            ) : (
                                                                <Download className="h-4 w-4" />
                                                            )}
                                                            Fetch
                                                        </Button>
                                                    </div>

                                                    {/* Manual model input */}
                                                    <div className="mb-3">
                                                        <div className="flex gap-2">
                                                            <Input
                                                                placeholder="Model ID (e.g., opus, gpt-5-codex-low)"
                                                                value={manualModelInput[provider.id]?.id || ''}
                                                                onChange={e =>
                                                                    setManualModelInput(prev => ({
                                                                        ...prev,
                                                                        [provider.id]: { ...prev[provider.id], id: e.target.value },
                                                                    }))
                                                                }
                                                                onKeyDown={e => {
                                                                    if (e.key === 'Enter') {
                                                                        handleAddManualModel(provider.id);
                                                                    }
                                                                }}
                                                                className="flex-1"
                                                            />
                                                            <Input
                                                                placeholder="Display Name (optional)"
                                                                value={manualModelInput[provider.id]?.name || ''}
                                                                onChange={e =>
                                                                    setManualModelInput(prev => ({
                                                                        ...prev,
                                                                        [provider.id]: { ...prev[provider.id], name: e.target.value },
                                                                    }))
                                                                }
                                                                onKeyDown={e => {
                                                                    if (e.key === 'Enter') {
                                                                        handleAddManualModel(provider.id);
                                                                    }
                                                                }}
                                                                className="flex-1"
                                                            />
                                                            <Button
                                                                variant="outline"
                                                                size="sm"
                                                                onClick={() => handleAddManualModel(provider.id)}
                                                                disabled={!manualModelInput[provider.id]?.id?.trim()}
                                                            >
                                                                <Plus className="h-4 w-4" />
                                                                Add
                                                            </Button>
                                                        </div>
                                                        <p className="text-xs text-gray-500 mt-1">Manually add model IDs if auto-discovery fails</p>
                                                    </div>

                                                    {provider.isLoadingModels && (
                                                        <div className="flex items-center justify-center py-4">
                                                            <RefreshCw className="h-5 w-5 animate-spin text-gray-400" />
                                                            <span className="ml-2 text-sm text-gray-600">Loading models...</span>
                                                        </div>
                                                    )}

                                                    {provider.modelsError && (
                                                        <div className="text-red-600 text-sm py-2">
                                                            <div>Error: {provider.modelsError}</div>
                                                            {provider.modelsErrorDetails && (
                                                                <div className="mt-1 text-xs text-red-500 whitespace-pre-wrap break-all">
                                                                    {provider.modelsErrorDetails}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}

                                                    {!provider.isLoadingModels && (provider.availableModels.length > 0 || provider.models.length > 0) && (
                                                        <div className="space-y-2">
                                                            <p className="text-xs text-gray-500">
                                                                Showing {filteredModels(provider.availableModels, provider.models).length} models (enabled
                                                                first)
                                                            </p>
                                                            <TooltipProvider>
                                                                <VirtualModelsList
                                                                    models={filteredModels(provider.availableModels, provider.models)}
                                                                    enabledModels={provider.models}
                                                                    modelsWithCapabilities={provider.availableModelsWithCapabilities}
                                                                    onToggle={(modelId, enabled) => handleModelToggle(provider.id, modelId, enabled)}
                                                                    onDelete={modelId => handleDeleteManualModel(provider.id, modelId)}
                                                                    onEditOptions={model => handleEditModelOptions(provider.id, model)}
                                                                />
                                                            </TooltipProvider>
                                                        </div>
                                                    )}
                                                </div>

                                                <div className="text-xs text-muted-foreground bg-muted/50 rounded-md p-3 space-y-2">
                                                    <p className="font-medium">Installation:</p>
                                                    <p>ACP providers spawn local CLI processes. Install the required CLI first:</p>
                                                    <ul className="list-disc list-inside space-y-1 ml-1">
                                                        <li>
                                                            <strong>Claude Code:</strong>{' '}
                                                            <code className="bg-muted px-1 rounded">npm i -g @zed-industries/claude-code-acp</code>
                                                        </li>
                                                        <li>
                                                            <strong>Gemini CLI:</strong>{' '}
                                                            <code className="bg-muted px-1 rounded">npm i -g @google/gemini-cli</code>
                                                        </li>
                                                        <li>
                                                            <strong>Codex CLI:</strong>{' '}
                                                            <code className="bg-muted px-1 rounded">npm i -g @zed-industries/codex-acp</code>
                                                        </li>
                                                    </ul>
                                                </div>
                                            </div>
                                        </div>
                                    </Card>
                                )}
                            </TabsContent>
                        );
                    })}
                </Tabs>
            </div>

            {/* Custom Provider Dialog */}
            <Dialog open={showCustomDialog} onOpenChange={setShowCustomDialog}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Add Custom Provider</DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4 px-6 pb-6">
                        <div>
                            <label className="block text-sm font-medium mb-2">Provider Name</label>
                            <Input
                                value={customProvider.name}
                                onChange={e => setCustomProvider(prev => ({ ...prev, name: e.target.value }))}
                                placeholder="My Custom Provider"
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium mb-2">Base URL</label>
                            <Input
                                value={customProvider.baseURL}
                                onChange={e => setCustomProvider(prev => ({ ...prev, baseURL: e.target.value }))}
                                placeholder="https://api.example.com/v1"
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium mb-2">API Key</label>
                            <Input
                                type="password"
                                value={customProvider.apiKey}
                                onChange={e => setCustomProvider(prev => ({ ...prev, apiKey: e.target.value }))}
                                placeholder="your-api-key"
                            />
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCustomDialog(false)}>
                            Cancel
                        </Button>
                        <Button
                            onClick={createCustomProvider}
                            disabled={!customProvider.name.trim() || !customProvider.baseURL.trim() || !customProvider.apiKey.trim()}
                        >
                            Add Provider
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Custom ACP Provider Dialog */}
            <Dialog open={showCustomACPDialog} onOpenChange={setShowCustomACPDialog}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>
                            <Terminal className="h-5 w-5 inline mr-2" />
                            Add Custom ACP Provider
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4 px-6 pb-6">
                        <div>
                            <label className="block text-sm font-medium mb-2">Provider Name</label>
                            <Input
                                value={customACPProvider.name}
                                onChange={e => setCustomACPProvider(prev => ({ ...prev, name: e.target.value }))}
                                placeholder="My Custom ACP Provider"
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium mb-2">Command</label>
                            <Input
                                value={customACPProvider.acpCommand}
                                onChange={e => setCustomACPProvider(prev => ({ ...prev, acpCommand: e.target.value }))}
                                placeholder="e.g., claude-code-acp, gemini, codex"
                            />
                            <p className="text-xs text-muted-foreground mt-1.5">The CLI command to spawn the ACP agent</p>
                        </div>
                        <div>
                            <label className="block text-sm font-medium mb-2">Arguments (optional)</label>
                            <Input
                                value={customACPProvider.acpArgs}
                                onChange={e => setCustomACPProvider(prev => ({ ...prev, acpArgs: e.target.value }))}
                                placeholder="e.g., --acp --experimental-acp"
                            />
                            <p className="text-xs text-muted-foreground mt-1.5">Command line arguments (space-separated)</p>
                        </div>
                        <div className="text-xs text-muted-foreground bg-muted/50 rounded-md p-3 space-y-1">
                            <p className="font-medium">Note:</p>
                            <p>
                                ACP providers spawn local CLI processes. Make sure the command is installed and accessible in your PATH. You can configure MCP
                                servers after creating the provider.
                            </p>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCustomACPDialog(false)}>
                            Cancel
                        </Button>
                        <Button onClick={createCustomACPProvider} disabled={!customACPProvider.name.trim() || !customACPProvider.acpCommand.trim()}>
                            Add Custom ACP Provider
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Model Provider Options Dialog */}
            <Dialog open={!!editingModelOptions} onOpenChange={open => !open && setEditingModelOptions(null)}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <Settings2 className="h-5 w-5" />
                            Provider Options
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4 px-6 pb-6">
                        <p className="text-sm text-muted-foreground">
                            Configure AI SDK provider options for <code className="text-foreground bg-muted px-1 rounded">{editingModelOptions?.model.id}</code>
                        </p>
                        <div className="space-y-2">
                            <label className="text-sm font-medium">Provider Options (JSON)</label>
                            <textarea
                                className="w-full h-48 p-3 text-sm font-mono bg-muted border rounded-md resize-none focus:outline-none focus:ring-2 focus:ring-ring"
                                value={modelOptionsJson}
                                onChange={e => {
                                    setModelOptionsJson(e.target.value);
                                    setModelOptionsError(null);
                                }}
                                placeholder='{\n  "thinking": { "type": "disabled" }\n}'
                                spellCheck={false}
                            />
                            {modelOptionsError && <p className="text-sm text-destructive">{modelOptionsError}</p>}
                            <p className="text-xs text-muted-foreground">
                                Example: <code>{'{ "thinking": { "type": "disabled" } }'}</code> to disable reasoning for models like doubao-seed-1.8
                            </p>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setEditingModelOptions(null)}>
                            Cancel
                        </Button>
                        <Button onClick={handleSaveModelOptions}>Save</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
