# tssql

The runtime of `.tssql` files: a `sql` tag that builds a parameterized
statement, adapters that run it with Kysely, pg or postgres.js, and the ways to
run and publish `.tssql` files.

A `.tssql` file is a TypeScript module. The content mapper types its `sql`
templates from the database; at run time a query is an object with its `text`,
which has `$1`, `$2`, … placeholders, and its `values`. It also keeps its
template's parts, under a symbol, for a query that splices it in. Running a
`.tssql` file only needs its types stripped.

Requires Node.js 24 or later. Only Node 26 is tested.

## Exports

| Import            | What it is                                                                                                                                             | Needs      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `tssql`           | `sql`, `sql.fragment`, `isFragment`, `Query`, `Fragment`, `RowOf`, `Cardinality`, `CardinalityError`, `SqlType`, and `Driver`, `TypedFor` and `RunsOn` |            |
| `tssql/kysely`    | `compile(query)`, `execute(db, query)`, `one`, `oneOrNull`, `none`, `WithDriver` and `DriverOf`                                                        | `kysely`   |
| `tssql/pg`        | `prepared(query)`, `run(client, query)`, `one`, `oneOrNull`, `none` and `statementName`                                                                | `pg`       |
| `tssql/postgres`  | `run(sql, query)`, `one`, `oneOrNull` and `none`                                                                                                       | `postgres` |
| `tssql/register`  | `node --import tssql/register`, which runs `.tssql` imports                                                                                            |            |
| `tssql/vite`      | `tssql()`, a Vite plugin                                                                                                                               | `vite` 8   |
| `tssql` (command) | `tssql strip <rootDir> <outDir>`, for libraries                                                                                                        |            |
| `tssql` (command) | `tssql doctor [project]`, which says why `.tssql` files aren't typed                                                                                   |            |

The drivers and Vite are optional peer dependencies. The package has no
dependencies of its own.

## Drivers

```ts
import { execute } from 'tssql/kysely';
import { run } from 'tssql/pg';
import { activeUsers } from './queries.tssql';

// Kysely: a Kysely instance or a transaction, whose type names its driver
const rows = await execute(db, activeUsers(true));

// pg: a Client, Pool or PoolClient. pg prepares the statement on the server
// under a name derived from its text.
const rows2 = await run(pool, activeUsers(true));
```

`tssql/postgres`'s `run(sql, query)` takes a postgres.js `sql`, a reserved
connection or a transaction, and runs the query as a prepared statement.

pg and postgres.js keep a prepared statement for each text on each connection
until it closes. A query whose text varies, such as one that splices a fragment
per item of a list, prepares a statement for every length it's run with. Pass
the list as one value instead: `where id = any(${ids})`.

### Which driver decodes the rows

The driver decides some of a row's types: pg and postgres.js decode an int8 to a
string, PGlite to a number. The content mapper types the rows for its `driver`
option. Where a row's types depend on it, the query's type says which drivers
decode the row as typed, as `TypedFor`:

```ts
Query<{ n: string }, 'one'> & TypedFor<'pg' | 'postgres'>
```

Each adapter takes only a query that its driver decodes as typed:

| Adapter          | Its driver                                    |
| ---------------- | --------------------------------------------- |
| `tssql/pg`       | `'pg'`                                        |
| `tssql/postgres` | `'postgres'`                                  |
| `tssql/kysely`   | the one that the Kysely's database type names |

A query typed for another driver is a type error. A query that every driver
decodes alike has no `TypedFor`, and runs with every adapter; so does one built
without the mapper.

Kysely's dialect decides its driver, and a `Kysely`'s type doesn't say which
dialect it has. Name it in the database type, with `WithDriver`:

| Dialect                          | Database type                       |
| -------------------------------- | ----------------------------------- |
| `PostgresDialect`, which uses pg | `Kysely<WithDriver<'pg'>>`          |
| `PGliteDialect`                  | `Kysely<WithDriver<'pglite'>>`      |
| With tables for Kysely's builder | `Kysely<Tables & WithDriver<'pg'>>` |

```ts
import { Kysely, PGliteDialect } from 'kysely';
import type { WithDriver } from 'tssql/kysely';

const db = new Kysely<WithDriver<'pglite'>>({ dialect: new PGliteDialect({ pglite }) });
```

A `Kysely` whose type names no driver, such as a `Kysely<unknown>`, runs only
the queries that every driver decodes alike. Nothing checks that `WithDriver`
names the dialect's driver, as nothing at the type level knows the dialect: keep
them side by side.

The query is still a plain object: `text` and `values` run it with any client,
and `RowOf` gives its row. An adapter of your own takes
`Query<Row> & RunsOn<'pg'>` to check the same.

### How many rows

The content mapper writes into each query's type how many rows its statement
returns, its `Cardinality`, as `Query<Row, 'zero-or-one'>`. Each adapter has a
function for each, which takes only a query whose type allows it:

| Cardinality     | The statement                                           | Its function | Which returns |
| --------------- | ------------------------------------------------------- | ------------ | ------------- |
| `'one'`         | `select count(*) …`, `insert … values (…) returning …`  | `one`        | `Row`         |
| `'zero-or-one'` | `select … where id = ${id}`, by a primary or unique key | `oneOrNull`  | `Row \| null` |
| `'many'`        | any other that returns rows                             | `run`        | `Row[]`       |
| `'none'`        | `update …` without `returning`                          | `none`       | nothing       |

`oneOrNull` also takes a query of exactly one row. `run`, which is `execute` in
`tssql/kysely`, takes a query of any cardinality and returns its rows.

```ts
import { one, oneOrNull, run } from 'tssql/pg';
import { userById, userCount, activeUsers } from './queries.tssql';

const user = await oneOrNull(pool, userById(id)); // User | null
const { n } = await one(pool, userCount());
const users = await run(pool, activeUsers(true)); // User[]

// TypeScript refuses it: a user by key may not exist
await one(pool, userById(id));
```

The caller picks the function because a type doesn't reach the run time: a
`.tssql` file runs with its types stripped, so the query object doesn't know its
cardinality.

The function checks the rows against it. Where they contradict it, it throws a
`CardinalityError`, whose message gives what was expected, how many rows came
and the statement's text, without its values:

- `one`, for any number of rows but one
- `oneOrNull`, for more than one
- `none`, for any

The type comes from the schema files, so the database may disagree with it. A
trigger can skip the row that an INSERT returns, for example. A type written by
hand may also be wrong. Throwing rather than returning the first row keeps a
wrong type from going unnoticed.

Only the mapper's static typer works out `'one'` and `'zero-or-one'`. A
statement that Postgres types is `'many'` or `'none'`, as `@tssql/mapper`'s
README says.

Without the content mapper, a query is `Query<Row, 'many'>`, which only `run`
takes. A function declared to return `Query<Row>` returns a query of any
cardinality, which only `run` takes too. Declare `Query<Row, 'one'>` to keep it.

## The schema's types

`SqlType<'name'>` is a type of the schema, named as in SQL:

```ts
// schema.tssql
import type { SqlType } from 'tssql';

export type PostStatus = SqlType<'post_status'>; // "draft" | "published" | "archived"
```

In a `.tssql` file, the content mapper fills it in from the schema: an enum is
the union of its labels, a domain its base type, and the rest what the driver
decodes it to. Anywhere else, it's `unknown`, so export it from a `.tssql` file
and import it where it's needed. `@tssql/mapper`'s README says more.

## Running `.tssql` files

### Node

```sh
node --import tssql/register main.ts
```

The hook hands `.tssql` files to Node's own type stripping, which also strips
`main.ts`. Stack traces show the `.tssql` file's own lines and columns, since
Node replaces types with spaces.

The hook loads the source through the hooks registered before it, which may
serve or change it. It works under `--no-strip-types` as well, such as beside
the TypeScript hook of `@snovader/node-hooks`:

```sh
node --no-strip-types --import @snovader/node-hooks/register --import tssql/register main.ts
```

Node doesn't strip types inside `node_modules`, so a library publishes the
JavaScript of its `.tssql` files ([below](#publishing-a-library)).

### Vite

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { tssql } from 'tssql/vite';

export default defineConfig({ plugins: [tssql()] });
```

The plugin compiles `.tssql` files with Vite's own TypeScript transform, in the
dev server and in builds.

### esbuild

No plugin: tell esbuild that `.tssql` files are TypeScript.

```js
import * as esbuild from 'esbuild';

await esbuild.build({
    entryPoints: ['src/main.ts'],
    bundle: true,
    loader: { '.tssql': 'ts' }
});
```

### rolldown

No plugin either:

```js
// rolldown.config.js
import { defineConfig } from 'rolldown';

export default defineConfig({
    input: 'src/main.ts',
    moduleTypes: { '.tssql': 'ts' }
});
```

## Publishing a library

The content mapper tells `tsc` that a `.tssql` file's output is `.js`. So `tsc`
emits `queries.d.ts` for `queries.tssql`, and rewrites imports of
`./queries.tssql` to `./queries.js`, but writes no `queries.js`, as it writes no
JavaScript for a mapped file. `tssql strip` writes it:

```json
{
    "type": "module",
    "scripts": {
        "build": "tsc && tssql strip src dist"
    }
}
```

`tssql strip <rootDir> <outDir>` writes the JavaScript of each `.tssql` file
under `rootDir` to the same path under `outDir`, with `.js` for `.tssql`, as
`tsc` does for `.ts` files with `rewriteRelativeImportExtensions`:

- It strips types with Node's own type stripping, as `tssql/register` does, so
  syntax that needs more than stripping, such as an `enum`, fails in both.
- It rewrites relative imports of `.ts`, `.tsx`, `.mts`, `.cts` and `.tssql`
  files to `.js`, `.js`, `.mjs`, `.cjs` and `.js`, but not of declarations. A
  dynamic import whose argument isn't a string literal, such as
  ``import(`./${name}.ts`)``, stays as it is, where `tsc` would rewrite it at
  run time with a helper.
- Lines and columns stay those of the `.tssql` file, except on a rewritten
  import, so the output needs no source map.
- It writes ES modules, and fails where a package.json above `outDir` has a
  `type` other than `module`, as Node would load them as CommonJS. Without a
  `type`, Node detects their syntax.
- It fails where `tsc` writes the same file for another one, such as
  `queries.ts` beside `queries.tssql`.
- It checks and strips every file before it writes any.

Pass `tsc`'s `rootDir` and `outDir`. It skips `node_modules` and hidden
directories, and follows symbolic links. Where it finds no `.tssql` file, it
says so and succeeds.

## Checking the setup

`tssql doctor` says what keeps the content mapper from typing a project's
`.tssql` files, and how to fix it:

```sh
npx tssql doctor            # the project of ./tsconfig.json
npx tssql doctor apps/web   # a folder with a tsconfig.json, or the file
```

```text
tssql doctor: tsconfig.json

@tssql/mapper 0.0.0, in node_modules/@tssql/mapper, runs under node v26.13.1 (/opt/homebrew/Cellar/node/26.13.1_4/bin/node).

error: The script "typecheck" runs `tsc -p .`, without --runExternalCode, which TypeScript needs to run a content mapper. It reports TS2307 on each import of a .tssql file, and TS18068, "Content mappers require the '--runExternalCode' command line flag", last.
  fix: Add --runExternalCode to the command in "typecheck".

1 error, 0 warnings.
```

It reads the project's `tsconfig.json`, and the configs it extends, and checks:

| What                  | It reports                                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `contentMappers`      | an error where no entry names `@tssql/mapper`                                                                           |
| The mapper's package  | an error where TypeScript can't resolve it, from the config that lists it                                               |
| Where it's installed  | a warning where it's above the package's folder, which an editor opened on the package doesn't load                     |
| The package's scripts | an error for each `tsc` or `tsrs` on the project without `--runExternalCode`                                            |
| VS Code's settings    | an error where the package's `.vscode/settings.json` turns content mappers off, and a warning for one in a folder above |
| Where declarations go | an error where they'd go to a package of another `"type"`                                                               |
| The mapper's process  | an error where it doesn't start or doesn't answer, with what it wrote to stderr                                         |
| What the mapper says  | an error for each option that it refuses, and where it can't type a statement, as with no schema files                  |

It starts the mapper as TypeScript does, with the `node` on the `PATH`, opens
the project, and transforms a `.tssql` file of one statement, `select 1`. A
project on a database URL connects to the database, as for `tsc`. The fix that
it names for a mapper that doesn't run depends on how it fails: a process that
ends, one that doesn't answer, or one that answers with an error. It doesn't
check how an editor starts TypeScript, or which Node the editor runs the mapper
on.

Each message names what TypeScript reports for the problem. The mapper's README
lists those messages. The command exits with 1 when it finds an error, and with
0 when it finds only warnings, or nothing.

## Developing

`yarn build` bundles the package into `dist/` with rolldown and writes the
declarations with `tsc`. The exports of `package.json` name the source, and
those of its `publishConfig` name `dist/`, which `yarn pack` and
`yarn npm publish` use; npm would pack the source's, so `prepack` refuses any
package manager but Yarn.
