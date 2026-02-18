import { useState, useEffect, useMemo } from 'react';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { AppSettings } from '@/types';
import { useProviders } from '@/hooks';
import { apiClient, settingsApiService, ModelWithCapabilities } from '@/services';
import { type ProviderType } from '@/components/ui/provider-logo';
import { Eye, EyeOff, Bot, Cpu, CheckCircle2, XCircle, Loader2 } from 'lucide-react';
import { SafePromptInputModelCombobox, type ModelOption } from '@/components/ai-elements/prompt-input';

interface TelegramSettingsProps {
    settings: AppSettings;
    onUpdate: (updates: Partial<AppSettings>) => void;
}

export function TelegramSettings({ settings, onUpdate }: TelegramSettingsProps) {
    const [showBotToken, setShowBotToken] = useState(false);
    const [userIdInput, setUserIdInput] = useState('');
    const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
    const [testResult, setTestResult] = useState<string>('');
    const [detectStatus, setDetectStatus] = useState<'idle' | 'detecting'>('idle');
    const [detectMessage, setDetectMessage] = useState('');
    const [detectedUsers, setDetectedUsers] = useState<Array<{ id: string; firstName: string; username?: string }>>([]);

    const rawTelegram = settings.telegram || { enabled: false, botToken: '', allowedUserIds: [], defaultModel: '' };
    const telegram = {
        ...rawTelegram,
        allowedUserIds: Array.isArray(rawTelegram.allowedUserIds) ? rawTelegram.allowedUserIds : [],
    };

    const testBotToken = async () => {
        if (!telegram.botToken) return;
        setTestStatus('testing');
        setTestResult('');
        try {
            const data = await settingsApiService.testTelegram(telegram.botToken, telegram.allowedUserIds?.[0], true);
            if (data.ok) {
                setTestStatus('success');
                const parts = [`@${data.bot?.username} (${data.bot?.first_name})`];
                if (data.messageSent) parts.push('test message sent!');
                else if (data.sendError) parts.push(`token valid, but send failed: ${data.sendError}`);
                setTestResult(parts.join(' — '));
            } else {
                setTestStatus('error');
                setTestResult(data.error || 'Test failed');
            }
        } catch (e: unknown) {
            setTestStatus('error');
            setTestResult(e instanceof Error ? e.message : 'Connection error');
        }
    };
    const detectUsers = async () => {
        if (!telegram.botToken) return;
        setDetectStatus('detecting');
        setDetectedUsers([]);
        setDetectMessage('');
        try {
            const resp = await fetch('/api/settings/detect-telegram-users', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ botToken: telegram.botToken }),
            });
            const data = await resp.json();
            if (data.ok && data.users?.length > 0) {
                setDetectedUsers(data.users);
                setDetectMessage(`Found ${data.users.length} user(s)`);
            } else {
                setDetectedUsers([]);
                setDetectMessage('No users found. Send a message to the bot first, then try again.');
            }
        } catch {
            setDetectMessage('Detection failed');
        }
        setDetectStatus('idle');
    };

    const { providers } = useProviders();

    // Build model options from enabled providers
    const [providerModels, setProviderModels] = useState<Record<string, ModelWithCapabilities[]>>({});
    useEffect(() => {
        const enabledProviders = providers.filter(p => {
            if (!p.enabled) return false;
            if (p.type === 'plugin') return p.isAuthenticated;
            return !!p.apiKey;
        });
        if (enabledProviders.length === 0) return;
        Promise.all(
            enabledProviders.map(async provider => {
                try {
                    const resp = await apiClient.getProviderModels(provider.id);
                    return { providerId: provider.id, models: resp.models || [] };
                } catch {
                    return {
                        providerId: provider.id,
                        models: (provider.availableModels || []).map((m: Record<string, string>) => ({
                            id: m.id || m,
                            name: m.name || m.id || m,
                            capabilities: {},
                        })) as ModelWithCapabilities[],
                    };
                }
            })
        ).then(results => {
            const map: Record<string, ModelWithCapabilities[]> = {};
            for (const r of results) map[r.providerId] = r.models;
            setProviderModels(map);
        });
    }, [providers]);

    const modelOptions = useMemo(() => {
        const options: ModelOption[] = [];
        for (const p of providers) {
            if (!p.enabled) continue;
            if (p.type === 'plugin' ? !p.isAuthenticated : !p.apiKey) continue;
            const models = providerModels[p.id] || [];
            for (const m of models) {
                options.push({
                    value: `${p.id}:${m.id}`,
                    label: m.name || m.id,
                    modelId: m.id,
                    providerName: p.name,
                    providerType: p.type as ProviderType,
                    capabilities: m.capabilities,
                });
            }
        }
        return options;
    }, [providers, providerModels]);

    const updateTelegram = (updates: Partial<typeof telegram>) => {
        onUpdate({ telegram: { ...telegram, ...updates } });
    };

    const addUserId = () => {
        const id = userIdInput.trim();
        if (id && !telegram.allowedUserIds.includes(id)) {
            updateTelegram({ allowedUserIds: [...telegram.allowedUserIds, id] });
            setUserIdInput('');
        }
    };

    const removeUserId = (id: string) => {
        updateTelegram({ allowedUserIds: telegram.allowedUserIds.filter(uid => uid !== id) });
    };

    return (
        <div className="space-y-6">
            {/* Telegram Bot Section */}
            <Card className="p-5">
                <div className="flex items-center gap-3 mb-4">
                    <Bot size={20} className="text-muted-foreground" />
                    <h3 className="text-lg font-medium">Telegram Bot</h3>
                </div>

                <div className="space-y-4">
                    <div className="flex items-center justify-between">
                        <div>
                            <Label className="text-sm font-medium">Enable Telegram Bot</Label>
                            <p className="text-xs text-muted-foreground mt-0.5">Connect Alma to Telegram for mobile chat access</p>
                        </div>
                        <Switch checked={telegram.enabled} onCheckedChange={checked => updateTelegram({ enabled: checked })} />
                    </div>

                    {telegram.enabled && (
                        <>
                            <div className="space-y-2">
                                <Label className="text-sm">Bot Token</Label>
                                <div className="flex gap-2">
                                    <Input
                                        type={showBotToken ? 'text' : 'password'}
                                        value={telegram.botToken}
                                        onChange={e => updateTelegram({ botToken: e.target.value })}
                                        placeholder="123456:ABC-DEF..."
                                        className="font-mono text-sm"
                                    />
                                    <Button variant="ghost" size="icon" onClick={() => setShowBotToken(!showBotToken)}>
                                        {showBotToken ? <EyeOff size={16} /> : <Eye size={16} />}
                                    </Button>
                                </div>
                                <div className="flex items-center gap-2">
                                    <p className="text-xs text-muted-foreground">
                                        Get a token from{' '}
                                        <a
                                            href="#"
                                            onClick={e => {
                                                e.preventDefault();
                                                window.systemFile?.openExternal('https://t.me/BotFather');
                                            }}
                                            className="text-blue-500 hover:underline"
                                        >
                                            @BotFather
                                        </a>
                                    </p>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={testBotToken}
                                        disabled={!telegram.botToken || testStatus === 'testing'}
                                        className="h-6 px-2 text-xs"
                                    >
                                        {testStatus === 'testing' ? (
                                            <>
                                                <Loader2 size={12} className="animate-spin mr-1" />
                                                Testing...
                                            </>
                                        ) : (
                                            'Send Test Message'
                                        )}
                                    </Button>
                                </div>
                                {testResult && (
                                    <div
                                        className={`flex items-center gap-1.5 text-xs mt-1 ${testStatus === 'success' ? 'text-green-500' : 'text-destructive'}`}
                                    >
                                        {testStatus === 'success' ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                                        {testResult}
                                    </div>
                                )}
                            </div>

                            <div className="space-y-2">
                                <Label className="text-sm">Allowed User IDs</Label>
                                <p className="text-xs text-muted-foreground">
                                    Only these Telegram users can interact with the bot. Leave empty to allow everyone. Send a message to the bot first, then
                                    click Detect to auto-discover user IDs.
                                </p>
                                <div className="flex gap-2">
                                    <Input
                                        value={userIdInput}
                                        onChange={e => setUserIdInput(e.target.value)}
                                        placeholder="Telegram user ID"
                                        className="font-mono text-sm"
                                        onKeyDown={e => e.key === 'Enter' && addUserId()}
                                    />
                                    <Button variant="outline" size="sm" onClick={addUserId}>
                                        Add
                                    </Button>
                                    <Button variant="outline" size="sm" disabled={!telegram.botToken || detectStatus === 'detecting'} onClick={detectUsers}>
                                        {detectStatus === 'detecting' ? (
                                            <>
                                                <Loader2 className="w-3 h-3 animate-spin mr-1" />
                                                Detecting...
                                            </>
                                        ) : (
                                            'Detect'
                                        )}
                                    </Button>
                                </div>
                                {detectMessage && detectedUsers.length === 0 && <p className="text-xs text-muted-foreground mt-1">{detectMessage}</p>}
                                {detectedUsers.length > 0 && (
                                    <div className="space-y-1 mt-2">
                                        <p className="text-xs text-muted-foreground">Detected users (click to add):</p>
                                        <div className="flex flex-wrap gap-2">
                                            {detectedUsers.map(u => (
                                                <button
                                                    key={u.id}
                                                    onClick={() => {
                                                        if (!telegram.allowedUserIds.includes(u.id)) {
                                                            updateTelegram({ allowedUserIds: [...telegram.allowedUserIds, u.id] });
                                                        }
                                                    }}
                                                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-sm font-mono transition-colors ${
                                                        telegram.allowedUserIds.includes(u.id)
                                                            ? 'bg-primary/20 text-primary'
                                                            : 'bg-muted hover:bg-muted/80 cursor-pointer'
                                                    }`}
                                                >
                                                    {u.firstName}
                                                    {u.username ? ` (@${u.username})` : ''} — {u.id}
                                                    {telegram.allowedUserIds.includes(u.id) && <CheckCircle2 className="w-3 h-3 ml-1" />}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                                {telegram.allowedUserIds.length > 0 && (
                                    <div className="flex flex-wrap gap-2 mt-2">
                                        {telegram.allowedUserIds.map(id => (
                                            <span key={id} className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-muted text-sm font-mono">
                                                {id}
                                                <button onClick={() => removeUserId(id)} className="text-muted-foreground hover:text-destructive ml-1">
                                                    ×
                                                </button>
                                            </span>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Default Model for Telegram */}
                            <div className="space-y-2">
                                <div className="flex items-center gap-2">
                                    <Cpu size={16} className="text-muted-foreground" />
                                    <Label className="text-sm font-medium">Default Model</Label>
                                </div>
                                <p className="text-xs text-muted-foreground">
                                    The AI model used for Telegram conversations. New threads created via Telegram will use this model.
                                </p>
                                <SafePromptInputModelCombobox
                                    value={telegram.defaultModel || settings.chat?.defaultModel || ''}
                                    onValueChange={value => updateTelegram({ defaultModel: value })}
                                    models={modelOptions}
                                    placeholder="Select a model..."
                                    showLabel
                                    className="h-9 rounded-md border border-input bg-transparent !px-3 text-sm hover:!bg-transparent"
                                />
                            </div>
                        </>
                    )}
                </div>
            </Card>
        </div>
    );
}
