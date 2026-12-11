// JSON-RPC 2.0 over stdio with LSP-style Content-Length framing: how
// TypeScript talks to a content mapper. TypeScript sends every request; the
// mapper only answers.

// oxlint-disable-next-line typescript/no-explicit-any -- each handler declares the params of its own method
export type Handler = (params: any) => unknown;

interface Message {
    id?: number | string;
    method: string;
    params?: unknown;
}

export function serve(handlers: Record<string, Handler>): void {
    let buffer = Buffer.alloc(0);
    // TypeScript closes the pipe when it no longer needs the mapper
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
            const headerEnd = buffer.indexOf('\r\n\r\n');
            if (headerEnd === -1) {
                return;
            }
            const match = /Content-Length:\s*(\d+)/i.exec(
                buffer.subarray(0, headerEnd).toString('ascii')
            );
            if (!match) {
                throw new Error('tssql: a message without Content-Length');
            }
            const bodyStart = headerEnd + 4;
            const length = Number(match[1]);
            if (buffer.length < bodyStart + length) {
                return;
            }
            const message = JSON.parse(
                buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
            ) as Message;
            buffer = buffer.subarray(bodyStart + length);
            void dispatch(handlers, message);
        }
    });
}

async function dispatch(
    handlers: Record<string, Handler | undefined>,
    message: Message
): Promise<void> {
    let response: Record<string, unknown>;
    try {
        const handler = handlers[message.method];
        if (!handler) {
            throw new Error(`Unknown method ${message.method}`);
        }
        // A method without a result, such as closeProject, answers null
        response = {
            jsonrpc: '2.0',
            id: message.id,
            result: (await handler(message.params)) ?? null
        };
    } catch (error) {
        response = {
            jsonrpc: '2.0',
            id: message.id,
            error: {
                code: -32_603,
                message:
                    error instanceof Error
                        ? (error.stack ?? error.message)
                        : String(error)
            }
        };
    }
    if (message.id === undefined) {
        return;
    }
    const payload = Buffer.from(JSON.stringify(response), 'utf8');
    process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
    process.stdout.write(payload);
}

/**
 * Written to stderr, which tsc shows with TS_CONTENT_MAPPER_DEBUG set, and the
 * language server at the Trace level
 */
export function debug(message: string): void {
    if (process.env.TSSQL_DEBUG || process.env.TS_CONTENT_MAPPER_DEBUG) {
        process.stderr.write(`[tssql] ${message}\n`);
    }
}
