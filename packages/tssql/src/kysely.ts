// Kysely: a query as a CompiledQuery, which `db.executeQuery()` runs with the row type intact.
import { CompiledQuery, type Kysely } from "kysely";
import type { Query } from "./index.ts";

export function compile<Row>(query: Query<Row>): CompiledQuery<Row> {
  return CompiledQuery.raw(query.text, [...query.values]) as CompiledQuery<Row>;
}

/** Runs the query and returns its rows. */
export async function execute<Row>(db: Kysely<any>, query: Query<Row>): Promise<Row[]> {
  return (await db.executeQuery(compile(query))).rows;
}
