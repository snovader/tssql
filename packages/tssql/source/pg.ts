// node-postgres: a query as a `QueryConfig` with a `name`, which makes pg
// prepare it on the server once per connection. The name is a hash of the
// text, so that a name never stands for two statements.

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
 * The statement's name: FNV-1a over the text and the text's length, in base
 * 36, which is short, stable, and well under Postgres' limit of 63 bytes. Two
 * texts with the same name would make pg refuse the second, rather than run
 * the wrong statement.
 */
export function statementName(text: string): string {
    let hash = 0x81_1c_9d_c5;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01_00_01_93);
    }
    return `tssql_${(hash >>> 0).toString(36)}_${text.length.toString(36)}`;
}
