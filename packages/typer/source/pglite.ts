// Postgres itself, through PGlite, behind the static typer: a describer that loads the same schema
// files into an in-process Postgres, a typer that has it confirm every error and give-up of the
// static typer before showing it, and a verify run that diffs the two over a list of statements.
// The describer only speaks to PGlite: what its answers become is describer.ts's, as for any
// other Postgres. A schema file that Postgres refuses is placed at a line, where Postgres gives no
// position, by the statements it completed before the error. PGlite is an optional peer
// dependency: only this module imports it, and only when first needed.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Extension, PGlite } from '@electric-sql/pglite';
import { parseSync } from 'libpg-query';
import { DatabaseCatalog } from './database-catalog.ts';
import { charPosition, utf16Position, SchemaError } from './ddl.ts';
import {
    typeDescribed,
    type Describer,
    type Description
} from './describer.ts';
import { StatementCache } from './statement-cache.ts';
import { isSyntaxError, type PostgresErrorFields } from './syntax-error.ts';
import {
    Schema,
    type Failed,
    type LoadOptions,
    type SchemaSource,
    type SqlType,
    type StatementTyper,
    type Typed,
    type Typing
} from './typer.ts';

export interface DescriberOptions extends LoadOptions {
    /**
     * The search_path statements are described with. By default what the schema files leave,
     * or `public` where they leave it empty, as the static typer has it.
     */
    searchPath?: string[];
}

/** What PGlite's protocol parser makes of an ErrorResponse */
type ErrorMessage = {
    message: string;
    position?: string;
    hint?: string;
} & PostgresErrorFields;

interface RowDescriptionMessage {
    fields?: Array<{
        name: string;
        dataTypeID: number;
        tableID: number;
        columnID: number;
    }>;
}

/** The schema files in an in-process Postgres, describing statements. */
export class PgliteDescriber implements Describer {
    readonly #pg: PGlite;
    readonly #catalog: DatabaseCatalog;
    #queue: Promise<unknown> = Promise.resolve();

    private constructor(pg: PGlite) {
        this.#pg = pg;
        this.#catalog = new DatabaseCatalog((text, values) =>
            this.query(text, values)
        );
    }

    /**
     * Starts PGlite and runs the schema files in it. Extensions the files create are loaded from
     * PGlite's contrib bundles where it has them. Throws SchemaError for a file Postgres refuses.
     */
    static async open(
        sources: SchemaSource[],
        options: DescriberOptions = {}
    ): Promise<PgliteDescriber> {
        const root = options.root ?? process.cwd();
        const files = sources.map(source =>
            typeof source === 'string'
                ? {
                      file: relative(root, source),
                      sql: readFileSync(source, 'utf8')
                  }
                : source
        );
        const { PGlite } = await import('@electric-sql/pglite');
        const extensions = await contribExtensions(files.map(f => f.sql));
        const pg = await PGlite.create({ extensions });
        try {
            for (const { file, sql } of files) {
                await runSchemaFile(pg, sql, file);
            }
            await setSearchPath(pg, options.searchPath);
        } catch (e) {
            await pg.close().catch(() => undefined);
            throw e;
        }
        return new PgliteDescriber(pg);
    }

    /**
     * Parse, Describe and Sync, written out: PGlite's own `describeQuery` drops the columns'
     * tables, which say what can be NULL.
     */
    describe(sql: string): Promise<Description | Failed> {
        return this.#serial(async () => {
            const bytes = Buffer.concat([
                message(
                    'P',
                    Buffer.concat([
                        cstring(''),
                        cstring(sql),
                        Buffer.from([0, 0])
                    ])
                ),
                message('D', Buffer.concat([Buffer.from('S'), cstring('')])),
                message('S', Buffer.alloc(0))
            ]);
            const { messages } = await this.#pg.execProtocol(
                new Uint8Array(bytes),
                { throwOnError: false }
            );

            const error = messages.find(m => m.name === 'error') as
                | ErrorMessage
                | undefined;
            if (error != null) {
                return {
                    kind: 'error',
                    message: error.message,
                    syntax: isSyntaxError(error),
                    ...(error.position != null && {
                        position: Number(error.position)
                    }),
                    ...(error.hint != null && { hint: error.hint })
                };
            }

            const params = messages.find(
                m => m.name === 'parameterDescription'
            ) as { dataTypeIDs?: number[] } | undefined;
            // NoData, rather than a RowDescription, for a statement that returns no rows
            const rows = messages.find(m => m.name === 'rowDescription') as
                | RowDescriptionMessage
                | undefined;
            return {
                kind: 'described',
                columns: (rows?.fields ?? []).map(f => ({
                    name: f.name,
                    type: f.dataTypeID,
                    table: f.tableID,
                    attnum: f.columnID
                })),
                params: params?.dataTypeIDs ?? [],
                returnsRows: rows != null
            };
        });
    }

    /** The rows of a query as objects, for the catalog's queries. */
    query(sql: string, values: unknown[] = []): Promise<unknown[]> {
        return this.#serial(
            async () => (await this.#pg.query(sql, values)).rows
        );
    }

    /**
     * The statement's types as a Typing, as describer.ts gives them for any Postgres: with the
     * nullability read from the statement and the catalog, and the cardinality `many`, or `none`.
     * Nothing is kept: CheckedTyper keeps the answers it asks for.
     */
    type(sql: string): Promise<Typing> {
        return typeDescribed(sql, this, this.#catalog);
    }

    /**
     * Runs a statement and returns its rows as arrays, for checks against what Postgres really
     * returns. json and jsonb values come back as their text, so that a JSON null is not taken
     * for an SQL NULL.
     */
    run(sql: string, params: unknown[] = []): Promise<unknown[][]> {
        return this.#serial(async () => {
            const text = (value: string): string => value;
            const result = await this.#pg.query<unknown[]>(sql, params, {
                rowMode: 'array',
                parsers: { 114: text, 3802: text }
            });
            return result.rows;
        });
    }

    /** Runs statements with no result, such as BEGIN and ROLLBACK. */
    exec(sql: string): Promise<void> {
        return this.#serial(async () => {
            await this.#pg.exec(sql);
        });
    }

    close(): Promise<void> {
        return this.#serial(() => this.#pg.close());
    }

    /** One protocol exchange at a time: a describe's messages must not interleave with a query. */
    #serial<T>(work: () => Promise<T>): Promise<T> {
        const run = this.#queue.then(work);
        this.#queue = run.catch(() => undefined);
        return run;
    }
}

/**
 * Sets the search_path that statements are described with: the one given, which is the static
 * typer's where it read the same files, so that both resolve names alike. With none given, the
 * files' own stands, but an empty one: pg_dump's files empty it for their own session, and the
 * application's has a path, so statements are described with `public`, as Schema.load has it.
 */
async function setSearchPath(
    pg: PGlite,
    searchPath: string[] | undefined
): Promise<void> {
    let names = searchPath;
    if (names == null) {
        const { rows } = await pg.query<{ path: string }>(
            "select current_setting('search_path') as path"
        );
        const left = rows[0]?.path.trim();
        // `set search_path = ''` reads back as `""`, and set_config's '' as nothing
        if (left !== '' && left !== '""') {
            return;
        }
        names = ['public'];
    }
    const path = names.map(n => `"${n.replaceAll('"', '""')}"`).join(', ');
    // `||`: an empty path is written as '', which is how Postgres takes one
    await pg.exec(`set search_path to ${path || "''"}`);
}

/** PGlite's contrib bundles for the extensions the schema files create, where it has them. */
async function contribExtensions(
    sqls: string[]
): Promise<Record<string, Extension>> {
    const names = new Set<string>();
    for (const sql of sqls) {
        for (const m of sql.matchAll(
            /create\s+extension\s+(?:if\s+not\s+exists\s+)?"?([\w-]+)"?/giu
        )) {
            names.add((m[1] ?? '').toLowerCase().replaceAll('-', '_'));
        }
    }
    const out: Record<string, Extension> = {};
    for (const name of names) {
        try {
            const mod = (await import(
                `@electric-sql/pglite/contrib/${name}`
            )) as Record<string, Extension>;
            const ext = mod[name];
            if (ext != null) {
                out[name] = ext;
            }
        } catch {
            // Not bundled with PGlite: the schema file's CREATE EXTENSION will fail, as it would
            // against a database without it.
        }
    }
    return out;
}

/**
 * Runs a schema file in PGlite as `exec` does: one simple query, whose statements Postgres runs
 * in order, as one implicit transaction up to a COMMIT. Throws SchemaError where Postgres refuses
 * the file, at Postgres' position. Postgres gives none for an error that it finds while running
 * a statement, such as a foreign key to a table that doesn't exist: the error is then at the
 * start of the statement it refused, which the statements it completed before say.
 */
export async function runSchemaFile(
    pg: PGlite,
    sql: string,
    file?: string
): Promise<void> {
    // execProtocol, unlike exec, doesn't wait for a PGlite that is starting
    await pg.waitReady;
    const { messages } = await pg.execProtocol(
        new Uint8Array(message('Q', cstring(sql))),
        { throwOnError: false }
    );
    const at = messages.findIndex(m => m.name === 'error');
    if (at === -1) {
        return;
    }

    const error = messages[at] as unknown as {
        message: string;
        position?: string;
    };
    const completed = messages
        .slice(0, at)
        .filter(
            m => m.name === 'commandComplete' || m.name === 'emptyQuery'
        ).length;
    // Postgres counts characters in its position
    const position =
        error.position == null
            ? statementStart(sql, completed)
            : utf16Position(sql, Number(error.position));
    throw new SchemaError(
        error.message,
        file,
        position == null ? undefined : { sql, position }
    );
}

/**
 * Where the statement at an index of the file starts, 1-based in characters: at its first token,
 * past the comments before it. Undefined where the parser doesn't split the file as Postgres did.
 */
function statementStart(sql: string, index: number): number | undefined {
    let stmts;
    try {
        stmts = parseSync(sql).stmts ?? [];
    } catch {
        return undefined;
    }
    const stmt = stmts.at(index);
    if (stmt == null) {
        return undefined;
    }
    return skipTrivia(sql, charPosition(sql, stmt.stmt_location ?? 0) - 1) + 1;
}

/** The offset of the first character at or after `from` that is neither space nor comment */
function skipTrivia(sql: string, from: number): number {
    let i = from;
    while (i < sql.length) {
        if (/\s/.test(sql.charAt(i))) {
            i++;
        } else if (sql.startsWith('--', i)) {
            const end = sql.indexOf('\n', i);
            i = end === -1 ? sql.length : end + 1;
        } else if (sql.startsWith('/*', i)) {
            // Block comments nest in Postgres
            let depth = 0;
            do {
                if (sql.startsWith('/*', i)) {
                    depth++;
                    i += 2;
                } else if (sql.startsWith('*/', i)) {
                    depth--;
                    i += 2;
                } else {
                    i++;
                }
            } while (depth > 0 && i < sql.length);
        } else {
            break;
        }
    }
    return i;
}

function message(type: string, body: Buffer): Buffer {
    const out = Buffer.alloc(5 + body.length);
    out.write(type, 0, 'ascii');
    out.writeInt32BE(4 + body.length, 1);
    body.copy(out, 5);
    return out;
}

function cstring(s: string): Buffer {
    return Buffer.from(`${s}\0`, 'utf8');
}

export interface CheckedOptions extends LoadOptions {
    /**
     * Which static answers Postgres confirms: errors and give-ups only (the default), or every
     * answer, at the cost of starting PGlite for the first statement.
     */
    confirm?: 'failures' | 'all';
    /** Starts the describer; PgliteDescriber.open over the same schema files by default. */
    describer?: () => Promise<Pick<PgliteDescriber, 'type' | 'close'>>;
}

/**
 * The static typer, with Postgres behind it: an error or give-up of the static typer is
 * confirmed by PGlite, started on first need, before it is returned. Where PGlite types the
 * statement after all, its types are returned with a note, and with the describer's nullability:
 * PgliteDescriber's reads it from the statement and PGlite's catalog (nullability.ts).
 */
export class CheckedTyper implements StatementTyper {
    readonly schema: Schema;
    readonly #start: () => Promise<Pick<PgliteDescriber, 'type' | 'close'>>;
    #describer: Promise<Pick<PgliteDescriber, 'type' | 'close'>> | undefined;
    readonly #cache = new StatementCache();
    readonly #confirmAll: boolean;
    #closed = false;

    constructor(
        schema: Schema,
        sources: SchemaSource[],
        options: CheckedOptions = {}
    ) {
        this.schema = schema;
        this.#confirmAll = options.confirm === 'all';
        this.#start =
            options.describer ??
            (() =>
                PgliteDescriber.open(sources, {
                    ...options,
                    searchPath: schema.catalog.searchPath
                }));
    }

    /** Loads the schema files for the static typer; PGlite waits until a statement needs it. */
    static async open(
        sources: SchemaSource[],
        options: CheckedOptions = {}
    ): Promise<CheckedTyper> {
        return new CheckedTyper(
            await Schema.load(sources, options),
            sources,
            options
        );
    }

    /** Whether PGlite has been started. */
    get started(): boolean {
        return this.#describer != null;
    }

    /** Each call gets its own copy of the answer, which it may change. */
    type(sql: string): Promise<Typing> {
        return this.#cache.get(sql, () => this.#type(sql));
    }

    /**
     * Closes PGlite if it was started, and keeps it from starting: a statement that needs
     * Postgres from here on is rejected, while one the static typer types is still answered.
     */
    async close(): Promise<void> {
        this.#closed = true;
        const describer = this.#describer;
        this.#describer = undefined;
        if (describer != null) {
            const started = await describer.catch(() => undefined);
            await started?.close();
        }
    }

    async #type(sql: string): Promise<Typing> {
        const own = this.schema.type(sql);
        if (own.kind === 'typed' && !this.#confirmAll) {
            return own;
        }
        if (this.#closed) {
            // Nothing would close a PGlite started now.
            throw new Error(
                'the typer is closed: Postgres (PGlite) is not started for this statement'
            );
        }
        this.#describer ??= this.#start();
        let describer: Pick<PgliteDescriber, 'type' | 'close'>;
        try {
            describer = await this.#describer;
        } catch (e) {
            if (!(e instanceof SchemaError)) {
                throw e;
            }
            // Postgres (PGlite) refuses the schema files, an extension's say: it cannot check.
            return {
                ...own,
                notes: [
                    `not confirmed by Postgres (PGlite), which refused the schema files: ${e.message}`
                ]
            };
        }
        const pg = await describer.type(sql);
        if (own.kind === 'typed') {
            const d = compare(sql, own, pg);
            if (d == null) {
                return own;
            }
            if (pg.kind !== 'typed') {
                return {
                    ...pg,
                    notes: [
                        'reported by Postgres (PGlite): the static typer typed the statement'
                    ]
                };
            }
        } else if (pg.kind !== 'typed') {
            return pg;
        }
        const why =
            own.kind === 'error'
                ? `the static typer reported "${own.message}", which Postgres does not`
                : own.kind === 'gave-up'
                  ? `the static typer gave up: ${own.reason}`
                  : `the static typer's types differ: ${compare(sql, own, pg)?.detail ?? ''}`;
        return { ...pg, notes: [`typed by Postgres (PGlite): ${why}`] };
    }
}

/** How the static typer's answer differs from Postgres'. */
export type DifferenceKind =
    /** The static typer reports an error Postgres does not. */
    | 'false-error'
    /** Postgres reports an error the static typer does not. */
    | 'missed-error'
    /** Both type the statement, with different names, column types or parameter types. */
    | 'wrong-type'
    /** The static typer declined. */
    | 'gave-up'
    /** Both report an error, with a different message or position, or one a syntax error only. */
    | 'error-message';

export interface Difference {
    sql: string;
    kind: DifferenceKind;
    detail: string;
    static: Typing;
    postgres: Typing;
}

export interface VerifyReport {
    statements: number;
    /** Statements whose names, column types, parameter types or error agree. */
    agree: number;
    differences: Difference[];
}

/** The difference between a static answer and Postgres', or undefined where they agree. */
export function compare(
    sql: string,
    own: Typing,
    postgres: Typing
): Difference | undefined {
    const diff = (kind: DifferenceKind, detail: string): Difference => ({
        sql,
        kind,
        detail,
        static: own,
        postgres
    });
    if (own.kind === 'gave-up') {
        return diff('gave-up', own.reason);
    }
    if (own.kind === 'error') {
        if (postgres.kind === 'typed') {
            return diff('false-error', own.message);
        }
        if (postgres.kind === 'error') {
            const samePosition =
                postgres.position == null || postgres.position === own.position;
            if (own.message !== postgres.message || !samePosition) {
                return diff(
                    'error-message',
                    `static "${own.message}" at ${own.position}, Postgres "${postgres.message}" at ${postgres.position}`
                );
            }
            if (own.syntax !== postgres.syntax) {
                return diff(
                    'error-message',
                    `static ${errorKind(own)}, Postgres ${errorKind(postgres)}: "${own.message}"`
                );
            }
        }
        return undefined;
    }
    if (postgres.kind === 'error') {
        return diff('missed-error', postgres.message);
    }
    if (postgres.kind === 'typed') {
        const detail = typeDifferences(own, postgres);
        if (detail.length > 0) {
            return diff('wrong-type', detail.join('; '));
        }
    }
    return undefined;
}

const errorKind = (f: Failed): string =>
    f.syntax ? 'syntax error' : 'semantic error';

function typeDifferences(own: Typed, postgres: Typed): string[] {
    const out: string[] = [];
    if (own.columns.length !== postgres.columns.length) {
        out.push(
            `${own.columns.length} columns, Postgres ${postgres.columns.length}`
        );
    }
    for (const [i, c] of own.columns.entries()) {
        const p = postgres.columns[i];
        if (p == null) {
            continue;
        }
        if (c.name !== p.name) {
            out.push(`column ${i + 1} named "${c.name}", Postgres "${p.name}"`);
        }
        if (typeKey(c.type) !== typeKey(p.type)) {
            out.push(
                `column "${p.name}" ${typeKey(c.type)}, Postgres ${typeKey(p.type)}`
            );
        }
    }
    if (own.params.length !== postgres.params.length) {
        out.push(
            `${own.params.length} parameters, Postgres ${postgres.params.length}`
        );
    }
    for (const [i, param] of own.params.entries()) {
        const p = postgres.params[i];
        if (p != null && typeKey(param.type) !== typeKey(p.type)) {
            out.push(
                `$${i + 1} ${typeKey(param.type)}, Postgres ${typeKey(p.type)}`
            );
        }
    }
    return out;
}

/** A type's identity across catalogs: its schema and name (OIDs differ for the schema's own). */
export function typeKey(t: SqlType): string {
    return t.schema === 'pg_catalog' ? t.name : `${t.schema}.${t.name}`;
}

/**
 * Every statement through the static typer and through Postgres (PGlite), and where they
 * differ: for a CI command that fails on a difference.
 */
export async function verify(
    sources: SchemaSource[],
    statements: string[],
    options: LoadOptions = {}
): Promise<VerifyReport> {
    const schema = await Schema.load(sources, options);
    // Throws SchemaError where Postgres refuses the schema files: nothing can be compared then.
    const pg = await PgliteDescriber.open(sources, {
        ...options,
        searchPath: schema.catalog.searchPath
    });
    try {
        const differences: Difference[] = [];
        for (const sql of statements) {
            const d = compare(sql, schema.type(sql), await pg.type(sql));
            if (d != null) {
                differences.push(d);
            }
        }
        return {
            statements: statements.length,
            agree: statements.length - differences.length,
            differences
        };
    } finally {
        await pg.close();
    }
}
