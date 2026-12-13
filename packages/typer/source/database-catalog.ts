// What the analysis of a described statement (nullability.ts) reads from a database's catalog:
// tables' columns, what may change the rows an UPDATE returns, and which functions and operators
// the database defines beyond Postgres' own. Answers are cached for the life of the catalog, since
// a project's statements are typed against one schema; a schema change made while it lives is not
// seen.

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
    readonly #baseTypes = new Map<number, BaseType | undefined>();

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

    /** Loads the types' base types; `baseType()` answers for them afterwards. */
    async loadTypes(oids: Iterable<number>): Promise<void> {
        const wanted = [...new Set(oids)].filter(
            oid => oid !== 0 && !this.#baseTypes.has(oid)
        );
        if (wanted.length === 0) {
            return;
        }
        const rows = (await this.#query(
            `with recursive d(oid, base) as (
                select t.oid, t.oid from pg_type t where t.oid = any($1::int[])
                union all
                select d.oid, t.typbasetype from d join pg_type t on t.oid = d.base where t.typtype = 'd'
            )
            select d.oid::int as oid, t.oid::int as base, t.typtype::text as kind, t.typcategory::text as category
            from d join pg_type t on t.oid = d.base where t.typtype <> 'd'`,
            [oidList(wanted)]
        )) as Array<{ oid: number } & Omit<BaseType, 'oid'> & { base: number }>;
        for (const oid of wanted) {
            const row = rows.find(r => r.oid === oid);
            this.#baseTypes.set(
                oid,
                row && { oid: row.base, kind: row.kind, category: row.category }
            );
        }
    }

    baseType(oid: number): BaseType | undefined {
        return this.#baseTypes.get(oid);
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
