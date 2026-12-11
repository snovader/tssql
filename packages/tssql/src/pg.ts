// node-postgres: a query as a QueryConfig with a `name`, which makes pg prepare it on the server
// once per connection. The name is a hash of the text, so one name never means two statements.
import type { Query } from "./index.ts";

export type QueryConfig = { name: string; text: string; values: unknown[] };

/** What `run` needs from a pg Client, Pool or PoolClient. */
export type Queryable = { query(config: QueryConfig): Promise<{ rows: unknown[] }> };

export function prepared(query: Query<unknown>): QueryConfig {
  return { name: statementName(query.text), text: query.text, values: [...query.values] };
}

export async function run<Row>(client: Queryable, query: Query<Row>): Promise<Row[]> {
  return (await client.query(prepared(query))).rows as Row[];
}

/** FNV-1a over the text, as base 36: short, stable, and well under Postgres' 63-byte name limit. */
export function statementName(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `tssql_${(hash >>> 0).toString(36)}_${text.length.toString(36)}`;
}
