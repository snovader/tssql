# One SQL mistake, one error

Measured on 2026-12-12 with `typescript@7.1.1-rc`, `tsrs@7.1.0-rc.3`, PGlite
0.6.3, libpg-query 18.3.0 and Node 26.13.1, over the projects in
`packages/mapper/test/fixtures/cascade` and `examples/kysely`.

## What cascaded

Two mistakes each made many errors before this change.

**A statement with a SQL error.** It got no type arguments, so the `sql` tag's
defaults applied: the row `unknown`, the cardinality `"many"`. Every use of the
row was an error of its own. In `cascade/sql-error`, one misspelt column gave
six errors in `tsc` and `tsrs`, and the same six in the language server:

```text
src/main.ts(5,42): error TS2345: Argument of type 'Query<unknown, "many">' is not assignable to parameter of type 'Query<unknown, "one" | "zero-or-one">'.
src/main.ts(6,27): error TS2339: Property 'name' does not exist on type '{}'.
src/main.ts(6,41): error TS2339: Property 'email' does not exist on type '{}'.
src/main.ts(9,66): error TS18046: 'u' is of type 'unknown'.
src/users.tssql(4,20): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
src/users.tssql(8,39): error TS2339: Property 'name' does not exist on type 'unknown'.
```

In `examples/kysely`, the same mistake gave four errors.

**Schema files that Postgres refuses.** Every statement was reported, with the
file's name and no line. In `cascade/broken-schema`, four statements gave four
errors in `tsc`, `tsrs` and `tsc --noCheck`. The language server showed seven
more in `main.ts`, where the rows were used, since it shows type errors beside
transform diagnostics. In `examples/kysely`, seven:

```text
src/posts.tssql(4,5): error tssql1004: migrations/002_posts.sql: relation "accounts" does not exist
src/posts.tssql(6,29): error tssql1004: migrations/002_posts.sql: relation "accounts" does not exist
src/users.tssql(4,5): error tssql1004: migrations/002_posts.sql: relation "accounts" does not exist
src/users.tssql(7,5): error tssql1004: migrations/002_posts.sql: relation "accounts" does not exist
```

## The row of a statement with an error

The type arguments compared, in `cascade/sql-error` under `tsc`:

| Row, cardinality      | Errors | What else fails                                             |
| --------------------- | ------ | ----------------------------------------------------------- |
| no arguments (as was) | 6      | each use of the row, and a call that needs one row          |
| `unknown`, `any`      | 5      | each use of the row                                         |
| `never`, `any`        | 4      | each property of the row (`does not exist on type 'never'`) |
| `never`, `never`      | 4      | the same                                                    |
| `any`, `any`          | 1      | nothing                                                     |

`any` is chosen, with `unknown[]` for the values, which takes any. It is what
TypeScript does for a module that it can't find: what is imported from it is
`any`, and the one error is at the import.

The last good type was not an option:

- The transform must be a function of the file's text, for TypeScript's
  incremental builds, and `tsc` has no earlier run to remember.
- Neither typer returns columns with an error. The static typer stops at the
  first error, and Postgres describes nothing for a statement it refuses.

What `any` costs is where TypeScript drops a semantic error, which is a
directive: under `tsc --noCheck`, and in a `.tssql` file with `// @ts-nocheck`.
With `unknown`, `fixtures/nocheck` still printed `'user' is of type 'unknown'`
in `main.ts`, by accident: a trace of a mistake that was reported nowhere. With
`any`, it prints nothing. Under `--noCheck`, nothing was printed either way, and
the declarations now have `Query<any, any>` where they had
`Query<unknown, "many">`. A run that checks, or `"sqlErrors": "diagnostics"`,
shows the error. A syntax error or a failure is a transform diagnostic, which
every run prints.

## A schema file that Postgres refuses

The content mapper protocol reports only on the files that TypeScript asks the
mapper to transform. Where an error could go:

- `openProject`'s option diagnostics, on `"schema"` in `tsconfig.json`, once per
  project. Opening a project must not parse the schema files or start PGlite:
  TypeScript opens the project for an up-to-date check too, and waits only
  seconds for the mapper. Not taken.
- One `.tssql` file per project. A transform must be a function of the file's
  text and the project, so the mapper can't pick one file and leave the others
  silent. Not taken.
- Once per `.tssql` file, on its first statement, as a transform diagnostic.
  Taken. Every statement of the file gets `any`, as above.

PGlite gives no position for `relation "accounts" does not exist`, an error that
Postgres raises while it runs the statement, not while it parses it. The
statement is found by running the file with the simple query protocol, as
PGlite's `exec` does, and counting the CommandComplete messages before the
error: the next statement of libpg-query's split is the one refused. Its start,
past comments, is the place. Counting rather than running each statement alone
keeps Postgres' semantics: the file is one implicit transaction up to a COMMIT,
and a statement that fails only inside one still fails.

Where Postgres does give a position, it counts characters. `SchemaError` holds
it in UTF-16 code units, as TypeScript counts, so that the line and column are
right after a character outside the Basic Multilingual Plane.

## After

`cascade/sql-error`, under `tsc`, `tsrs` and the language server:

```text
src/users.tssql(4,20): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
```

`cascade/broken-schema`, under `tsc`, `tsrs`, `tsc --noCheck` and the language
server, which shows nothing in `main.ts`:

```text
src/posts.tssql(4,5): error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:4:1: relation "accounts" does not exist
src/users.tssql(4,5): error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:4:1: relation "accounts" does not exist
```

In `examples/kysely`, one error for the SQL mistake, and two for the migration.
