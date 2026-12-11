// The mapper's pieces, for tests and for tools that type .tssql files outside
// TypeScript. The `Typer` interface is in typer.ts, apart from any typer.
export { parseOptions, type Driver, type Options } from './config.ts';
export { openPglite } from './describe/pglite.ts';
export { openPostgres } from './describe/postgres.ts';
export type { Describer } from './describe/types.ts';
export { PostgresTyper } from './postgres/postgres-typer.ts';
export { report, type SqlErrors } from './report.ts';
export { scan } from './scan.ts';
export { transform, type TransformOptions } from './transform.ts';
export type {
    Column,
    StatementError,
    StatementResult,
    StatementTypes,
    Typer
} from './typer.ts';
