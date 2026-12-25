/**
 * Long-running Swift subprocess for AX capture. Managed by this module; owns
 * the child process lifecycle and multiplexes request/response pairs
 * via stdio.
 *
 * Wire protocol (both directions, line-delimited, `<<LB>>` sentinel
 * prefix per line to let either side resync after stray prints):
 *
 *   request:  <<LB>>{"id":"abc","type":"front"|"traverse"|"traverse-tree"|"ping","pid":1234}
 *   response: <<LB>>{"id":"abc","ok":true,"result":{...}}
 *           | <<LB>>{"id":"abc","ok":false,"error":"..."}
 *
 * Shape on the Node side mirrors `getFrontAppContext` / `traverseApp`
 * from focusedWindowProbe.ts so either implementation is drop-in.
 *
 * Failure mode: if the daemon dies, pending callbacks get rejected and
 * the next `send()` respawns. No exponential backoff — if the binary
 * is fundamentally broken, callers fall back to spawn-per-request via
 * focusedWindowProbe.ts directly.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import { app } from '../headless/electron-shim';
import { helperEnv } from './browserAppleScript';

const RESPONSE_SENTINEL = '<<LB>>';
const REQUEST_SENTINEL = '<<LB>>';
const DEFAULT_REQUEST_TIMEOUT_MS = 3000;
const READY_TIMEOUT_MS = 2000;
const MAX_RESTARTS_PER_MINUTE = 5;

interface PendingCallback {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

class FocusedWindowDaemon {
    private child: ChildProcessWithoutNullStreams | null = null;
    private starting: Promise<boolean> | null = null;
    private ready = false;
    private pending = new Map<string, PendingCallback>();
    private stdoutBuffer = '';
    private restartHistory: number[] = [];
    private disabled = false;

    constructor(private binaryPath: string) {
        // On shutdown, gracefully kill the daemon so launchd doesn't log
        // orphaned processes.
        app.on('before-quit', () => this.shutdown());
    }

    isReady(): boolean {
        return this.ready && !!this.child && !this.child.killed;
    }

    /** Never throws. Returns true on success, false if the daemon is
     *  permanently disabled or a start failed. Callers should fall back
     *  to spawn-per-request on false. */
    private async ensureStarted(): Promise<boolean> {
        if (this.isReady()) return true;
        if (this.disabled) return false;
        if (this.starting) return this.starting;

        // Rate-limit respawns.
        const now = Date.now();
        this.restartHistory = this.restartHistory.filter(t => now - t < 60_000);
        if (this.restartHistory.length >= MAX_RESTARTS_PER_MINUTE) {
            console.warn('[focusedWindowDaemon] too many restarts; disabling');
            this.disabled = true;
            return false;
        }
        this.restartHistory.push(now);

        this.starting = (async () => {
            try {
                this.child = spawn(this.binaryPath, ['daemon'], { stdio: ['pipe', 'pipe', 'pipe'], env: helperEnv() });
                this.child.stdout.setEncoding('utf8');
                this.child.stderr.setEncoding('utf8');

                this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
                this.child.stderr.on('data', (chunk: string) => {
                    console.error('[focusedWindowDaemon] stderr:', chunk.trim());
                });
                this.child.on('exit', code => {
                    console.warn(`[focusedWindowDaemon] exited code=${code}`);
                    this.teardown(new Error(`daemon exited with code ${code}`));
                });
                this.child.on('error', err => {
                    console.error('[focusedWindowDaemon] spawn error:', err);
                    this.teardown(err instanceof Error ? err : new Error(String(err)));
                });

                // Wait for the `_ready` hello response the Swift side
                // emits on startup.
                const ok = await new Promise<boolean>(resolve => {
                    const timer = setTimeout(() => {
                        resolve(false);
                    }, READY_TIMEOUT_MS);
                    const pending: PendingCallback = {
                        resolve: () => {
                            clearTimeout(timer);
                            resolve(true);
                        },
                        reject: () => {
                            clearTimeout(timer);
                            resolve(false);
                        },
                        timer,
                    };
                    this.pending.set('_ready', pending);
                });

                if (!ok) {
                    this.teardown(new Error('daemon ready timeout'));
                    return false;
                }
                this.ready = true;
                return true;
            } catch (err) {
                console.error('[focusedWindowDaemon] start failed:', err);
                this.teardown(err instanceof Error ? err : new Error(String(err)));
                return false;
            } finally {
                this.starting = null;
            }
        })();

        return this.starting;
    }

    private onStdout(chunk: string): void {
        this.stdoutBuffer += chunk;
        // Process line by line; each valid response begins with the sentinel.
        for (;;) {
            const nl = this.stdoutBuffer.indexOf('\n');
            if (nl < 0) return;
            const line = this.stdoutBuffer.slice(0, nl);
            this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
            const idx = line.indexOf(RESPONSE_SENTINEL);
            if (idx < 0) {
                if (line.trim()) console.log('[focusedWindowDaemon] non-protocol line:', line);
                continue;
            }
            const jsonStr = line.slice(idx + RESPONSE_SENTINEL.length);
            let parsed: { id?: string; ok?: boolean; result?: unknown; error?: string };
            try {
                parsed = JSON.parse(jsonStr);
            } catch (err) {
                console.error('[focusedWindowDaemon] malformed response:', jsonStr, err);
                continue;
            }
            const id = parsed.id ?? '';
            const pending = this.pending.get(id);
            if (!pending) {
                if (id !== '_ready') console.warn('[focusedWindowDaemon] unknown response id:', id);
                continue;
            }
            this.pending.delete(id);
            clearTimeout(pending.timer);
            if (parsed.ok) {
                pending.resolve(parsed.result);
            } else {
                pending.reject(new Error(parsed.error ?? 'daemon error'));
            }
        }
    }

    private teardown(err: Error): void {
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer);
            pending.reject(err);
            this.pending.delete(id);
        }
        this.ready = false;
        if (this.child) {
            try {
                this.child.kill('SIGTERM');
            } catch {
                /* already gone */
            }
            this.child = null;
        }
    }

    shutdown(): void {
        if (!this.child) return;
        try {
            this.child.stdin?.end();
            this.child.kill('SIGTERM');
        } catch {
            /* ignore */
        }
        this.child = null;
        this.ready = false;
    }

    /** Send a request and await the matched response. Rejects on timeout
     *  or daemon crash. */
    async send<T>(type: string, extra: Record<string, unknown> = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
        const started = await this.ensureStarted();
        if (!started || !this.child) throw new Error('daemon not available');

        const id = randomUUID();
        const request = REQUEST_SENTINEL + JSON.stringify({ id, type, ...extra }) + '\n';

        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`daemon request timeout: ${type}`));
            }, timeoutMs);
            this.pending.set(id, {
                resolve: v => resolve(v as T),
                reject,
                timer,
            });
            try {
                this.child!.stdin.write(request);
            } catch (err) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
}

let singleton: FocusedWindowDaemon | null = null;

export function initFocusedWindowDaemon(binaryPath: string): FocusedWindowDaemon {
    if (!singleton) singleton = new FocusedWindowDaemon(binaryPath);
    return singleton;
}

export function getFocusedWindowDaemon(): FocusedWindowDaemon | null {
    return singleton;
}
