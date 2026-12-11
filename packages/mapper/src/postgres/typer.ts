// One statement's types as TypeScript: the database describes it, the catalog names its types,
// the statement itself says what can be NULL. Answers are cached by the statement's text, which is
// what makes typing on every keystroke in an editor cheap.
import type { Driver } from "../config.ts";
import type { DescribeFailure, Describer } from "../describe/types.ts";
import { Catalog } from "./catalog.ts";
import { nullability } from "./nullability.ts";
import { inputType, outputType } from "./render.ts";

export type StatementTypes = {
  ok: true;
  columns: { name: string; type: string }[];
  /** The type of `$1`, `$2`, ... */
  params: string[];
};

export interface Typer {
  statement(text: string): Promise<StatementTypes | DescribeFailure>;
}

export class PostgresTyper implements Typer {
  readonly #db: Describer;
  readonly #catalog: Catalog;
  readonly #driver: Driver;
  readonly #cache = new Map<string, Promise<StatementTypes | DescribeFailure>>();

  constructor(db: Describer, driver: Driver) {
    this.#db = db;
    this.#catalog = new Catalog(db);
    this.#driver = driver;
  }

  statement(text: string): Promise<StatementTypes | DescribeFailure> {
    let cached = this.#cache.get(text);
    if (!cached) {
      cached = this.#type(text);
      this.#cache.set(text, cached);
      // A failure to talk to the database is not an answer about the statement.
      cached.catch(() => this.#cache.delete(text));
    }
    return cached;
  }

  async #type(text: string): Promise<StatementTypes | DescribeFailure> {
    const described = await this.#db.describe(text);
    if (!described.ok) return described;
    await this.#catalog.loadTypes([...described.params, ...described.columns.map((c) => c.type)]);
    const nulls = await nullability(text, described.columns, described.params.length, this.#catalog);
    return {
      ok: true,
      columns: described.columns.map((c, i) => ({ name: c.name, type: outputType(c.type, this.#catalog, this.#driver) + (nulls.columns[i] ? " | null" : "") })),
      params: described.params.map((oid, i) => inputType(oid, this.#catalog) + (nulls.params[i] ? " | null" : "")),
    };
  }
}
