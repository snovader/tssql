// Starts a content mapper as TypeScript starts it, to see whether it runs:
// the command of its manifest's `exec`, in its package's real directory, with
// `node` found on PATH. TypeScript reports a mapper that can't start, or dies,
// as no more than TS18069, and drops what the process wrote to stderr; the
// probe keeps it. It frames the protocol's JSON-RPC messages itself, since
// tssql has no dependencies, and the mapper's own framing only answers.

import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface Probe {
    /** The manifest's command */
    exec: string[];
    /** The package's directory */
    directory: string;
    /** The project's tsconfig.json */
    configFile: string;
    /** The options of the project's entry in contentMappers */
    options: unknown;
    /** How long to wait for each answer, in milliseconds */
    timeout: number;
}

export type ProbeResult =
    | { ok: true }
    | {
          ok: false;
          /** What went wrong, as a sentence */
          reason: string;
          /** What the process wrote to stderr */
          stderr: string;
      };

interface Response {
    id?: number;
    result?: unknown;
    error?: { message: string };
}

const HANDLE = 'tssql-doctor';

/**
 * Starts the mapper, initializes it, opens the project, transforms an empty
 * module, and closes the project, as TypeScript would for a project with one
 * empty `.tssql` file. Never throws: a failure is the result.
 */
export async function probeMapper(probe: Probe): Promise<ProbeResult> {
    const [command = '', ...args] = probe.exec;
    let child: ChildProcess;
    try {
        child = spawn(command, args, {
            cwd: realpathSync(probe.directory),
            stdio: ['pipe', 'pipe', 'pipe']
        });
    } catch (error) {
        return {
            ok: false,
            reason: startFailure(probe.exec, error as Error),
            stderr: ''
        };
    }
    const connection = new Connection(child, probe.timeout);

    try {
        await connection.request('initialize', {
            positionEncodings: ['utf-16']
        });
        await connection.request('openProject', {
            configFileName: probe.configFile,
            projectHandle: HANDLE,
            options: probe.options,
            compilerOptions: {}
        });
        const transformed = (await connection.request('transform', {
            fileName: join(dirname(probe.configFile), `${HANDLE}.tssql`),
            content: 'export {};\n',
            projectHandle: HANDLE
        })) as { diagnostics?: Array<{ messageText: string }> } | null;
        const failure = transformed?.diagnostics?.[0];
        if (failure) {
            throw new Error(
                `It failed to transform an empty .tssql file: ${failure.messageText}`
            );
        }
        await connection.request('closeProject', { projectHandle: HANDLE });
        return { ok: true };
    } catch (error) {
        const reason =
            error instanceof StartError
                ? startFailure(probe.exec, error.cause as Error)
                : (error as Error).message;
        return { ok: false, reason, stderr: connection.stderr() };
    } finally {
        connection.close();
    }
}

function startFailure(exec: string[], error: Error): string {
    return `TypeScript's command for it, \`${exec.join(' ')}\`, doesn't start: ${error.message}.`;
}

class StartError extends Error {}

interface Pending {
    resolve(response: Response): void;
    reject(error: Error): void;
}

/** The mapper's process, as JSON-RPC requests and their responses */
class Connection {
    readonly #child: ChildProcess;
    readonly #timeout: number;
    readonly #pending = new Map<number, Pending>();
    #stderr = '';
    #buffer = Buffer.alloc(0);
    #seq = 0;
    /** Why no more responses will come, once the process has ended */
    #ended: Error | undefined;

    constructor(child: ChildProcess, timeout: number) {
        this.#child = child;
        this.#timeout = timeout;
        child.stderr?.on('data', (chunk: Buffer) => {
            this.#stderr += chunk.toString('utf8');
        });
        child.stdout?.on('data', (chunk: Buffer) => {
            this.#read(chunk);
        });
        // Writing to a process that has ended fails, as its exit says
        child.stdin?.on('error', () => {});
        child.on('error', error => {
            this.#end(new StartError(error.message, { cause: error }));
        });
        // After its output closes, so that stderr is whole
        child.on('close', (code, signal) => {
            this.#end(
                new Error(
                    `Its process ended before it answered, ${signal ? `on ${signal}` : `with exit code ${code}`}.`
                )
            );
        });
    }

    stderr(): string {
        return this.#stderr;
    }

    /** The result of a request, or an error for an error response, a timeout, or a process that ended */
    request(method: string, params: object): Promise<unknown> {
        if (this.#ended) {
            return Promise.reject(this.#ended);
        }
        const id = ++this.#seq;
        const body = Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            'utf8'
        );
        this.#child.stdin?.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.#child.stdin?.write(body);

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(
                    new Error(
                        `It didn't answer '${method}' within ${this.#timeout / 1000} seconds.`
                    )
                );
            }, this.#timeout);
            this.#pending.set(id, {
                resolve: response => {
                    clearTimeout(timer);
                    if (response.error) {
                        reject(
                            new Error(
                                `It refused '${method}': ${response.error.message}`
                            )
                        );
                    } else {
                        resolve(response.result);
                    }
                },
                reject: error => {
                    clearTimeout(timer);
                    reject(error);
                }
            });
        });
    }

    /** Closes its input, which ends the mapper, and stops it if it doesn't end */
    close(): void {
        this.#child.stdin?.end();
        if (this.#child.exitCode == null && this.#child.signalCode == null) {
            this.#child.kill();
        }
    }

    #end(reason: Error): void {
        // A process that fails to start ends too; the first reason is the one
        if (this.#ended) {
            return;
        }
        this.#ended = reason;
        for (const pending of this.#pending.values()) {
            pending.reject(reason);
        }
        this.#pending.clear();
    }

    #read(chunk: Buffer): void {
        this.#buffer = Buffer.concat([this.#buffer, chunk]);
        for (;;) {
            const headerEnd = this.#buffer.indexOf('\r\n\r\n');
            if (headerEnd === -1) {
                return;
            }
            const length = Number(
                /Content-Length:\s*(\d+)/i.exec(
                    this.#buffer.subarray(0, headerEnd).toString('ascii')
                )?.[1]
            );
            const bodyStart = headerEnd + 4;
            if (
                Number.isNaN(length) ||
                this.#buffer.length < bodyStart + length
            ) {
                return;
            }
            const response = JSON.parse(
                this.#buffer
                    .subarray(bodyStart, bodyStart + length)
                    .toString('utf8')
            ) as Response;
            this.#buffer = this.#buffer.subarray(bodyStart + length);
            if (response.id != null) {
                this.#pending.get(response.id)?.resolve(response);
                this.#pending.delete(response.id);
            }
        }
    }
}
