// Kysely: a query as a `CompiledQuery`, which `db.executeQuery()` runs with
// the query's row type. `one`, `oneOrNull` and `none` take only a query whose
// type allows them, and check the rows.
//
// Kysely's dialect decides which driver decodes the rows, and a `Kysely`'s
// type doesn't say which dialect it has. So the database type says it, as
// `Kysely<WithDriver<'pglite'>>`, and each function takes only a query whose
// row that driver decodes as typed. A `Kysely` that doesn't say runs only the
// queries that every driver decodes alike.

import { CompiledQuery, type Kysely } from 'kysely';
import { atMostOne, exactlyOne, noRows } from './cardinality.ts';
import type { Driver, Query, RunsOn } from './index.ts';

declare const DRIVER: unique symbol;

/**
 * Type only: names the driver of a Kysely's dialect in its database type, as
 * `Kysely<WithDriver<'pglite'>>` for `PGliteDialect`, `WithDriver<'pg'>` for
 * `PostgresDialect`, or `Kysely<Tables & WithDriver<'pg'>>` beside the tables
 * of Kysely's query builder
 */
export interface WithDriver<D extends Driver> {
    /** Type only: the driver of the Kysely's dialect */
    [DRIVER]?: D;
}

/** The driver that a Kysely's database type names, or every driver */
export type DriverOf<DB> = DB extends { [DRIVER]?: infer D }
    ? [D] extends [Driver]
        ? D
        : Driver
    : Driver;

/** The query as Kysely's raw `CompiledQuery`, with the query's row type */
export function compile<Row>(query: Query<Row>): CompiledQuery<Row> {
    // Copied, so that what the driver does to the array doesn't reach the query
    return CompiledQuery.raw(query.text, [...query.values]);
}

/** Runs the query and returns its rows. Takes a `Kysely` or a transaction. */
export async function execute<DB, Row>(
    db: Kysely<DB>,
    query: Query<Row> & RunsOn<DriverOf<DB>>
): Promise<Row[]> {
    const result = await db.executeQuery(compile(query));
    return result.rows;
}

/**
 * Runs a query that returns exactly one row, and returns the row. Throws
 * `CardinalityError` for any other number of rows.
 */
export async function one<DB, Row>(
    db: Kysely<DB>,
    query: Query<Row, 'one'> & RunsOn<DriverOf<DB>>
): Promise<Row> {
    return exactlyOne(await execute(db, query), query.text);
}

/**
 * Runs a query that returns at most one row, and returns the row, or null.
 * Throws `CardinalityError` for more rows.
 */
export async function oneOrNull<DB, Row>(
    db: Kysely<DB>,
    query: Query<Row, 'one' | 'zero-or-one'> & RunsOn<DriverOf<DB>>
): Promise<Row | null> {
    return atMostOne(await execute(db, query), query.text);
}

/**
 * Runs a query that returns no rows, such as an UPDATE without RETURNING.
 * Throws `CardinalityError` for rows.
 */
export async function none<DB>(
    db: Kysely<DB>,
    query: Query<unknown, 'none'> & RunsOn<DriverOf<DB>>
): Promise<void> {
    noRows(await execute(db, query), query.text);
}
