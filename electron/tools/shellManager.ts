import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getWorkspaceRoot } from './utils';
import { getShellInfo } from '../shellDetector';
import { wrapCommandWithSandbox, annotateSandboxViolations, isSandboxSupported, isSandboxInitialized } from './sandboxRuntime';

// Ensure alma CLI is in PATH
function getEnhancedEnv(): NodeJS.ProcessEnv {
    const isWin = process.platform === 'win32';
    const sep = isWin ? ';' : ':';

    // Directories where alma CLI might live
    const almaDirs = isWin
        ? [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Alma', 'bin')]
        : [
              path.join(os.homedir(), '.local', 'bin'), // installed wrapper
              '/usr/local/bin', // symlink (common on macOS)
          ];

    // Also add the alma bin dir from the running app (dev mode or packaged)
    // __dirname in packaged app points to app.asar/electron/tools, go up to find bin/
    const appBinDir = path.resolve(__dirname, '..', '..', 'bin');

    const envPath = process.env.PATH || '';
    const dirsToAdd = [...almaDirs, appBinDir].filter(d => !envPath.includes(d));
    const enhancedPath = dirsToAdd.length > 0 ? `${dirsToAdd.join(sep)}${sep}${envPath}` : envPath;
    return {
        ...process.env,
        PATH: enhancedPath,
        // Pass API port to alma CLI so it can find the server
        ...(process.env.API_SERVER_PORT ? { ALMA_API_URL: `http://localhost:${process.env.API_SERVER_PORT}` } : {}),
    };
}

const OUTPUT_LIMIT = 200_000;
const backgroundShells = new Map<string, BackgroundShell>();

export type BackgroundShellSnapshot = {
    id: string;
    command: string;
    description?: string;
    stdout: string;
    stderr: string;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
    running: boolean;
    exitCode?: number;
    signal?: NodeJS.Signals;
    startedAt: string;
    finishedAt?: string;
    timedOut: boolean;
};

type BackgroundShell = {
    id: string;
    command: string;
    description?: string;
    process: ChildProcessWithoutNullStreams;
    stdout: string;
    stderr: string;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
    startTime: number;
    endTime?: number;
    exitCode?: number;
    signal?: NodeJS.Signals;
    timedOut: boolean;
    timeoutHandle?: NodeJS.Timeout;
    forceKillHandle?: NodeJS.Timeout;
};

const appendWithLimit = (text: string, chunk: string): { value: string; truncated: boolean } => {
    const combined = `${text}${chunk}`;
    if (combined.length <= OUTPUT_LIMIT) {
        return { value: combined, truncated: false };
    }
    return { value: combined.slice(combined.length - OUTPUT_LIMIT), truncated: true };
};

const finalizeShell = (shell: BackgroundShell, exitCode: number | null, signal: NodeJS.Signals | null) => {
    shell.exitCode = exitCode ?? undefined;
    shell.signal = signal ?? undefined;
    shell.endTime = Date.now();
    if (shell.timeoutHandle) {
        clearTimeout(shell.timeoutHandle);
        shell.timeoutHandle = undefined;
    }
    if (shell.forceKillHandle) {
        clearTimeout(shell.forceKillHandle);
        shell.forceKillHandle = undefined;
    }
};

const toSnapshot = (shell: BackgroundShell): BackgroundShellSnapshot => ({
    id: shell.id,
    command: shell.command,
    description: shell.description,
    stdout: shell.stdout,
    stderr: shell.stderr,
    stdoutTruncated: shell.stdoutTruncated,
    stderrTruncated: shell.stderrTruncated,
    running: typeof shell.exitCode === 'undefined' && typeof shell.signal === 'undefined',
    exitCode: shell.exitCode,
    signal: shell.signal,
    startedAt: new Date(shell.startTime).toISOString(),
    finishedAt: shell.endTime ? new Date(shell.endTime).toISOString() : undefined,
    timedOut: shell.timedOut,
});

export type RunResult = {
    stdout: string;
    stderr: string;
    exitCode: number;
    durationMs: number;
    timedOut: boolean;
};

export type StreamCallback = (chunk: { stdout?: string; stderr?: string }) => void;

export interface RunCommandOptions {
    sandboxed?: boolean;
}

export async function runForegroundCommand(command: string, timeoutMs: number, onStream?: StreamCallback, options?: RunCommandOptions): Promise<RunResult> {
    const start = performance.now();
    const shellInfo = getShellInfo();
    const useSandbox = options?.sandboxed !== false && isSandboxSupported();

    // Wrap command with sandbox if enabled
    let effectiveCommand = command;
    if (useSandbox) {
        try {
            effectiveCommand = await wrapCommandWithSandbox(command, shellInfo.path);
        } catch (error) {
            console.warn('[Shell] Failed to wrap command with sandbox:', error);
            // Fall back to unsandboxed execution
        }
    }

    const child = spawn(shellInfo.path, [...shellInfo.args, effectiveCommand], {
        cwd: getWorkspaceRoot(),
        env: getEnhancedEnv(),
    });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let timedOut = false;
    let forceKillTimeout: NodeJS.Timeout | undefined;
    const timeoutHandle = timeoutMs
        ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
              forceKillTimeout = setTimeout(() => {
                  child.kill('SIGKILL');
              }, 5_000);
          }, timeoutMs)
        : undefined;

    return new Promise<RunResult>((resolve, reject) => {
        child.stdout?.on('data', chunk => {
            const text = chunk.toString();
            stdoutChunks.push(text);
            onStream?.({ stdout: text });
        });
        child.stderr?.on('data', chunk => {
            const text = chunk.toString();
            stderrChunks.push(text);
            onStream?.({ stderr: text });
        });
        child.on('error', error => {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (forceKillTimeout) clearTimeout(forceKillTimeout);
            reject(error);
        });
        child.on('close', (code: number | null) => {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (forceKillTimeout) clearTimeout(forceKillTimeout);

            // Annotate stderr with sandbox violation info if sandbox was used
            let stderr = stderrChunks.join('');
            if (useSandbox && isSandboxInitialized()) {
                stderr = annotateSandboxViolations(command, stderr);
            }

            resolve({
                stdout: stdoutChunks.join(''),
                stderr,
                exitCode: code ?? (timedOut ? 124 : 1),
                durationMs: Math.round(performance.now() - start),
                timedOut,
            });
        });
    });
}

export async function startBackgroundCommand(
    command: string,
    description?: string,
    timeoutMs?: number,
    options?: RunCommandOptions
): Promise<BackgroundShellSnapshot> {
    const shellInfo = getShellInfo();
    const useSandbox = options?.sandboxed !== false && isSandboxSupported();

    // Wrap command with sandbox if enabled
    let effectiveCommand = command;
    if (useSandbox) {
        try {
            effectiveCommand = await wrapCommandWithSandbox(command, shellInfo.path);
        } catch (error) {
            console.warn('[Shell] Failed to wrap background command with sandbox:', error);
            // Fall back to unsandboxed execution
        }
    }

    const child = spawn(shellInfo.path, [...shellInfo.args, effectiveCommand], {
        cwd: getWorkspaceRoot(),
        env: getEnhancedEnv(),
    });
    const shell: BackgroundShell = {
        id: randomUUID(),
        command,
        description,
        process: child,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        startTime: Date.now(),
        timedOut: false,
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: Buffer | string) => {
        const { value, truncated } = appendWithLimit(shell.stdout, chunk.toString());
        shell.stdout = value;
        shell.stdoutTruncated ||= truncated;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: Buffer | string) => {
        const { value, truncated } = appendWithLimit(shell.stderr, chunk.toString());
        shell.stderr = value;
        shell.stderrTruncated ||= truncated;
    });

    child.on('error', (error: Error) => {
        shell.stderr = `${shell.stderr}\n${error.message}`;
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        finalizeShell(shell, code, signal);
    });

    if (timeoutMs) {
        shell.timeoutHandle = setTimeout(() => {
            shell.timedOut = true;
            child.kill('SIGTERM');
            shell.forceKillHandle = setTimeout(() => {
                child.kill('SIGKILL');
            }, 5_000);
        }, timeoutMs);
    }

    backgroundShells.set(shell.id, shell);
    return toSnapshot(shell);
}

export function getShellSnapshot(id: string): BackgroundShellSnapshot | undefined {
    const shell = backgroundShells.get(id);
    if (!shell) return undefined;
    return toSnapshot(shell);
}

export function killShell(id: string): { killed: boolean; signal?: NodeJS.Signals } {
    const shell = backgroundShells.get(id);
    if (!shell) {
        return { killed: false };
    }
    if (shell.process.killed) {
        return { killed: false, signal: shell.signal };
    }
    const success = shell.process.kill('SIGTERM');
    return { killed: success, signal: 'SIGTERM' };
}
