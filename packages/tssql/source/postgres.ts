// postgres.js: runs a query as a prepared statement through `sql.unsafe`.
// `one`, `oneOrNull` and `none` take only a query whose type allows them, and
// check the rows. Each function takes only a query whose row postgres.js
// decodes as typed.

import type postgres from 'postgres';
import { atMostOne, exactlyOne, noRows } from './cardinality.ts';
import type { Query, RunsOn } from './index.ts';

/**
 * What `run` needs from postgres.js: a `sql` instance, a reserved connection
 * or a transaction
 */
export type Unsafe = Pick<postgres.Sql, 'unsafe'>;

/** Runs the query as a prepared statement and returns its rows */
export async function run<Row>(
    sql: Unsafe,
    query: Query<Row> & RunsOn<'postgres'>
): Promise<Row[]> {
    // The values are what the content mapper checked against the database,
    // which postgres.js's types can't know
    const values = [...query.values] as Array<postgres.ParameterOrJSON<never>>;
    const rows = await sql.unsafe(query.text, values, { prepare: true });
    // A plain array, without the result's `count`, `command` and `columns`
    return [...rows] as Row[];
}

/**
 * Runs a query that returns exactly one row, and returns the row. Throws
 * `CardinalityError` for any other number of rows.
 */
export async function one<Row>(
    sql: Unsafe,
    query: Query<Row, 'one'> & RunsOn<'postgres'>
): Promise<Row> {
    return exactlyOne(await run(sql, query), query.text);
}

/**
 * Runs a query that returns at most one row, and returns the row, or null.
 * Throws `CardinalityError` for more rows.
 */
export async function oneOrNull<Row>(
    sql: Unsafe,
    query: Query<Row, 'one' | 'zero-or-one'> & RunsOn<'postgres'>
): Promise<Row | null> {
    return atMostOne(await run(sql, query), query.text);
}

/**
 * Runs a query that returns no rows, such as an UPDATE without RETURNING.
 * Throws `CardinalityError` for rows.
 */
export async function none(
    sql: Unsafe,
    query: Query<unknown, 'none'> & RunsOn<'postgres'>
): Promise<void> {
    noRows(await run(sql, query), query.text);
}
