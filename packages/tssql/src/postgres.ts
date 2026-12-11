// postgres.js: runs a query as a prepared statement through `sql.unsafe`.
import type { Query } from "./index.ts";

/** What `run` needs from a postgres.js `sql` instance, a reserved connection or a transaction. */
export type Unsafe = { unsafe(text: string, values: unknown[], options: { prepare: boolean }): PromiseLike<readonly unknown[]> };

export async function run<Row>(sql: Unsafe, query: Query<Row>): Promise<Row[]> {
  return [...(await sql.unsafe(query.text, [...query.values], { prepare: true }))] as Row[];
}
