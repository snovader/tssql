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
`'int4) from users where (true'`, is the error tssql1006. A `SqlType` with an
error is `any`, as the row of a statement with one is.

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

TypeScript resolves the package from the folder of the config that lists it,
which may be one that the project's config extends. It starts the mapper as the
manifest says, with `node mapper.js`, in the package's folder.

### The editor

The language server of TypeScript 7.1 runs content mappers only where the editor
allows external code:

- VS Code allows it in a trusted workspace, unless the setting
  `js/ts.contentMappers.enabled` is false.
- Another editor sends `"runExternalCode": true` in the server's
  `initializationOptions`. The 7.1 RC's `tsc --lsp` takes no `--runExternalCode`
  flag.

It loads a mapper only from a `node_modules` inside a folder that the editor has
open. Installed elsewhere, it reports TS18124.

### Monorepos

A package manager that hoists dependencies installs the mapper in the
repository's `node_modules`, outside the package. `tsc` finds it there, and so
does an editor that has the repository open. An editor that has only the package
open doesn't load it. To open a package alone, have its own `node_modules` hold
the mapper:

| Package manager           | By default              | So that the package holds the mapper                                                          |
| ------------------------- | ----------------------- | --------------------------------------------------------------------------------------------- |
| pnpm                      | links it in the package | nothing to do, unless `node-linker=hoisted` is set                                            |
| npm                       | hoists it               | `install-strategy=linked` in `.npmrc`                                                         |
| Yarn, node-modules linker | hoists it               | `nodeLinker: pnpm` in `.yarnrc.yml`, or `"installConfig": { "hoistingLimits": "workspaces" }` |

Yarn's `hoistingLimits` copies every dependency of the package into its
`node_modules`: 69 MB for `examples/kysely`, which used it. Its
`nodeLinker: pnpm` and npm's `install-strategy=linked` link them instead, but
change how the whole repository installs. A link counts as inside the package:
the language server looks at where `node_modules` is, not at where it links to.

## Lint and format

A `.tssql` file is TypeScript under another name. oxfmt can format it, and
oxlint's type-aware rules can see its types, but each needs a setting. This was
checked with oxfmt 0.82.0, oxlint 1.97.0 and tsrs 7.1.0-rc.3.

### Format with oxfmt

Tell oxfmt that `.tssql` files are TypeScript, in its configuration:

```ts
import { defineConfig } from 'oxfmt';

export default defineConfig({
    associations: [{ files: ['**/*.tssql'], language: 'typescript' }]
});
```

oxfmt then formats the file's code, and the expressions in each `${}`. It leaves
the text of each `` sql`…` `` template as it is written: it doesn't format SQL.

Formatting can move a statement to the next line, as it breaks a long arrow
function. A `// @ts-expect-error` above it then no longer covers the statement.
Put the directive on the line just above the template.

### Lint with oxlint

oxlint runs its type-aware rules in `tsrs-lint` when `tsrs` is installed.
`tsrs-lint` refuses a `tsconfig.json` that lists a content mapper:

```text
tsconfig.json:20:5: error typescript(tsconfig-error): Invalid tsconfig help: Content mappers require the '--runExternalCode' command line flag to be enabled.
```

oxlint passes `tsrs-lint` no flags of its own, so `tsrs-lint` takes
`--runExternalCode` from the environment. Only the value `1` turns it on:

```sh
TSRS_LINT_RUN_EXTERNAL_CODE=1 oxlint --type-aware
```

Set it wherever oxlint runs: in the script that lints, and in CI. Run without
it, oxlint prints that error alone and exits with 1. An editor's oxlint needs
the variable in its environment too, which wasn't checked.

As with `tsc --runExternalCode`, this runs the mapper from `node_modules`. The
rules in `.ts` files then see the types that the mapper gives the `.tssql` files
that they import.

What doesn't work yet: oxlint reports nothing in a `.tssql` file itself. It
lints only the extensions that it knows, and has no setting that adds one, so no
rule runs there. Even with `--type-check`, its type errors and SQL errors show
only in `tsc`.

## Options

| Option           | Default          | What it does                                                                                    |
| ---------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `schema`         | none             | Schema files (globs, relative to tsconfig.json) the statements are typed against, in name order |
| `typer`          | `"static"`       | What types statements against `schema`: `"static"`, `"checked"` or `"pglite"`, described below  |
| `databaseUrlEnv` | `"DATABASE_URL"` | The environment variable (or `.env` entry) with a connection string, when `schema` isn't set    |
| `driver`         | `"pg"`           | The client that decodes rows: `"pg"`, `"postgres"` or `"pglite"`, which decides some types      |
| `modules`        | `["tssql"]`      | The modules whose `sql` export is the tag                                                       |
| `maxVariants`    | `64`             | How many variants one statement may have, as [Variants](#variants) counts them                  |
| `sqlErrors`      | `"by-kind"`      | How a statement's errors reach TypeScript: `"by-kind"` or `"diagnostics"`, described below      |

### Variants

A ``${cond ? sql`…` : sql`…`}`` is a choice between two fragments, and a
statement with choices is several statements: its variants. The mapper types
each, and `maxVariants` caps how many there may be:

- A variant takes one arm of each choice that it meets. A choice inside an arm
  that it doesn't take makes no variants of its own. So a chain of 6 choices,
  each in the first arm of the one before, makes 7 variants, not 64.
- A choice in a `const` fragment that a statement uses twice takes the same arm
  at both, as at run time. Two choices written alike are two choices, which make
  4 variants.
- Two arms that build the same SQL are two variants, each with its own errors.
- 6 choices one after another make 64 variants, and 7 make 128, more than the
  default allows.

The mapper counts a statement's variants before it types any, and stops counting
at one more than `maxVariants`. A statement with more is reported as tssql1002,
and gets `any` for its row, as a statement with an error does.

A value that several variants have takes a type that each of them accepts: the
intersection of the types that they give it. So does a value in a fragment that
several statements use. Where no value has every type, as where one variant
casts the value to an `int` and another to a `text`, the type is `never`, and
TypeScript reports the value:

```text
error TS2345: Argument of type 'string' is not assignable to parameter of type 'never'.
```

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

### One mistake, one error

A statement with an error gets `any` for its row and for how many rows it
returns, and takes values of any type. TypeScript does the same for a module
that it can't find: what is imported from it is `any`, and the one error is at
the import. So the code that uses the row raises no errors of its own, in any
file, and `tsc` prints only the SQL error:

```text
src/users.tssql(4,20): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
```

With `unknown`, each use of the row would be an error too
(`'user' is of type 'unknown'`), and so would a call that needs one row
(`Query<unknown, "many">` is not a `Query<unknown, "one">`). What `any` costs is
where TypeScript drops a semantic error, under `--noCheck` or in a file with
`// @ts-nocheck`: nothing else shows the mistake there, and the declarations
that `tsc` writes have `Query<any, any>`. A run that checks, or
`"sqlErrors": "diagnostics"`, shows it.

When nothing can type the statements, the reason is reported once in each
`.tssql` file, on its first statement or `SqlType`, rather than on each: no
schema files, no database, or schema files that Postgres refuses. Postgres'
error then names the schema file, its line and its column:

```text
src/posts.tssql(4,5): error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:4:1: relation "accounts" does not exist
```

Postgres gives no position for an error that it finds while running a statement,
such as a foreign key to a table that doesn't exist. The place is then the start
of that statement.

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
  and `@tssql/typer`'s `DescribedTyper` types what it describes. It works out
  what can be NULL from the statement and the catalog, less precisely than the
  static typer does. A schema file that the static typer refuses is typed this
  way too.
- Without `schema`, the Postgres typer over the database that `DATABASE_URL`
  names, through postgres.js.

The Postgres typer is one typer over two describers. PGlite is opened as it is
behind the schema-file typer: with the extensions that the schema files create,
where PGlite bundles them, and with the search_path `public` where the files
leave it empty. The types, what can be NULL and the cardinality are decided in
`@tssql/typer`, for every describer alike, and `source/statement-result.ts`
writes every typer's answer as TypeScript, with `@tssql/typer/render`. So a
statement gets the same TypeScript from each typer, apart from NULL,
cardinality, and the shape of JSON that the statement builds.

- Only the static typer works out that a statement returns one row, or at most
  one. Postgres says only whether a statement returns rows, so a statement that
  Postgres types returns `"many"`, or `"none"`. That leaves the adapters' `one`
  and `oneOrNull` out for it, since they take only a query that returns at most
  one row.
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

Every statement is typed from the schema files as they were when the project
opened, by the static typer and by PGlite alike. TypeScript watches the files
and opens the project again when one changes, and the types change then. The
project keeps the files' text in memory while it is open.

## Troubleshooting

`tssql doctor`, the command of the `tssql` package, says what keeps the mapper
from typing a project, and how to fix it:

```sh
npx tssql doctor            # the project of ./tsconfig.json
npx tssql doctor apps/web   # another project
```

It checks the config, where the mapper is installed, the package's scripts, VS
Code's settings and where declarations go. Then it starts the mapper as
TypeScript does, and prints what the process wrote to stderr, which TypeScript
doesn't show. Where the mapper runs, it prints each option that the mapper
refuses, which `tsc` leaves out beside an error on the `.tssql` files. It exits
with 1 when it finds an error. It can't see how an editor starts TypeScript, or
which Node the editor runs the mapper on.

When the mapper doesn't load, TypeScript can't type a `.tssql` file, and each
import of one fails with TS2307. The cause is on `tsconfig.json`: last in
`tsc`'s output, and in an editor's list of problems rather than in the open
file.

| Message                                                                                                                                 | Where                                          | Cause                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| TS2307: Cannot find module './queries.tssql' or its corresponding type declarations.                                                    | each import of a `.tssql` file                 | The mapper didn't load: one of the causes below. Alone, with nothing on `tsconfig.json`: `contentMappers` names no `@tssql/mapper`. |
| TS18068: Content mappers require the '--runExternalCode' command line flag to be enabled.                                               | `tsconfig.json`                                | `tsc` or `tsrs` without `--runExternalCode`; in an editor, external code not allowed, as [the editor](#the-editor) says.            |
| TS18075: The content mapper package '@tssql/mapper' could not be resolved.                                                              | the config that lists the mapper               | No `node_modules/@tssql/mapper` in that config's folder or one above it.                                                            |
| TS18124: The content mapper package '@tssql/mapper' is outside the open workspace and will not be loaded.                               | `tsconfig.json`, in an editor                  | The mapper is in a `node_modules` above the open folder, as a hoisting package manager puts it: see [Monorepos](#monorepos).        |
| TS18125: The content mapper '@tssql/mapper' returned virtual extension '.ts', whose module format does not match declaration output ... | each `.tssql` file                             | `declaration` with an `outDir` or `declarationDir` in a package of another `"type"` than the `.tssql` files'.                       |
| TS18069: The content mapper '@tssql/mapper' failed to transform this file. The content mapper process failed ...                        | each `.tssql` file                             | The mapper's process didn't start, or ended: no `node` on the `PATH`, or a Node that can't run it. `tssql doctor` shows why.        |
| TS2305: Module '"./queries.tssql"' has no exported member 'getUser'.                                                                    | each import from a `.tssql` file, in an editor | As TS18069, which is on the `.tssql` file.                                                                                          |
| TS18120: Content mapper output extension mapping from '.tssql' to '.js' requires 'rewriteRelativeImportExtensions' to be enabled.       | `tsconfig.json`                                | `rewriteRelativeImportExtensions` is off.                                                                                           |

A mapper that dies writes why to stderr, which `tsc` drops. The language server
logs it, in lines that start `[content mapper: @tssql/mapper] stderr:`, when the
editor starts it with trace logging.

Once the mapper runs, its own errors have the code `tssql`:

| Code      | Cause                                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| tssql1001 | Postgres, or the static typer for it, refuses the statement, as [SQL errors](#sql-errors-and-type-errors) says |
| tssql1002 | The statement has more [variants](#variants) than `maxVariants`                                                |
| tssql1003 | Nothing to type the statement against: no `schema`, and no database URL                                        |
| tssql1004 | The schema files couldn't be loaded, or the database couldn't be reached                                       |
| tssql1005 | A bug in tssql                                                                                                 |
| tssql1100 | An invalid option in the mapper's entry in `tsconfig.json`                                                     |

## Developing

`yarn build` bundles the package into `dist/` with rolldown and writes the
declarations with `tsc`. The manifest's command runs `mapper.js`, which imports
`#main`. In the workspace, the package's exports and `#main` name the source.
Those of its `publishConfig` name `dist/`, which `yarn pack` and
`yarn npm publish` use, since Yarn publishes the manifest as it is. npm would
pack the source's, so `prepack` refuses any package manager but Yarn.
