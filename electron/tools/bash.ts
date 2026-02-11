import { tool, zodSchema } from 'ai';
import { z } from 'zod';
import { startBackgroundCommand, runForegroundCommand, type StreamCallback } from './shellManager';
import { getWorkspaceRoot } from './utils';
import { getBashStreamingInfo } from './bashStreamingContext';
import { databaseService } from '../database-sqlite';
import { toolHooksContext } from './toolHooks';
import * as githubService from '../githubService';

/**
 * Detect GitHub PR URLs in bash command output and auto-persist PR info to workspace.
 *
 * When the AI runs `gh pr create` via bash, the output contains a PR URL like:
 *   https://github.com/owner/repo/pull/123
 *
 * This function detects that URL, extracts the PR number, fetches the full PR info
 * from GitHub, and persists it to the workspace database — so the PR Panel can
 * immediately detect the PR without relying on polling or branch-based discovery.
 */
async function detectAndPersistPRFromOutput(stdout: string, stderr: string, cwd: string): Promise<void> {
    try {
        // Match GitHub PR URLs in both stdout and stderr
        // gh pr create outputs the URL to stdout on success
        const combinedOutput = `${stdout}\n${stderr}`;
        const prUrlPattern = /https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/;
        const match = combinedOutput.match(prUrlPattern);

        if (!match) return;

        const prNumber = parseInt(match[1], 10);
        if (isNaN(prNumber)) return;

        // Get the thread context to find the workspace
        const context = toolHooksContext.getContext();
        if (!context?.threadId) {
            console.log('[Bash PR Detection] No thread context, skipping PR persistence');
            return;
        }

        const thread = databaseService.getThreadById(context.threadId);
        if (!thread?.workspaceId) {
            console.log('[Bash PR Detection] No workspace for thread, skipping PR persistence');
            return;
        }

        const workspace = databaseService.getWorkspaceById(thread.workspaceId);
        if (!workspace?.isWorktree || !workspace.worktreeBranch) {
            console.log('[Bash PR Detection] Workspace is not a worktree, skipping PR persistence');
            return;
        }

        // Already has this PR stored
        if (workspace.prNumber === prNumber) {
            console.log(`[Bash PR Detection] PR #${prNumber} already stored for workspace ${workspace.id}`);
            return;
        }

        console.log(`[Bash PR Detection] Detected PR #${prNumber} in bash output, fetching PR info...`);

        // Fetch full PR info from GitHub
        const prInfo = await githubService.getPRStatus(cwd, prNumber);

        // Persist to workspace database
        databaseService.updateWorkspace(workspace.id, {
            prNumber: prInfo.number,
            prUrl: prInfo.url,
            prState: prInfo.state,
            prBaseBranch: prInfo.baseRefName,
        });

        console.log(`[Bash PR Detection] Successfully persisted PR #${prNumber} (${prInfo.state}) for workspace ${workspace.id}`);
    } catch (error) {
        // Non-critical: log and continue, don't break the bash tool
        console.error('[Bash PR Detection] Failed to detect/persist PR:', error);
    }
}

/**
 * Commands that require sandbox bypass because they need:
 * - Apple Events (inter-process communication)
 * - XPC services
 * - System APIs that sandbox blocks
 */
const SANDBOX_BYPASS_COMMANDS = [
    'osascript', // AppleScript - needs Apple Events
    'automator', // Automator workflows
    'shortcuts', // Shortcuts app
    'open -a', // Open specific apps (may need Apple Events)
    'open -b', // Open by bundle ID
    'say', // Text-to-speech (needs speech services)
    'pbcopy', // Clipboard access (system service)
    'pbpaste', // Clipboard access (system service)
    'screencapture', // Screen capture (needs screen access)
    'afplay', // Audio playback (needs audio services)
    'defaults', // System preferences (needs prefs access)
];

/**
 * Check if sandbox is enabled in settings
 * Returns false (disabled) by default if settings cannot be read
 */
function isSandboxEnabledInSettings(): boolean {
    try {
        const settings = databaseService.getSettings();
        if (settings?.settingsData) {
            const parsed = JSON.parse(settings.settingsData);
            // Default to false (disabled) if not set
            return parsed?.security?.sandboxEnabled ?? false;
        }
    } catch {
        // Ignore parse errors
    }
    return false;
}

/**
 * Check if a command requires sandbox bypass
 */
function requiresSandboxBypass(command: string): boolean {
    const trimmedCommand = command.trim().toLowerCase();

    for (const bypassCmd of SANDBOX_BYPASS_COMMANDS) {
        // Check if command starts with or contains the bypass command
        if (trimmedCommand.startsWith(bypassCmd.toLowerCase())) {
            return true;
        }
        // Also check for piped/chained commands
        if (
            trimmedCommand.includes(`| ${bypassCmd.toLowerCase()}`) ||
            trimmedCommand.includes(`&& ${bypassCmd.toLowerCase()}`) ||
            trimmedCommand.includes(`; ${bypassCmd.toLowerCase()}`)
        ) {
            return true;
        }
    }

    return false;
}

const bashInputSchema = z.object({
    command: z.string().min(1),
    description: z.string().optional(),
    timeout: z.number().int().positive().max(600_000).optional(),
    run_in_background: z.boolean().optional().default(false),
    dangerouslyDisableSandbox: z.boolean().optional().default(false),
});

const backgroundOutputSchema = z.object({
    bash_id: z.string(),
    command: z.string(),
    description: z.string().optional(),
    background: z.literal(true),
    startedAt: z.string(),
});

const foregroundOutputSchema = z.object({
    stdout: z.string(),
    stderr: z.string(),
    exitCode: z.number(),
    durationMs: z.number(),
    timedOut: z.boolean(),
    cwd: z.string(),
    background: z.literal(false),
});

const bashOutputSchema = z.union([backgroundOutputSchema, foregroundOutputSchema]);

export const bashTool = tool<z.infer<typeof bashInputSchema>, z.infer<typeof bashOutputSchema>>({
    description: 'Execute bash commands inside the workspace. Supports foreground execution and background shells retrievable via BashOutput.',
    inputSchema: zodSchema(bashInputSchema),
    outputSchema: zodSchema(bashOutputSchema),
    execute: async ({ command, description, timeout = 120_000, run_in_background = false, dangerouslyDisableSandbox }, options) => {
        // Get the tool call ID from options
        const toolCallId = (options as { toolCallId?: string })?.toolCallId || `bash-${Date.now()}`;

        // Get the current workspace root (from AsyncLocalStorage context)
        const cwd = getWorkspaceRoot();
        console.log('[Bash] cwd:', cwd, 'command:', command.substring(0, 200));

        // Determine if sandbox should be used
        // Sandbox is disabled by default, and can be enabled in settings
        // Even when enabled, it's automatically disabled for:
        // 1. Commands explicitly requesting bypass via dangerouslyDisableSandbox
        // 2. Commands that require Apple Events or system services (osascript, etc.)
        const sandboxEnabledInSettings = isSandboxEnabledInSettings();
        const autoBypass = requiresSandboxBypass(command);
        const sandboxed = sandboxEnabledInSettings && !dangerouslyDisableSandbox && !autoBypass;

        if (!sandboxEnabledInSettings) {
            // Sandbox is disabled in settings, no need to log
        } else if (dangerouslyDisableSandbox) {
            console.warn('[Bash] Sandbox disabled by dangerouslyDisableSandbox flag');
        } else if (autoBypass) {
            console.log('[Bash] Sandbox auto-bypassed for system command:', command.split(' ')[0]);
        }

        if (run_in_background) {
            const snapshot = await startBackgroundCommand(command, description, timeout, { sandboxed });
            return {
                bash_id: snapshot.id,
                command: snapshot.command,
                description: snapshot.description,
                background: true,
                startedAt: snapshot.startedAt,
            };
        }

        // Get streaming context for real-time output
        const streamingInfo = getBashStreamingInfo();

        // Create throttled streaming callback (50ms interval) to avoid WebSocket overload
        let throttleBuffer = { stdout: '', stderr: '' };
        let throttleTimeout: NodeJS.Timeout | null = null;
        const THROTTLE_INTERVAL = 50; // ms

        const flushBuffer = () => {
            if (throttleBuffer.stdout || throttleBuffer.stderr) {
                // Get current parts count to determine partIndex
                // Since we don't have direct access to parts array, we pass -1 and let server handle it
                streamingInfo?.onStream(toolCallId, -1, {
                    stdout: throttleBuffer.stdout || undefined,
                    stderr: throttleBuffer.stderr || undefined,
                });
                throttleBuffer = { stdout: '', stderr: '' };
            }
            throttleTimeout = null;
        };

        const onStream: StreamCallback | undefined = streamingInfo
            ? chunk => {
                  if (chunk.stdout) throttleBuffer.stdout += chunk.stdout;
                  if (chunk.stderr) throttleBuffer.stderr += chunk.stderr;

                  // Set up throttled flush if not already scheduled
                  if (!throttleTimeout) {
                      throttleTimeout = setTimeout(flushBuffer, THROTTLE_INTERVAL);
                  }
              }
            : undefined;

        try {
            const result = await runForegroundCommand(command, timeout, onStream, { sandboxed });

            // Flush any remaining buffered output
            if (throttleTimeout) {
                clearTimeout(throttleTimeout);
                flushBuffer();
            }

            // Detect and persist PR info if the command created a GitHub PR
            // This runs asynchronously in the background — fire and forget
            if (result.exitCode === 0) {
                detectAndPersistPRFromOutput(result.stdout, result.stderr, cwd).catch(() => {
                    // Silently ignore — PR detection is non-critical
                });
            }

            return {
                stdout: result.stdout,
                stderr: result.stderr,
                exitCode: result.exitCode,
                durationMs: result.durationMs,
                timedOut: result.timedOut,
                cwd,
                background: false,
            };
        } finally {
            // Ensure timeout is cleared on any exit path
            if (throttleTimeout) {
                clearTimeout(throttleTimeout);
            }
        }
    },
});
