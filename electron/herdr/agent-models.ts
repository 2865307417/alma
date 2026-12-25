// The models a coding agent can be started on (`--model`) on this computer,
// for a board's Model field to offer in a list rather than leave the user to
// guess a name (Discord: Lifesign), and for a new chat's model and thinking
// pickers, which start the agent on what they picked:
//
//   claude  Claude Code's `/model` aliases
//   codex   the models Codex's own catalog lists ($CODEX_HOME/models_cache.json)
//   pi      `pi --list-models`: provider/model for every provider pi can use
//   omp     `omp models --json`
//   agy     `agy models`
//   grok    Grok Build's catalog (~/.grok/models_cache.json)
//
// Any other agent has no list, and the field stays free text.

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { augmentedAcpPath, resolveAgyCliPath } from '../acp-launch';
import { codexCatalogCandidates } from '../codex-model-catalog';
import { claudeModelConfig, claudeSettingsLayers } from './claude-models';

export interface AgentModel {
    /** What `--model` takes. */
    id: string;
    /** The model's own name, where it has a nicer one than its id. */
    label?: string;
    /** The group it's listed under (pi's provider). */
    group?: string;
    /** What the agent's own catalog says of it. */
    description?: string;
    /** The thinking levels it takes, where they're its own ([] = none); else the agent's. */
    efforts?: string[];
    /** The level it starts on when none is asked for. */
    defaultEffort?: string;
}

/**
 * What GET /api/herdr/models answers: the models, the thinking levels the
 * agent takes, and the arguments that start it on a model and a level
 * (`{model}` and `{effort}` stand for the picks). An agent with no `launch`
 * can't be started on one, and a new chat offers no picker for it.
 */
export interface AgentLaunch {
    models: AgentModel[];
    efforts: string[];
    launch?: { model?: string[]; effort?: string[] };
    /** What the agent starts on with no flags, as its own config says, so a new chat names it rather than "Default". */
    current?: AgentCurrent;
    /** True when fast=1 returned early with `current` while a cold CLI model listing is still running in the background. */
    loading?: boolean;
}

/** A model and a thinking level an agent's config starts it on; either may be unknown. */
export interface AgentCurrent {
    model?: string;
    effort?: string;
}

/** Where an agent's config is read from: the server's environment and home, and the chat's folder. */
export interface AgentConfigRoots {
    env?: Record<string, string | undefined>;
    home?: string;
    cwd?: string | null;
    managed?: string | null;
    /** Non-blocking cold path: return `current` + `loading: true` immediately if CLI listing isn't cached yet. */
    fast?: boolean;
    /** Optional disk cache file path for CLI-listed model catalogs (shared with Go server). */
    cacheFile?: string;
}

const LAUNCH: Record<string, { efforts: string[]; model?: string[]; effort?: string[] }> = {
    claude: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], model: ['--model', '{model}'], effort: ['--effort', '{effort}'] },
    codex: { efforts: ['low', 'medium', 'high', 'xhigh'], model: ['-m', '{model}'], effort: ['-c', 'model_reasoning_effort={effort}'] },
    pi: { efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], model: ['--model', '{model}'], effort: ['--thinking', '{effort}'] },
    omp: { efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], model: ['--model', '{model}'], effort: ['--thinking', '{effort}'] },
    agy: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], model: ['--model', '{model}'], effort: ['--effort', '{effort}'] },
    grok: { efforts: ['low', 'medium', 'high', 'xhigh'], model: ['-m', '{model}'], effort: ['--reasoning-effort', '{effort}'] },
};

const CLAUDE_MODELS: AgentModel[] = [
    { id: 'opus', label: 'Opus' },
    { id: 'sonnet', label: 'Sonnet' },
    { id: 'haiku', label: 'Haiku' },
    { id: 'fable', label: 'Fable' },
    { id: 'opusplan', label: 'Opus Plan Mode' },
    { id: 'opus[1m]', label: 'Opus (1M context)' },
    { id: 'sonnet[1m]', label: 'Sonnet (1M context)' },
];

/**
 * Claude Code's `/model` aliases, each labelled with the model it runs where
 * the user (or a gateway such as Magpie) pointed it elsewhere through
 * `ANTHROPIC_DEFAULT_*_MODEL` (by its `_NAME` when one is set), then the other
 * models they configured; Claude's own aliases as they are when nothing is
 * (Discord: jym — every alias read "Opus"/"Sonnet" on Magpie's models). The
 * rows of a `modelPicker` setting come right after the aliases, or alone when
 * it replaces the built-in list, as in Claude Code's own /model (Discord: runtu).
 */
export function claudeModels(roots: AgentConfigRoots = {}): AgentModel[] {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const customDir = env.CLAUDE_CONFIG_DIR?.trim();
    const configDir = customDir ? expandHome(customDir, home) : path.join(home, '.claude');
    const layersFor = (cwd: string | null) => (roots.managed === undefined ? claudeSettingsLayers(configDir, cwd) : claudeSettingsLayers(configDir, cwd, roots.managed));
    const { rows, only } = claudePickerRows(layersFor(null));
    if (only) return rows;
    const layers = layersFor(roots.cwd ?? null);
    const c = claudeModelConfig(env, layers);
    if (!c) return rows.length ? addModels([...CLAUDE_MODELS], rows) : CLAUDE_MODELS;
    const merged: Record<string, string | undefined> = { ...env };
    for (const layer of layers) {
        const e = layer?.env;
        if (e && typeof e === 'object' && !Array.isArray(e)) for (const [k, v] of Object.entries(e as Record<string, unknown>)) if (typeof v === 'string') merged[k] = v;
    }
    const out: AgentModel[] = CLAUDE_MODELS.map(m => {
        const base = m.id.replace(/\[1m\]$/, '') as keyof typeof c.aliases;
        const runs = c.aliases[base];
        if (!runs) return m;
        const name = merged[`ANTHROPIC_DEFAULT_${String(base).toUpperCase()}_MODEL_NAME`]?.trim() || runs;
        return { ...m, label: `${m.label ?? m.id} · ${name}` };
    });
    return addModels(addModels(out, rows), c.configured.map(id => ({ id })));
}

/** `out` with the models of `more` it doesn't list yet. */
function addModels(out: AgentModel[], more: AgentModel[]): AgentModel[] {
    for (const n of more) if (!out.some(m => m.id.toLowerCase() === n.id.toLowerCase())) out.push(n);
    return out;
}

/**
 * The rows of the `modelPicker` setting and whether they replace the built-in
 * list. Claude Code takes the whole setting from the highest layer that has
 * one, managed over the user's; a project's settings can't set it, so `layers`
 * holds only those two. A row without a model is left out, and a setting with
 * no row left replaces nothing.
 */
function claudePickerRows(layers: Array<Record<string, unknown>>): { rows: AgentModel[]; only: boolean } {
    const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
    const picker = layers.map(l => l.modelPicker).filter(isObject).at(-1);
    const rows: AgentModel[] = [];
    for (const o of Array.isArray(picker?.options) ? picker.options : []) {
        if (!isObject(o)) continue;
        const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
        const id = text(o.model);
        if (!id) continue;
        const label = text(o.label);
        const description = text(o.description);
        addModels(rows, [{ id, ...(label ? { label } : {}), ...(description ? { description } : {}) }]);
    }
    return { rows, only: rows.length > 0 && picker?.replaceBuiltInOptions === true };
}

/** Thinking levels from least to most, as a picker lists them (Grok's catalog lists them the other way). */
const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

export function orderEfforts(levels: string[]): string[] {
    const rank = (l: string) => {
        const i = EFFORT_ORDER.indexOf(l);
        return i < 0 ? EFFORT_ORDER.length : i;
    };
    return levels.map((l, i) => ({ l, i })).sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i).map(x => x.l);
}

function strings(v: unknown): string[] {
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];
}

/** Codex's catalog: the models it shows in its own picker, in its order. */
export function codexCatalogModels(text: string): AgentModel[] {
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        return [];
    }
    const models = (data as { models?: unknown })?.models;
    if (!Array.isArray(models)) return [];
    const out: AgentModel[] = [];
    for (const m of models) {
        const o = (m ?? {}) as {
            slug?: unknown;
            display_name?: unknown;
            visibility?: unknown;
            description?: unknown;
            supported_reasoning_levels?: unknown;
            default_reasoning_level?: unknown;
        };
        if (typeof o.slug !== 'string' || !o.slug || (o.visibility !== undefined && o.visibility !== 'list')) continue;
        const levels = Array.isArray(o.supported_reasoning_levels)
            ? strings(o.supported_reasoning_levels.map(l => (l as { effort?: unknown } | null)?.effort))
            : undefined;
        out.push({
            id: o.slug,
            ...(typeof o.display_name === 'string' && o.display_name !== o.slug ? { label: o.display_name } : {}),
            ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
            ...(levels ? { efforts: levels } : {}),
            ...(typeof o.default_reasoning_level === 'string' && o.default_reasoning_level ? { defaultEffort: o.default_reasoning_level } : {}),
        });
    }
    return out;
}

/** `pi --list-models`' table: a header, then `provider  model  context …` rows. */
export function piListedModels(text: string): AgentModel[] {
    const out: AgentModel[] = [];
    const seen = new Set<string>();
    // The header names the columns; "thinking" no is a model that takes no level.
    let thinking = -1;
    for (const line of text.split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        const [provider, model] = cols;
        if (provider === 'provider' && model === 'model') {
            thinking = cols.indexOf('thinking');
            continue;
        }
        if (!provider || !model) continue;
        const id = `${provider}/${model}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({ id, label: model, group: provider, ...(thinking > 1 && cols[thinking] === 'no' ? { efforts: [] } : {}) });
    }
    return out;
}

const PI_EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const piEffortFileCache = new Map<string, { mtimeMs: number; size: number; efforts: Map<string, string[]> }>();

function piSupportedThinkingLevels(reasoning: boolean, tmap: Record<string, unknown> | null): string[] {
    if (!reasoning) return [];
    const out: string[] = [];
    for (const lv of PI_EXTENDED_THINKING_LEVELS) {
        if (tmap) {
            const exists = Object.prototype.hasOwnProperty.call(tmap, lv);
            const val = exists ? tmap[lv] : undefined;
            if (exists && val === null) continue;
            if ((lv === 'xhigh' || lv === 'max') && (!exists || val === null || val === undefined)) continue;
        } else if (lv === 'xhigh' || lv === 'max') {
            continue;
        }
        out.push(lv);
    }
    return out;
}

function readPiEffortFile(file: string, nestedProviders: boolean): Map<string, string[]> | null {
    let st: fs.Stats;
    try {
        st = fs.statSync(file);
    } catch {
        return null;
    }
    const hit = piEffortFileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.efforts;
    let root: unknown;
    try {
        root = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
    if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
    const providers = nestedProviders ? (root as { providers?: unknown }).providers : root;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return null;
    const efforts = new Map<string, string[]>();
    for (const [prov, raw] of Object.entries(providers as Record<string, unknown>)) {
        const list = (raw as { models?: unknown } | null)?.models;
        if (Array.isArray(list)) {
            for (const item of list) {
                if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
                const m = item as { id?: unknown; reasoning?: unknown; thinkingLevelMap?: unknown };
                if (typeof m.id !== 'string' || !m.id || typeof m.reasoning !== 'boolean') continue;
                const tmap =
                    m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object' && !Array.isArray(m.thinkingLevelMap)
                        ? (m.thinkingLevelMap as Record<string, unknown>)
                        : null;
                efforts.set(`${prov}/${m.id}`.toLowerCase(), piSupportedThinkingLevels(m.reasoning, tmap));
            }
        }
        const overrides = (raw as { modelOverrides?: unknown } | null)?.modelOverrides;
        if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
            for (const [id, ovRaw] of Object.entries(overrides as Record<string, unknown>)) {
                if (!id || !ovRaw || typeof ovRaw !== 'object' || Array.isArray(ovRaw)) continue;
                const ov = ovRaw as { reasoning?: unknown; thinkingLevelMap?: unknown };
                const tmap =
                    ov.thinkingLevelMap && typeof ov.thinkingLevelMap === 'object' && !Array.isArray(ov.thinkingLevelMap)
                        ? (ov.thinkingLevelMap as Record<string, unknown>)
                        : null;
                const hasReasoning = typeof ov.reasoning === 'boolean';
                if (!hasReasoning && !tmap) continue;
                efforts.set(`${prov}/${id}`.toLowerCase(), piSupportedThinkingLevels(hasReasoning ? (ov.reasoning as boolean) : true, tmap));
            }
        }
    }
    if (piEffortFileCache.size > 32) piEffortFileCache.clear();
    piEffortFileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, efforts });
    return efforts;
}

/**
 * Overlay per-model supported thinking levels from pi's models-store.json and
 * models.json (honoring thinkingLevelMap null exclusions, Discord: Taichi94).
 */
export function enrichPiModelEfforts(models: AgentModel[], roots: AgentConfigRoots = {}): AgentModel[] {
    if (!models.length) return models;
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const envDir = env.PI_CODING_AGENT_DIR?.trim();
    const agentDir = envDir ? expandHome(envDir, home) : home ? path.join(home, '.pi', 'agent') : '';
    if (!agentDir) return models;
    const storeMap = readPiEffortFile(path.join(agentDir, 'models-store.json'), false);
    const customMap = readPiEffortFile(path.join(agentDir, 'models.json'), true);
    if (!storeMap?.size && !customMap?.size) return models;
    let out: AgentModel[] | null = null;
    for (let i = 0; i < models.length; i++) {
        const key = models[i].id.toLowerCase();
        const eff = customMap?.get(key) ?? storeMap?.get(key);
        if (!eff) continue;
        if (!out) out = models.slice();
        out[i] = { ...models[i], efforts: eff };
    }
    return out ?? models;
}

/** `omp models --json`: each chat model by the selector `--model` takes. */
export function ompListedModels(text: string): AgentModel[] {
    let data: unknown;
    try {
        data = JSON.parse(text.slice(Math.max(0, text.indexOf('{'))));
    } catch {
        return [];
    }
    const models = (data as { models?: unknown })?.models;
    if (!Array.isArray(models)) return [];
    const out: AgentModel[] = [];
    const seen = new Set<string>();
    for (const m of models) {
        const o = (m ?? {}) as { provider?: unknown; kind?: unknown; id?: unknown; selector?: unknown; name?: unknown; reasoning?: unknown; thinking?: unknown };
        if (o.kind !== undefined && o.kind !== 'chat') continue;
        const id = typeof o.selector === 'string' && o.selector ? o.selector : typeof o.id === 'string' ? o.id : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const efforts = o.reasoning === false ? [] : Array.isArray(o.thinking) ? strings(o.thinking) : undefined;
        out.push({
            id,
            ...(typeof o.name === 'string' && o.name && o.name !== id ? { label: o.name } : {}),
            ...(typeof o.provider === 'string' && o.provider ? { group: o.provider } : {}),
            ...(efforts ? { efforts } : {}),
        });
    }
    return out;
}

/** `agy models`: "Fetching…" then an `id<TAB>name` line each. */
export function agyListedModels(text: string): AgentModel[] {
    const out: AgentModel[] = [];
    const seen = new Set<string>();
    for (const line of text.split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const id = line.slice(0, tab).trim();
        const label = line.slice(tab + 1).trim();
        if (!id || /\s/.test(id) || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, ...(label && label !== id ? { label } : {}) });
    }
    return out;
}

/** Grok Build's catalog: its models (not the hidden ones), with their own reasoning levels. */
export function grokCatalogModels(text: string): AgentModel[] {
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        return [];
    }
    const models = (data as { models?: unknown })?.models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) return [];
    const out: AgentModel[] = [];
    for (const [key, v] of Object.entries(models as Record<string, unknown>)) {
        const info = ((v ?? {}) as { info?: unknown }).info as
            | { id?: unknown; name?: unknown; description?: unknown; hidden?: unknown; supports_reasoning_effort?: unknown; reasoning_efforts?: unknown; reasoning_effort?: unknown }
            | undefined;
        if (!info || info.hidden === true) continue;
        const id = typeof info.id === 'string' && info.id ? info.id : key;
        const levels = Array.isArray(info.reasoning_efforts) ? (info.reasoning_efforts as { value?: unknown; id?: unknown; default?: unknown }[]) : [];
        const efforts = info.supports_reasoning_effort === false ? [] : levels.length ? orderEfforts(strings(levels.map(l => l?.value ?? l?.id))) : undefined;
        const def = levels.find(l => l?.default === true);
        const defaultEffort = typeof def?.value === 'string' ? def.value : typeof info.reasoning_effort === 'string' ? info.reasoning_effort : '';
        out.push({
            id,
            ...(typeof info.name === 'string' && info.name && info.name !== id ? { label: info.name } : {}),
            ...(typeof info.description === 'string' && info.description ? { description: info.description } : {}),
            ...(efforts ? { efforts } : {}),
            ...(defaultEffort && efforts?.length ? { defaultEffort } : {}),
        });
    }
    return out;
}

/** Grok Build's home: $GROK_HOME, else ~/.grok. */
export function grokHomeDir(env: Record<string, string | undefined> = process.env, home = os.homedir()): string {
    const raw = env.GROK_HOME?.trim();
    return raw ? expandHome(raw, home) : path.join(home, '.grok');
}

export function grokCatalogPath(env: Record<string, string | undefined> = process.env): string {
    return path.join(grokHomeDir(env), 'models_cache.json');
}

export function grokConfigPath(env: Record<string, string | undefined> = process.env): string {
    return path.join(grokHomeDir(env), 'config.toml');
}

interface TomlTable {
    strings: Map<string, string>;
    arrays: Map<string, string[]>;
    bools: Map<string, boolean>;
}

/** Splits a TOML table header into unquoted path segments, keeping dots inside quotes intact. */
function splitTomlTable(header: string): string[] {
    const parts: string[] = [];
    let cur = '';
    let quote: '"' | "'" | '' = '';
    let esc = false;
    for (let i = 0; i < header.length; i++) {
        const ch = header[i];
        if (esc) {
            cur += ch;
            esc = false;
            continue;
        }
        if (quote === '"' && ch === '\\') {
            esc = true;
            continue;
        }
        if (quote) {
            if (ch === quote) quote = '';
            else cur += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '.') {
            parts.push(cur.trim());
            cur = '';
            continue;
        }
        cur += ch;
    }
    parts.push(cur.trim());
    return parts;
}

function parseTomlStringArray(raw: string): string[] | null {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('[')) return null;
    const out: string[] = [];
    let i = 1;
    while (i < trimmed.length) {
        while (i < trimmed.length && /[\s,]/.test(trimmed[i])) i++;
        if (i >= trimmed.length || trimmed[i] === ']') return out;
        const q = trimmed[i];
        if (q !== '"' && q !== "'") return null;
        i++;
        let s = '';
        while (i < trimmed.length && trimmed[i] !== q) {
            if (q === '"' && trimmed[i] === '\\' && i + 1 < trimmed.length) {
                i++;
                s += trimmed[i++];
            } else {
                s += trimmed[i++];
            }
        }
        if (i >= trimmed.length) return null;
        i++;
        if (s) out.push(s);
    }
    return null;
}

function parseToml(text: string): { tables: Map<string, TomlTable>; segments: Map<string, string[]> } {
    const mk = (): TomlTable => ({ strings: new Map(), arrays: new Map(), bools: new Map() });
    const tables = new Map<string, TomlTable>([['', mk()]]);
    const segments = new Map<string, string[]>([['', []]]);
    let table = '';
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('[[')) {
            table = '\u0000'; // an array of tables: not read
            continue;
        }
        const t = /^\[\s*(.+?)\s*\]\s*(?:#.*)?$/.exec(line);
        if (t && !t[1].startsWith('[')) {
            const parts = splitTomlTable(t[1]);
            table = parts.join('.');
            if (!tables.has(table)) {
                tables.set(table, mk());
                segments.set(table, parts);
            }
            continue;
        }
        if (line.startsWith('[')) {
            table = '\u0000';
            continue;
        }
        if (table === '\u0000') continue;
        const tbl = tables.get(table);
        if (!tbl) continue;
        const kv = /^([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
        if (kv) {
            tbl.strings.set(kv[1], kv[2] !== undefined ? kv[2].replace(/\\(.)/g, '$1') : kv[3]);
            continue;
        }
        const bv = /^([A-Za-z0-9_-]+)\s*=\s*(true|false)\s*(?:#.*)?$/.exec(line);
        if (bv) {
            tbl.bools.set(bv[1], bv[2] === 'true');
            continue;
        }
        const av = /^([A-Za-z0-9_-]+)\s*=\s*(\[[^\]]*\])\s*(?:#.*)?$/.exec(line);
        if (av) {
            const arr = parseTomlStringArray(av[2]);
            if (arr) tbl.arrays.set(av[1], arr);
        }
    }
    return { tables, segments };
}

/** Custom `[model."<id>"]` entries from Grok's config.toml, merged with models_cache.json. */
export function grokConfigModels(catalog: AgentModel[], configText: string): AgentModel[] {
    const { tables, segments } = parseToml(configText);
    const hidden = new Set<string>((tables.get('models')?.arrays.get('hidden_models') ?? []).map(s => s.toLowerCase()));
    for (const [key, tbl] of tables) {
        const segs = segments.get(key) ?? [];
        if (segs.length === 2 && segs[0] === 'model' && tbl.bools.get('hidden') === true) {
            hidden.add(segs[1].toLowerCase());
        }
    }
    const out: AgentModel[] = [];
    const seen = new Set<string>();
    for (const m of catalog) {
        if (hidden.has(m.id.toLowerCase())) continue;
        seen.add(m.id.toLowerCase());
        out.push(m);
    }
    for (const [key, tbl] of tables) {
        const segs = segments.get(key) ?? [];
        if (segs.length !== 2 || segs[0] !== 'model') continue;
        const id = segs[1].trim();
        if (!id || hidden.has(id.toLowerCase()) || seen.has(id.toLowerCase())) continue;
        seen.add(id.toLowerCase());
        const name = tbl.strings.get('name')?.trim();
        const desc = tbl.strings.get('description')?.trim();
        const supports = tbl.bools.get('supports_reasoning_effort');
        const rawEfforts = tbl.arrays.get('reasoning_efforts');
        const efforts =
            supports === false
                ? []
                : rawEfforts
                  ? orderEfforts(rawEfforts.map(s => s.trim().toLowerCase()).filter(Boolean))
                  : undefined;
        const defEffort = (tbl.strings.get('default_reasoning_effort') ?? tbl.strings.get('reasoning_effort'))?.trim().toLowerCase() || '';
        out.push({
            id,
            ...(name && name !== id ? { label: name } : {}),
            ...(desc ? { description: desc } : {}),
            ...(efforts ? { efforts } : {}),
            ...(defEffort && efforts?.length ? { defaultEffort: defEffort } : {}),
        });
    }
    return out;
}

const LIST_TTL_MS = 5 * 60_000;

interface CachedListEntry {
    at: number;
    models: AgentModel[];
}

const listCached = new Map<string, CachedListEntry>();
const listInflight = new Map<string, Promise<AgentModel[]>>();
const loadedDiskCacheFiles = new Set<string>();

type ListRunner = (cmd: string, args: string[]) => Promise<string>;
let customListRunner: ListRunner | null = null;
let customClock: (() => number) | null = null;

function nowMs(): number {
    return customClock ? customClock() : Date.now();
}

/** Test hook: override CLI execution, clock, and reset caches. */
export function _setAgentModelsTestHooks(opts: { runner?: ListRunner | null; now?: (() => number) | null; reset?: boolean }): void {
    if (opts.runner !== undefined) customListRunner = opts.runner;
    if (opts.now !== undefined) customClock = opts.now;
    if (opts.reset) {
        listCached.clear();
        listInflight.clear();
        loadedDiskCacheFiles.clear();
    }
}

function resolveListCommand(cmd: string, pathVal: string): string {
    if (cmd === 'agy') return resolveAgyCliPath(pathVal) ?? cmd;
    if (path.isAbsolute(cmd)) return cmd;
    const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
    for (const dir of pathVal.split(path.delimiter)) {
        if (!dir) continue;
        for (const ext of exts) {
            const cand = path.join(dir, cmd + ext);
            try {
                const st = fs.statSync(cand);
                if (st.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) return cand;
            } catch {
                /* next */
            }
        }
    }
    return cmd;
}

function runListCli(cmd: string, args: string[]): Promise<string> {
    if (customListRunner) return customListRunner(cmd, args);
    const { key, value } = augmentedAcpPath();
    const bin = resolveListCommand(cmd, value);
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        [key]: value,
        ...(cmd === 'agy' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
    };
    return new Promise<string>(resolve => {
        execFile(bin, args, { timeout: 20_000, maxBuffer: 8 << 20, windowsHide: true, shell: process.platform === 'win32', env }, (err, stdout) =>
            resolve(err && !stdout ? '' : String(stdout))
        );
    });
}

function loadDiskCache(cacheFile?: string): void {
    if (!cacheFile || loadedDiskCacheFiles.has(cacheFile)) return;
    loadedDiskCacheFiles.add(cacheFile);
    try {
        const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { entries?: Record<string, { at?: unknown; models?: unknown }> };
        if (!parsed?.entries || typeof parsed.entries !== 'object') return;
        for (const [k, e] of Object.entries(parsed.entries)) {
            if (listCached.has(k) || !e || typeof e.at !== 'number' || !Array.isArray(e.models)) continue;
            const models = e.models.filter((m): m is AgentModel => Boolean(m && typeof m === 'object' && typeof (m as AgentModel).id === 'string' && (m as AgentModel).id));
            if (models.length) listCached.set(k, { at: e.at, models });
        }
    } catch {
        /* no disk cache yet */
    }
}

function saveDiskCache(cacheFile?: string): void {
    if (!cacheFile || listCached.size === 0) return;
    try {
        const entries: Record<string, CachedListEntry> = {};
        for (const [k, v] of listCached) {
            if (v.models.length) entries[k] = { at: v.at, models: v.models };
        }
        const dir = path.dirname(cacheFile);
        fs.mkdirSync(dir, { recursive: true });
        const tmp = path.join(dir, `agent-models-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }));
        fs.renameSync(tmp, cacheFile);
    } catch {
        /* non-fatal */
    }
}

function startListedRefresh(key: string, cmd: string, args: string[], parse: (text: string) => AgentModel[], cacheFile?: string): Promise<AgentModel[]> {
    const existing = listInflight.get(key);
    if (existing) return existing;
    const p = runListCli(cmd, args)
        .then(stdout => (stdout ? parse(stdout) : []))
        .catch(() => [] as AgentModel[])
        .then(models => {
            if (listInflight.get(key) === p) listInflight.delete(key);
            if (models.length) {
                listCached.set(key, { at: nowMs(), models });
                saveDiskCache(cacheFile);
            }
            return models;
        });
    listInflight.set(key, p);
    return p;
}

/**
 * What an agent's own command lists, kept 5 minutes in memory and persisted
 * on disk across restarts. Stale entries return immediately while refreshing
 * in the background (stale-while-revalidate), and failed refreshes keep the
 * last good list. With `fast: true` on a cold miss (nothing cached yet), the
 * refresh starts in the background and `{ models: [], loading: true }` returns
 * immediately so callers can render `current` without waiting on slow CLIs.
 */
async function listedModels(
    cmd: string,
    args: string[],
    parse: (text: string) => AgentModel[],
    opts: { fast?: boolean; cacheFile?: string } = {}
): Promise<{ models: AgentModel[]; loading: boolean }> {
    const key = [cmd, ...args].join(' ');
    loadDiskCache(opts.cacheFile);
    const cached = listCached.get(key);
    if (cached && cached.models.length) {
        if (nowMs() - cached.at >= LIST_TTL_MS) {
            void startListedRefresh(key, cmd, args, parse, opts.cacheFile);
        }
        return { models: cached.models, loading: false };
    }
    const inflight = startListedRefresh(key, cmd, args, parse, opts.cacheFile);
    if (opts.fast) return { models: [], loading: true };
    return { models: await inflight, loading: false };
}

/** Starts non-blocking background refreshes for installed CLI-listed agents whose cache is missing or stale. */
export function warmAgentModels(installed: readonly string[], cacheFile?: string): void {
    for (const agent of installed) {
        if (agent === 'agy') void listedModels('agy', ['models'], agyListedModels, { fast: true, cacheFile });
        else if (agent === 'omp') void listedModels('omp', ['models', '--json'], ompListedModels, { fast: true, cacheFile });
        else if (agent === 'pi') void listedModels('pi', ['--list-models'], piListedModels, { fast: true, cacheFile });
    }
}

async function agentModelsWithLoading(agent: string, roots: AgentConfigRoots = {}): Promise<{ models: AgentModel[]; loading: boolean }> {
    const hasRoots = roots.env !== undefined || roots.home !== undefined;
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const listOpts = { fast: roots.fast, cacheFile: roots.cacheFile };
    switch (agent) {
        case 'claude':
            return { models: claudeModels(roots), loading: false };
        case 'codex': {
            const candidates = codexCatalogCandidates(env, home, roots.cwd);
            for (const p of candidates) {
                try {
                    return { models: codexCatalogModels(await fs.promises.readFile(p, 'utf8')), loading: false };
                } catch {
                    /* try fallback */
                }
            }
            return { models: [], loading: false };
        }
        case 'pi': {
            const res = await listedModels('pi', ['--list-models'], piListedModels, listOpts);
            return { models: enrichPiModelEfforts(res.models, roots), loading: res.loading };
        }
        case 'omp':
            return listedModels('omp', ['models', '--json'], ompListedModels, listOpts);
        case 'agy':
            return listedModels('agy', ['models'], agyListedModels, listOpts);
        case 'grok': {
            const gHome = hasRoots ? grokHomeDir(env, home) : grokHomeDir();
            let catalog: AgentModel[] = [];
            try {
                catalog = grokCatalogModels(await fs.promises.readFile(path.join(gHome, 'models_cache.json'), 'utf8'));
            } catch {
                /* no models_cache.json */
            }
            try {
                return { models: grokConfigModels(catalog, await fs.promises.readFile(path.join(gHome, 'config.toml'), 'utf8')), loading: false };
            } catch {
                return { models: catalog, loading: false };
            }
        }
        default:
            return { models: [], loading: false };
    }
}

/** The models `agent` can start on here; empty when it has no list. */
export async function agentModels(agent: string, roots: AgentConfigRoots = {}): Promise<AgentModel[]> {
    return (await agentModelsWithLoading(agent, { ...roots, fast: false })).models;
}

/**
 * The top-level `key = "value"` pairs of a TOML file, and those of each
 * `[table]` under its dotted name. Enough of TOML for Codex's and Grok's
 * config files.
 */
export function tomlStrings(text: string): Map<string, Map<string, string>> {
    const { tables } = parseToml(text);
    const out = new Map<string, Map<string, string>>();
    for (const [k, v] of tables) out.set(k, v.strings);
    return out;
}

function readText(file: string): string | null {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}

function expandHome(raw: string, home: string): string {
    if (raw === '~') return home;
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(home, raw.slice(2));
    return raw;
}

function stripJsonComments(text: string): string {
    let out = '';
    let inStr = false;
    let esc = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];
        if (inStr) {
            out += ch;
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') {
            inStr = true;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < text.length && text[i] !== '\n') i++;
            if (i < text.length) out += '\n';
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
            i++;
            continue;
        }
        out += ch;
    }
    return out;
}

function readJsonObject(file: string, allowComments = false): Record<string, unknown> | null {
    const text = readText(file);
    if (text == null) return null;
    try {
        const clean = text.replace(/^\uFEFF/, '');
        const v: unknown = JSON.parse(allowComments ? stripJsonComments(clean).replace(/,\s*([}\]])/g, '$1') : clean);
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

/** Codex's default visible model from the first readable catalog (lowest numeric priority, else first visible). */
function codexCatalogDefaultModel(candidates: readonly string[]): string | undefined {
    for (const file of candidates) {
        const obj = readJsonObject(file);
        const models = obj?.models;
        if (!Array.isArray(models)) continue;
        let bestSlug: string | undefined;
        let bestPriority = Infinity;
        for (const raw of models) {
            const m = (raw ?? {}) as { slug?: unknown; visibility?: unknown; priority?: unknown };
            if (typeof m.slug !== 'string' || !m.slug.trim()) continue;
            if (m.visibility !== undefined && m.visibility !== 'list') continue;
            const prio = typeof m.priority === 'number' && Number.isFinite(m.priority) ? m.priority : Infinity;
            if (bestSlug === undefined || prio < bestPriority) {
                bestSlug = m.slug.trim();
                bestPriority = prio;
            }
        }
        return bestSlug;
    }
    return undefined;
}

/**
 * What Codex starts on: `model` and `model_reasoning_effort` from
 * `$CODEX_HOME/config.toml`, then the folder's `.codex/config.toml`, a
 * `profile` set there taking its `[profiles.<name>]` values over the rest;
 * when `model` is unset, Codex's default visible model from `model_catalog_json`
 * or `$CODEX_HOME/models_cache.json`.
 */
export function codexCurrent(roots: AgentConfigRoots = {}): AgentCurrent {
    const env = roots.env ?? process.env;
    const homeDir = roots.home ?? os.homedir();
    const envHome = env.CODEX_HOME?.trim();
    const home = envHome ? expandHome(envHome, homeDir) : path.join(homeDir, '.codex');
    const files = [path.join(home, 'config.toml')];
    if (roots.cwd) files.push(path.join(roots.cwd, '.codex', 'config.toml'));
    // The files merge key by key, the folder's last; a profile is looked up once, in the merged tables.
    const merged = new Map<string, Map<string, string>>();
    for (const f of files) {
        const text = readText(f);
        if (text == null) continue;
        for (const [table, kv] of tomlStrings(text)) {
            const into = merged.get(table) ?? new Map<string, string>();
            for (const [k, v] of kv) into.set(k, v);
            merged.set(table, into);
        }
    }
    const top = merged.get('') ?? new Map<string, string>();
    const profile = top.get('profile')?.trim();
    const prof = profile ? merged.get(`profiles.${profile}`) : undefined;
    const model =
        (prof?.get('model') ?? top.get('model'))?.trim() ||
        codexCatalogDefaultModel(codexCatalogCandidates(env, homeDir, roots.cwd)) ||
        undefined;
    const effort = (prof?.get('model_reasoning_effort') ?? top.get('model_reasoning_effort'))?.trim().toLowerCase() || undefined;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/**
 * What Claude Code starts on with no `--model` / `--effort`: its settings'
 * `model` and `effortLevel` (user, then the folder's project and local
 * files, then managed), under `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_MODEL`,
 * and `CLAUDE_CODE_EFFORT_LEVEL`; an alias mapped to another model by
 * `ANTHROPIC_DEFAULT_*_MODEL` is that model. When unset, reads `~/.claude.json`
 * (`orgModelDefaultCache` or subscription tier's default alias).
 */
export function claudeCurrent(roots: AgentConfigRoots = {}): AgentCurrent {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const customDir = env.CLAUDE_CONFIG_DIR?.trim();
    const configDir = customDir ? expandHome(customDir, home) : path.join(home, '.claude');
    const layers = roots.managed === undefined ? claudeSettingsLayers(configDir, roots.cwd ?? null) : claudeSettingsLayers(configDir, roots.cwd ?? null, roots.managed);
    const c = claudeModelConfig(env, layers);
    const mergedEnv: Record<string, string | undefined> = { ...env };
    const modelEffort = new Map<string, string>();
    for (const layer of layers) {
        if (!layer || typeof layer !== 'object') continue;
        const e = layer.env;
        if (e && typeof e === 'object' && !Array.isArray(e)) {
            for (const [k, v] of Object.entries(e as Record<string, unknown>)) if (typeof v === 'string') mergedEnv[k] = v;
        }
        const ms = layer.modelSettings;
        if (ms && typeof ms === 'object' && !Array.isArray(ms)) {
            for (const [k, raw] of Object.entries(ms as Record<string, unknown>)) {
                const lv = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).effortLevel : undefined;
                if (typeof lv === 'string' && lv.trim() && lv.trim().toLowerCase() !== 'unset') {
                    modelEffort.set(k.toLowerCase(), lv.trim().toLowerCase());
                }
            }
        }
    }
    const resolveAlias = (name: string): string => {
        const base = name.toLowerCase().replace(/\[1m\]$/, '') as 'fable' | 'opus' | 'sonnet' | 'haiku';
        return c?.aliases?.[base] ?? name;
    };
    let model = c?.start || undefined;
    const envModelRaw = mergedEnv.ANTHROPIC_MODEL?.trim().toLowerCase();
    if (!model && envModelRaw !== 'default') {
        const defEnv = mergedEnv.ANTHROPIC_DEFAULT_MODEL?.trim();
        if (defEnv && defEnv.toLowerCase() !== 'default' && defEnv.toLowerCase() !== 'inherit') {
            model = resolveAlias(defEnv);
        }
    }
    if (!model) {
        const stateFile = customDir ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json');
        const st = readJsonObject(stateFile);
        if (st) {
            const orgDef = typeof st.orgModelDefaultCache === 'string' ? st.orgModelDefaultCache.trim() : '';
            if (orgDef && orgDef.toLowerCase() !== 'default') {
                model = resolveAlias(orgDef);
            } else if (st.oauthAccount && typeof st.oauthAccount === 'object' && !Array.isArray(st.oauthAccount)) {
                const oa = st.oauthAccount as Record<string, unknown>;
                const orgType = typeof oa.organizationType === 'string' ? oa.organizationType.trim().toLowerCase() : '';
                const billing = typeof oa.billingType === 'string' ? oa.billingType.trim().toLowerCase() : '';
                const rateTier = typeof oa.organizationRateLimitTier === 'string' ? oa.organizationRateLimitTier.trim().toLowerCase() : '';
                const isOpusDefault =
                    orgType === 'claude_max' ||
                    orgType === 'claude_team' ||
                    orgType === 'claude_enterprise' ||
                    orgType === 'claude_pro' ||
                    billing === 'stripe_subscription' ||
                    /(?:max|team|enterprise|pro)/.test(rateTier);
                model = resolveAlias(isOpusDefault ? 'opus' : 'sonnet');
            }
        }
    }
    let effort = c?.effort || undefined;
    if (!effort && model) {
        effort = modelEffort.get(model.toLowerCase()) || undefined;
    }
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/**
 * What pi starts on with no `--model` / `--thinking`: `defaultProvider` +
 * `defaultModel` (joined as `provider/model`, as `pi --list-models` lists
 * them) and `modelThinkingLevels["provider/model"]` over
 * `defaultThinkingLevel` (defaulting to pi's `"medium"` when a model is set),
 * from `$PI_CODING_AGENT_DIR/settings.json` (else `~/.pi/agent/settings.json`),
 * then the folder's `.pi/settings.json`.
 */
export function piCurrent(roots: AgentConfigRoots = {}): AgentCurrent {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const envDir = env.PI_CODING_AGENT_DIR?.trim();
    const agentDir = envDir ? expandHome(envDir, home) : path.join(home, '.pi', 'agent');
    const files = [path.join(agentDir, 'settings.json')];
    if (roots.cwd) files.push(path.join(roots.cwd, '.pi', 'settings.json'));
    let defaultProvider: string | undefined;
    let defaultModel: string | undefined;
    let defaultThinkingLevel: string | undefined;
    let modelThinkingLevels = new Map<string, string>();
    for (const f of files) {
        const obj = readJsonObject(f);
        if (!obj) continue;
        if (Object.prototype.hasOwnProperty.call(obj, 'defaultProvider')) {
            defaultProvider = typeof obj.defaultProvider === 'string' ? obj.defaultProvider.trim() || undefined : undefined;
        }
        if (Object.prototype.hasOwnProperty.call(obj, 'defaultModel')) {
            defaultModel = typeof obj.defaultModel === 'string' ? obj.defaultModel.trim() || undefined : undefined;
        }
        if (Object.prototype.hasOwnProperty.call(obj, 'defaultThinkingLevel')) {
            defaultThinkingLevel = typeof obj.defaultThinkingLevel === 'string' ? obj.defaultThinkingLevel.trim().toLowerCase() || undefined : undefined;
        }
        if (Object.prototype.hasOwnProperty.call(obj, 'modelThinkingLevels')) {
            const mtl = obj.modelThinkingLevels;
            if (mtl && typeof mtl === 'object' && !Array.isArray(mtl)) {
                for (const [k, v] of Object.entries(mtl as Record<string, unknown>)) {
                    const lv = typeof v === 'string' ? v.trim().toLowerCase() : '';
                    if (lv) modelThinkingLevels.set(k, lv);
                    else modelThinkingLevels.delete(k);
                }
            } else {
                modelThinkingLevels = new Map();
            }
        }
    }
    const model = defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : undefined;
    const effort = (model ? modelThinkingLevels.get(model) : undefined) || defaultThinkingLevel || (model ? 'medium' : undefined);
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

const OMP_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']);

function unquoteYamlScalar(raw: string): string {
    let s = raw.trim();
    if (!s) return '';
    const q = s[0];
    if (q === '"' || q === "'") {
        let out = '';
        for (let i = 1; i < s.length; i++) {
            if (q === '"' && s[i] === '\\' && i + 1 < s.length) {
                i++;
                out += s[i];
            } else if (s[i] === q) {
                return out.trim();
            } else {
                out += s[i];
            }
        }
        return out.trim();
    }
    const hash = s.indexOf(' #');
    if (hash >= 0) s = s.slice(0, hash).trim();
    if (s === 'null' || s === '~') return '';
    return s;
}

function parseOmpYaml(text: string): { hasDefaultRole: boolean; defaultRole?: string; hasDefaultThinking: boolean; defaultThinking?: string } {
    let hasDefaultRole = false;
    let defaultRole: string | undefined;
    let hasDefaultThinking = false;
    let defaultThinking: string | undefined;
    let inModelRoles = false;
    let rolesIndent = -1;
    for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const indent = raw.length - raw.trimStart().length;
        if (indent === 0) {
            inModelRoles = false;
            rolesIndent = -1;
            const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
            if (!m) continue;
            const key = m[1];
            const rest = m[2].trim();
            if (key === 'defaultThinkingLevel') {
                hasDefaultThinking = true;
                const val = unquoteYamlScalar(rest).toLowerCase();
                defaultThinking = val || undefined;
            } else if (key === 'modelRoles') {
                if (rest.startsWith('{')) {
                    const dm = /(?:^|[{,\s])(?:"default"|'default'|default)\s*:\s*("[^"]*"|'[^']*'|[^,}\s#]+)/.exec(rest);
                    if (dm) {
                        hasDefaultRole = true;
                        defaultRole = unquoteYamlScalar(dm[1]) || undefined;
                    }
                } else if (!rest || rest.startsWith('#')) {
                    inModelRoles = true;
                }
            }
            continue;
        }
        if (inModelRoles) {
            if (rolesIndent < 0) rolesIndent = indent;
            if (indent !== rolesIndent) continue;
            const dm = /^(?:"default"|'default'|default)\s*:(.*)$/.exec(trimmed);
            if (dm) {
                hasDefaultRole = true;
                defaultRole = unquoteYamlScalar(dm[1]) || undefined;
            }
        }
    }
    return { hasDefaultRole, defaultRole, hasDefaultThinking, defaultThinking };
}

function firstExisting(paths: string[]): string | null {
    for (const p of paths) {
        try {
            if (fs.existsSync(p)) return p;
        } catch {
            /* ignore */
        }
    }
    return null;
}

/**
 * What omp starts on with no `--model` / `--thinking`: `modelRoles.default`
 * (splitting an optional `:thinking` suffix) and `defaultThinkingLevel`
 * (omp's schema default `"high"` when config exists and it is unset), from
 * `~/.omp/agent/config.yml` (or profile / `$PI_CODING_AGENT_DIR`), then
 * `<cwd>/.omp/config.yml`.
 */
export function ompCurrent(roots: AgentConfigRoots = {}): AgentCurrent {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const profile = env.OMP_PROFILE?.trim() || env.PI_PROFILE?.trim() || '';
    const envDir = env.PI_CODING_AGENT_DIR?.trim();
    const agentDir = profile
        ? path.join(home, '.omp', 'profiles', profile, 'agent')
        : envDir
          ? expandHome(envDir, home)
          : path.join(home, '.omp', 'agent');
    const files: string[] = [];
    const globalFile = firstExisting([path.join(agentDir, 'config.yml'), path.join(agentDir, 'config.yaml')]);
    if (globalFile) files.push(globalFile);
    if (roots.cwd) {
        const projFile = firstExisting([path.join(roots.cwd, '.omp', 'config.yml'), path.join(roots.cwd, '.omp', 'config.yaml')]);
        if (projFile) files.push(projFile);
    }
    if (!files.length) return {};
    let defaultRole: string | undefined;
    let defaultThinking: string | undefined;
    let sawFile = false;
    for (const f of files) {
        const text = readText(f);
        if (text == null) continue;
        sawFile = true;
        const parsed = parseOmpYaml(text);
        if (parsed.hasDefaultRole) defaultRole = parsed.defaultRole;
        if (parsed.hasDefaultThinking) defaultThinking = parsed.defaultThinking;
    }
    if (!sawFile) return {};
    let model = defaultRole;
    let roleEffort: string | undefined;
    if (model) {
        const colon = model.lastIndexOf(':');
        if (colon > 0) {
            const suffix = model.slice(colon + 1).trim().toLowerCase();
            if (OMP_THINKING_LEVELS.has(suffix)) {
                model = model.slice(0, colon).trim() || undefined;
                roleEffort = suffix;
            }
        }
    }
    const effort = roleEffort || defaultThinking || 'high';
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

const AGY_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

function agySplit(raw: string): { base: string; effort?: string } {
    const lm = /^(.*\S)\s*\(([A-Za-z]+)\)$/.exec(raw);
    if (lm && AGY_EFFORTS.has(lm[2].toLowerCase())) {
        return { base: lm[1].trim(), effort: lm[2].toLowerCase() };
    }
    if (!/\s/.test(raw)) {
        const im = /^(.+)-([a-z]+)$/.exec(raw);
        if (im && AGY_EFFORTS.has(im[2])) return { base: im[1], effort: im[2] };
    }
    return { base: raw };
}

/**
 * What Antigravity (`agy`) starts on with no `--model` / `--effort`:
 * `settings.json`'s `model` (and optional `effort`) under its app data dir
 * (`$ANTIGRAVITY_APP_DATA_DIR`, `$JETSKI_APP_DATA_DIR`, or
 * `${ANTIGRAVITY_GEMINI_DIR:-~/.gemini}/antigravity-cli`), matched against
 * `agy models` so a saved label like `"Gemini 4 Neon (XHigh)"` resolves to
 * its id and effort.
 */
export function agyCurrent(roots: AgentConfigRoots = {}, models: AgentModel[] = []): AgentCurrent {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const geminiDir = env.ANTIGRAVITY_GEMINI_DIR?.trim() ? expandHome(env.ANTIGRAVITY_GEMINI_DIR.trim(), home) : path.join(home, '.gemini');
    const dirs: string[] = [];
    for (const raw of [env.ANTIGRAVITY_APP_DATA_DIR?.trim(), env.JETSKI_APP_DATA_DIR?.trim(), path.join(geminiDir, 'antigravity-cli')]) {
        if (!raw) continue;
        const d = expandHome(raw, home);
        if (!dirs.includes(d)) dirs.push(d);
    }
    let settings: Record<string, unknown> | null = null;
    for (const d of dirs) {
        const obj = readJsonObject(path.join(d, 'settings.json'));
        if (obj) {
            settings = obj;
            break;
        }
    }
    if (!settings) return {};
    const rawModel = typeof settings.model === 'string' ? settings.model.trim() : '';
    const rawEffort = typeof settings.effort === 'string' ? settings.effort.trim().toLowerCase() : '';
    let model: string | undefined;
    let effort: string | undefined = rawEffort || undefined;
    if (rawModel) {
        const low = rawModel.toLowerCase();
        const direct = models.find(m => m.id.toLowerCase() === low || (m.label && m.label.toLowerCase() === low));
        if (direct) {
            model = direct.id;
            effort = effort || agySplit(direct.label || direct.id).effort || agySplit(direct.id).effort;
        } else {
            const split = agySplit(rawModel);
            effort = effort || split.effort;
            const baseLow = split.base.toLowerCase();
            const family = models.filter(m => {
                const ms = agySplit(m.label || m.id);
                const is = agySplit(m.id);
                return ms.base.toLowerCase() === baseLow || is.base.toLowerCase() === baseLow;
            });
            if (family.length) {
                const picked = (effort ? family.find(m => (agySplit(m.label || m.id).effort || agySplit(m.id).effort) === effort) : undefined) ?? family[0];
                model = picked.id;
                effort = effort || agySplit(picked.label || picked.id).effort || agySplit(picked.id).effort;
            } else {
                model = /\s/.test(rawModel) ? split.base : rawModel;
            }
        }
    }
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/**
 * What Grok Build starts on with no `-m` / `--reasoning-effort`:
 * `[models].default` and `[models].default_reasoning_effort` from
 * `$GROK_HOME/managed_config.toml`, `$GROK_HOME/config.toml`,
 * `<cwd>/.grok/config.toml`, and `GROK_CONFIG` / `GROK_CONFIG_PATH`; when
 * `[models].default` is unset or not among the known models, falls back to
 * `$GROK_HOME/settings_cache.json`'s `payload.settings.default_model`.
 */
export function grokCurrent(roots: AgentConfigRoots = {}, models: AgentModel[] = []): AgentCurrent {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const gHome = grokHomeDir(env, home);
    const tomlFiles = [path.join(gHome, 'managed_config.toml'), path.join(gHome, 'config.toml')];
    if (roots.cwd) tomlFiles.push(path.join(roots.cwd, '.grok', 'config.toml'));
    let defaultModel: string | undefined;
    let defaultEffort: string | undefined;
    const hidden = new Set<string>();
    const applyToml = (text: string) => {
        const { tables, segments } = parseToml(text);
        const ms = tables.get('models');
        if (ms) {
            const d = ms.strings.get('default')?.trim();
            if (d) defaultModel = d;
            const e = ms.strings.get('default_reasoning_effort')?.trim().toLowerCase();
            if (e) defaultEffort = e;
            for (const h of ms.arrays.get('hidden_models') ?? []) hidden.add(h.toLowerCase());
        }
        for (const [k, tbl] of tables) {
            const segs = segments.get(k) ?? [];
            if (segs.length === 2 && segs[0] === 'model') {
                const hid = tbl.bools.get('hidden');
                if (hid === true) hidden.add(segs[1].toLowerCase());
                else if (hid === false) hidden.delete(segs[1].toLowerCase());
            }
        }
    };
    const applyJsonOverlay = (obj: Record<string, unknown>) => {
        const ms = obj.models;
        if (!ms || typeof ms !== 'object' || Array.isArray(ms)) return;
        const m = ms as Record<string, unknown>;
        if (typeof m.default === 'string' && m.default.trim()) defaultModel = m.default.trim();
        if (typeof m.default_reasoning_effort === 'string' && m.default_reasoning_effort.trim()) {
            defaultEffort = m.default_reasoning_effort.trim().toLowerCase();
        }
        if (Array.isArray(m.hidden_models)) {
            for (const h of m.hidden_models) if (typeof h === 'string' && h.trim()) hidden.add(h.trim().toLowerCase());
        }
    };
    for (const f of tomlFiles) {
        const text = readText(f);
        if (text != null) applyToml(text);
    }
    const inlineCfg = env.GROK_CONFIG?.trim();
    const cfgPath = env.GROK_CONFIG_PATH?.trim();
    let inlineApplied = false;
    if (inlineCfg) {
        try {
            const v: unknown = JSON.parse(inlineCfg);
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                applyJsonOverlay(v as Record<string, unknown>);
                inlineApplied = true;
            }
        } catch {
            /* malformed GROK_CONFIG falls through to GROK_CONFIG_PATH */
        }
    }
    if (!inlineApplied && cfgPath) {
        const p = expandHome(cfgPath, home);
        if (p.toLowerCase().endsWith('.json')) {
            const o = readJsonObject(p);
            if (o) applyJsonOverlay(o);
        } else {
            const t = readText(p);
            if (t != null) applyToml(t);
        }
    }
    const resolveUsable = (id: string | undefined): string | undefined => {
        if (!id) return undefined;
        const low = id.toLowerCase();
        if (hidden.has(low)) return undefined;
        if (models.length > 0) {
            const hit = models.find(m => m.id.toLowerCase() === low);
            return hit?.id;
        }
        return id;
    };
    let model = resolveUsable(defaultModel);
    if (!model) {
        const sc = readJsonObject(path.join(gHome, 'settings_cache.json'));
        let payload: Record<string, unknown> | null = null;
        if (typeof sc?.payload === 'string') {
            try {
                const v: unknown = JSON.parse(sc.payload);
                if (v && typeof v === 'object' && !Array.isArray(v)) payload = v as Record<string, unknown>;
            } catch {
                /* ignore malformed payload */
            }
        } else if (sc?.payload && typeof sc.payload === 'object' && !Array.isArray(sc.payload)) {
            payload = sc.payload as Record<string, unknown>;
        }
        const settings = payload?.settings as { default_model?: unknown } | undefined;
        const cached = typeof settings?.default_model === 'string' ? settings.default_model.trim() : '';
        model = resolveUsable(cached);
    }
    return { ...(model ? { model } : {}), ...(defaultEffort ? { effort: defaultEffort } : {}) };
}

/**
 * What OpenCode starts on: `model` (and optional `variant`) from
 * `opencode.json[c]` (user, `$OPENCODE_CONFIG_DIR`, `$OPENCODE_CONFIG`,
 * `<cwd>/opencode.json[c]`, `$OPENCODE_CONFIG_CONTENT`), falling back to
 * `${XDG_STATE_HOME:-~/.local/state}/opencode/model.json`'s `recent[0]` and
 * `variant[model]`.
 */
export function opencodeCurrent(roots: AgentConfigRoots = {}): AgentCurrent {
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    const xdgConfig = env.XDG_CONFIG_HOME?.trim();
    const configBase = xdgConfig && path.isAbsolute(xdgConfig) ? xdgConfig : path.join(home, '.config');
    const cfgFiles: string[] = [];
    const addJsonPair = (dir: string) => {
        const f = firstExisting([path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc')]);
        if (f) cfgFiles.push(f);
    };
    addJsonPair(path.join(configBase, 'opencode'));
    const envCfgDir = env.OPENCODE_CONFIG_DIR?.trim();
    if (envCfgDir) addJsonPair(expandHome(envCfgDir, home));
    const envCfgFile = env.OPENCODE_CONFIG?.trim();
    if (envCfgFile) cfgFiles.push(expandHome(envCfgFile, home));
    const projDisabled = /^(?:1|true)$/i.test(env.OPENCODE_CONFIG_PROJECT_DISABLE?.trim() ?? '');
    if (roots.cwd && !projDisabled) addJsonPair(roots.cwd);
    let model: string | undefined;
    let configVariant: string | undefined;
    const applyConfig = (obj: Record<string, unknown>) => {
        if (typeof obj.model === 'string' && obj.model.trim()) model = obj.model.trim();
        if (typeof obj.variant === 'string' && obj.variant.trim()) configVariant = obj.variant.trim().toLowerCase();
    };
    for (const f of cfgFiles) {
        const obj = readJsonObject(f, true);
        if (obj) applyConfig(obj);
    }
    const inlineContent = env.OPENCODE_CONFIG_CONTENT?.trim();
    if (inlineContent) {
        try {
            const v: unknown = JSON.parse(stripJsonComments(inlineContent.replace(/^\uFEFF/, '')).replace(/,\s*([}\]])/g, '$1'));
            if (v && typeof v === 'object' && !Array.isArray(v)) applyConfig(v as Record<string, unknown>);
        } catch {
            /* ignore malformed OPENCODE_CONFIG_CONTENT */
        }
    }
    const xdgState = env.XDG_STATE_HOME?.trim();
    const stateBase = xdgState && path.isAbsolute(xdgState) ? xdgState : path.join(home, '.local', 'state');
    const state = readJsonObject(path.join(stateBase, 'opencode', 'model.json'));
    if (!model && Array.isArray(state?.recent)) {
        for (const r of state.recent) {
            const o = (r ?? {}) as { providerID?: unknown; modelID?: unknown };
            if (typeof o.providerID === 'string' && o.providerID.trim() && typeof o.modelID === 'string' && o.modelID.trim()) {
                model = `${o.providerID.trim()}/${o.modelID.trim()}`;
                break;
            }
        }
    }
    let effort: string | undefined;
    const variants = state?.variant;
    if (model && variants && typeof variants === 'object' && !Array.isArray(variants)) {
        const raw = (variants as Record<string, unknown>)[model];
        if (typeof raw === 'string' && raw.trim()) effort = raw.trim().toLowerCase();
    }
    if (!effort) effort = configVariant;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** What agent starts on with no flags, where its config can be read. */
export function agentCurrent(agent: string, roots: AgentConfigRoots = {}, models: AgentModel[] = []): AgentCurrent {
    if (agent === 'claude') return claudeCurrent(roots);
    if (agent === 'codex') return codexCurrent(roots);
    if (agent === 'pi') return piCurrent(roots);
    if (agent === 'omp') return ompCurrent(roots);
    if (agent === 'agy') return agyCurrent(roots, models);
    if (agent === 'grok') return grokCurrent(roots, models);
    if (agent === 'opencode') return opencodeCurrent(roots);
    return {};
}

function modelFromArgs(args?: readonly string[]): string | undefined {
    if (!args?.length) return undefined;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if ((a === '--model' || a === '-m') && i + 1 < args.length) return args[i + 1].trim() || undefined;
        if (a.startsWith('--model=')) return a.slice('--model='.length).trim() || undefined;
        if (a.startsWith('-m=')) return a.slice('-m='.length).trim() || undefined;
    }
    return undefined;
}

function hasEffortArg(args?: readonly string[]): boolean {
    if (!args?.length) return false;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (
            a === '--effort' ||
            a.startsWith('--effort=') ||
            a === '--thinking' ||
            a.startsWith('--thinking=') ||
            a === '--reasoning-effort' ||
            a.startsWith('--reasoning-effort=') ||
            a.startsWith('model_reasoning_effort=')
        ) {
            return true;
        }
        if (a === '-c' && i + 1 < args.length && args[i + 1].startsWith('model_reasoning_effort=')) {
            return true;
        }
    }
    return false;
}

function cachedModelsForEffort(agent: string, roots: AgentConfigRoots): AgentModel[] {
    const hasRoots = roots.env !== undefined || roots.home !== undefined;
    const env = roots.env ?? process.env;
    const home = roots.home ?? os.homedir();
    switch (agent) {
        case 'claude':
            return claudeModels(roots);
        case 'codex': {
            for (const p of codexCatalogCandidates(env, home, roots.cwd)) {
                const raw = readText(p);
                if (raw !== null) return codexCatalogModels(raw);
            }
            return [];
        }
        case 'pi': {
            loadDiskCache(roots.cacheFile);
            const cached = listCached.get('pi --list-models')?.models ?? [];
            return enrichPiModelEfforts(cached, roots);
        }
        case 'omp':
            loadDiskCache(roots.cacheFile);
            return listCached.get('omp models --json')?.models ?? [];
        case 'agy':
            loadDiskCache(roots.cacheFile);
            return listCached.get('agy models')?.models ?? [];
        case 'grok': {
            const gHome = hasRoots ? grokHomeDir(env, home) : grokHomeDir();
            const catRaw = readText(path.join(gHome, 'models_cache.json'));
            const catalog = catRaw !== null ? grokCatalogModels(catRaw) : [];
            const cfgRaw = readText(path.join(gHome, 'config.toml'));
            return cfgRaw !== null ? grokConfigModels(catalog, cfgRaw) : catalog;
        }
        default:
            return [];
    }
}

/**
 * Resolves CLI flags for a task's optional `reasoningEffort` against the
 * resolved agent's launch template and known model capabilities, omitting the
 * flag when unsupported or when `args` already sets an effort flag.
 */
export function effortLaunchArgs(
    agent: string,
    effort: string | undefined,
    opts: { args?: readonly string[]; model?: string; roots?: AgentConfigRoots } = {}
): string[] {
    const resolvedAgent = agent || 'claude';
    const level = effort?.trim().toLowerCase();
    if (!level || hasEffortArg(opts.args)) return [];
    const spec = LAUNCH[resolvedAgent];
    if (!spec?.effort?.length) return [];
    const roots = opts.roots ?? {};
    const list = cachedModelsForEffort(resolvedAgent, roots);
    let targetModel = opts.model?.trim() || modelFromArgs(opts.args);
    if (!targetModel) targetModel = agentCurrent(resolvedAgent, roots, list).model;
    let allowed = spec.efforts;
    if (targetModel) {
        const lower = targetModel.toLowerCase();
        const hit = list.find(m => m.id === targetModel) ?? list.find(m => m.id.toLowerCase() === lower);
        if (hit && hit.efforts !== undefined) {
            allowed = hit.efforts;
        } else if (resolvedAgent === 'pi') {
            const enriched = enrichPiModelEfforts([{ id: targetModel }], roots);
            if (enriched[0]?.efforts !== undefined) allowed = enriched[0].efforts;
        }
    }
    if (!allowed.includes(level)) return [];
    return spec.effort.map(tpl => tpl.replaceAll('{effort}', level));
}

/** GET /api/herdr/models' answer for agent; cwd is the chat's folder, for its project settings. */
export async function agentLaunch(agent: string, roots: AgentConfigRoots = {}): Promise<AgentLaunch> {
    const { models, loading } = await agentModelsWithLoading(agent, roots);
    const l = LAUNCH[agent];
    const current = agentCurrent(agent, roots, models);
    if (!l) return { models, efforts: [], ...(current.model || current.effort ? { current } : {}), ...(loading ? { loading: true } : {}) };
    return {
        models,
        efforts: l.efforts,
        launch: { ...(l.model ? { model: l.model } : {}), ...(l.effort ? { effort: l.effort } : {}) },
        ...(current.model || current.effort ? { current } : {}),
        ...(loading ? { loading: true } : {}),
    };
}
