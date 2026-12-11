// postgres.js: runs a query as a prepared statement through `sql.unsafe`

import type postgres from 'postgres';
import type { Query } from './index.ts';

/**
 * What `run` needs from postgres.js: a `sql` instance, a reserved connection
 * or a transaction
 */
export type Unsafe = Pick<postgres.Sql, 'unsafe'>;

/** Runs the query as a prepared statement and returns its rows */
export async function run<Row>(sql: Unsafe, query: Query<Row>): Promise<Row[]> {
    // The values are what the content mapper checked against the database,
    // which postgres.js's types can't know
    const values = [...query.values] as Array<postgres.ParameterOrJSON<never>>;
    const rows = await sql.unsafe(query.text, values, { prepare: true });
    // A plain array, without the result's `count`, `command` and `columns`
    return [...rows] as Row[];
}
