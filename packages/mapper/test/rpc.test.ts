// The JSON-RPC framing, over in-memory streams: what the server answers a
// request, a notification and a message that it can't read
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'hypotes';
import { serve, ErrorCode, type Handler } from '../source/rpc.ts';

const frame = (body: string): string => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
const request = (id: number, method: string, params: unknown = {}): string =>
    frame(JSON.stringify({ jsonrpc: '2.0', id, method, params }));

/** A server over in-memory streams, and the responses it has written */
function server(handlers: Record<string, Handler>): {
    send: (text: string) => void;
    responses: (count: number) => Promise<unknown[]>;
} {
    const input = new PassThrough();
    const output = new PassThrough();
    serve(handlers, { input, output, onEnd: () => undefined });
    let written = '';
    output.on('data', (chunk: Buffer) => {
        written += chunk.toString();
    });
    const parsed = (): unknown[] =>
        written
            .split(/Content-Length: \d+\r\n\r\n/)
            .filter(Boolean)
            .map(body => JSON.parse(body) as unknown);
    return {
        send: text => {
            input.write(text);
        },
        responses: async count => {
            while (parsed().length < count) {
                await new Promise(done => {
                    setImmediate(done);
                });
            }
            return parsed();
        }
    };
}

describe('serve', () => {
    it('answers a request split across chunks, and none for a notification', async () => {
        const s = server({ echo: (params: unknown) => params });
        const message = request(1, 'echo', { a: 'é' });
        s.send(message.slice(0, 10));
        s.send(message.slice(10) + frame(JSON.stringify({ jsonrpc: '2.0', method: 'echo' })));
        s.send(request(2, 'echo', 2));
        expect(await s.responses(2)).toEqual([
            { jsonrpc: '2.0', id: 1, result: { a: 'é' } },
            { jsonrpc: '2.0', id: 2, result: 2 }
        ]);
    });

    it('answers null for a method without a result', async () => {
        const s = server({ close: () => undefined });
        s.send(request(1, 'close'));
        expect(await s.responses(1)).toEqual([{ jsonrpc: '2.0', id: 1, result: null }]);
    });

    it('refuses a body that isn’t JSON, and goes on', async () => {
        const s = server({ ok: () => true });
        s.send(frame('{x}') + request(2, 'ok'));
        const [refused, answered] = await s.responses(2);
        expect(refused).toMatchObject({ id: null, error: { code: ErrorCode.ParseError } });
        expect(answered).toEqual({ jsonrpc: '2.0', id: 2, result: true });
    });

    it('refuses a message without Content-Length', async () => {
        const s = server({});
        s.send('Content-Type: x\r\n\r\n{}');
        expect(await s.responses(1)).toMatchObject([
            { id: null, error: { code: ErrorCode.ParseError } }
        ]);
    });

    it('answers an unknown method, and a failing one, with their error codes', async () => {
        const s = server({
            fail: () => {
                throw new Error('it failed');
            }
        });
        s.send(request(1, 'nothing') + request(2, 'fail'));
        expect(await s.responses(2)).toEqual([
            {
                jsonrpc: '2.0',
                id: 1,
                error: { code: ErrorCode.MethodNotFound, message: 'Unknown method nothing' }
            },
            // The message only: a stack trace would carry the machine's paths
            {
                jsonrpc: '2.0',
                id: 2,
                error: { code: ErrorCode.InternalError, message: 'it failed' }
            }
        ]);
    });
});
