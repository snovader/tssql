# tssql

SQL in TypeScript template literals, typed by your database.

```ts
// queries.tssql
import { sql } from "tssql";

export function getUser(id: number) {
  return sql`select id, name, email from users where id = ${id}`;
}
```

```ts
// main.ts
import { execute } from "tssql/kysely";
import { getUser } from "./queries.tssql";

const [user] = await execute(db, getUser(1));
//     ^? { id: number; name: string; email: string | null } | undefined
```

A `.tssql` file is a TypeScript module. Write as many queries as you like in it, share logic between them, compose them from fragments, and export whatever you want. The only difference from a `.ts` file is that each `` sql`…` `` gets its types from Postgres: the row it returns and the type of every `${value}`. A misspelled column is an error at the column, and a value of the wrong type is a TypeScript error at the value.

It is built on [content mappers](https://github.com/microsoft/typescript-go/pull/4712), new in TypeScript 7.1 (currently in beta). There is no code generation and no watcher.

## How it works

The content mapper (`@tssql/mapper`) is a process `tsc` and the TypeScript language server start for `.tssql` files. For each file it:

1. Parses it and finds the `` sql`…` `` templates of the `sql` imported from `tssql`.
2. Builds the statement each one sends, with `$1`, `$2`, … for the values. A statement with optional fragments is several statements, and tssql builds each.
3. Has Postgres describe each statement without running it. Postgres is either PGlite loaded with your schema files, or the database `DATABASE_URL` names. The mapper reads the column and parameter types, and from the statement itself works out what can be NULL.
4. Hands TypeScript the file with type arguments inserted after each tag:

   ```ts
   sql<{ id: number; name: string; email: string | null }, [number]>`select id, name, email from users where id = ${id}`
   ```

   Every other character maps back to the file verbatim, so hover, completion, rename and go-to-definition work in a `.tssql` file as in any `.ts` file.

At run time, `sql` is an ordinary tag that builds `{ text, values }`. Since a `.tssql` file is TypeScript, running it only takes Node's type stripping or your bundler's TypeScript loader.

## Setup

> Not on npm yet. In this repository, see [examples/kysely](examples/kysely).

Requirements: TypeScript 7.1 (`typescript@beta`) and Node 24 or later.

```sh
pnpm add tssql
pnpm add -D @tssql/mapper typescript@beta
```

Register the mapper in `tsconfig.json`:

```jsonc
{
  "compilerOptions": { /* ... */ },
  "contentMappers": [
    {
      "package": "@tssql/mapper",
      "extensions": [".tssql"],
      "options": { "schema": "db/schema.sql" }
    }
  ]
}
```

Type-check with `--runExternalCode`, which lets `tsc` run content mappers:

```sh
tsc --noEmit --runExternalCode
```

To type against a running database instead of schema files, leave out `schema` and set `DATABASE_URL`, either in the environment or in a `.env` file next to `tsconfig.json`.

### Running .tssql files

| Where | How |
| --- | --- |
| Node | `node --import tssql/register main.ts` |
| Vite | `import tssql from "tssql/vite"`, then `plugins: [tssql()]` |
| esbuild | `loader: { ".tssql": "ts" }` |

### Editor

VS Code, Cursor and other editors using the TypeScript 7 extension (`TypeScriptTeam.native-preview`) need three settings:

```json
{
  "files.associations": { "*.tssql": "typescript" },
  "js/ts.experimental.useTsgo": true,
  "js/ts.tsdk.path": "./node_modules/typescript"
}
```

Then trust the workspace: content mappers run only in trusted workspaces.

## Writing queries

**Values** become parameters. TypeScript checks each one against the type Postgres gave it:

```ts
export const byEmail = (email: string) => sql`select id from users where email = ${email}`;
```

A parameter takes `null` where the statement accepts one:
- in an `insert` or `update` of a nullable column;
- in `coalesce(${x}, …)`;
- in `${x}::int is null`;
- in `is [not] distinct from ${x}`.

For a list, use an array parameter: `` where id = any(${ids}) ``.

**Fragments** are spliced into the statement. tssql follows a fragment written in one of these forms:

```ts
const visible = sql.fragment`p.status = 'published'`;                  // a const in the same file

export function listPosts(filter: { authorId?: number; search?: string }) {
  return sql`
    select p.id, p.title from posts p
    where ${visible}
    ${filter.authorId !== undefined ? sql`and p.author_id = ${filter.authorId}` : sql``}
    ${filter.search ? sql`and p.title ilike ${"%" + filter.search + "%"}` : sql``}`;
}
```

- **`cond ? a : b` choices:** each one doubles the statements to check. tssql checks every combination (up to `maxVariants`), and the row type is the union of what the combinations return.
- **Subqueries:** a `const` holding a whole `` sql`…` `` can be interpolated as one.
- **Unfollowed fragments:** tssql reads the source, not types, so it can't follow a fragment returned by a function or imported from another file. That shows up as a type error on the `${}`.
- **Branching between whole statements** is plain TypeScript, because each `` sql`…` `` is typed on its own.

**The template is read raw**, so `'\d+'` reaches Postgres as written. The exceptions are `` \` `` and `\$`, which stand for `` ` `` and `$`.

**Explicit type arguments** (`` sql<MyRow>`…` ``) are left alone. tssql still checks the statement.

## Running queries

| Client | |
| --- | --- |
| Kysely | `execute(db, query)` from `tssql/kysely`, or `db.executeQuery(compile(query))` |
| node-postgres | `run(client, query)` from `tssql/pg`, which uses a named prepared statement |
| postgres.js | `run(sql, query)` from `tssql/postgres` |
| Anything else | `query.text` and `query.values` |

`RowOf<typeof query>` is a query's row type.

## Options

These go in the `options` of the `contentMappers` entry.

| Option | Default | |
| --- | --- | --- |
| `schema` | none | Schema files (globs, relative to `tsconfig.json`) loaded into PGlite in name order. When unset, tssql uses the database the environment variable names. |
| `databaseUrlEnv` | `"DATABASE_URL"` | The environment variable holding the connection string. tssql reads it from the environment or from `.env`. |
| `driver` | `"pg"` | Which client decodes rows: `"pg"` (also Kysely's `PostgresDialect`), `"postgres"` (postgres.js) or `"pglite"`. This decides, for example, whether an `int8` is a `string` or a `number`. |
| `modules` | `["tssql"]` | The modules whose `sql` export is the tag. |
| `maxVariants` | `64` | How many combinations of optional fragments one statement may have. |

## How types are inferred

- **Column and parameter types** come from Postgres. Enums become unions of their labels, domains take their base type, and arrays become arrays where the driver parses them.
- **Nullable columns:** a table's column is nullable unless it is `NOT NULL`, or when it comes from the null side of an outer join. A strict test in `WHERE` (`p.title = ${x}`, `p.id is not null`) rules that side's NULL rows back out.
- **Non-null expressions:** literals, `count()`, `exists()`, `coalesce()` with a non-null argument, and operators over non-null operands. Other expressions are nullable.
- **Columns that pass through a CTE, a subquery in `FROM`, or a set operation** are nullable.

## Limitations

- **Beta:** TypeScript 7.1 is in beta, and the content mapper protocol may still change.
- **Hidden errors in `tsc`:** when any file has a tssql diagnostic, `tsc` prints those and skips type errors and option errors. The editor shows all of them.
- **Schema changes in a running database:** an editor picks them up only after the TypeScript server restarts. Schema files are watched.
- **Postgres only** for now.
- **No SQL editor support:** there is no SQL highlighting or completion inside templates yet.
- **No build step yet:** the packages run from their TypeScript sources, and need one before they can be published (Node does not strip types in `node_modules`).

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
```

| Package | |
| --- | --- |
| [packages/tssql](packages/tssql) | The runtime: the `sql` tag, the adapters for Kysely, pg and postgres.js, and the Node and Vite loaders. It has no dependencies. |
| [packages/mapper](packages/mapper) | The content mapper. Its tests cover the scanner, the transform, the typer (against PGlite, and postgres.js over a socket), `tsc`, and the language server. |
| [examples/kysely](examples/kysely) | Kysely on PGlite: `pnpm typecheck`, `pnpm start`. |

Set `TS_CONTENT_MAPPER_DEBUG=1` to see the protocol exchange and the mapper's logs.
