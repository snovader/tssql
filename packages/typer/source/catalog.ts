// A model of the Postgres catalog built without a database: pg_catalog's own types, ranges,
// casts, functions and operators come from builtins.json (dumped from PGlite once, see
// scripts/dump-builtins.ts); the project's schemas, tables, views, types and functions come from
// its DDL (see ddl.ts).
import { readFileSync } from 'node:fs';
import type { NameStem, OtherNames } from './names.ts';

/** A type with no array type over it, which Postgres reports as an error: an array type's own. */
export class NoArrayType extends Error {
    readonly oid: number;

    constructor(oid: number) {
        super(`no array type over type ${oid}`);
        this.oid = oid;
    }
}

export const OID = {
    bool: 16,
    bytea: 17,
    char: 18,
    name: 19,
    int8: 20,
    int2: 21,
    int4: 23,
    int2vector: 22,
    oidvector: 30,
    text: 25,
    oid: 26,
    tid: 27,
    xid: 28,
    cid: 29,
    json: 114,
    float4: 700,
    float8: 701,
    path: 602,
    unknown: 705,
    bpchar: 1042,
    varchar: 1043,
    date: 1082,
    time: 1083,
    timestamp: 1114,
    timestamptz: 1184,
    interval: 1186,
    timetz: 1266,
    inet: 869,
    cidr: 650,
    macaddr: 829,
    bit: 1560,
    varbit: 1562,
    numeric: 1700,
    record: 2249,
    cstring: 2275,
    any: 2276,
    anyarray: 2277,
    void: 2278,
    trigger: 2279,
    internal: 2281,
    anyelement: 2283,
    anynonarray: 2776,
    uuid: 2950,
    anyenum: 3500,
    jsonb: 3802,
    anyrange: 3831,
    anymultirange: 4537,
    anycompatiblemultirange: 4538,
    anycompatible: 5077,
    anycompatiblearray: 5078,
    anycompatiblenonarray: 5079,
    anycompatiblerange: 5080
} as const;

/** pg_type.typtype: b base, c composite, d domain, e enum, p pseudo, r range, m multirange. */
export type TypeKind = 'b' | 'c' | 'd' | 'e' | 'p' | 'r' | 'm';

export interface PgType {
    oid: number;
    name: string;
    schema: string;
    kind: TypeKind;
    /** pg_type.typcategory: A array, B boolean, N numeric, S string, D datetime, U user, ... */
    category: string;
    preferred: boolean;
    /** The element type of an array, else 0. */
    elem: number;
    /** The array type over this one, else 0. */
    array: number;
    /** The base type of a domain, else 0. */
    base: number;
    /** An enum's labels, in order. */
    labels: string[];
    /** A domain declared NOT NULL. */
    notNull?: boolean;
    /** A composite type's attributes. */
    columns?: Column[];
    /** A range's subtype, a multirange's range. */
    subtype?: number;
    /** A range's multirange. */
    multirange?: number;
    /** Named in the DDL but defined nowhere it could see (an extension's type, say). */
    opaque?: boolean;
}

/** pg_proc.prokind, with ordered-set (o) and hypothetical-set (h) aggregates told apart. */
export type ProcKind = 'f' | 'a' | 'w' | 'o' | 'h';

export interface Proc {
    name: string;
    schema: string;
    args: number[];
    ret: number;
    retset: boolean;
    strict: boolean;
    kind: ProcKind;
    /** The element type of a VARIADIC last argument, else 0. */
    variadic: number;
    ndefaults: number;
    /** An ordered-set aggregate's direct arguments, which come before its WITHIN GROUP ones. */
    ndirect: number;
    /** The input arguments' names, for named notation; '' where an argument has none. */
    argnames?: string[];
    /** Columns of a function that returns a record through OUT parameters or RETURNS TABLE. */
    out?: Array<{ name: string; type: number }>;
    /** The name of a function's single OUT parameter, which names its column in FROM. */
    outName?: string;
}

export interface Operator {
    name: string;
    kind: string;
    left: number;
    right: number;
    result: number;
    code: string;
    /** An operator of the schema's own: what its function returns is not followed. */
    user?: boolean;
}

export interface Column {
    name: string;
    type: number;
    notNull: boolean;
    hasDefault: boolean;
    generated?: 'stored' | 'virtual';
    identity?: boolean;
    /** GENERATED ALWAYS AS IDENTITY: INSERT takes no value for it but with OVERRIDING SYSTEM VALUE. */
    identityAlways?: boolean;
    /** NOT NULL only because its generation expression never is: no constraint says so. */
    derivedNotNull?: boolean;
    /** The name of the column's NOT NULL constraint, which DROP CONSTRAINT may name. */
    notNullName?: string;
    /**
     * Postgres chose the NOT NULL constraint's name, where something the catalog doesn't follow
     * may have taken `notNullName` first: the constraint is named one of the stem's names.
     */
    notNullUnsure?: NameStem;
    /**
     * The NOT NULL constraint is the parents' alone: dropping a parent's drops it. One the table
     * declares itself as well stays.
     */
    notNullInherited?: boolean;
    /** NOT NULL NO INHERIT: the constraint is the table's alone, and no child takes it. */
    notNullNoInherit?: boolean;
    /**
     * The name of a NOT NULL ... NOT VALID constraint, which leaves the column nullable, since
     * the rows already there may hold NULLs. SET NOT NULL validates it under this name. The
     * catalog may not have seen it go, so that constraint is unsure of its name.
     */
    notNullInvalid?: string;
    /**
     * The column is there only for a parent's: dropped from the parent, it is dropped here. One
     * the table also declares itself stays.
     */
    inherited?: boolean;
}

export interface Key {
    name: string;
    columns: string[];
    /** INCLUDE columns: they make no key, but they name its index, and dropping one drops it. */
    include?: string[];
    primary: boolean;
    /** A unique index that is no constraint: ON CONFLICT ON CONSTRAINT cannot name it. */
    index?: boolean;
    /**
     * DEFERRABLE, whether initially deferred or not: SET CONSTRAINTS can defer it to the commit,
     * and until then a transaction may hold rows that break it. It pins no row, makes no column
     * functionally dependent, and no foreign key can reference it.
     */
    deferrable?: boolean;
    /**
     * Immediate as far as the catalog knows, but a transaction may hold rows that break it, so it
     * pins no row. A partition's deferrable key stands in for it: Postgres attaches the
     * partition's index to it as it is. Or a deferrable USING INDEX that the typer gave up on may
     * have made its index a deferrable constraint. It is a key in every other way, and a foreign
     * key can reference it.
     */
    mayDefer?: boolean;
    /**
     * The names that its index has for its columns, INCLUDE columns too, where a column was
     * renamed since: RENAME COLUMN leaves an index's own names, and Postgres names a copy of
     * the index by them.
     */
    indexColumns?: string[];
    /**
     * Postgres chose the name, where something the catalog doesn't follow may have taken `name`
     * first: the key is named one of the stem's names that the catalog doesn't know taken.
     */
    unsure?: NameStem;
}

export interface ForeignKey {
    name: string;
    columns: string[];
    /** The table it references, by its name now, and the schema that has it. */
    table: string;
    tableSchema: string;
    /** The columns it references, by their names now: a primary key's where it named none. */
    refColumns: string[];
    /**
     * Postgres chose the name, where something the catalog doesn't follow may have taken `name`
     * first: the foreign key is named one of the stem's names that the catalog doesn't know taken.
     */
    unsure?: NameStem;
}

/** A write that triggers and rules are defined on. */
export type WriteEvent = 'insert' | 'update' | 'delete';

/** A trigger, as far as it can change which rows a write returns, or what they hold. */
export interface Trigger {
    name: string;
    /** FOR EACH ROW: Postgres clones such a trigger into a partitioned table's partitions. */
    row: boolean;
    /** The writes it runs before, row by row, where it may skip the row or change it. */
    before: WriteEvent[];
    /** Not DISABLEd. A trigger enabled for REPLICA only counts, since a session can be one. */
    enabled: boolean;
    /** Postgres' clone of the partitioned table's trigger of the same name. */
    clone?: true;
}

/** A rule, which may rewrite a write into other statements. */
export interface Rule {
    name: string;
    event: WriteEvent;
    /** DO INSTEAD, rather than DO ALSO. */
    instead: boolean;
    enabled: boolean;
}

export interface Relation {
    schema: string;
    name: string;
    kind: 'table' | 'view' | 'matview' | 'composite';
    columns: Column[];
    /**
     * The primary key, then every UNIQUE constraint and unique index without a predicate,
     * deferrable ones included.
     */
    keys: Key[];
    /**
     * It has indexes that the catalog leaves out. LIKE ... INCLUDING INDEXES copies them, and a
     * partition takes them, under names that the catalog can't tell.
     */
    otherIndexes?: boolean;
    foreignKeys: ForeignKey[];
    /** Relations a view or materialized view reads, as `schema.name`. */
    dependsOn: string[];
    /**
     * Why the static typer could not type this view's query: statements that read it give up,
     * for Postgres to answer.
     */
    untyped?: string;
    /** Tables that inherit from this one, or are its partitions: its ALTERs reach them. */
    children?: Relation[];
    /** A partition of its parent, and not a table that inherits: dropped with its parent. */
    partition?: boolean;
    /** A view's query, and the search_path it was created under, to see what it depends on. */
    definition?: { query: unknown; aliases: string[]; searchPath: string[] };
    /** Its triggers, with those Postgres cloned into it from its partitioned table. */
    triggers?: Trigger[];
    /** Its rules on INSERT, UPDATE and DELETE. */
    rules?: Rule[];
}

export interface Warning {
    file?: string;
    message: string;
}

/** Postgres' own types, casts, functions and operators, from builtins.json. */
export interface Builtins {
    version: string;
    types: Map<number, PgType>;
    typeNames: Map<string, number>;
    casts: Map<number, Map<number, string>>;
    procs: Map<string, Proc[]>;
    operators: Map<string, Operator[]>;
}

type RawType = [
    number,
    string,
    TypeKind,
    string,
    boolean,
    number,
    number,
    number
];
type RawProc = [
    string,
    number[] | null,
    number,
    boolean,
    boolean,
    ProcKind,
    number,
    number,
    number,
    string[] | null,
    Array<[string, number]> | null
];

interface RawBuiltins {
    postgres: string;
    types: RawType[];
    ranges: Array<[number, number, number]>;
    casts: Array<[number, number, string]>;
    procs: RawProc[];
    operators: Array<[string, string, number, number, number, string]>;
}

let builtins: Builtins | undefined;

/** builtins.json, read once, on first need. */
export function loadBuiltins(): Builtins {
    if (builtins != null) {
        return builtins;
    }
    const raw = JSON.parse(
        readFileSync(new URL('builtins.json', import.meta.url), 'utf8')
    ) as RawBuiltins;
    const types = new Map<number, PgType>();
    for (const [
        oid,
        name,
        kind,
        category,
        preferred,
        elem,
        array,
        base
    ] of raw.types) {
        types.set(oid, {
            oid,
            name,
            schema: 'pg_catalog',
            kind,
            category,
            preferred,
            elem,
            array,
            base,
            labels: []
        });
    }
    for (const [range, subtype, multirange] of raw.ranges) {
        const r = types.get(range);
        const m = types.get(multirange);
        if (r != null) {
            r.subtype = subtype;
            r.multirange = multirange;
        }
        if (m != null) {
            m.subtype = range;
        }
    }
    const typeNames = new Map([...types.values()].map(t => [t.name, t.oid]));
    const casts = new Map<number, Map<number, string>>();
    for (const [source, target, context] of raw.casts) {
        let map = casts.get(source);
        if (map == null) {
            map = new Map();
            casts.set(source, map);
        }
        map.set(target, context);
    }
    const procs = new Map<string, Proc[]>();
    for (const row of raw.procs) {
        const [
            name,
            args,
            ret,
            retset,
            strict,
            kind,
            variadic,
            ndefaults,
            ndirect
        ] = row;
        const [, , , , , , , , , argnames, outs] = row;
        const proc: Proc = {
            name,
            schema: 'pg_catalog',
            args: args ?? [],
            ret,
            retset,
            strict,
            kind,
            variadic,
            ndefaults,
            ndirect,
            ...(argnames !== null && { argnames }),
            ...(outs !== null && outFields(ret, outs))
        };
        const list = procs.get(name) ?? [];
        list.push(proc);
        procs.set(name, list);
    }
    const operators = new Map<string, Operator[]>();
    for (const [name, kind, left, right, result, code] of raw.operators) {
        const list = operators.get(name) ?? [];
        list.push({ name, kind, left, right, result, code });
        operators.set(name, list);
    }
    builtins = {
        version: raw.postgres,
        types,
        typeNames,
        casts,
        procs,
        operators
    };
    return builtins;
}

export class StaticCatalog {
    readonly postgresVersion: string;

    readonly relations = new Map<string, Relation>();
    readonly schemas = new Set(['public', 'pg_catalog']);
    readonly extensions = new Set<string>();
    readonly warnings: Warning[] = [];
    /**
     * By schema, the names of what the catalog doesn't follow. A DROP leaves them: they stay
     * maybe taken.
     */
    readonly otherNames = new Map<string, OtherNames>();
    /**
     * Each name that a key, a foreign key or a NOT NULL constraint has been given, in any schema,
     * and kept after it goes: a name that isn't here is none of theirs. It spares a default
     * name a look through every relation.
     */
    readonly namesGiven = new Set<string>();

    /** Replaced, never changed, when the schema adds a cast: a snapshot keeps the map it saw. */
    #casts: Map<number, Map<number, string>>;
    /** Replaced, never changed, when the schema adds an operator. */
    #operators: Map<string, Operator[]>;
    #unfollowed: Warning | undefined;
    #searchPath = ['public'];
    /** The session's search_path while a SET LOCAL holds; restored at the transaction's end. */
    #sessionPath: string[] | undefined;
    #inTransaction = false;
    /** The functions, aggregates and operators that the schema files define in a form not followed */
    readonly #skipped = new Set<string>();

    readonly #builtinTypes: Map<number, PgType>;
    readonly #builtinTypeNames: Map<string, number>;
    readonly #builtinProcs: Map<string, Proc[]>;
    readonly #types = new Map<number, PgType>();
    readonly #typeNames = new Map<string, number>();
    readonly #procs = new Map<string, Proc[]>();
    #nextOid = 1_000_000;

    constructor() {
        const b = loadBuiltins();
        this.postgresVersion = b.version;
        this.#builtinTypes = b.types;
        this.#builtinTypeNames = b.typeNames;
        this.#casts = b.casts;
        this.#builtinProcs = b.procs;
        this.#operators = b.operators;
    }

    /** pg_cast: source type, target type, context. */
    get casts(): Map<number, Map<number, string>> {
        return this.#casts;
    }

    /** pg_operator by name. */
    get operators(): Map<string, Operator[]> {
        return this.#operators;
    }

    /**
     * Why the schema files cannot be followed to the end (a DO block that runs DDL), and where:
     * statements are then not typed statically, because the catalog may be wrong.
     */
    get unfollowed(): Warning | undefined {
        return this.#unfollowed;
    }

    /** The schema files can't be followed from here on. The first reason stands. */
    markUnfollowed(message: string): void {
        this.#unfollowed ??= { message };
    }

    /** Names the file that left the schema files unfollowed, where none is named yet. */
    locateUnfollowed(file: string | undefined): void {
        if (this.#unfollowed != null) {
            this.#unfollowed.file ??= file;
        }
    }

    get searchPath(): string[] {
        return this.#searchPath;
    }

    /** SET search_path: a session's for good, a SET LOCAL's until the transaction ends. */
    setSearchPath(path: string[], local = false): void {
        if (local) {
            if (!this.#inTransaction) {
                // Outside a transaction block, SET LOCAL does nothing.
                return;
            }
            this.#sessionPath ??= this.#searchPath;
        } else if (this.#sessionPath != null) {
            this.#sessionPath = path;
        }
        this.#searchPath = path;
    }

    /** Runs work under another search_path, and puts back the one that it found. */
    withSearchPath<T>(path: string[], work: () => T): T {
        const found = this.#searchPath;
        this.#searchPath = path;
        try {
            return work();
        } finally {
            this.#searchPath = found;
        }
    }

    /**
     * A function, an aggregate or an operator that the schema files define in a form that the
     * catalog doesn't follow. A statement that uses the name gives up: the catalog can't say
     * what it means there, and another of the name would be a guess. A rollback doesn't forget
     * it, which costs a give-up where Postgres would report an error.
     */
    skip(name: string): void {
        this.#skipped.add(name);
    }

    isSkipped(name: string): boolean {
        return this.#skipped.has(name);
    }

    beginTransaction(): void {
        this.#inTransaction = true;
    }

    /** COMMIT or ROLLBACK: a SET LOCAL's search_path ends with the transaction. */
    endTransaction(): void {
        this.#inTransaction = false;
        if (this.#sessionPath != null) {
            this.#searchPath = this.#sessionPath;
            this.#sessionPath = undefined;
        }
    }

    type(oid: number): PgType | undefined {
        return this.#builtinTypes.get(oid) ?? this.#types.get(oid);
    }

    /** Whether a type is Postgres' own, rather than the schema files' or an extension's. */
    isBuiltinType(oid: number): boolean {
        return this.#builtinTypes.has(oid);
    }

    /** The type behind a domain, through domains over domains. */
    baseType(oid: number): number {
        let t = this.type(oid);
        while (t?.kind === 'd') {
            t = this.type(t.base);
        }
        return t?.oid ?? oid;
    }

    isArray(oid: number): boolean {
        const t = this.type(this.baseType(oid));
        return t != null && t.category === 'A' && t.elem !== 0;
    }

    /** The array type over a type; throws NoArrayType for a type with none (an array's, say). */
    arrayOf(oid: number): number {
        const t = this.type(oid);
        if (t != null && t.array !== 0) {
            return t.array;
        }
        throw new NoArrayType(oid);
    }

    elementOf(oid: number): number {
        return this.type(this.baseType(oid))?.elem ?? 0;
    }

    /** A range's subtype, or a multirange's range's subtype; 0 for anything else. */
    rangeSubtype(oid: number): number {
        const t = this.type(this.baseType(oid));
        if (t?.kind === 'r') {
            return t.subtype ?? 0;
        }
        if (t?.kind === 'm') {
            return this.rangeSubtype(t.subtype ?? 0);
        }
        return 0;
    }

    /** The range type over a subtype, when exactly one exists. */
    rangeOver(subtype: number): number | undefined {
        const found = [...this.#allTypes()].filter(
            t => t.kind === 'r' && t.subtype === subtype
        );
        return found.length === 1 ? found[0]?.oid : undefined;
    }

    /** A range's multirange, or a multirange's range. */
    rangePartner(oid: number): number | undefined {
        const t = this.type(this.baseType(oid));
        return t?.kind === 'r'
            ? t.multirange
            : t?.kind === 'm'
              ? t.subtype
              : undefined;
    }

    typeName(oid: number): string {
        return this.type(oid)?.name ?? `oid:${oid}`;
    }

    /** A type a statement names, with the search path; pg_catalog comes first, as in Postgres. */
    lookupType(names: string[]): number | undefined {
        const name = names.at(-1);
        if (name == null) {
            return undefined;
        }
        if (names.length >= 2) {
            const schema = names.at(-2);
            if (schema === 'pg_catalog') {
                return this.#builtinTypeNames.get(name);
            }
            return this.#typeNames.get(`${schema}.${name}`);
        }
        return (
            this.#builtinTypeNames.get(name) ??
            this.searchPath
                .map(s => this.#typeNames.get(`${s}.${name}`))
                .find(o => o != null)
        );
    }

    /** Adds a type, and the array type over it as Postgres does for every type it creates. */
    addType(
        t: Omit<PgType, 'oid' | 'array' | 'labels' | 'preferred'> &
            Partial<Pick<PgType, 'labels' | 'preferred'>>
    ): PgType {
        const oid = this.#nextOid++;
        const array = this.#nextOid++;
        const type: PgType = { labels: [], preferred: false, ...t, oid, array };
        this.#types.set(oid, type);
        this.#types.set(array, {
            oid: array,
            name: `_${t.name}`,
            schema: t.schema,
            kind: 'b',
            category: 'A',
            preferred: false,
            elem: oid,
            array: 0,
            base: 0,
            labels: []
        });
        this.#typeNames.set(`${t.schema}.${t.name}`, oid);
        this.#typeNames.set(`${t.schema}._${t.name}`, array);
        return type;
    }

    dropType(schema: string, name: string): boolean {
        const oid = this.#typeNames.get(`${schema}.${name}`);
        const t = oid == null ? undefined : this.#types.get(oid);
        if (oid == null || t == null) {
            return false;
        }
        this.#types.delete(oid);
        this.#types.delete(t.array);
        this.#typeNames.delete(`${schema}.${name}`);
        this.#typeNames.delete(`${schema}._${name}`);
        return true;
    }

    /** Renames a type, or moves it to another schema; its OID, and so its columns, stay. */
    renameType(
        schema: string,
        name: string,
        to: string,
        toSchema = schema
    ): boolean {
        const oid = this.#typeNames.get(`${schema}.${name}`);
        const t = oid == null ? undefined : this.#types.get(oid);
        if (oid == null || t == null) {
            return false;
        }
        const arr = this.#types.get(t.array);
        t.name = to;
        t.schema = toSchema;
        if (arr != null) {
            arr.name = `_${to}`;
            arr.schema = toSchema;
        }
        this.#typeNames.delete(`${schema}.${name}`);
        this.#typeNames.delete(`${schema}._${name}`);
        this.#typeNames.set(`${toSchema}.${to}`, oid);
        this.#typeNames.set(`${toSchema}._${to}`, t.array);
        return true;
    }

    /** The types the schema files made, array types left out. */
    userTypes(): PgType[] {
        return [...this.#types.values()].filter(
            t => !(t.category === 'A' && t.elem !== 0)
        );
    }

    /** The functions the schema files made. */
    userProcs(): Proc[] {
        return [...this.#procs.values()].flat();
    }

    /** Drops the schema files' functions that match. */
    removeProcs(match: (p: Proc) => boolean): void {
        for (const [name, list] of this.#procs) {
            this.#procs.set(
                name,
                list.filter(p => !match(p))
            );
        }
    }

    /** CREATE OPERATOR: the built-in operators are shared, so the map is copied. */
    addOperator(op: Operator): void {
        const operators = new Map(this.#operators);
        operators.set(op.name, [op, ...(operators.get(op.name) ?? [])]);
        this.#operators = operators;
    }

    /** CREATE CAST. */
    addCast(source: number, target: number, context: string): void {
        const casts = new Map(this.#casts);
        casts.set(source, new Map(casts.get(source)).set(target, context));
        this.#casts = casts;
    }

    /** The schema files' function of exactly these argument types. */
    findProc(schema: string, name: string, args: number[]): Proc | undefined {
        return (this.#procs.get(name) ?? []).find(
            p => p.schema === schema && sameArgs(p.args, args)
        );
    }

    /**
     * The catalog as it stands, to come back to: what a ROLLBACK in a schema file undoes. The
     * returned function restores it, and may be called more than once.
     */
    snapshot(): () => void {
        const take = (): {
            relations: Map<string, Relation>;
            schemas: Set<string>;
            extensions: Set<string>;
            otherNames: Map<string, OtherNames>;
            types: Map<number, PgType>;
            typeNames: Map<string, number>;
            procs: Map<string, Proc[]>;
            nextOid: number;
            searchPath: string[];
            sessionPath: string[] | undefined;
        } =>
            // One clone of everything, so that what relations and types share stays shared.
            structuredClone({
                relations: this.relations,
                schemas: this.schemas,
                extensions: this.extensions,
                otherNames: this.otherNames,
                types: this.#types,
                typeNames: this.#typeNames,
                procs: this.#procs,
                nextOid: this.#nextOid,
                searchPath: this.#searchPath,
                sessionPath: this.#sessionPath
            });
        const refill = <K, V>(into: Map<K, V>, from: Map<K, V>): void => {
            into.clear();
            for (const [k, v] of from) {
                into.set(k, v);
            }
        };
        const saved = take();
        const { operators, casts } = this;
        return () => {
            this.#operators = operators;
            this.#casts = casts;
            const state = structuredClone(saved);
            refill(this.relations, state.relations);
            refill(this.#types, state.types);
            refill(this.#typeNames, state.typeNames);
            refill(this.#procs, state.procs);
            this.schemas.clear();
            for (const name of state.schemas) {
                this.schemas.add(name);
            }
            this.extensions.clear();
            for (const name of state.extensions) {
                this.extensions.add(name);
            }
            refill(this.otherNames, state.otherNames);
            this.#nextOid = state.nextOid;
            this.#searchPath = state.searchPath;
            this.#sessionPath = state.sessionPath;
        };
    }

    /** The functions a call may mean: the schema's own on the search path, then pg_catalog's. */
    procs(names: string[]): Proc[] {
        const name = names.at(-1) ?? '';
        const schema = names.length >= 2 ? names.at(-2) : undefined;
        const builtin =
            schema != null && schema !== 'pg_catalog'
                ? []
                : (this.#builtinProcs.get(name) ?? []);
        const user = (this.#procs.get(name) ?? []).filter(p =>
            schema == null
                ? this.searchPath.includes(p.schema)
                : p.schema === schema
        );
        return [...user, ...builtin];
    }

    /**
     * Whether a call of a function by the name can only mean one of pg_catalog's: the schema
     * files made no function of that name. Not for a CALL: the catalog records no procedures.
     */
    isBuiltinProc(names: string[]): boolean {
        const name = names.at(-1) ?? '';
        const schema = names.length >= 2 ? names.at(-2) : 'pg_catalog';
        return (
            schema === 'pg_catalog' &&
            this.#builtinProcs.has(name) &&
            !this.#procs.has(name)
        );
    }

    addProc(p: Proc, replace: boolean): void {
        const list = (this.#procs.get(p.name) ?? []).filter(
            q => !(replace && q.schema === p.schema && sameArgs(q.args, p.args))
        );
        list.push(p);
        this.#procs.set(p.name, list);
    }

    dropProc(schema: string, name: string, args?: number[]): void {
        const list = this.#procs.get(name) ?? [];
        this.#procs.set(
            name,
            list.filter(
                p => !(p.schema === schema && (!args || sameArgs(p.args, args)))
            )
        );
    }

    /** A relation a statement names, with the search path. */
    relation(name: string, schema?: string): Relation | undefined {
        if (schema != null) {
            return this.relations.get(`${schema}.${name}`);
        }
        // Temporary tables come first, as pg_temp does on every search path.
        for (const s of ['pg_temp', ...this.searchPath]) {
            const r = this.relations.get(`${s}.${name}`);
            if (r != null) {
                return r;
            }
        }
        return undefined;
    }

    /**
     * Where an unqualified CREATE puts things: the first schema of the search path that exists.
     * A path may name schemas that are not there (dropped, or never made), which are skipped.
     */
    get creationSchema(): string {
        return (
            this.searchPath.find(s => this.schemas.has(s)) ??
            this.searchPath[0] ??
            'public'
        );
    }

    *#allTypes(): Iterable<PgType> {
        yield* this.#builtinTypes.values();
        yield* this.#types.values();
    }
}

/** A record's OUT columns, or the name of a single OUT parameter. */
function outFields(
    ret: number,
    outs: Array<[string, number]>
): Pick<Proc, 'out' | 'outName'> {
    if (ret === OID.record) {
        return { out: outs.map(([name, type]) => ({ name, type })) };
    }
    const name = outs.length === 1 ? outs[0]?.[0] : undefined;
    return name == null || name === '' ? {} : { outName: name };
}

function sameArgs(a: number[], b: number[]): boolean {
    return a.length === b.length && a.every((x, i) => x === b[i]);
}
