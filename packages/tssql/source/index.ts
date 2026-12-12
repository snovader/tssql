// The runtime behind `.tssql` files: a `sql` tag that builds a parameterized
// statement. It works on its own. In a `.tssql` file, the content mapper
// supplies `<Row, Params, Cardinality>` at each `sql` call, so that the row
// type, how many rows there are and every `${value}` are checked against the
// database. Where the row's types depend on the driver that decodes it, the
// mapper adds the drivers that it typed the row for, and each adapter takes
// only a query typed for its own driver. The mapper also fills in `SqlType`,
// which names a type of the schema in TypeScript.

import type { Cardinality } from './cardinality.ts';

export { CardinalityError, type Cardinality } from './cardinality.ts';

const PARTS = Symbol.for('tssql.parts');
declare const ROW: unique symbol;
declare const CARDINALITY: unique symbol;
declare const OTHERS: unique symbol;

/**
 * The client that decodes a query's rows, which decides some of their types:
 * pg and postgres.js leave an int8 as a string, PGlite makes it a number
 */
export type Driver = 'pg' | 'postgres' | 'pglite';

/**
 * Type only: a query whose row is typed as the drivers `D` decode it, and
 * which the other drivers decode to other types. The content mapper adds it to
 * a statement whose row depends on the driver, such as one with an int8
 * column: `Query<{ n: string }, 'one'> & TypedFor<'pg' | 'postgres'>`.
 */
export interface TypedFor<D extends Driver> {
    /** Type only: the drivers that would decode the row to other types */
    [OTHERS]?: Record<Exclude<Driver, D>, true>;
}

/**
 * Type only: what an adapter for driver `D` runs, as `Query<Row> & RunsOn<D>`:
 * a query that every driver decodes alike, or one typed for `D`. Pass every
 * driver for an adapter that doesn't know its own, which then runs only the
 * queries that every driver decodes alike.
 */
export interface RunsOn<D extends Driver> {
    /** Type only: no driver that the query names as decoding it differently is `D` */
    [OTHERS]?: Partial<Record<D, never>> & Record<string, true | undefined>;
}

/**
 * The pieces of a template: the text between interpolations and what was
 * interpolated
 */
export interface Parts {
    strings: string[];
    values: unknown[];
}

/** A piece of SQL with its values, spliced into a query where it's interpolated */
export interface Fragment {
    [PARTS]: Parts;
}

/**
 * A complete statement: `text` has `$1`, `$2`, ... placeholders for `values`.
 * `Query<Row>` leaves the cardinality open, so that it takes a query of any.
 */
export interface Query<
    Row = unknown,
    C extends Cardinality = Cardinality
> extends Fragment {
    text: string;
    values: unknown[];
    /** Type only: the row that the database returns, as the content mapper inferred it */
    [ROW]?: Row;
    /** Type only: how many rows the database returns, as the content mapper inferred it */
    [CARDINALITY]?: C;
}

/** The row type of a query: `RowOf<ReturnType<typeof getUser>>` */
export type RowOf<Q> = Q extends Query<infer Row> ? Row : never;

/**
 * The TypeScript type of a type of the schema, named as in SQL:
 * `SqlType<'post_status'>`, `SqlType<'billing.currency'>`, `SqlType<'int8[]'>`.
 * An enum is the union of its labels, a domain its base type, and the rest is
 * what the driver decodes a value of the type to. In a `.tssql` file, the
 * content mapper fills in `T`; elsewhere, it's `unknown`.
 */
// The condition is always true: it only uses `Name`, which is there for the
// content mapper to read
export type SqlType<Name extends string, T = unknown> = [Name] extends [string]
    ? T
    : never;

export interface SqlTag {
    /**
     * A statement. In a `.tssql` file, the content mapper fills in `Row`, `P`
     * and `C`. Without it, the statement may return any number of rows.
     */
    <
        Row = unknown,
        // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the content mapper passes the parameters' types as an explicit type argument
        P extends unknown[] = unknown[],
        C extends Cardinality = 'many'
    >(
        strings: TemplateStringsArray,
        ...values: P
    ): Query<Row, C>;
    /**
     * A statement whose row only the drivers `D` decode to `Row`. The content
     * mapper writes `D` where the row's types depend on the driver.
     */
    <
        Row,
        // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the content mapper passes the parameters' types as an explicit type argument
        P extends unknown[],
        C extends Cardinality,
        D extends Driver
    >(
        strings: TemplateStringsArray,
        ...values: P
    ): Query<Row, C> & TypedFor<D>;
    /** A fragment to interpolate into statements, typed through the statements that use it */
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the content mapper passes the parameters' types as an explicit type argument
    fragment<P extends unknown[] = unknown[]>(
        strings: TemplateStringsArray,
        ...values: P
    ): Fragment;
}

export function isFragment(value: unknown): value is Fragment {
    return typeof value === 'object' && value != null && PARTS in value;
}

/**
 * The template's text as written in the file: raw, so that `'\d+'` reaches the
 * database as it is, except that "\`" and "\${" stand for "`" and "${", which a
 * template can't hold otherwise. The content mapper reads templates the same
 * way.
 */
function text(strings: TemplateStringsArray): string[] {
    return strings.raw.map(s => s.replaceAll(/\\([`$])/g, '$1'));
}

function build(parts: Parts): { text: string; values: unknown[] } {
    let out = '';
    const values: unknown[] = [];
    const append = (p: Parts): void => {
        p.strings.forEach((s, i) => {
            out += s;
            if (i >= p.values.length) {
                return;
            }
            const value = p.values[i];
            if (isFragment(value)) {
                append(value[PARTS]);
            } else {
                out += `$${values.push(value)}`;
            }
        });
    };
    append(parts);
    return { text: out, values };
}

function fragment(
    strings: TemplateStringsArray,
    ...values: unknown[]
): Fragment {
    return { [PARTS]: { strings: text(strings), values } };
}

function query(strings: TemplateStringsArray, ...values: unknown[]): Query {
    const parts: Parts = { strings: text(strings), values };
    return { [PARTS]: parts, ...build(parts) };
}

export const sql: SqlTag = Object.assign(query, { fragment }) as SqlTag;
