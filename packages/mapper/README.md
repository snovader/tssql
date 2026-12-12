# @tssql/mapper

The TypeScript 7.1 content mapper behind `.tssql` files. A `.tssql` file is a
TypeScript module whose `sql` templates the mapper types: it gives each
`` sql`…` `` call the row and parameter types that its statement has, and how
many rows it returns, as type arguments, so that TypeScript checks the row's
uses and every `${value}`:

```ts
sql<{ id: number; name: string }, [number], "zero-or-one">`select id, name from users where id = ${id}`;
```

The third argument is `tssql`'s `Cardinality`: `"one"`, `"zero-or-one"`,
`"many"` or `"none"`, for a statement that returns no rows. It decides which of
the adapters' functions run the query, as `tssql`'s README describes. A
statement with optional fragments gets the widest of its variants': one variant
of exactly one row and another of none make `"zero-or-one"`.

### Which driver decodes the row

The row's types are those of the `driver` option, and some depend on it: pg and
postgres.js decode an int8 to a string, PGlite to a number. Where another driver
would decode a column to another type, the mapper adds a fourth argument, the
drivers that decode every column as typed:

```ts
sql<{ n: string }, [], "one", "pg" | "postgres">`select count(*) as n from users`;
```

The query's type is then
`Query<{ n: string }, "one"> & TypedFor<"pg" | "postgres">`, and an adapter of
another driver refuses it, as `tssql`'s README describes. So a `driver` that
doesn't match the adapter is a type error where it changes a type, rather than a
wrong type. A statement with variants gets the drivers that decode every
variant's row as typed. A row that every driver decodes alike gets no fourth
argument, and runs with any adapter.

### The schema's types

`SqlType` from `tssql` names a type of the schema in TypeScript:

```ts
import type { SqlType } from 'tssql';

export type PostStatus = SqlType<'post_status'>;
```

The mapper fills in the type as a second argument:
`SqlType<'post_status', "draft" | "published" | "archived">`. It types the name
as it types `select cast(null as post_status)`, so the name is written as in
SQL, with a schema, quotes, or `[]`, and the type is what the driver decodes a
value of it to:

| The type   | In TypeScript                                            |
| ---------- | -------------------------------------------------------- |
| An enum    | The union of its labels                                  |
| A domain   | Its base type's                                          |
| A built-in | What the driver decodes it to: `SqlType<'int8'>` as well |
| Any other  | `string`, as for a column of that type                   |

The type follows `driver`, and has no mark of it: `SqlType<'int8'>` is `string`
with pg and `number` with PGlite. A name that the schema doesn't have is an
error at its place, like a statement's. The argument has to be the name of one
type and nothing more: text that would end the cast, such as
`'int4) from users where (true'`, is the error tssql1006.

The mapper fills in `SqlType` only in a `.tssql` file, where it's imported from
one of `modules`, under any local name or as `t.SqlType` of `import * as t`. It
leaves alone a name that a type declared in the file has too. A `.ts` file
imports the type from the `.tssql` file; elsewhere, `SqlType` is `unknown`.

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

| Option           | Default          | What it does                                                                                    |
| ---------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `schema`         | none             | Schema files (globs, relative to tsconfig.json) the statements are typed against, in name order |
| `typer`          | `"static"`       | What types statements against `schema`: `"static"`, `"checked"` or `"pglite"`, described below  |
| `databaseUrlEnv` | `"DATABASE_URL"` | The environment variable (or `.env` entry) with a connection string, when `schema` isn't set    |
| `driver`         | `"pg"`           | The client that decodes rows: `"pg"`, `"postgres"` or `"pglite"`, which decides some types      |
| `modules`        | `["tssql"]`      | The modules whose `sql` export is the tag                                                       |
| `maxVariants`    | `64`             | How many combinations of optional fragments one statement may have                              |
| `sqlErrors`      | `"by-kind"`      | How a statement's errors reach TypeScript: `"by-kind"` or `"diagnostics"`, described below      |

## SQL errors and type errors

TypeScript treats a content mapper's transform diagnostics as parse errors, and
`tsc` reports no type errors for a project that has any
(microsoft/TypeScript#65462, closed as intended). Its documentation says not to
use them for semantic errors. So the mapper reports each error by its kind:

| Kind     | What it is                                                               | Reported as                  |
| -------- | ------------------------------------------------------------------------ | ---------------------------- |
| Syntax   | Postgres' parser refuses the statement: `syntax error at end of input`   | a transform diagnostic       |
| Semantic | The parser takes it, and the rest of Postgres doesn't: an unknown column | an unused `Expect` directive |
| Failure  | Nothing can type the statement: no database, too many variants, a crash  | a transform diagnostic       |

A semantic error, as an unused `Expect` diagnostic directive, counts among the
type errors. With one semantic error and one type error, `tsc` prints both:

```text
src/main.ts(5,14): error TS2322: Type 'string' is not assignable to type 'number'.
src/queries.tssql(3,55): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
```

Since the checker reports it, a run that skips checking skips it:
`tsc --noCheck` prints no semantic errors, and neither does a `.tssql` file with
`// @ts-nocheck`.

A syntax error or a failure shows whether or not TypeScript checks. While there
is one, `tsc` prints nothing else, as for a syntax error in a `.ts` file. With a
syntax error, a semantic error and a type error, it prints only the syntax
error:

```text
src/queries.tssql(5,68): error tssql1001: syntax error at end of input
```

A syntax error is one that Postgres' parser raises, which isn't the same as its
SQLSTATE `syntax_error`: `INSERT has more target columns than expressions` is a
semantic error. `@tssql/typer`'s README says how errors are told apart.

With `"sqlErrors": "diagnostics"`, the mapper reports every error as a transform
diagnostic. Semantic errors then show under `--noCheck` too, and hide the type
errors like the others. It is also the fallback should a TypeScript release stop
reporting the directives.

The language server shows the same in both modes: every SQL error and every type
error, each at its place. `docs/research/sql-error-reporting.md` in the
repository has the measurements behind the default.

## Typers

The mapper types statements only through the `Typer` interface in
`source/typer.ts`, which imports nothing. Three typers implement it, the first
in two modes:

- With `schema`, the schema-file typer in `source/schema/`: `@tssql/typer` reads
  the schema files and types each statement with no database. PGlite is behind
  it, loaded with the same files for the first statement that the static typer
  calls invalid or can't type. It confirms the error, which is then reported in
  Postgres' words with its hint, or types the statement itself; what can be NULL
  in such a statement is then worked out as the Postgres typer below does. A
  project whose statements all type never loads PGlite, which takes about 0.7 s
  and 800 MB to start. A statement that the static typer types is not checked by
  Postgres, so an error that only Postgres would report is not reported.
- With `schema` and `"typer": "checked"`, the schema-file typer, with PGlite
  loaded for the first statement and checking every statement: an error that
  only Postgres reports is reported, and where Postgres types a statement
  differently, its types are used. Elsewhere the static typer's answer stands,
  nullability included. Meant for CI, where the cost of starting PGlite is paid
  once.
- With `schema` and `"typer": "pglite"`, the Postgres typer in
  `source/postgres/` over PGlite: Postgres checks and describes every statement,
  and the mapper works out what can be NULL from the statement, less precisely
  than the static typer does. A schema file that the static typer refuses is
  typed this way too.
- Without `schema`, the Postgres typer over the database that `DATABASE_URL`
  names.

All three render types with `@tssql/typer/render`, so a statement gets the same
TypeScript from each, apart from NULL, cardinality, and the shape of JSON that
the statement builds.

- Only the static typer works out that a statement returns one row, or at most
  one. Postgres says only whether a statement returns rows, so a statement that
  Postgres types returns `"many"`, or `"none"`. Over a database that
  `DATABASE_URL` names, it is always `"many"`: postgres.js doesn't tell a
  statement without rows from rows without columns.
- Only the static typer works out the shape of JSON that a statement builds.
  Postgres describes such a column as json, which is `unknown`.

Schema files that the static typer can't follow to the end, because a DO block
in them may run DDL (the idempotent
`DO $$ BEGIN CREATE TYPE ... EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
say), are typed as with `"typer": "pglite"`, as are schema files that the static
typer refuses and Postgres takes.

### Notes on hover

Some things the user should know leave the types right, or may: the content
mapper protocol has no warnings, only errors, and an error would fail a build
that has nothing wrong with it. So the mapper writes them as a column's
documentation, which the language server shows when the column is hovered
(`row.email`, or the column in the row type) and declarations leave out:

- On each column that may be NULL, in a project typed as with `"pglite"` for the
  reasons above: that Postgres typed it, which may take a column to be nullable
  that isn't, and why the static typer didn't.
- On a column of a type that the schema files don't define, where they create an
  extension: that the static typer takes it for the extension's, whose values
  arrive as text, and that the schema files are wrong if no extension makes it.
  Where Postgres checks the statement (`"checked"`) and agrees, or types it
  itself, there is no note.

Other warnings about the schema files go to the debug log (`TSSQL_DEBUG=1`).

The mapper answers `initialize` at once. A project's schema files are read when
it opens, to fingerprint them; they are parsed, and the SQL parser loads, with
the first statement. A project on `DATABASE_URL` connects when it opens, to
fingerprint the database's tables for TypeScript's incremental builds.

## Developing

`yarn build` bundles the package into `dist/` with rolldown and writes the
declarations with `tsc`. The manifest's command runs `mapper.js`, which imports
`#main`. In the workspace, the package's exports and `#main` name the source.
Those of its `publishConfig` name `dist/`, which `yarn pack` and
`yarn npm publish` use, since Yarn publishes the manifest as it is. npm would
pack the source's, so `prepack` refuses any package manager but Yarn.
