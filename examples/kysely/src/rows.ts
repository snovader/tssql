// How many rows a caller expects. `execute` returns a list, whatever the
// statement, so a statement that returns one row, or none, says so here.

import type { Query } from 'tssql';
import { execute, type QueryExecutor } from 'tssql/kysely';

/** The row of a statement that returns exactly one, such as an insert's */
export async function one<Row>(
    db: QueryExecutor,
    query: Query<Row>
): Promise<Row> {
    const rows = await execute(db, query);
    if (rows.length !== 1) {
        throw new Error(`Expected one row, got ${rows.length}`);
    }
    return rows[0];
}

/** The row of a statement that returns at most one, if there is one */
export async function optional<Row>(
    db: QueryExecutor,
    query: Query<Row>
): Promise<Row | undefined> {
    const rows = await execute(db, query);
    if (rows.length > 1) {
        throw new Error(`Expected at most one row, got ${rows.length}`);
    }
    return rows.at(0);
}
