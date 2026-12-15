// One statement's types as TypeScript, from a Postgres that describes it: PGlite with the
// project's schema files in it, or the database that DATABASE_URL names. `@tssql/typer` types
// what the describer gives, and keeps the answers by the statement's text, which is what makes
// typing on every keystroke in an editor cheap. What can be NULL it reads from the statement and
// the catalog, and how many rows a statement returns is `many`, or `none` where the describer
// says that it returns none: Postgres doesn't say more.
import { DescribedTyper, type Describer } from '@tssql/typer';
import { statementResult } from '../statement-result.ts';
import type { Driver, StatementResult, Typer } from '../typer.ts';

export class PostgresTyper implements Typer {
    readonly #typer: DescribedTyper;
    readonly #driver: Driver;

    constructor(db: Describer, driver: Driver) {
        this.#typer = new DescribedTyper(db);
        this.#driver = driver;
    }

    /** Rejects where the describer does, as for a database that can't be reached */
    async statement(text: string): Promise<StatementResult> {
        const typing = await this.#typer.type(text);
        return statementResult(typing, this.#driver, { confirmed: true });
    }
}
