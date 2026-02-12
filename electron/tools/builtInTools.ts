import { taskTool } from './task';
import { taskOutputTool } from './taskOutput';
import { bashTool } from './bash';
import { globTool } from './glob';
import { grepTool } from './grep';
import { readTool } from './read';
import { editTool } from './edit';
import { writeTool } from './write';
import { bashOutputTool } from './bashOutput';
import { killShellTool } from './killShell';
import { skillTool } from './skill';
import { slashCommandTool } from './slashCommand';
import { toolSearchTool } from './toolSearch';
import { attemptCompletionTool } from './attemptCompletion';
import { webSearchTool } from './webSearch';
import { webFetchTool } from './webFetch';
// Screenshot is now a skill (uses Bash + screencapture), not a built-in tool
import { WORKSPACE_ROOT } from './utils';
import { wrapToolsWithHooks } from './toolHooks';

// Core built-in tools only — everything else is a skill
const rawBuiltInTools = {
    // Shell execution
    Bash: bashTool,
    BashOutput: bashOutputTool,
    KillShell: killShellTool,
    // File operations
    Read: readTool,
    Write: writeTool,
    Edit: editTool,
    // File search
    Glob: globTool,
    Grep: grepTool,
    // Sub-tasks
    Task: taskTool,
    TaskOutput: taskOutputTool,
    // Skills & tools
    Skill: skillTool,
    ToolSearch: toolSearchTool,
    // Web (browser-based, high success rate)
    WebSearch: webSearchTool,
    WebFetch: webFetchTool,
    // System
    AttemptCompletion: attemptCompletionTool,
    SlashCommand: slashCommandTool,
};

// Wrap all built-in tools with plugin hook triggers
export const builtInTools = wrapToolsWithHooks(rawBuiltInTools);

export type BuiltInToolSet = typeof builtInTools;
export { WORKSPACE_ROOT };
