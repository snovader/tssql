// The public entry: schema files in, a Schema out; a statement in, its types out, or the error
// Postgres would report, or a give-up with the reason.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { loadModule, parseSync } from 'libpg-query';
import { GiveUp, SqlError } from './ast.ts';
import {
    NoArrayType,
    StaticCatalog,
    type TypeKind,
    type Warning
} from './catalog.ts';
import { applySql } from './ddl.ts';
import { displayType, Inferrer, type Cardinality } from './infer.ts';
import { isJsonType, type JsonShape } from './json.ts';

export type { Cardinality } from './infer.ts';
export type { JsonShape } from './json.ts';
export type { Warning } from './catalog.ts';

/** A schema file: a path to read, or a name and its text. */
export type SchemaSource = string | { file: string; sql: string };

export interface LoadOptions {
    /** Paths are reported relative to this directory; the working directory by default. */
    root?: string;
}

/** A Postgres type, as plain data: enough to render it, with no catalog to ask. */
export interface SqlType {
    /** pg_type.typname: `int4`, `_text` for text[], `order_status`. */
    name: string;
    schema: string;
    kind:
        | 'base'
        | 'array'
        | 'enum'
        | 'domain'
        | 'composite'
        | 'range'
        | 'multirange'
        | 'pseudo';
    /** pg_type.typcategory: A array, B boolean, N numeric, S string, D datetime, U user, ... */
    category: string;
    /** An array's element type. */
    element?: SqlType;
    /** A domain's base type. */
    base?: SqlType;
    /** A range's or multirange's subtype. */
    subtype?: SqlType;
    /** An enum's labels, in order. */
    labels?: string[];
    /** Defined nowhere in the schema files: an extension's type, say. */
    opaque?: boolean;
}

export interface ColumnType {
    name: string;
    type: SqlType;
    nullable: boolean;
    /**
     * What a json or jsonb column holds, where the statement builds the value: with
     * json_build_object, to_json, json_agg, and the like. Absent where it can't be told: a json
     * column read from a table, say.
     */
    json?: JsonShape;
}

export interface ParamType {
    type: SqlType;
    /** Whether NULL is a meaningful value for it (a nullable target column, `$1 is null`, ...). */
    nullable: boolean;
}

/** A statement's types. */
export interface Typed {
    kind: 'typed';
    columns: ColumnType[];
    /** The types of `$1`, `$2`, ... */
    params: ParamType[];
    cardinality: Cardinality;
    /** How the answer was reached, when it was not by the static typer alone. */
    notes?: string[];
}

/** The error Postgres reports for the statement. */
export interface Failed {
    kind: 'error';
    message: string;
    /**
     * Whether Postgres' parser refuses the statement (see `isSyntaxError`). Otherwise the parser
     * takes it and the error is semantic: an unknown column, an operator that doesn't exist.
     */
    syntax: boolean;
    /** 1-based, in characters of the statement, as Postgres reports it. */
    position?: number;
    /** Postgres' hint, where it was Postgres that reported the error. */
    hint?: string;
    /** How the answer was reached, when it was not by the static typer alone. */
    notes?: string[];
}

/** The static typer does not model something in the statement: an answer would be a guess. */
export interface GaveUp {
    kind: 'gave-up';
    reason: string;
    /** How the answer was reached, when it was not by the static typer alone. */
    notes?: string[];
}

export type Typing = Typed | Failed | GaveUp;

/** Anything that types statements: the static Schema, or the cross-checked typer. */
export interface StatementTyper {
    type(sql: string): Typing | Promise<Typing>;
}

/** Schema files, applied in the order given, as a catalog that types statements. */
export class Schema implements StatementTyper {
    /** The catalog's model of the schema; internal, for the cross-check and tests. */
    readonly catalog: StaticCatalog;

    private constructor(catalog: StaticCatalog) {
        this.catalog = catalog;
    }

    /**
     * Reads and applies the schema files in order. Throws SchemaError for a file Postgres would
     * refuse.
     */
    static async load(
        sources: SchemaSource[],
        options: LoadOptions = {}
    ): Promise<Schema> {
        await loadModule();
        const root = options.root ?? process.cwd();
        const cat = new StaticCatalog();
        for (const source of sources) {
            if (typeof source === 'string') {
                applySql(
                    cat,
                    readFileSync(source, 'utf8'),
                    relative(root, source)
                );
            } else {
                applySql(cat, source.sql, source.file);
            }
        }
        if (cat.searchPath.length === 0) {
            // pg_dump's files empty it for their own session; the application's has a path.
            cat.warnings.push({
                message:
                    'the schema files leave search_path empty (as pg_dump does); statements are typed with search_path public'
            });
            cat.setSearchPath(['public']);
        }
        return new Schema(cat);
    }

    /** The Postgres version whose built-in catalog the typer resolves against. */
    get postgresVersion(): string {
        return this.catalog.postgresVersion;
    }

    /** What the catalog could not follow in the schema files. */
    get warnings(): Warning[] {
        return this.catalog.warnings;
    }

    /**
     * Why the schema files cannot be followed to the end, if they cannot: a DO block that may run
     * DDL. The static typer then gives up on every statement, since its catalog may be wrong, and
     * the statements are Postgres' to type.
     */
    get unfollowed(): Warning | undefined {
        return this.catalog.unfollowed;
    }

    /** One statement's types, or the error Postgres would report, or a give-up. */
    type(sql: string): Typing {
        let stmts;
        if (sql.trim() === '') {
            // An empty statement: Postgres takes it, and it returns nothing.
            return {
                kind: 'typed',
                columns: [],
                params: [],
                cardinality: 'none'
            };
        }
        try {
            stmts = parseSync(sql).stmts ?? [];
        } catch (e) {
            const err = e as {
                message: string;
                sqlDetails?: { cursorPosition?: number };
            };
            const at = err.sqlDetails?.cursorPosition;
            return {
                kind: 'error',
                message: err.message,
                syntax: true,
                ...(at != null && { position: at + 1 })
            };
        }
        if (stmts.length === 0) {
            // An empty statement: Postgres takes it, and it returns nothing.
            return {
                kind: 'typed',
                columns: [],
                params: [],
                cardinality: 'none'
            };
        }
        const first = stmts[0];
        if (stmts.length !== 1 || first == null) {
            return {
                kind: 'error',
                message:
                    'cannot insert multiple commands into a prepared statement',
                // Raised by Postgres once the text has parsed, in exec_parse_message
                syntax: false
            };
        }
        if (this.catalog.unfollowed != null) {
            return { kind: 'gave-up', reason: this.catalog.unfollowed.message };
        }
        try {
            let inferred = new Inferrer(this.catalog).statement(first.stmt);
            // A parameter that may be NULL (`coalesce($1, x)`, `$1 is null`) makes what is
            // computed from it nullable, wherever in the statement that is: read it again
            // knowing which those are, until no more turn up.
            // Each pass but the last finds at least one more, so there are no more passes than
            // parameters.
            let nullable = new Set<number>();
            for (let pass = 0; pass <= inferred.params.length; pass++) {
                const found = new Set(
                    inferred.params.flatMap((p, i) =>
                        p.nullable ? [i + 1] : []
                    )
                );
                if (found.size === nullable.size) {
                    break;
                }
                nullable = found;
                inferred = new Inferrer(this.catalog, nullable).statement(
                    first.stmt
                );
            }
            return {
                kind: 'typed',
                columns: inferred.columns.map(c => ({
                    name: c.name,
                    type: this.sqlType(c.type),
                    nullable: c.nullable,
                    ...(c.json != null &&
                        c.json.kind !== 'unknown' &&
                        isJsonType(this.catalog, c.type) && { json: c.json })
                })),
                params: inferred.params.map(p => ({
                    type: this.sqlType(p.type),
                    nullable: p.nullable
                })),
                cardinality: inferred.cardinality
            };
        } catch (e) {
            if (e instanceof SqlError) {
                return {
                    kind: 'error',
                    message: e.message,
                    syntax: false,
                    ...(e.location != null && {
                        position: charPosition(sql, e.location)
                    })
                };
            }
            if (e instanceof NoArrayType) {
                return {
                    kind: 'error',
                    message: `could not find array type for data type ${displayType(this.catalog, e.oid)}`,
                    syntax: false
                };
            }
            if (e instanceof GiveUp) {
                return { kind: 'gave-up', reason: e.message };
            }
            // A failure of the typer's own is no answer about the statement: give up on it.
            return {
                kind: 'gave-up',
                reason: `internal error: ${e instanceof Error ? e.message : String(e)}`
            };
        }
    }

    /** A type of the catalog as plain data. */
    sqlType(oid: number): SqlType {
        return toSqlType(this.catalog, oid, 0);
    }
}

/** Loads the schema files and types one statement. */
export async function typeStatement(
    sources: SchemaSource[],
    sql: string,
    options?: LoadOptions
): Promise<Typing> {
    const schema = await Schema.load(sources, options);
    return schema.type(sql);
}

const kinds: Record<TypeKind, SqlType['kind']> = {
    b: 'base',
    c: 'composite',
    d: 'domain',
    e: 'enum',
    p: 'pseudo',
    r: 'range',
    m: 'multirange'
};

function toSqlType(cat: StaticCatalog, oid: number, depth: number): SqlType {
    const t = cat.type(oid);
    if (t == null || depth > 8) {
        return {
            name: `oid:${oid}`,
            schema: '',
            kind: 'pseudo',
            category: 'X'
        };
    }
    const isArray = t.category === 'A' && t.elem !== 0;
    const out: SqlType = {
        name: t.name,
        schema: t.schema,
        kind: isArray ? 'array' : kinds[t.kind],
        category: t.category
    };
    if (isArray) {
        out.element = toSqlType(cat, t.elem, depth + 1);
    }
    if (t.kind === 'd') {
        out.base = toSqlType(cat, t.base, depth + 1);
    }
    if ((t.kind === 'r' || t.kind === 'm') && t.subtype != null) {
        out.subtype = toSqlType(cat, t.subtype, depth + 1);
    }
    if (t.kind === 'e') {
        out.labels = [...t.labels];
    }
    if (t.opaque) {
        out.opaque = true;
    }
    return out;
}

/** libpg-query reports byte offsets; Postgres reports 1-based character positions. */
function charPosition(text: string, byteOffset: number): number {
    return (
        Buffer.from(text, 'utf8').subarray(0, byteOffset).toString('utf8')
            .length + 1
    );
}
