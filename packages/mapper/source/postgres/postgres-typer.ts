// One statement's types as TypeScript: the database describes it, the catalog names its types,
// and `@tssql/typer` reads what can be NULL from the statement and the catalog. How many rows it returns is `many`, or `none` where
// the database says it returns none: Postgres doesn't say more. Answers are cached by the
// statement's text, which is what makes typing on every keystroke in an editor cheap.
import { describedNullability, DatabaseCatalog } from '@tssql/typer';
import type { Describer } from '../describe/types.ts';
import { decodedAlike } from '../drivers.ts';
import type { Driver, StatementResult, Typer } from '../typer.ts';
import { Catalog } from './catalog.ts';
import { inputType, outputType } from './render.ts';

export class PostgresTyper implements Typer {
    readonly #db: Describer;
    readonly #catalog: Catalog;
    readonly #tables: DatabaseCatalog;
    readonly #driver: Driver;
    readonly #cache = new Map<string, Promise<StatementResult>>();

    constructor(db: Describer, driver: Driver) {
        this.#db = db;
        this.#catalog = new Catalog(db);
        this.#tables = new DatabaseCatalog((text, values) =>
            db.query(text, values)
        );
        this.#driver = driver;
    }

    statement(text: string): Promise<StatementResult> {
        let cached = this.#cache.get(text);
        if (!cached) {
            cached = this.#type(text);
            this.#cache.set(text, cached);
            // A failure to talk to the database is not an answer about the statement.
            cached.catch(() => this.#cache.delete(text));
        }
        return cached;
    }

    async #type(text: string): Promise<StatementResult> {
        const described = await this.#db.describe(text);
        if (!described.ok) {
            return described;
        }
        await this.#catalog.loadTypes([
            ...described.params,
            ...described.columns.map(c => c.type)
        ]);
        const nulls = await describedNullability(
            text,
            { columns: described.columns, params: described.params },
            this.#tables
        );
        const row = decodedAlike(
            described.columns,
            (c, driver) => outputType(c.type, this.#catalog, driver),
            this.#driver
        );
        return {
            ok: true,
            columns: described.columns.map((c, i) => ({
                name: c.name,
                type: row.types[i] + (nulls.columns[i] ? ' | null' : '')
            })),
            params: described.params.map(
                (oid, i) =>
                    inputType(oid, this.#catalog) +
                    (nulls.params[i] ? ' | null' : '')
            ),
            // Postgres says only whether there are rows, not how many
            cardinality: described.returnsRows === false ? 'none' : 'many',
            drivers: row.drivers
        };
    }
}
