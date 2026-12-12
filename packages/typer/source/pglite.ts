// Postgres itself, through PGlite, behind the static typer: a describer that loads the same schema
// files into an in-process Postgres, and reads what can be NULL from the statement next to its
// catalog, a typer that has it confirm every error and give-up of the
// static typer before showing it, and a verify run that diffs the two over a list of statements.
// A schema file that Postgres refuses is placed at a line, where Postgres gives no position, by
// the statements it completed before the error. PGlite is an optional peer dependency: only this
// module imports it, and only when first needed.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Extension, PGlite } from '@electric-sql/pglite';
import { parseSync } from 'libpg-query';
import { DatabaseCatalog } from './database-catalog.ts';
import { charPosition, utf16Position, SchemaError } from './ddl.ts';
import { describedNullability, type ColumnOrigin } from './nullability.ts';
import { isSyntaxError, type PostgresErrorFields } from './syntax-error.ts';
import {
    Schema,
    type ColumnType,
    type Failed,
    type LoadOptions,
    type SchemaSource,
    type SqlType,
    type StatementTyper,
    type Typed,
    type Typing
} from './typer.ts';

/** What Postgres says about a statement it prepares without running. */
export type Description =
    | {
          kind: 'typed';
          /** Every column nullable: describe says nothing of NULL. */
          columns: ColumnType[];
          /** Where each column comes from: a table's column, or an expression. */
          origins: ColumnOrigin[];
          params: SqlType[];
          /** The parameters' types, as OIDs. */
          paramOids: number[];
          returnsRows: boolean;
      }
    | {
          kind: 'error';
          message: string;
          syntax: boolean;
          position?: number;
          hint?: string;
      };

interface PgTypeRow {
    oid: number;
    name: string;
    schema: string;
    typtype: string;
    category: string;
    elem: number;
    base: number;
    labels: string[] | null;
    subtype: number | null;
}

const kinds: Record<string, SqlType['kind']> = {
    b: 'base',
    c: 'composite',
    d: 'domain',
    e: 'enum',
    p: 'pseudo',
    r: 'range',
    m: 'multirange'
};

export interface DescriberOptions extends LoadOptions {
    /** The search_path statements are described with; what the schema files leave by default. */
    searchPath?: string[];
}

/** The schema files in an in-process Postgres, describing statements. */
export class PgliteDescriber {
    readonly #pg: PGlite;
    readonly #types = new Map<number, SqlType>();
    readonly #catalog: DatabaseCatalog;
    #queue: Promise<unknown> = Promise.resolve();

    private constructor(pg: PGlite) {
        this.#pg = pg;
        this.#catalog = new DatabaseCatalog((text, values) =>
            this.#serial(async () => (await pg.query(text, values)).rows)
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
        for (const { file, sql } of files) {
            try {
                await runSchemaFile(pg, sql, file);
            } catch (e) {
                await pg.close().catch(() => undefined);
                throw e;
            }
        }
        if (options.searchPath != null) {
            // The static typer's search_path, so that both resolve names alike.
            const path = options.searchPath
                .map(n => `"${n.replaceAll('"', '""')}"`)
                .join(', ');
            // `||`: an empty path is written as '', which is how Postgres takes one
            await pg.exec(`set search_path to ${path || "''"}`);
        }
        return new PgliteDescriber(pg);
    }

    /** Parse, Describe and Sync: the types Postgres gives the statement, or its error. */
    describe(sql: string): Promise<Description> {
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
                {
                    throwOnError: false
                }
            );
            const error = messages.find(m => m.name === 'error') as
                | ({
                      message: string;
                      position?: string;
                      hint?: string;
                  } & PostgresErrorFields)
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
            const params =
                (
                    messages.find(m => m.name === 'parameterDescription') as
                        | { dataTypeIDs?: number[] }
                        | undefined
                )?.dataTypeIDs ?? [];
            const rows = messages.find(m => m.name === 'rowDescription') as
                | {
                      fields?: Array<{
                          name: string;
                          dataTypeID: number;
                          tableID: number;
                          columnID: number;
                      }>;
                  }
                | undefined;
            const fields = rows?.fields ?? [];
            await this.#loadTypes([
                ...params,
                ...fields.map(f => f.dataTypeID)
            ]);
            return {
                kind: 'typed',
                columns: fields.map(f => ({
                    name: f.name,
                    type: this.#type(f.dataTypeID),
                    nullable: true
                })),
                origins: fields.map(f => ({
                    table: f.tableID,
                    attnum: f.columnID
                })),
                params: params.map(oid => this.#type(oid)),
                paramOids: params,
                returnsRows: rows != null
            };
        });
    }

    /**
     * Runs work on the PGlite instance between the describer's own exchanges: for a caller that
     * reads the catalog or describes a statement its own way.
     */
    use<T>(work: (pg: PGlite) => Promise<T>): Promise<T> {
        return this.#serial(() => work(this.#pg));
    }

    /**
     * The statement's types as a Typing, with the nullability that nullability.ts reads from the
     * statement and the catalog; cardinality unknown.
     */
    async type(sql: string): Promise<Typing> {
        const d = await this.describe(sql);
        if (d.kind === 'error') {
            return d;
        }
        const nulls = await describedNullability(
            sql,
            { columns: d.origins, params: d.paramOids },
            this.#catalog
        );
        return {
            kind: 'typed',
            columns: d.columns.map((c, i) => ({
                ...c,
                nullable: nulls.columns[i] ?? true
            })),
            params: d.params.map((type, i) => ({
                type,
                nullable: nulls.params[i] ?? false
            })),
            cardinality: d.returnsRows ? 'many' : 'none'
        };
    }

    /**
     * Runs a statement and returns its rows as arrays, for checks against what Postgres really
     * returns. json and jsonb values come back as their text, so that a JSON null is not taken
     * for an SQL NULL.
     */
    query(sql: string, params: unknown[] = []): Promise<unknown[][]> {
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

    async #loadTypes(oids: number[]): Promise<void> {
        let missing = [...new Set(oids)].filter(oid => !this.#types.has(oid));
        const rows = new Map<number, PgTypeRow>();
        while (missing.length > 0) {
            const result = await this.#pg.query<PgTypeRow>(
                `select t.oid::int as oid, t.typname::text as name, n.nspname::text as schema,
                    t.typtype::text as typtype, t.typcategory::text as category,
                    t.typelem::int as elem, t.typbasetype::int as base,
                    (select array_agg(e.enumlabel::text order by e.enumsortorder)
                        from pg_enum e where e.enumtypid = t.oid) as labels,
                    coalesce(r.rngsubtype, m.rngtypid)::int as subtype
                from pg_type t
                join pg_namespace n on n.oid = t.typnamespace
                left join pg_range r on r.rngtypid = t.oid
                left join pg_range m on m.rngmultitypid = t.oid
                where t.oid = any($1::oid[])`,
                [missing]
            );
            for (const row of result.rows) {
                rows.set(row.oid, row);
            }
            missing = result.rows
                .flatMap(r => [r.elem, r.base, r.subtype ?? 0])
                .filter(
                    oid => oid !== 0 && !rows.has(oid) && !this.#types.has(oid)
                );
        }
        const build = (oid: number, depth: number): SqlType => {
            const known = this.#types.get(oid);
            if (known != null) {
                return known;
            }
            const row = rows.get(oid);
            if (row == null || depth > 8) {
                return {
                    name: `oid:${oid}`,
                    schema: '',
                    kind: 'pseudo',
                    category: 'X'
                };
            }
            const isArray = row.category === 'A' && row.elem !== 0;
            const t: SqlType = {
                name: row.name,
                schema: row.schema,
                kind: isArray ? 'array' : (kinds[row.typtype] ?? 'base'),
                category: row.category
            };
            if (isArray) {
                t.element = build(row.elem, depth + 1);
            }
            if (row.typtype === 'd') {
                t.base = build(row.base, depth + 1);
            }
            if (row.subtype !== null) {
                t.subtype = build(row.subtype, depth + 1);
            }
            if (row.typtype === 'e') {
                t.labels = row.labels ?? [];
            }
            this.#types.set(oid, t);
            return t;
        };
        for (const oid of rows.keys()) {
            build(oid, 0);
        }
    }

    #type(oid: number): SqlType {
        return (
            this.#types.get(oid) ?? {
                name: `oid:${oid}`,
                schema: '',
                kind: 'pseudo',
                category: 'X'
            }
        );
    }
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

/** Statements whose answers CheckedTyper keeps. */
const cacheSize = 1000;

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
    readonly #cache = new Map<string, Promise<Typing>>();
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
    async type(sql: string): Promise<Typing> {
        let cached = this.#cache.get(sql);
        if (cached == null) {
            cached = this.#type(sql);
            this.#cache.set(sql, cached);
            if (this.#cache.size > cacheSize) {
                const oldest = this.#cache.keys().next().value;
                if (oldest != null) {
                    this.#cache.delete(oldest);
                }
            }
            // A failure to start or reach PGlite is not an answer about the statement.
            cached.catch(() => this.#cache.delete(sql));
        }
        return structuredClone(await cached);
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
