// What the mapper reads from Postgres' catalog, cached for the life of the project: types (with
// their elements, domains' base types and enums' labels) and tables' columns.
import type { Describer } from "../describe/types.ts";

export type TypeInfo = {
  oid: number;
  name: string;
  /** pg_type.typtype: b base, c composite, d domain, e enum, p pseudo, r range, m multirange. */
  kind: string;
  /** The element type of an array, else 0. */
  elem: number;
  /** The base type of a domain, else 0. */
  base: number;
  /** pg_type.typcategory: A for arrays. */
  category: string;
  labels: string[];
};

export type ColumnInfo = { name: string; attnum: number; notNull: boolean };
export type TableInfo = { oid: number; name: string; columns: ColumnInfo[] };

export class Catalog {
  readonly #db: Describer;
  readonly #types = new Map<number, TypeInfo>();
  readonly #tables = new Map<number, TableInfo | undefined>();
  readonly #names = new Map<string, number | undefined>();

  constructor(db: Describer) {
    this.#db = db;
  }

  type(oid: number): TypeInfo | undefined {
    return this.#types.get(oid);
  }

  /** Loads the types and everything they refer to; `type()` answers for them afterwards. */
  async loadTypes(oids: Iterable<number>): Promise<void> {
    let wanted = [...new Set(oids)].filter((oid) => oid && !this.#types.has(oid));
    while (wanted.length) {
      const rows = await this.#db.query(
        "select oid::int as oid, typname, typtype::text as kind, typelem::int as elem, typbasetype::int as base, typcategory::text as category from pg_type where oid = any($1::int[])",
        [oidList(wanted)],
      );
      const enums = rows.filter((r) => r.kind === "e").map((r) => r.oid as number);
      const labels = new Map<number, string[]>();
      if (enums.length) {
        for (const r of await this.#db.query("select enumtypid::int as oid, enumlabel from pg_enum where enumtypid = any($1::int[]) order by enumtypid, enumsortorder", [oidList(enums)])) {
          labels.set(r.oid, [...(labels.get(r.oid) ?? []), r.enumlabel]);
        }
      }
      for (const r of rows) {
        this.#types.set(r.oid, { oid: r.oid, name: r.typname, kind: r.kind, elem: r.elem, base: r.base, category: r.category, labels: labels.get(r.oid) ?? [] });
      }
      // An OID the catalog does not know would be asked for forever.
      for (const oid of wanted) if (!this.#types.has(oid)) this.#types.set(oid, { oid, name: "unknown", kind: "p", elem: 0, base: 0, category: "X", labels: [] });
      wanted = rows.flatMap((r) => [r.elem as number, r.base as number]).filter((oid) => oid && !this.#types.has(oid));
    }
  }

  async tables(oids: Iterable<number>): Promise<void> {
    const wanted = [...new Set(oids)].filter((oid) => oid && !this.#tables.has(oid));
    if (!wanted.length) return;
    const rows = await this.#db.query(
      "select c.oid::int as oid, c.relname, a.attname, a.attnum::int as attnum, a.attnotnull from pg_class c join pg_attribute a on a.attrelid = c.oid where c.oid = any($1::int[]) and a.attnum > 0 and not a.attisdropped order by c.oid, a.attnum",
      [oidList(wanted)],
    );
    for (const oid of wanted) {
      const own = rows.filter((r) => r.oid === oid);
      this.#tables.set(oid, own.length ? { oid, name: own[0]!.relname, columns: own.map((r) => ({ name: r.attname, attnum: r.attnum, notNull: r.attnotnull === true })) } : undefined);
    }
  }

  table(oid: number): TableInfo | undefined {
    return this.#tables.get(oid);
  }

  /** The table a statement names, as the search path resolves it. */
  async tableNamed(name: string, schema?: string): Promise<TableInfo | undefined> {
    const qualified = (schema ? [schema, name] : [name]).map((p) => `"${p.replace(/"/g, '""')}"`).join(".");
    if (!this.#names.has(qualified)) {
      const rows = await this.#db.query("select to_regclass($1)::oid::int as oid", [qualified]);
      this.#names.set(qualified, rows[0]?.oid ?? undefined);
    }
    const oid = this.#names.get(qualified);
    if (!oid) return undefined;
    await this.tables([oid]);
    return this.table(oid);
  }
}

/** An int[] parameter as Postgres' own literal, which every client sends as is. */
const oidList = (oids: number[]) => `{${oids.join(",")}}`;
