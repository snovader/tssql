// The runtime behind `.tssql` files: a `sql` tag that builds a parameterized statement. It works
// on its own; in a `.tssql` file the content mapper (@tssql/mapper) supplies `<Row, Params>` at
// each `sql` call, so the row type and every `${value}` are checked against the database.

const PARTS = Symbol.for("tssql.parts");
declare const ROW: unique symbol;

/** The pieces of a template: the text between interpolations and what was interpolated. */
export type Parts = { readonly strings: readonly string[]; readonly values: readonly unknown[] };

/** A piece of SQL with its values, spliced into a query where it is interpolated. */
export interface Fragment {
  readonly [PARTS]: Parts;
}

/** A complete statement: `text` has `$1`, `$2`, ... placeholders for `values`. */
export interface Query<Row = unknown> extends Fragment {
  readonly text: string;
  readonly values: readonly unknown[];
  /** Type only: the row the database returns, as the content mapper inferred it. */
  readonly [ROW]?: Row;
}

/** The row type of a query: `RowOf<ReturnType<typeof getUser>>`. */
export type RowOf<Q> = Q extends Query<infer Row> ? Row : never;

export interface SqlTag {
  /** A statement. In a `.tssql` file, the content mapper fills in `Row` and `P`. */
  <Row = unknown, P extends readonly unknown[] = readonly unknown[]>(strings: TemplateStringsArray, ...values: P): Query<Row>;
  /** A fragment to interpolate into statements, typed through the statements that use it. */
  fragment<P extends readonly unknown[] = readonly unknown[]>(strings: TemplateStringsArray, ...values: P): Fragment;
}

export function isFragment(value: unknown): value is Fragment {
  return typeof value === "object" && value !== null && PARTS in value;
}

/**
 * The template's text as written in the file: raw, so that `'\d+'` reaches the database as is,
 * except that "\`" and "\${" stand for "`" and "${", which a template cannot hold otherwise.
 * The content mapper reads templates the same way (see @tssql/mapper's `unescapeTemplate`).
 */
function text(strings: TemplateStringsArray): string[] {
  return strings.raw.map((s) => s.replace(/\\([`$])/g, "$1"));
}

function build(parts: Parts): { text: string; values: unknown[] } {
  let out = "";
  const values: unknown[] = [];
  const append = (p: Parts) => {
    p.strings.forEach((s, i) => {
      out += s;
      if (i >= p.values.length) return;
      const value = p.values[i];
      if (isFragment(value)) append(value[PARTS]);
      else out += `$${values.push(value)}`;
    });
  };
  append(parts);
  return { text: out, values };
}

function fragment(strings: TemplateStringsArray, ...values: readonly unknown[]): Fragment {
  return { [PARTS]: { strings: text(strings), values } };
}

function query(strings: TemplateStringsArray, ...values: readonly unknown[]): Query<unknown> {
  const parts: Parts = { strings: text(strings), values };
  return { [PARTS]: parts, ...build(parts) };
}

export const sql: SqlTag = Object.assign(query, { fragment }) as SqlTag;
