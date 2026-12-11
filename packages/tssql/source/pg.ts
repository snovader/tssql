// node-postgres: a query as a `QueryConfig` with a `name`, which makes pg
// prepare it on the server once per connection. The name is a hash of the
// text, so that a name never stands for two statements.

import { createHash } from 'node:crypto';
import type { Query } from './index.ts';

export interface QueryConfig {
    name: string;
    text: string;
    values: unknown[];
}

/** What `run` needs from pg: a `Client`, a `Pool` or a `PoolClient` */
export interface Queryable {
    query(config: QueryConfig): Promise<{ rows: unknown[] }>;
}

/** The query as a named statement, which pg prepares */
export function prepared(query: Query): QueryConfig {
    return {
        name: statementName(query.text),
        text: query.text,
        values: [...query.values]
    };
}

/** Runs the query as a prepared statement and returns its rows */
export async function run<Row>(
    client: Queryable,
    query: Query<Row>
): Promise<Row[]> {
    const result = await client.query(prepared(query));
    return result.rows as Row[];
}

/**
 * The statement's name: 128 bits of the text's SHA-256, in base64url, which
 * is 28 bytes with the prefix, under Postgres' limit of 63. Two texts with the
 * same name would make pg refuse the second for the rest of the connection,
 * so the hash is one that no texts share in practice. pg itself needs
 * `node:crypto`, for SCRAM, wherever it runs.
 */
export function statementName(text: string): string {
    const hash = createHash('sha256').update(text).digest('base64url');
    return `tssql_${hash.slice(0, 22)}`;
}
