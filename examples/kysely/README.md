# tssql with Kysely

A small app that uses `tssql` from end to end. Its SQL lives in `.tssql` files.
TypeScript types each statement from the migrations, with no database running.
At run time Kysely runs the statements against PGlite, an in-memory Postgres.

| Path                        | What it is                                                    |
| --------------------------- | ------------------------------------------------------------- |
| `migrations/*.sql`          | The schema: two tables, two enums and a view                  |
| `src/users.tssql`           | Queries on users: an insert with `returning`, plain selects   |
| `src/posts.tssql`           | Queries on posts: a shared fragment and a branching statement |
| `src/schema.tssql`          | The two enums, named in TypeScript                            |
| `src/database.ts`           | PGlite, migrated, behind Kysely's PGlite dialect              |
| `src/app.ts`, `src/main.ts` | The app, and the script that runs it                          |
| `test/app.test.ts`          | Runs the app, and checks what the rows hold at run time       |

## Run it

The packages are not published yet, so the example runs inside this repository's
workspace. From the repository's root:

```sh
yarn install
cd examples/kysely
yarn typecheck
yarn start
yarn test
```

`yarn start` prints what the app found, as indented JSON:

```json
{
    "author": "Ada",
    "found": "Brian",
    "feed": ["Fragments", "Hello"],
    "tagged": ["Fragments"],
    "body": "About Fragments.",
    "stats": [{ "name": "Ada", "published": 2 }]
}
```

## How it fits together

### 1. The schema files

The migrations in `migrations/` are plain SQL. The mapper reads them in name
order, as `src/database.ts` runs them. Prefix their names with numbers to keep
that order.

The mapper understands tables, enums, views, constraints and defaults without
Postgres. `author_stats` is a view: Postgres keeps no NOT NULL for a view's
columns, but the mapper works it out from the view's query, so `name` is a
`string` and `last_published_at` a `Date | null`.

### 2. The TypeScript configuration

`tsconfig.json` names the content mapper and the schema files:

```jsonc
{
    "compilerOptions": {
        "rewriteRelativeImportExtensions": true
        // ...
    },
    "contentMappers": [
        {
            "package": "@tssql/mapper",
            "options": {
                "schema": "migrations/*.sql",
                "driver": "pglite"
            }
        }
    ]
}
```

- `schema` is a glob, relative to `tsconfig.json`.
- `driver` says which client decodes the rows, which decides some types.
  Kysely's `PGliteDialect` hands over PGlite's rows, so it's `"pglite"`. With
  it, a `bigint` column such as `count(*)` is a `number`; with `"pg"`, it would
  be a `string`. Running such a query with a driver that decodes it otherwise is
  a type error, as [Running](#5-running) shows.
- `rewriteRelativeImportExtensions` is required by the mapper's manifest
  (TS18120), even though this project emits nothing.

The mapper's options are described in its
[README](../../packages/mapper/README.md).

### 3. The queries

A `.tssql` file is a TypeScript module. Each `` sql`…` `` in it gets the types
of its statement: the row that it returns, and the type of each `${}` value.

```ts
export const userByEmail = (email: string) => sql`
    select id, name, email, role
    from users
    where email = ${email}`;
```

`userByEmail` returns a
`Query<{ id: number; name: string; email: string; role: "reader" | "author" | "editor" }>`.
A `.ts` file imports it as it imports any module, with its extension:
`import { userByEmail } from './users.tssql'`.

`src/posts.tssql` shows the other shapes:

- **A fragment.** `sql.fragment` makes a piece of SQL that statements splice in,
  as `visible` is. It is typed through the statements that use it.
- **A branching statement.** `searchPosts` adds a condition, or a column, with a
  `? :` between an `sql` template and an empty one. The mapper types every
  combination. The row type is the union of their rows, so a caller narrows a
  column that only some return: `'body' in row ? row.body : undefined`.

  ```ts
  ${search.tag ? sql`and ${search.tag} = any (p.tags)` : sql``}
  ```

- **An insert and an update with `returning`.** Their rows are typed like a
  select's.

The mapper sees only the file's syntax. A `${}` is a fragment only where the
file shows it: an inline `sql` or `sql.fragment`, a `const` declared with one,
or a `? :` between two of those. Anything else is a value, sent as a parameter.

### 4. The schema's types

`src/schema.tssql` names the enums of the migrations in TypeScript:

```ts
import type { SqlType } from 'tssql';

export type Role = SqlType<'user_role'>;
export type PostStatus = SqlType<'post_status'>;
```

The mapper fills in each `SqlType` from the migrations, as it types the
statements: `Role` is `"reader" | "author" | "editor"`. A migration that adds a
label changes it, with nothing to generate. `src/users.tssql` imports `Role` for
`createUser`'s parameter.

A name is written as in SQL, and one that the migrations don't define is an
error at its place:

```text
src/schema.tssql(8,29): error tssql1001: type "user_rol" does not exist
```

### 5. Type checking

```sh
yarn typecheck
```

runs `tsc -p . --runExternalCode`. TypeScript runs a content mapper only with
`--runExternalCode`. Without it, every import of a `.tssql` file fails with
TS2307, and the cause, TS18068 on `tsconfig.json`, comes last.

A mistake in a statement is reported at its place in the `.tssql` file. Write
`nmae` for `name` in `userByEmail`, and `tsc` prints:

```text
src/users.tssql(8,16): error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".
```

A statement with an error has the row `any`, so what uses its row adds no
errors: the app's `found?.name` is `any` until the mistake is fixed.

A value of the wrong type is TypeScript's own error. Pass `'admin'` as a role:

```text
src/app.ts(48,60): error TS2345: Argument of type '"admin"' is not assignable to parameter of type '"author" | "editor" | "reader"'.
```

A mistake in a migration is reported once in each `.tssql` file, on its first
statement or `SqlType`, since none can be typed without the schema. It names the
migration, the line of the statement that Postgres refused, and Postgres'
message:

```text
src/posts.tssql(14,6): error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:5:1: relation "accounts" does not exist
src/schema.tssql(8,28): error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:5:1: relation "accounts" does not exist
src/users.tssql(7,47): error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:5:1: relation "accounts" does not exist
```

### 6. Lint and format

The repository's `yarn lint:check` and `yarn format:check` cover the example.
oxfmt formats the `.tssql` files as TypeScript, and leaves the SQL in each
template as it is. The type-aware lint rules see the types that the mapper gives
the queries, since the lint scripts set `TSRS_LINT_RUN_EXTERNAL_CODE=1` for
`tsrs-lint`. Write `ada.name + ada.created_at` as the report's author, and `tsc`
accepts it, but oxlint knows that `created_at` is a `Date`:

```text
examples/kysely/src/app.ts:59:28: error typescript(restrict-plus-operands): Invalid operand of type 'Date' for a '+' operation.
```

The mapper's README has the settings for a project of your own.

### 7. Running

```sh
yarn start
```

runs `node --import tssql/register src/main.ts`. The hook hands each `.tssql`
file to Node's own type stripping. Node runs `.ts` files the same way, so
nothing is built.

`execute(db, query)` from `tssql/kysely` runs a query and returns its rows,
typed by the mapper. It takes a `Kysely` or a transaction:

```ts
const ids = await db.transaction().execute(trx => writePosts(trx, ada.id));
```

`execute` always returns a list. The mapper also types how many rows each
statement returns, and `tssql/kysely` has a function for each answer:

| Function    | Takes a statement that returns         | Returns          |
| ----------- | -------------------------------------- | ---------------- |
| `one`       | exactly one row, such as an insert's   | the row          |
| `oneOrNull` | at most one row, such as `userByEmail` | the row, or null |

```ts
const ada = await one(db, createUser('Ada', 'ada@example.com', 'author'));
const found = await oneOrNull(db, userByEmail('brian@example.com'));
```

Passing `one` a statement that may return no row is a type error:

```text
src/app.ts(55,33): error TS2345: Argument of type 'Query<{ id: number; name: string; email: string; role: "author" | "editor" | "reader"; }, "zero-or-one">' is not assignable to parameter of type 'Query<{ id: number; name: string; email: string; role: "author" | "editor" | "reader"; }, "one"> & RunsOn<"pglite">'.
  Type 'Query<{ id: number; name: string; email: string; role: "author" | "editor" | "reader"; }, "zero-or-one">' is not assignable to type 'Query<{ id: number; name: string; email: string; role: "author" | "editor" | "reader"; }, "one">'.
    Type '"zero-or-one"' is not assignable to type '"one"'.
```

Each function also checks the rows that came back, and throws a
`CardinalityError` where their count isn't what the type says. A statement that
may return many rows, such as `searchPosts`, runs with `execute`.

Kysely's dialect decides which driver decodes the rows, and a `Kysely` doesn't
say which dialect it has. So `src/database.ts` names the driver in its type:

```ts
export type Database = Kysely<WithDriver<'pglite'>>;
```

`tssql/kysely` then runs only the queries that the mapper typed for PGlite's
rows. The mapper marks a query whose row another driver would decode otherwise:
`authorStats` is a
`Query<{ …; published: number; … }, "many"> & TypedFor<"pglite">`, since pg
would make its `count(*)` a string. Name `'pg'` instead, and `tsc` refuses it:

```text
src/app.ts(59,37): error TS2345: Argument of type 'Query<{ author_id: number; name: string; published: number; last_published_at: Date | null; }, "many"> & TypedFor<"pglite">' is not assignable to parameter of type 'Query<{ author_id: number; name: string; published: number; last_published_at: Date | null; }, Cardinality> & RunsOn<"pg">'.
```

A query that every driver decodes alike, such as `userByEmail`, has no mark, and
runs with any. A `Kysely` that doesn't name its driver runs only those.

The database type has no tables: the queries are typed in `.tssql` files, so
Kysely's own query builder has none to know.

### 8. The editor

The language server of TypeScript 7.1 runs the mapper when the editor starts it
with `runExternalCode`. It then shows the row on hover, completes inside `${}`,
and reports SQL errors as you type. It rereads the migrations when they change.

It loads a content mapper only from a `node_modules` inside a folder that the
editor has open. Installed elsewhere, imports of `.tssql` files fail with
TS2307, and `tsconfig.json` has TS18124. The repository installs with Yarn's
`pnpm` linker, which links each workspace's dependencies into its own
`node_modules`. The example's holds a link to the mapper, so the example works
opened on its own as well as with the repository. The mapper's
[README](../../packages/mapper/README.md#monorepos) compares the ways for each
package manager.

`yarn doctor` runs `tssql doctor`, which says what keeps the mapper from typing
the example, if anything does. A project of your own runs `npx tssql doctor`.
The script names the command's file, since `yarn tssql` fails here: Yarn 4.18.1
with the `pnpm` linker looks for the command of a workspace that has peer
dependencies under `.yarn/__virtual__`, which it doesn't write.

## What it doesn't do

- The app runs its migrations itself, each once, on a new database. A real app
  keeps track of those it ran, with a migration tool.
- oxlint doesn't lint the `.tssql` files themselves. Their type errors and SQL
  errors show only in `tsc`.
