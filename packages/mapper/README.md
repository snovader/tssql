# @tssql/mapper

The TypeScript 7.1 content mapper behind `.tssql` files. A `.tssql` file is a
TypeScript module whose `sql` templates the mapper types: it gives each
`` sql`…` `` call the row and parameter types that its statement has, as type
arguments, so that TypeScript checks the row's uses and every `${value}`.

## Use

A project lists the mapper in its `tsconfig.json`, and runs `tsc` with
`--runExternalCode`:

```jsonc
{
    "compilerOptions": {
        // Required by the manifest's outputExtensions (TS18120)
        "rewriteRelativeImportExtensions": true
    },
    "contentMappers": [
        {
            "package": "@tssql/mapper",
            "options": { "schema": "db/schema.sql" }
        }
    ]
}
```

The package's manifest declares `.tssql` as the default extension, so the entry
needs no `extensions`. It also maps `.tssql` to `.js` for output: the
declarations of `queries.tssql` are `queries.d.ts`, and emitted JavaScript
imports `./queries.js`, which a build step that strips types writes, since
TypeScript emits no JavaScript for a mapped file. The declarations must land in
a package of the same module type as the `.tssql` file, or TypeScript reports
TS18125.

The language server loads the mapper only from a `node_modules` inside an open
workspace folder. Installed elsewhere, it reports TS18124.

## Options

| Option           | Default          | What it does                                                                                  |
| ---------------- | ---------------- | --------------------------------------------------------------------------------------------- |
| `schema`         | none             | Schema files (globs, relative to tsconfig.json) loaded into PGlite, in name order             |
| `databaseUrlEnv` | `"DATABASE_URL"` | The environment variable (or `.env` entry) with a connection string, when `schema` isn't set  |
| `driver`         | `"pg"`           | The client that decodes rows: `"pg"`, `"postgres"` or `"pglite"`, which decides some types    |
| `modules`        | `["tssql"]`      | The modules whose `sql` export is the tag                                                     |
| `maxVariants`    | `64`             | How many combinations of optional fragments one statement may have                            |
| `sqlErrors`      | `"diagnostics"`  | How a statement's errors reach TypeScript: `"diagnostics"` or `"directives"`, described below |

## SQL errors and type errors

TypeScript treats a content mapper's diagnostics as syntax errors, and `tsc`
reports no type errors for a project that has any (microsoft/TypeScript#65462,
closed as intended). The language server shows both. With one SQL error and one
type error, `tsc` prints:

```text
src/queries.tssql(3,55): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
```

With `"sqlErrors": "directives"`, the mapper reports each error as an unused
`Expect` diagnostic directive instead, which TypeScript counts among the type
errors, and `tsc` prints both:

```text
src/main.ts(5,14): error TS2322: Type 'string' is not assignable to type 'number'.
src/queries.tssql(3,55): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
```

The TypeScript team calls this use of directives a misuse, so it isn't the
default.

## Typers

The mapper types statements only through the `Typer` interface in
`source/typer.ts`, which imports nothing. The Postgres typer in
`source/postgres/` implements it over PGlite or a running database. The mapper
answers `initialize` at once: PGlite and the SQL parser load with the first
statement. A project on `DATABASE_URL` connects when it opens, to fingerprint
the database's tables for TypeScript's incremental builds.
