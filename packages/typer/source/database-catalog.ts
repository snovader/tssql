// What typing a described statement reads from a database's catalog: the types that the describe
// names by OID, as the plain data that render.ts renders, and for the analysis of what can be NULL
// (nullability.ts) tables' columns, what may change the rows an UPDATE returns, and which functions
// and operators the database defines beyond Postgres' own. It is the one reader of pg_type: PGlite
// and a database behind any client are read through the same queries, which take and return no
// arrays, since not every client decodes one. Answers are cached for the life of the catalog,
// since a project's statements are typed against one schema; a schema change made while it lives
// is not seen.
import type { SqlType } from './typer.ts';

/** Runs a query and gives its rows as objects, whose shape the query decides. */
export type Query = (text: string, values: unknown[]) => Promise<unknown[]>;

export interface TableColumn {
    name: string;
    attnum: number;
    notNull: boolean;
    /** pg_attribute.atttypid: a domain's own OID, not its base type's. */
    type: number;
    /** Stored or virtual: Postgres computes it from the row's other columns. */
    generated: boolean;
}

export interface Table {
    oid: number;
    name: string;
    columns: TableColumn[];
    /**
     * A BEFORE UPDATE row trigger on it, or on a table that inherits from it: the trigger may
     * change any column of the new row, but to break NOT NULL.
     */
    updateTrigger: boolean;
    /** A rule other than a view's: it may replace what a write to the table returns. */
    rules: boolean;
}

/** What a type's values are: the type, or for a domain the type under it, through domains. */
export interface BaseType {
    oid: number;
    /** pg_type.typtype: b base, c composite, e enum, p pseudo, r range, m multirange. */
    kind: string;
    /** pg_type.typcategory. */
    category: string;
}

/** A function or operator that the schema or an extension defines, by its name. */
export interface UserDefined {
    /** Every function and operator of the name is strict: NULL for a NULL argument. */
    strict: boolean;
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

/** pg_type.typtype as the kind of an SqlType; an array is told by its category instead. */
export const sqlTypeKind = (typtype: string): SqlType['kind'] =>
    kinds[typtype] ?? 'base';

/** How deep a type is followed into its elements and bases: a guard against a cycle in the data. */
const maxDepth = 8;

interface TypeRow {
    oid: number;
    name: string;
    schema: string;
    kind: string;
    category: string;
    /** An array's element type, else 0. */
    elem: number;
    /** A domain's base type, else 0. */
    base: number;
    /** A range's subtype or a multirange's range, else 0. */
    subtype: number;
    /** An enum's labels, in order. */
    labels: string[];
}

interface ColumnRow {
    oid: number;
    relname: string;
    attname: string;
    attnum: number;
    attnotnull: boolean;
    type: number;
    generated: boolean;
    rules: boolean;
}

export class DatabaseCatalog {
    readonly #query: Query;
    readonly #tables = new Map<number, Table | undefined>();
    readonly #names = new Map<string, number | undefined>();
    readonly #userDefined = new Map<string, UserDefined | undefined>();
    readonly #types = new Map<number, TypeRow | undefined>();
    readonly #sqlTypes = new Map<number, SqlType>();

    constructor(query: Query) {
        this.#query = query;
    }

    /** Loads the tables; `table()` answers for them afterwards. */
    async loadTables(oids: Iterable<number>): Promise<void> {
        const wanted = [...new Set(oids)].filter(
            oid => oid !== 0 && !this.#tables.has(oid)
        );
        if (wanted.length === 0) {
            return;
        }
        const rows = (await this.#query(
            `select c.oid::int as oid, c.relname, a.attname, a.attnum::int as attnum, a.attnotnull,
                a.atttypid::int as type, a.attgenerated <> '' as generated,
                exists (select from pg_rewrite r where r.ev_class = c.oid and r.rulename <> '_RETURN') as rules
            from pg_class c join pg_attribute a on a.attrelid = c.oid
            where c.oid = any($1::int[]) and a.attnum > 0 and not a.attisdropped
            order by c.oid, a.attnum`,
            [oidList(wanted)]
        )) as ColumnRow[];
        const triggered = await this.#updateTriggers(wanted);
        for (const oid of wanted) {
            const own = rows.filter(r => r.oid === oid);
            const first = own.at(0);
            this.#tables.set(
                oid,
                first && {
                    oid,
                    name: first.relname,
                    columns: own.map(r => ({
                        name: r.attname,
                        attnum: r.attnum,
                        notNull: r.attnotnull,
                        type: r.type,
                        generated: r.generated
                    })),
                    updateTrigger: triggered.has(oid),
                    rules: first.rules
                }
            );
        }
    }

    table(oid: number): Table | undefined {
        return this.#tables.get(oid);
    }

    /** The table a statement names, as the search path resolves it. */
    async tableNamed(
        name: string,
        schema?: string
    ): Promise<Table | undefined> {
        const qualified = (schema ? [schema, name] : [name])
            .map(p => `"${p.replaceAll('"', '""')}"`)
            .join('.');
        if (!this.#names.has(qualified)) {
            const rows = (await this.#query(
                'select to_regclass($1)::oid::int as oid',
                [qualified]
            )) as Array<{ oid: number | null }>;
            this.#names.set(qualified, rows[0]?.oid ?? undefined);
        }
        const oid = this.#names.get(qualified);
        if (oid == null) {
            return undefined;
        }
        await this.loadTables([oid]);
        return this.table(oid);
    }

    /**
     * Loads the types and everything they refer to: elements, domains' bases, ranges' subtypes,
     * multiranges' ranges and enums' labels. `sqlType()` and `baseType()` answer for them
     * afterwards.
     *
     * The types are published together, once everything they refer to is read. Two statements
     * are typed at once where two files are, and one that found an array without its element
     * would get a type that is cut short, which `sqlType()` would keep.
     */
    async loadTypes(oids: Iterable<number>): Promise<void> {
        const loaded = new Map<number, TypeRow | undefined>();
        const missing = (oid: number): boolean =>
            oid !== 0 && !this.#types.has(oid) && !loaded.has(oid);

        let wanted = [...new Set(oids)].filter(missing);
        while (wanted.length > 0) {
            const rows = (await this.#query(
                `select t.oid::int as oid, t.typname::text as name, n.nspname::text as schema,
                    t.typtype::text as kind, t.typcategory::text as category,
                    t.typelem::int as elem, t.typbasetype::int as base,
                    coalesce(r.rngsubtype, 0)::int as subtype
                from pg_type t
                join pg_namespace n on n.oid = t.typnamespace
                left join pg_range r on r.rngtypid = t.oid
                where t.oid = any($1::int[])`,
                [oidList(wanted)]
            )) as Array<Omit<TypeRow, 'labels'>>;
            const labels = await this.#enumLabels(
                rows.filter(r => r.kind === 'e').map(r => r.oid)
            );
            const ranges = await this.#multirangeRanges(
                rows.filter(r => r.kind === 'm').map(r => r.oid)
            );

            for (const row of rows) {
                loaded.set(row.oid, {
                    ...row,
                    subtype: ranges.get(row.oid) ?? row.subtype,
                    labels: labels.get(row.oid) ?? []
                });
            }
            // An OID that the catalog doesn't have would be asked for again with each statement
            for (const oid of wanted) {
                if (!loaded.has(oid)) {
                    loaded.set(oid, undefined);
                }
            }

            const referred = rows.flatMap(r => [r.elem, r.base, r.subtype]);
            wanted = [...new Set([...referred, ...ranges.values()])].filter(
                missing
            );
        }

        // No await from here: a type and what it refers to appear in the same step. One that
        // another call published meanwhile is the same row.
        for (const [oid, row] of loaded) {
            this.#types.set(oid, row);
        }
    }

    /**
     * A loaded type as plain data, with the types it refers to. A type that the catalog doesn't
     * have is a pseudo-type named for its OID, which renders as the text that Postgres sends.
     */
    sqlType(oid: number): SqlType {
        return this.#sqlType(oid, 0);
    }

    /** A loaded type, or for a domain the type under it, through domains. */
    baseType(oid: number): BaseType | undefined {
        let row = this.#types.get(oid);
        for (let depth = 0; row?.kind === 'd' && depth < maxDepth; depth++) {
            row = this.#types.get(row.base);
        }
        return row == null || row.kind === 'd'
            ? undefined
            : { oid: row.oid, kind: row.kind, category: row.category };
    }

    /**
     * Of the names, those that a function or an operator outside pg_catalog has: the schema's
     * own, or an extension's. A call by such a name may resolve to it, whatever builtins.json
     * says of Postgres' own.
     */
    async userDefined(
        names: Iterable<string>
    ): Promise<Map<string, UserDefined>> {
        const all = [...new Set(names)];
        const wanted = all.filter(n => !this.#userDefined.has(n));
        if (wanted.length > 0) {
            const rows = (await this.#query(
                `select p.proname::text as name, p.proisstrict as strict from pg_proc p
                where p.proname = any($1::text[]) and p.pronamespace <> 'pg_catalog'::regnamespace
                union all
                select o.oprname::text, p.proisstrict from pg_operator o join pg_proc p on p.oid = o.oprcode
                where o.oprname = any($1::text[]) and o.oprnamespace <> 'pg_catalog'::regnamespace`,
                [textList(wanted)]
            )) as Array<{ name: string; strict: boolean }>;
            for (const name of wanted) {
                const own = rows.filter(r => r.name === name);
                this.#userDefined.set(
                    name,
                    own.length === 0
                        ? undefined
                        : { strict: own.every(r => r.strict) }
                );
            }
        }
        const out = new Map<string, UserDefined>();
        for (const name of all) {
            const found = this.#userDefined.get(name);
            if (found != null) {
                out.set(name, found);
            }
        }
        return out;
    }

    #sqlType(oid: number, depth: number): SqlType {
        const known = this.#sqlTypes.get(oid);
        if (known != null) {
            return known;
        }
        const row = this.#types.get(oid);
        if (row == null || depth > maxDepth) {
            return {
                name: `oid:${oid}`,
                schema: '',
                kind: 'pseudo',
                category: 'X'
            };
        }

        const isArray = row.category === 'A' && row.elem !== 0;
        const type: SqlType = {
            name: row.name,
            schema: row.schema,
            kind: isArray ? 'array' : sqlTypeKind(row.kind),
            category: row.category
        };
        if (isArray) {
            type.element = this.#sqlType(row.elem, depth + 1);
        }
        if (row.kind === 'd') {
            type.base = this.#sqlType(row.base, depth + 1);
        }
        if (row.subtype !== 0) {
            type.subtype = this.#sqlType(row.subtype, depth + 1);
        }
        if (row.kind === 'e') {
            type.labels = row.labels;
        }
        // Only a whole type is kept: one cut short by the depth would stay cut short
        if (depth === 0) {
            this.#sqlTypes.set(oid, type);
        }
        return type;
    }

    /** Each enum's labels, in the enum's order. */
    async #enumLabels(oids: number[]): Promise<Map<number, string[]>> {
        const labels = new Map<number, string[]>();
        if (oids.length === 0) {
            return labels;
        }
        const rows = (await this.#query(
            `select enumtypid::int as oid, enumlabel::text as label from pg_enum
            where enumtypid = any($1::int[]) order by enumtypid, enumsortorder`,
            [oidList(oids)]
        )) as Array<{ oid: number; label: string }>;
        for (const row of rows) {
            const own = labels.get(row.oid);
            if (own == null) {
                labels.set(row.oid, [row.label]);
            } else {
                own.push(row.label);
            }
        }
        return labels;
    }

    /**
     * Each multirange's range type. pg_range.rngmultitypid came with multiranges, in Postgres 14,
     * so only a catalog that has a multirange is asked for it: Postgres 13 has neither.
     */
    async #multirangeRanges(oids: number[]): Promise<Map<number, number>> {
        if (oids.length === 0) {
            return new Map();
        }
        const rows = (await this.#query(
            `select rngmultitypid::int as oid, rngtypid::int as range from pg_range
            where rngmultitypid = any($1::int[])`,
            [oidList(oids)]
        )) as Array<{ oid: number; range: number }>;
        return new Map(rows.map(r => [r.oid, r.range]));
    }

    /** The tables with a BEFORE UPDATE row trigger on them or on a table that inherits from them. */
    async #updateTriggers(oids: number[]): Promise<Set<number>> {
        // tgtype's bits: ROW 1, BEFORE 2, UPDATE 16
        const rows = (await this.#query(
            `with recursive tree(root, oid) as (
                select c.oid, c.oid from pg_class c where c.oid = any($1::int[])
                union
                select tree.root, i.inhrelid from tree join pg_inherits i on i.inhparent = tree.oid
            )
            select distinct tree.root::int as oid from tree join pg_trigger g on g.tgrelid = tree.oid
            where not g.tgisinternal and (g.tgtype & 19) = 19`,
            [oidList(oids)]
        )) as Array<{ oid: number }>;
        return new Set(rows.map(r => r.oid));
    }
}

/** An int[] parameter as Postgres' own literal, which every client sends as is. */
const oidList = (oids: number[]): string => `{${oids.join(',')}}`;

/** A text[] parameter as Postgres' own literal: each element quoted, its `"` and `\` escaped. */
const textList = (texts: string[]): string =>
    `{${texts.map(t => `"${t.replaceAll(/["\\]/g, '\\$&')}"`).join(',')}}`;
