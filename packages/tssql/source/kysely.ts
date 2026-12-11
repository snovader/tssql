// Kysely: a query as a `CompiledQuery`, which `db.executeQuery()` runs with
// the query's row type

import { CompiledQuery, type QueryResult } from 'kysely';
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
