import { type ReactNode, type Ref, type FormEvent, type MutableRefObject, memo, useMemo, useState, useCallback, useRef, useEffect } from 'react';
import { toast } from 'sonner';
import {
    PromptInput,
    PromptInputAttachments,
    PromptInputFileUpload,
    PromptInputSubmit,
    PromptInputTextarea,
    type PromptInputTextareaRef,
    PromptInputToolbar,
    PromptInputTools,
    SafePromptInputModelCombobox,
    type SkillToken,
} from '@/components/ai-elements/prompt-input';
import { SpeechInputAction } from '@/components/SpeechInputAction';
import { WorkspaceSelectorAction } from '@/components/WorkspaceSelectorAction';
import { CapabilitiesAction } from '@/components/CapabilitiesAction';
import { AUTO_SKILL_SELECTION, type SkillSelectionMode } from '@/components/SkillSelectorAction';
import { ReasoningEffortAction, type ReasoningEffort } from '@/components/ReasoningEffortAction';
import { ImageAspectAction } from '@/components/ImageAspectAction';
import { IncognitoAction } from '@/components/IncognitoAction';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { AttachmentDraft } from '@/lib/attachmentUtils';
import type { ExtendedToolSelectionMode } from '@/constants/tools';
import { buildModelOptions } from '@/lib/modelUtils';
import type { ModelWithProvider } from '@/services';
import { useI18n, useSettings, usePrompts, useSkills, usePluginCommands } from '@/hooks';
import { PromptsPicker, type BuiltInCommand, type PickerSelectResult } from '@/components/PromptsPicker';
import type { ACPAvailableCommand } from '@/types/acp';
import { cn } from '@/lib/utils';

const DEFAULT_ACCEPT =
    'image/*,.pdf,.doc,.docx,.txt,.md,.json,.csv,.tex,.bib,.log,.xml,.yaml,.yml,.toml,.ini,.html,.css,.js,.jsx,.ts,.tsx,.py,.rb,.go,.rs,.java,.c,.cc,.cpp,.h,.hpp,.sh,.zsh,.sql,.ipynb,.rtf';
const DEFAULT_MAX_SIZE_MB = 10;

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NO_SKILL_TOKENS: SkillToken[] = [];

/**
 * Configuration for the built-in slash-command picker. When provided, the
 * composer owns the whole "/" mechanic: trigger detection, the candidate
 * popup (prompts / skills / plugin commands / optional ACP & built-in
 * commands), plugin command execution, trigger-text cleanup, and skill
 * selection (a visible <skill> token toggled in the input + the composer's
 * skill selection kept in sync via onSkillsChange). Pages only supply
 * onSubmitContent — how to submit content immediately (prompt chosen, or a
 * parameterless command).
 */
export interface SlashPickerConfig {
    acpCommands?: ACPAvailableCommand[];
    builtInCommands?: BuiltInCommand[];
    onSubmitContent: (content: string) => void;
}

export interface ChatComposerProps {
    // Form state
    input: string;
    onInputChange: (value: string) => void;
    attachments: AttachmentDraft[];
    onFileSelect: (file: File, dataUrl?: string, mediaType?: string, filePath?: string) => void;
    onImagePaste?: (file: File, dataUrl: string) => void;
    onRemoveAttachment: (index: number) => void;

    // Toolbar state
    selectedModel: string;
    onModelChange: (value: string) => void;
    selectedTools: ExtendedToolSelectionMode;
    onToolsChange: (tools: ExtendedToolSelectionMode) => void;
    selectedMCPServers: string[];
    onMCPServersChange: (servers: string[]) => void;
    toolsCompactView: boolean;
    onToolsCompactViewChange: (compact: boolean) => void;
    selectedSkillIds: SkillSelectionMode;
    onSkillsChange: (skills: SkillSelectionMode) => void;
    reasoningEffort: ReasoningEffort;
    onReasoningEffortChange: (effort: ReasoningEffort) => void;
    workspaceId?: string | null;
    onWorkspaceChange: (id: string | null) => void;
    enableArtifacts: boolean;
    onArtifactsChange: (enabled: boolean) => void;
    useWorktree?: boolean | null;
    onUseWorktreeChange?: (enabled: boolean) => void;
    isIncognito: boolean;
    onIncognitoChange: (incog: boolean) => void;

    // Capability + display
    models: ModelWithProvider[] | null | undefined;
    threadHasMessages?: boolean;

    // Submit
    onSubmit: () => void;
    isSubmitting?: boolean;
    isStreaming?: boolean;
    onStop?: () => void;
    errorMode?: boolean;

    // Behavior knobs
    acceptedFileTypes?: string;
    maxSizeInMB?: number;
    textareaPlaceholder?: string;
    textareaMinHeight?: number;
    textareaMaxHeight?: number;
    textareaResizable?: boolean;
    textareaAutoFocus?: boolean;
    textareaRef?: Ref<PromptInputTextareaRef>;
    onTextareaHeightChange?: (h: number) => void;

    // Built-in slash-command picker (see SlashPickerConfig)
    slashPicker?: SlashPickerConfig;

    // Slots — consumers extend the toolbar without re-implementing it
    toolsExtras?: ReactNode;
    rightExtras?: ReactNode;
    overlay?: ReactNode;
    children?: ReactNode; // rendered inside the form after the toolbar (extra pickers, etc.)

    // Class hooks
    className?: string;
    formClassName?: string;
}

/**
 * The single source of truth for the chat composer UI. Both the new-chat
 * hero (src/pages/Main.tsx) and the active-thread page (src/pages/Chat.tsx)
 * render this. State stays controlled in the parent so persistence / side
 * effects / slash-command logic remain page-specific.
 *
 * Slots:
 *   • overlay      — absolute element behind/over the form (e.g. Christmas snow)
 *   • toolsExtras  — appended to the left toolbar after the model combobox
 *   • rightExtras  — prepended to the right action group (before Incognito)
 *   • children     — rendered inside the form below the toolbar (slash pickers)
 */
// Canonical low→high ordering of reasoning efforts, used to sort a model's
// supported levels and to clamp an out-of-range selection down to the highest
// level the model actually allows.
const EFFORT_ORDER: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

// Standard efforts assumed for models that don't declare their supported levels.
const DEFAULT_REASONING_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

function ChatComposerInner({
    input,
    onInputChange,
    attachments,
    onFileSelect,
    onImagePaste,
    onRemoveAttachment,

    selectedModel,
    onModelChange,
    selectedTools,
    onToolsChange,
    selectedMCPServers,
    onMCPServersChange,
    toolsCompactView,
    onToolsCompactViewChange,
    selectedSkillIds,
    onSkillsChange,
    reasoningEffort,
    onReasoningEffortChange,
    workspaceId,
    onWorkspaceChange,
    enableArtifacts,
    onArtifactsChange,
    useWorktree,
    onUseWorktreeChange,
    isIncognito,
    onIncognitoChange,

    models,
    threadHasMessages = false,

    onSubmit,
    isSubmitting = false,
    isStreaming = false,
    onStop,
    errorMode = false,

    acceptedFileTypes = DEFAULT_ACCEPT,
    maxSizeInMB = DEFAULT_MAX_SIZE_MB,
    textareaPlaceholder,
    textareaMinHeight = 64,
    textareaMaxHeight = 280,
    textareaResizable = true,
    textareaAutoFocus = false,
    textareaRef,
    onTextareaHeightChange,

    slashPicker,

    toolsExtras,
    rightExtras,
    overlay,
    children,

    className,
    formClassName,
}: ChatComposerProps) {
    const { t } = useI18n();
    const { settings, updateSettings } = useSettings();

    // ── Slash-command picker (owned by the composer; see SlashPickerConfig) ──
    const [slashPickerOpen, setSlashPickerOpen] = useState(false);
    const [slashSearchValue, setSlashSearchValue] = useState('');
    const { prompts } = usePrompts();
    const { enabledSkills } = useSkills();
    const { commands: pluginCommands, executeCommand: executePluginCommand } = usePluginCommands();

    // Internal handle on the textarea (merged with the caller's textareaRef)
    // so skill selection can restore focus/caret without page involvement.
    const internalTextareaRef = useRef<PromptInputTextareaRef | null>(null);
    const setTextareaRef = useCallback(
        (node: PromptInputTextareaRef | null) => {
            internalTextareaRef.current = node;
            if (typeof textareaRef === 'function') {
                textareaRef(node);
            } else if (textareaRef) {
                (textareaRef as MutableRefObject<PromptInputTextareaRef | null>).current = node;
            }
        },
        [textareaRef]
    );

    const enabledSkillsByName = useMemo(() => {
        const map = new Map<string, SkillToken>();
        for (const skill of enabledSkills) {
            map.set(skill.name, { id: skill.id, name: skill.name });
        }
        return map;
    }, [enabledSkills]);

    // Skill tokens rendered as inline badges in the textarea, derived from
    // the controlled input value — so tokens arriving via any path (slash
    // picker, restored drafts, deep-link prefill) badge up automatically.
    const slashSelectedSkills = useMemo<SkillToken[]>(() => {
        if (!input.includes('<')) return NO_SKILL_TOKENS;
        const tokens: SkillToken[] = [];
        const seenNames = new Set<string>();
        for (const match of input.matchAll(/<([^>\n]+)>/g)) {
            const name = match[1].trim();
            if (!name || seenNames.has(name)) continue;
            const skill = enabledSkillsByName.get(name);
            if (!skill) continue;
            tokens.push(skill);
            seenNames.add(name);
        }
        return tokens.length > 0 ? tokens : NO_SKILL_TOKENS;
    }, [input, enabledSkillsByName]);

    const handleInputChange = useCallback(
        (value: string) => {
            onInputChange(value);
            if (!slashPicker) return;
            // Trigger when "/" is at start or after whitespace and any candidates exist
            const match = value.match(/(?:^|\s)\/(\S*)$/);
            const hasCandidates =
                prompts.length > 0 ||
                pluginCommands.length > 0 ||
                enabledSkills.length > 0 ||
                (slashPicker.acpCommands?.length ?? 0) > 0 ||
                (slashPicker.builtInCommands?.length ?? 0) > 0;
            if (match && hasCandidates) {
                setSlashSearchValue(match[1] || '');
                setSlashPickerOpen(true);
            } else {
                setSlashPickerOpen(false);
                setSlashSearchValue('');
            }
        },
        [onInputChange, slashPicker, prompts.length, pluginCommands.length, enabledSkills.length]
    );

    const handleSlashSelect = useCallback(
        (result: PickerSelectResult) => {
            if (!slashPicker) return;
            // Remove the "/" trigger text
            const baseInput = input.replace(/(?:^|\s)\/\S*$/, '').trim();
            setSlashPickerOpen(false);
            setSlashSearchValue('');

            if (result.type === 'prompt') {
                // Prompts submit immediately with their content
                const content = result.prompt.content;
                slashPicker.onSubmitContent(baseInput ? `${baseInput} ${content}` : content);
            } else if (result.type === 'plugin-command') {
                const command = result.command;
                onInputChange(baseInput);
                const commandName = command.title || command.id;
                executePluginCommand(command.id).catch(err => {
                    toast.error(`${commandName} failed: ${err?.message || 'Unknown error'}`);
                });
            } else if (result.type === 'built-in-command') {
                const commandText = `/${result.command.id}`;
                slashPicker.onSubmitContent(baseInput ? `${baseInput} ${commandText}` : commandText);
            } else if (result.type === 'acp-command') {
                const command = result.command;
                const commandText = `/${command.name}`;
                // Commands that expect input get a trailing space for the user to
                // type into; parameterless ones submit immediately
                if (command.input?.hint) {
                    onInputChange(baseInput ? `${baseInput} ${commandText} ` : `${commandText} `);
                } else {
                    slashPicker.onSubmitContent(baseInput ? `${baseInput} ${commandText}` : commandText);
                }
            } else if (result.type === 'skill') {
                // Toggle a visible <skill> token in the input and keep the
                // composer's skill selection in sync (same behavior on the
                // new-chat hero and the thread page).
                const skill = result.skill;
                const skillTokenText = `<${skill.name}>`;
                const skillTokenWithBoundary = new RegExp(`(?:^|\\s)${escapeRegExp(skillTokenText)}(?=\\s|$)`);
                const enabled = !skillTokenWithBoundary.test(baseInput);

                if (selectedSkillIds === AUTO_SKILL_SELECTION || selectedSkillIds == null) {
                    // Switch from auto mode to manual with just this skill
                    onSkillsChange(enabled ? [skill.id] : []);
                } else {
                    const ids = selectedSkillIds;
                    if (enabled) {
                        onSkillsChange(ids.includes(skill.id) ? ids : [...ids, skill.id]);
                    } else {
                        onSkillsChange(ids.filter(id => id !== skill.id));
                    }
                }

                let finalContent: string;
                if (enabled) {
                    finalContent = baseInput ? `${baseInput} ${skillTokenText} ` : `${skillTokenText} `;
                } else {
                    const skillTokenGlobalWithBoundary = new RegExp(`(?:^|\\s)${escapeRegExp(skillTokenText)}(?=\\s|$)`, 'g');
                    finalContent = baseInput
                        .replace(skillTokenGlobalWithBoundary, ' ')
                        .replace(/\s{2,}/g, ' ')
                        .trim();
                }
                onInputChange(finalContent);

                // Focus textarea and move cursor to end
                setTimeout(() => {
                    const node = internalTextareaRef.current;
                    if (node) {
                        node.focus();
                        node.setSelectionRange(finalContent.length, finalContent.length);
                    }
                }, 0);
            }
        },
        [slashPicker, input, onInputChange, executePluginCommand, selectedSkillIds, onSkillsChange]
    );

    const selectedModelMeta = useMemo(() => {
        if (!selectedModel || !models) return null;
        return models.find(m => `${m.providerId}:${m.id}` === selectedModel) ?? null;
    }, [selectedModel, models]);

    const supportsTools = selectedModelMeta?.capabilities?.functionCalling === true || selectedModelMeta?.capabilities?.functionCallingViaXml === true;
    const supportsReasoning = selectedModelMeta?.capabilities?.reasoning === true;
    // The aspect-ratio control only makes sense when an image-GENERATION model is selected.
    const supportsImageOutput = selectedModelMeta?.capabilities?.imageOutput === true;

    // Per-model thinking levels (e.g. gpt-5.6-* expose max/ultra). Falls back to
    // the standard set when the model doesn't declare its supported levels.
    const availableEfforts = useMemo<ReasoningEffort[] | undefined>(() => {
        const raw = (selectedModelMeta?.capabilities as { reasoningLevels?: unknown } | undefined)?.reasoningLevels;
        if (!Array.isArray(raw) || raw.length === 0) return undefined;
        const set = new Set(raw as string[]);
        const filtered = EFFORT_ORDER.filter(e => set.has(e));
        return filtered.length ? filtered : undefined;
    }, [selectedModelMeta]);

    // Clamp the selected effort down to what the model supports (e.g. ultra → xhigh
    // when switching to a model that maxes out lower) so we never send an
    // unsupported level to the backend.
    useEffect(() => {
        if (!supportsReasoning || reasoningEffort === 'off') return;
        const allowed = availableEfforts ?? DEFAULT_REASONING_EFFORTS;
        if (!allowed.includes(reasoningEffort)) {
            const highest = [...EFFORT_ORDER].reverse().find(e => allowed.includes(e)) ?? 'medium';
            onReasoningEffortChange(highest);
        }
    }, [supportsReasoning, reasoningEffort, availableEfforts, onReasoningEffortChange]);

    const modelOptions = useMemo(() => buildModelOptions(models), [models]);

    const placeholder = textareaPlaceholder ?? t('chat.typing');

    // Submitting stays possible while streaming so the message can be queued.
    const canSubmit = (input.trim().length > 0 || attachments.length > 0) && !!selectedModel && !isSubmitting;

    const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        onSubmit();
    };

    const submitStatus = isSubmitting ? 'submitted' : errorMode ? 'error' : 'ready';

    return (
        <div className={cn('composer-shared relative', className)} data-appshot-drop-target="true">
            {overlay}
            <PromptInput
                onSubmit={handleFormSubmit}
                onFileDrop={onFileSelect}
                accept={acceptedFileTypes}
                maxSizeInMB={maxSizeInMB}
                className={cn('relative bg-transparent', formClassName)}
            >
                <PromptInputAttachments attachments={attachments} onRemove={onRemoveAttachment} />
                <PromptInputTextarea
                    ref={setTextareaRef}
                    value={input}
                    onChange={e => handleInputChange(e.target.value)}
                    onImagePaste={onImagePaste}
                    placeholder={placeholder}
                    disabled={!selectedModel}
                    resizable={textareaResizable}
                    minHeight={textareaMinHeight}
                    maxHeight={textareaMaxHeight}
                    autoFocus={textareaAutoFocus}
                    onHeightChange={onTextareaHeightChange}
                    submitKey={settings?.keybindings?.sendMessage}
                    useSystemCaret={settings?.ui?.useSystemCaret}
                    skillTokens={slashSelectedSkills}
                />
                <PromptInputToolbar>
                    <PromptInputTools>
                        <PromptInputFileUpload
                            onFileSelect={onFileSelect}
                            disabled={!selectedModel || isStreaming || isSubmitting}
                            accept={acceptedFileTypes}
                            maxSizeInMB={maxSizeInMB}
                        />
                        {supportsTools && (
                            <WorkspaceSelectorAction
                                currentWorkspaceId={workspaceId}
                                threadHasMessages={threadHasMessages}
                                onWorkspaceChange={onWorkspaceChange}
                                disabled={isStreaming || isSubmitting}
                                enableArtifacts={enableArtifacts}
                                onArtifactsChange={onArtifactsChange}
                                useWorktree={useWorktree}
                                onUseWorktreeChange={onUseWorktreeChange}
                            />
                        )}
                        {/* Hairline between what you give the model (attachments,
                            workspace) and how it runs (tools, skills, thinking, model). */}
                        <div aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border/70" />
                        {supportsTools && (
                            <CapabilitiesAction
                                selectedTools={selectedTools}
                                onToolsChange={onToolsChange}
                                selectedMCPServers={selectedMCPServers}
                                onMCPServersChange={onMCPServersChange}
                                toolsCompactView={toolsCompactView}
                                onToolsCompactViewChange={onToolsCompactViewChange}
                                selectedSkillIds={selectedSkillIds}
                                onSkillsChange={onSkillsChange}
                                disabled={isStreaming || isSubmitting}
                            />
                        )}
                        {supportsReasoning && (
                            <ReasoningEffortAction
                                value={reasoningEffort}
                                onChange={onReasoningEffortChange}
                                disabled={isStreaming || isSubmitting}
                                availableEfforts={availableEfforts}
                            />
                        )}
                        {supportsImageOutput && (
                            <ImageAspectAction
                                value={settings?.imageGen?.aspectRatio || 'auto'}
                                onChange={aspectRatio => updateSettings({ imageGen: { ...settings?.imageGen, aspectRatio } })}
                                disabled={isStreaming || isSubmitting}
                                model={selectedModel}
                            />
                        )}
                        <SafePromptInputModelCombobox value={selectedModel} onValueChange={onModelChange} models={modelOptions} />
                        {toolsExtras}
                    </PromptInputTools>
                    <div className="ml-auto flex shrink-0 items-center gap-1 pr-0.5">
                        {rightExtras}
                        <IncognitoAction value={isIncognito} onChange={onIncognitoChange} disabled={isStreaming || isSubmitting} />
                        <SpeechInputAction
                            onTranscript={text => {
                                onInputChange(input ? `${input} ${text}` : text);
                            }}
                            disabled={isStreaming || isSubmitting}
                        />
                        {isStreaming && onStop ? (
                            <>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <PromptInputSubmit className="prompt-submit-button" status="streaming" type="button" onClick={onStop} />
                                    </TooltipTrigger>
                                    <TooltipContent side="top">
                                        <span>{t('chat.stopGeneration')}</span>
                                    </TooltipContent>
                                </Tooltip>
                                {canSubmit && (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <PromptInputSubmit
                                                className="prompt-submit-button"
                                                status="ready"
                                                disabled={false}
                                                aria-label={t('chat.queuedMessages.addToQueue')}
                                            />
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                            <span>{t('chat.queuedMessages.addToQueue')}</span>
                                        </TooltipContent>
                                    </Tooltip>
                                )}
                            </>
                        ) : (
                            <PromptInputSubmit className="prompt-submit-button" status={submitStatus} disabled={!canSubmit} aria-label={t('chat.send')} />
                        )}
                    </div>
                </PromptInputToolbar>
                {slashPicker && (
                    <PromptsPicker
                        open={slashPickerOpen}
                        onOpenChange={setSlashPickerOpen}
                        onSelect={handleSlashSelect}
                        searchValue={slashSearchValue}
                        acpCommands={slashPicker.acpCommands}
                        pluginCommands={pluginCommands}
                        builtInCommands={slashPicker.builtInCommands}
                        skills={enabledSkills}
                    />
                )}
                {children}
            </PromptInput>
        </div>
    );
}

// Memoized so streaming deltas (which re-render Chat, the parent) don't re-render
// the whole composer subtree. Every prop from Chat is kept referentially stable
// across deltas (ref-pattern callbacks + memoized elements + stable slashPicker),
// so the default shallow compare bails. Verified: 0 composer re-renders during
// active streaming (was ~982 per generation).
export const ChatComposer = memo(ChatComposerInner);
