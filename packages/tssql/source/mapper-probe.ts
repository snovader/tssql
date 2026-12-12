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

/** What the mapper says of the project, once it runs */
export interface MapperProblem {
    /** tssql's code for it, shown as `tssql<code>` */
    code: number;
    /** The mapper's message */
    message: string;
    /** Whether it's about the entry's options, or about typing a statement */
    about: 'options' | 'statements';
}

/**
 * How a mapper fails to run: its command doesn't start, its process ends, it
 * doesn't answer in time, or it answers a request with an error
 */
export type Failure = 'start' | 'exit' | 'timeout' | 'refused';

export type ProbeResult =
    | {
          ok: true;
          /** What keeps the mapper, which runs, from typing the project's statements */
          problems: MapperProblem[];
      }
    | {
          ok: false;
          failure: Failure;
          /** What went wrong, as a sentence */
          reason: string;
          /** What the process wrote to stderr */
          stderr: string;
      };

interface MapperDiagnostic {
    code: number;
    messageText: string;
}

interface Response {
    id?: number;
    result?: unknown;
    error?: { message: string };
}

const HANDLE = 'tssql-doctor';

/**
 * A module of one statement that any schema types. A project's options show
 * what's wrong with them only where a statement is typed: measured on
 * 2026-12-12, the mapper transforms a module without statements with no error
 * for a `schema` that matches no file.
 */
const MODULE =
    "import { sql } from 'tssql';\n\nexport const probe = sql`select 1`;\n";

/**
 * Starts the mapper, initializes it, opens the project, transforms a module
 * of one statement, and closes the project, as TypeScript would for a project
 * with one such `.tssql` file. Never throws: a failure is the result, and so
 * is what a mapper that runs says of the project's options and statements.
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
            failure: 'start',
            reason: startFailure(probe.exec, error as Error),
            stderr: ''
        };
    }
    const connection = new Connection(child, probe.timeout);

    try {
        await connection.request('initialize', {
            positionEncodings: ['utf-16']
        });
        const opened = (await connection.request('openProject', {
            configFileName: probe.configFile,
            projectHandle: HANDLE,
            options: probe.options,
            compilerOptions: {}
        })) as { optionDiagnostics?: MapperDiagnostic[] } | null;
        const transformed = (await connection.request('transform', {
            fileName: join(dirname(probe.configFile), `${HANDLE}.tssql`),
            content: MODULE,
            projectHandle: HANDLE
        })) as { diagnostics?: MapperDiagnostic[] } | null;
        await connection.request('closeProject', { projectHandle: HANDLE });

        return {
            ok: true,
            problems: [
                ...problems(opened?.optionDiagnostics, 'options'),
                ...problems(transformed?.diagnostics, 'statements')
            ]
        };
    } catch (error) {
        const failed =
            error instanceof ProbeError
                ? error
                : new ProbeError('refused', (error as Error).message);
        return {
            ok: false,
            failure: failed.failure,
            reason:
                failed.failure === 'start'
                    ? startFailure(probe.exec, failed.cause as Error)
                    : failed.message,
            stderr: connection.stderr()
        };
    } finally {
        connection.close();
    }
}

function startFailure(exec: string[], error: Error): string {
    return `TypeScript's command for it, \`${exec.join(' ')}\`, doesn't start: ${error.message}.`;
}

/** A message with a full stop, where it has no closing punctuation */
function sentence(message: string): string {
    return /[.!?]$/.test(message) ? message : `${message}.`;
}

function problems(
    diagnostics: MapperDiagnostic[] | undefined,
    about: MapperProblem['about']
): MapperProblem[] {
    return (diagnostics ?? []).map(({ code, messageText }) => ({
        code,
        message: messageText,
        about
    }));
}

/** Why a request got no result */
class ProbeError extends Error {
    readonly failure: Failure;

    constructor(failure: Failure, message: string, options?: ErrorOptions) {
        super(message, options);
        this.failure = failure;
    }
}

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
            this.#end(new ProbeError('start', error.message, { cause: error }));
        });
        // After its output closes, so that stderr is whole
        child.on('close', (code, signal) => {
            this.#end(
                new ProbeError(
                    'exit',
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
                    new ProbeError(
                        'timeout',
                        `It didn't answer '${method}' within ${this.#timeout / 1000} seconds.`
                    )
                );
            }, this.#timeout);
            this.#pending.set(id, {
                resolve: response => {
                    clearTimeout(timer);
                    if (response.error) {
                        reject(
                            new ProbeError(
                                'refused',
                                `It refused '${method}': ${sentence(response.error.message)}`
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
