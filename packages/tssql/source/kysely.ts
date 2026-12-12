// Kysely: a query as a `CompiledQuery`, which `db.executeQuery()` runs with
// the query's row type. `one`, `oneOrNull` and `none` take only a query whose
// type allows them, and check the rows.

import { CompiledQuery, type QueryResult } from 'kysely';
import { atMostOne, exactlyOne, noRows } from './cardinality.ts';
import type { Query } from './index.ts';

/**
 * What `execute` needs from Kysely: a `Kysely` instance or a transaction,
 * whatever its database type
 */
export interface QueryExecutor {
    executeQuery<R>(query: CompiledQuery<R>): Promise<QueryResult<R>>;
}

/** The query as Kysely's raw `CompiledQuery`, with the query's row type */
export function compile<Row>(query: Query<Row>): CompiledQuery<Row> {
    // Copied, so that what the driver does to the array doesn't reach the query
    return CompiledQuery.raw(query.text, [...query.values]);
}

/** Runs the query and returns its rows */
export async function execute<Row>(
    db: QueryExecutor,
    query: Query<Row>
): Promise<Row[]> {
    const result = await db.executeQuery(compile(query));
    return result.rows;
}

/**
 * Runs a query that returns exactly one row, and returns the row. Throws
 * `CardinalityError` for any other number of rows.
 */
export async function one<Row>(
    db: QueryExecutor,
    query: Query<Row, 'one'>
): Promise<Row> {
    return exactlyOne(await execute(db, query), query.text);
}

/**
 * Runs a query that returns at most one row, and returns the row, or null.
 * Throws `CardinalityError` for more rows.
 */
export async function oneOrNull<Row>(
    db: QueryExecutor,
    query: Query<Row, 'one' | 'zero-or-one'>
): Promise<Row | null> {
    return atMostOne(await execute(db, query), query.text);
}

/**
 * Runs a query that returns no rows, such as an UPDATE without RETURNING.
 * Throws `CardinalityError` for rows.
 */
export async function none(
    db: QueryExecutor,
    query: Query<unknown, 'none'>
): Promise<void> {
    noRows(await execute(db, query), query.text);
}
