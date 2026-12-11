// The runtime behind `.tssql` files: a `sql` tag that builds a parameterized
// statement. It works on its own. In a `.tssql` file, the content mapper
// supplies `<Row, Params>` at each `sql` call, so that the row type and every
// `${value}` are checked against the database.

const PARTS = Symbol.for('tssql.parts');
declare const ROW: unique symbol;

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

/** A complete statement: `text` has `$1`, `$2`, ... placeholders for `values` */
export interface Query<Row = unknown> extends Fragment {
    text: string;
    values: unknown[];
    /** Type only: the row that the database returns, as the content mapper inferred it */
    [ROW]?: Row;
}

/** The row type of a query: `RowOf<ReturnType<typeof getUser>>` */
export type RowOf<Q> = Q extends Query<infer Row> ? Row : never;

export interface SqlTag {
    /** A statement. In a `.tssql` file, the content mapper fills in `Row` and `P`. */
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the content mapper passes the parameters' types as an explicit type argument
    <Row = unknown, P extends unknown[] = unknown[]>(
        strings: TemplateStringsArray,
        ...values: P
    ): Query<Row>;
    /** A fragment to interpolate into statements, typed through the statements that use it */
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the content mapper passes the parameters' types as an explicit type argument
    fragment<P extends unknown[] = unknown[]>(
        strings: TemplateStringsArray,
        ...values: P
    ): Fragment;
}

export function isFragment(value: unknown): value is Fragment {
    return typeof value === 'object' && value !== null && PARTS in value;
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
