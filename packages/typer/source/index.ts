// @tssql/typer: Postgres statements typed from SQL schema files, with no database, and statements
// typed by a database that describes them, with what can be NULL read from the statement. The
// describer over PGlite, the cross-check and the verify run are in
// '@tssql/typer/pglite', so that importing this module never loads PGlite.
export {
    DatabaseCatalog,
    type Query,
    type Table,
    type TableColumn,
    type UserDefined
} from './database-catalog.ts';
export { SchemaError } from './ddl.ts';
export {
    DescribedTyper,
    type DescribedColumn,
    type Describer,
    type Description
} from './describer.ts';
export {
    type ColumnOrigin,
    type Described,
    describedNullability,
    type Nullability
} from './nullability.ts';
export {
    columnType,
    type Driver,
    inputType,
    jsonType,
    outputType,
    paramType
} from './render.ts';
export { isSyntaxError, type PostgresErrorFields } from './syntax-error.ts';
export {
    type Cardinality,
    type ColumnType,
    type Failed,
    type GaveUp,
    type JsonShape,
    type LoadOptions,
    type ParamType,
    Schema,
    type SchemaSource,
    type SqlType,
    type StatementTyper,
    type Typed,
    typeStatement,
    type Typing,
    type Warning
} from './typer.ts';
