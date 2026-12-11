// JSON-RPC 2.0 over stdio with LSP-style Content-Length framing: how
// TypeScript talks to a content mapper. TypeScript sends every request; the
// mapper only answers.

// oxlint-disable-next-line typescript/no-explicit-any -- each handler declares the params of its own method
export type Handler = (params: any) => unknown;

interface Message {
    id?: number | string | null;
    method?: string;
    params?: unknown;
}

interface ResponseError {
    code: number;
    message: string;
}

/** JSON-RPC's error codes */
export const ErrorCode = {
    ParseError: -32_700,
    MethodNotFound: -32_601,
    InternalError: -32_603
} as const;

export interface Streams {
    input: NodeJS.ReadableStream;
    output: NodeJS.WritableStream;
    /** When the input ends; TypeScript closes it when it no longer needs the mapper */
    onEnd: () => void;
}

export function serve(
    handlers: Record<string, Handler | undefined>,
    {
        input = process.stdin,
        output = process.stdout,
        onEnd = () => process.exit(0)
    }: Partial<Streams> = {}
): void {
    const send = (response: Record<string, unknown>): void => {
        const payload = Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', ...response }),
            'utf8'
        );
        output.write(`Content-Length: ${payload.length}\r\n\r\n`);
        output.write(payload);
    };
    const refuse = (error: ResponseError): void => {
        send({ id: null, error });
    };

    const answer = async (message: Message): Promise<void> => {
        const response = await dispatch(handlers, message);
        // A notification gets no response
        if (message.id !== undefined) {
            send({ id: message.id, ...response });
        }
    };

    let buffer = Buffer.alloc(0);
    input.on('end', onEnd);
    input.on('data', (chunk: Buffer) => {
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
                // Without a length, nothing tells where the message ends
                buffer = Buffer.alloc(0);
                refuse({
                    code: ErrorCode.ParseError,
                    message: 'A message without Content-Length'
                });
                return;
            }
            const bodyStart = headerEnd + 4;
            const length = Number(match[1]);
            if (buffer.length < bodyStart + length) {
                return;
            }
            const body = buffer.subarray(bodyStart, bodyStart + length);
            buffer = buffer.subarray(bodyStart + length);
            let message: Message;
            try {
                message = JSON.parse(body.toString('utf8')) as Message;
            } catch (error) {
                refuse({
                    code: ErrorCode.ParseError,
                    message: (error as Error).message
                });
                continue;
            }
            void answer(message);
        }
    });
}

async function dispatch(
    handlers: Record<string, Handler | undefined>,
    message: Message
): Promise<{ result: unknown } | { error: ResponseError }> {
    const handler =
        message.method === undefined ? undefined : handlers[message.method];
    if (!handler) {
        return {
            error: {
                code: ErrorCode.MethodNotFound,
                message: `Unknown method ${message.method}`
            }
        };
    }
    try {
        // A method without a result, such as closeProject, answers null
        return { result: (await handler(message.params)) ?? null };
    } catch (error) {
        debug(`${message.method}: ${(error as Error).stack}`);
        return {
            error: {
                code: ErrorCode.InternalError,
                message: error instanceof Error ? error.message : String(error)
            }
        };
    }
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
