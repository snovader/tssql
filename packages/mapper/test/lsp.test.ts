// The mapper as an editor sees it: `tsc --lsp --stdio`, driven the way VS Code
// drives it
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { fixtures, linkMapper, tscBin } from './helpers.ts';

interface Position {
    line: number;
    character: number;
}

interface Message {
    id?: number;
    method?: string;
    params?: { items?: unknown[]; uri?: string; diagnostics?: Published[] };
    result?: unknown;
    error?: unknown;
}

/** A diagnostic that the server publishes, as it does for tsconfig.json */
interface Published {
    code: number | string;
    message: string;
}

class Client {
    readonly #server: ChildProcess;
    readonly #pending = new Map<number, (message: Message) => void>();
    readonly #published = new Map<string, Published[]>();
    readonly #publishWaiters = new Map<string, () => void>();
    #seq = 0;
    #buffer = Buffer.alloc(0);

    constructor(cwd: string) {
        const env = { ...process.env };
        delete env.DATABASE_URL;
        this.#server = spawn(tscBin, ['--lsp', '--stdio'], {
            cwd,
            env,
            stdio: ['pipe', 'pipe', 'ignore']
        });
        this.#server.stdout?.on('data', (chunk: Buffer) => {
            this.#read(chunk);
        });
    }

    #write(message: object): void {
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
        this.#server.stdin?.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.#server.stdin?.write(body);
    }

    #read(chunk: Buffer): void {
        this.#buffer = Buffer.concat([this.#buffer, chunk]);
        for (;;) {
            const end = this.#buffer.indexOf('\r\n\r\n');
            if (end === -1) {
                return;
            }
            const length = Number(
                /Content-Length: (\d+)/i.exec(this.#buffer.subarray(0, end).toString())?.[1]
            );
            if (this.#buffer.length < end + 4 + length) {
                return;
            }
            const message = JSON.parse(
                this.#buffer.subarray(end + 4, end + 4 + length).toString()
            ) as Message;
            this.#buffer = this.#buffer.subarray(end + 4 + length);
            const pending = message.id == null ? undefined : this.#pending.get(message.id);
            if (pending && message.id != null) {
                pending(message);
                this.#pending.delete(message.id);
            } else if (
                message.method === 'textDocument/publishDiagnostics' &&
                message.params?.uri
            ) {
                this.#published.set(message.params.uri, message.params.diagnostics ?? []);
                this.#publishWaiters.get(message.params.uri)?.();
            } else if (message.id != null && message.method) {
                // Requests from the server (configuration, capability
                // registration) get empty answers
                this.#write({
                    id: message.id,
                    result:
                        message.method === 'workspace/configuration'
                            ? (message.params?.items ?? []).map(() => null)
                            : null
                });
            }
        }
    }

    request<T>(method: string, params: object): Promise<T> {
        const id = ++this.#seq;
        this.#write({ id, method, params });
        return new Promise(done => {
            this.#pending.set(id, m => {
                done((m.result ?? m.error) as T);
            });
        });
    }

    /** The diagnostics the server last published for a file, once it has published some */
    async published(fileUri: string): Promise<Published[]> {
        while (!this.#published.get(fileUri)?.length) {
            await new Promise<void>(done => {
                this.#publishWaiters.set(fileUri, done);
            });
        }
        return this.#published.get(fileUri) ?? [];
    }

    notify(method: string, params: object): void {
        this.#write({ method, params });
    }

    async close(): Promise<void> {
        await this.request('shutdown', {});
        this.notify('exit', {});
        this.#server.kill();
    }
}

let client: Client;
const project = join(fixtures, 'basic');
const uri = (file: string): string => pathToFileURL(join(project, file)).href;
const text = (file: string): string => readFileSync(join(project, file), 'utf8');

/** The LSP position of `needle` in a text, `delta` characters in */
function positionIn(t: string, needle: string, delta = 0): Position {
    const index = t.indexOf(needle);
    if (index === -1) {
        throw new Error(`${needle} not found`);
    }
    const before = t.slice(0, index + delta);
    return {
        line: before.split('\n').length - 1,
        character: before.length - before.lastIndexOf('\n') - 1
    };
}

const position = (file: string, needle: string, delta = 0): Position =>
    positionIn(text(file), needle, delta);

beforeAll(async () => {
    linkMapper();
    client = new Client(project);
    await client.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(project).href,
        capabilities: { textDocument: { hover: { contentFormat: ['plaintext'] } } },
        initializationOptions: { runExternalCode: true },
        // Since 7.1 RC the language server loads a content mapper only from a
        // node_modules inside an open workspace folder
        // (microsoft/TypeScript#64837), so the fixtures folder, whose
        // node_modules links to the mapper, is the workspace
        workspaceFolders: [{ uri: pathToFileURL(fixtures).href, name: 'fixtures' }]
    });
    client.notify('initialized', {});
    for (const file of ['src/queries.tssql', 'src/main.ts']) {
        client.notify('textDocument/didOpen', {
            textDocument: { uri: uri(file), languageId: 'typescript', version: 1, text: text(file) }
        });
    }
});

afterAll(() => client.close());

describe('the language server', () => {
    it('completes inside a ${} of a .tssql file', async () => {
        const result = await client.request<{ items?: Array<{ label: string }> }>(
            'textDocument/completion',
            {
                textDocument: { uri: uri('src/queries.tssql') },
                position: position('src/queries.tssql', '${opts.authorId}', 7)
            }
        );
        const labels = (result.items ?? []).map(i => i.label.replace(/\?$/, ''));
        expect(labels.sort()).toEqual(['authorId', 'search', 'withBody']);
    });

    it('shows the row the database gave a query on hover', async () => {
        const result = await client.request<{ contents: { value: string } }>('textDocument/hover', {
            textDocument: { uri: uri('src/queries.tssql') },
            position: position('src/queries.tssql', 'getUser', 2)
        });
        expect(result.contents.value).toMatch(
            /function getUser\(id: number\): Query<\{\s*id: number;\s*name: string;\s*email: string \| null;\s*created_at: Date;\s*\}, "zero-or-one">/
        );
    });

    it("shows a column's note on hover: a type the schema files don't define", async () => {
        const file = join(fixtures, 'extension-type', 'src', 'main.ts');
        const main = readFileSync(file, 'utf8');
        client.notify('textDocument/didOpen', {
            textDocument: {
                uri: pathToFileURL(file).href,
                languageId: 'typescript',
                version: 1,
                text: main
            }
        });
        const result = await client.request<{ contents: { value: string } }>('textDocument/hover', {
            textDocument: { uri: pathToFileURL(file).href },
            position: positionIn(main, 'row.email', 5)
        });
        // Plain text puts the documentation right after the signature, as for any declaration
        expect(result.contents.value).toBe(
            '(property) email: stringtssql: type "citext" is defined nowhere in the schema files. The static typer takes it for an extension\'s, whose values arrive as text. If no extension makes it, the schema files are wrong.'
        );
    });

    it('shows the type that a SqlType got on hover, in the .tssql file and where it is imported', async () => {
        const open = (file: string): { uri: string; text: string } => {
            const path = join(fixtures, 'drivers', 'src', file);
            const opened = { uri: pathToFileURL(path).href, text: readFileSync(path, 'utf8') };
            client.notify('textDocument/didOpen', {
                textDocument: { ...opened, languageId: 'typescript', version: 1 }
            });
            return opened;
        };
        const hover = async (
            file: { uri: string; text: string },
            needle: string,
            offset: number
        ): Promise<string> => {
            const result = await client.request<{ contents: { value: string } }>(
                'textDocument/hover',
                {
                    textDocument: { uri: file.uri },
                    position: positionIn(file.text, needle, offset)
                }
            );
            return result.contents.value;
        };
        // TypeScript prints a union's members in an order of its own
        const labels = (shown: string): string[] =>
            (/type PostStatus = (.*)/.exec(shown)?.[1] ?? '').split(' | ').sort();
        const expected = ['"archived"', '"draft"', '"published"'];

        // After the type that the mapper wrote into the line above, positions still map back
        const queries = open('queries.tssql');
        expect(labels(await hover(queries, 'status: PostStatus', 10))).toEqual(expected);
        expect(await hover(queries, 'type Views', 6)).toBe('type Views = number');

        const main = open('main.ts');
        expect(labels(await hover(main, 'status: PostStatus', 10))).toEqual(expected);
    });

    it('goes to the definition in the .tssql file from a .ts file', async () => {
        interface Location {
            uri?: string;
            targetUri?: string;
            range?: { start: Position };
            targetSelectionRange?: { start: Position };
        }
        const result = await client.request<Location | Location[]>('textDocument/definition', {
            textDocument: { uri: uri('src/main.ts') },
            position: position('src/main.ts', 'getUser,', 2)
        });
        const target = Array.isArray(result) ? result[0] : result;
        expect(target?.uri ?? target?.targetUri).toBe(uri('src/queries.tssql'));
        expect((target?.range ?? target?.targetSelectionRange)?.start).toEqual(
            position('src/queries.tssql', 'getUser')
        );
    });

    it('reports an edit that breaks a statement where it is', async () => {
        const broken = text('src/queries.tssql').replace('u.name as author', 'u.nmae as author');
        client.notify('textDocument/didChange', {
            textDocument: { uri: uri('src/queries.tssql'), version: 2 },
            contentChanges: [{ text: broken }]
        });
        const result = await client.request<{
            items: Array<{ source: string; message: string; range: { start: Position } }>;
        }>('textDocument/diagnostic', { textDocument: { uri: uri('src/queries.tssql') } });
        expect(
            result.items.map(d => ({ source: d.source, message: d.message, start: d.range.start }))
        ).toEqual([
            {
                source: 'tssql',
                message:
                    'column u.nmae does not exist. Perhaps you meant to reference the column "u.name".',
                start: positionIn(broken, 'u.nmae')
            }
        ]);
    });
});

// The language server checks every open file whatever errors the others have,
// so it shows each kind of SQL error beside the type error, in either mode
describe('the language server, by the kind of SQL error', () => {
    interface Shown {
        source: string;
        code: number | string;
        start: Position;
    }

    async function diagnostics(kind: string, file: string): Promise<Shown[]> {
        const path = join(fixtures, 'mixed-errors', kind, file);
        const content = readFileSync(path, 'utf8');
        const fileUri = pathToFileURL(path).href;
        client.notify('textDocument/didOpen', {
            textDocument: { uri: fileUri, languageId: 'typescript', version: 1, text: content }
        });
        const result = await client.request<{
            items: Array<{ source: string; code: number | string; range: { start: Position } }>;
        }>('textDocument/diagnostic', { textDocument: { uri: fileUri } });
        return result.items.map(d => ({ source: d.source, code: d.code, start: d.range.start }));
    }

    const inFile = (kind: string, file: string, needle: string): Position =>
        positionIn(readFileSync(join(fixtures, 'mixed-errors', kind, file), 'utf8'), needle);
    const sql = (kind: string, code: number, needle: string): Shown => ({
        source: 'tssql',
        code,
        start: inFile(kind, 'src/queries.tssql', needle)
    });
    const syntaxAt = '`;\n\nexport const getPost';

    it.each([
        ['semantic', [sql('semantic', 1001, 'nmae')]],
        ['syntax', [sql('syntax', 1001, syntaxAt)]],
        ['failure', [sql('failure', 1003, 'sql`')]],
        // Transform diagnostics come before the type errors, and so before the directives
        ['combined', [sql('combined', 1001, syntaxAt), sql('combined', 1001, 'nmae')]]
    ])('shows a %s error, and the type error in the file beside it', async (kind, errors) => {
        expect(await diagnostics(kind, 'src/queries.tssql')).toEqual(errors);
        expect(await diagnostics(kind, 'src/main.ts')).toEqual([
            { source: 'ts', code: 2322, start: inFile(kind, 'src/main.ts', 'views') }
        ]);
    });
});

// One SQL mistake, one error, in the editor too: the projects under
// test/fixtures/cascade use the rows of statements that don't type
describe('the language server, with statements that other code uses', () => {
    interface Shown {
        code: number | string;
        start: Position;
        message: string;
    }

    async function diagnostics(project: string, file: string): Promise<Shown[]> {
        const path = join(fixtures, 'cascade', project, file);
        const fileUri = pathToFileURL(path).href;
        client.notify('textDocument/didOpen', {
            textDocument: {
                uri: fileUri,
                languageId: 'typescript',
                version: 1,
                text: readFileSync(path, 'utf8')
            }
        });
        const result = await client.request<{
            items: Array<{ code: number | string; range: { start: Position }; message: string }>;
        }>('textDocument/diagnostic', { textDocument: { uri: fileUri } });
        return result.items.map(d => ({ code: d.code, start: d.range.start, message: d.message }));
    }

    const inFile = (project: string, file: string, needle: string): Position =>
        positionIn(readFileSync(join(fixtures, 'cascade', project, file), 'utf8'), needle);

    it('shows the SQL error, and no error where its row is used', async () => {
        expect(await diagnostics('sql-error', 'src/users.tssql')).toEqual([
            {
                code: 1001,
                start: inFile('sql-error', 'src/users.tssql', 'nmae'),
                message:
                    'column "nmae" does not exist. Perhaps you meant to reference the column "users.name".'
            }
        ]);
        expect(await diagnostics('sql-error', 'src/main.ts')).toEqual([]);
    });

    it("shows migrations that Postgres refuses once per file, with the migration's line", async () => {
        const refused = (file: string): Shown => ({
            code: 1004,
            start: inFile('broken-schema', file, 'sql`'),
            message:
                'Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:4:1: relation "accounts" does not exist'
        });
        expect(await diagnostics('broken-schema', 'src/users.tssql')).toEqual([
            refused('src/users.tssql')
        ]);
        expect(await diagnostics('broken-schema', 'src/posts.tssql')).toEqual([
            refused('src/posts.tssql')
        ]);
        expect(await diagnostics('broken-schema', 'src/main.ts')).toEqual([]);
    });
});

// What an editor shows when the language server doesn't load the mapper: on
// the .ts file only that the .tssql file isn't there, and the cause on
// tsconfig.json, which it publishes whether the file is open or not
describe('the language server, without the mapper', () => {
    const basic = join(fixtures, 'basic');

    async function shown(
        folder: string,
        runExternalCode: boolean
    ): Promise<{
        config: Published[];
        main: Array<{ code: number | string; message: string }>;
    }> {
        const editor = new Client(basic);
        try {
            await editor.request('initialize', {
                processId: process.pid,
                rootUri: pathToFileURL(folder).href,
                capabilities: { textDocument: { publishDiagnostics: {} } },
                initializationOptions: { runExternalCode },
                workspaceFolders: [{ uri: pathToFileURL(folder).href, name: 'folder' }]
            });
            editor.notify('initialized', {});
            const main = join(basic, 'src/main.ts');
            editor.notify('textDocument/didOpen', {
                textDocument: {
                    uri: pathToFileURL(main).href,
                    languageId: 'typescript',
                    version: 1,
                    text: readFileSync(main, 'utf8')
                }
            });
            const config = await editor.published(pathToFileURL(join(basic, 'tsconfig.json')).href);
            const pulled = await editor.request<{
                items: Array<{ code: number | string; message: string }>;
            }>('textDocument/diagnostic', { textDocument: { uri: pathToFileURL(main).href } });
            return {
                config: config.map(d => ({ code: d.code, message: d.message })),
                main: pulled.items.map(d => ({ code: d.code, message: d.message }))
            };
        } finally {
            await editor.close();
        }
    }

    const cannotFind = {
        code: 2307,
        message: "Cannot find module './queries.tssql' or its corresponding type declarations."
    };

    it('reports TS18124 for a mapper in a node_modules outside the open folder', async () => {
        // basic opened alone: the mapper is linked in fixtures/node_modules, above it
        const { config, main } = await shown(basic, true);
        expect(config).toEqual([
            {
                code: 18124,
                message:
                    "The content mapper package '@tssql/mapper' is outside the open workspace and will not be loaded."
            }
        ]);
        expect(main).toEqual([cannotFind]);
    });

    it('reports TS18068 when the editor does not allow external code', async () => {
        const { config, main } = await shown(fixtures, false);
        expect(config).toEqual([
            {
                code: 18068,
                message:
                    "Content mappers require the '--runExternalCode' command line flag to be enabled."
            }
        ]);
        expect(main).toEqual([cannotFind]);
    });
});
