// The mapper's pieces, for tests and tools that type .tssql files outside TypeScript.
export { parseOptions, type Driver, type Options } from "./config.ts";
export { openPglite } from "./describe/pglite.ts";
export { openPostgres } from "./describe/postgres.ts";
export type { Describer } from "./describe/types.ts";
export { PostgresTyper, type StatementTypes, type Typer } from "./postgres/typer.ts";
export { scan } from "./scan.ts";
export { transform, type TransformOptions } from "./transform.ts";
