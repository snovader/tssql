# Typed SQL: the landscape (December 2026)

> This records the state on 2026-12-11. Paths that it mentions may refer to the
> old prototype.

A survey of tools that give SQL static types: how each gets its schema, how it
infers query types, and what tssql should take from them. Checked against
repositories, npm and docs on **2026-12-11**. Star counts and release dates are
from that day. Claims we could not confirm are marked _unverified_. reylo is
covered in depth elsewhere and appears here only as one row.

## Summary

- **The field moved in autumn 2026.** Since the TypeScript 7.1 beta
  (2026-10-20), at least eight projects type `.sql` files through content
  mappers. They include reylo (1.9k★, weekly releases), Lojhan/typed-sql,
  cubos/typedpg, pg_describe, sqlsure, trisql and hyper-sql. TypeSQL
  (ismailkarsli) parses SQL inside the TypeScript type checker instead. "Types
  from SQL with no codegen" is no longer unique to tssql.
- **Content mappers can't map `.ts` files.** TS18066 rejects a mapper extension
  that ends in a built-in one. So no mapper can type `` sql`…` `` inside a `.ts`
  file. The `.tssql` host file (TypeScript plus many queries and fragments) is
  still a distinct position: everyone else maps one `.sql` file per query or
  file, or uses `sql("…")` strings.
- **Most tools get types the same way.** Postgres describes the statement and
  returns the types. Nullability is what separates tools. It comes in four
  tiers, weakest first:
  1. `attnotnull` only;
  2. `attnotnull` plus an `EXPLAIN` pass to find outer joins;
  3. a static analysis of the query's syntax tree;
  4. a full analyser that rebuilds Postgres semantics.
- **Typing without a database.** There are two routes:
  - **Rebuild Postgres statically:** sqlc, SQLDelight, typedpg, sqlty, scythe,
    TypeSQL.
  - **Run a real engine in-process:** PGlite (tssql's prototype, sqlsure,
    trisql, bun-sqlgen) or H2 (jOOQ).

  The static route is still wrong in many documented ways after years of work.
  In August 2026 sqlc removed its database-only analyzer and is building a new
  static core, which fails 292 of its own golden cases.

- **Views are the hard part on both routes.** A real Postgres reports every view
  column as nullable (`attnotnull = false`). Static tools re-type the view body
  with their own inference, so every gap in that inference carries into the
  view. Only tools that analyse the view's defining query get view nullability
  right: Kanel `resolveViews`, pg_describe, and in part reylo.
- **Cardinality inference is rare.** Only reylo, wsporto/typesql, pg_describe
  and Gel infer one row, many rows or none. Everyone else asks the user to pick
  a method (`:one`, `fetch_one`, `executeTakeFirst`).
- **TypeScript 7.1 is not stable yet.** The RC `7.1.1-rc` came out 2026-12-04
  and the final is due "in the next two weeks". npm `latest` is 7.0.2. There is
  still no official helper library for the protocol, only
  `typescript/schemas/contentmapper.schema.json`. The prototype's "stable
  2026-11-24" assumption was wrong.

## Comparison table

**Schema source**

- **live DB:** a database that has to be running.
- **embedded:** an in-process engine (PGlite, H2, SQLite).
- **static:** schema or migration files parsed by the tool.
- **hand:** a schema written by the user in TypeScript.

**Inference**

- **describe:** the database prepares the statement.
- **own:** the tool's own parser and type rules.
- **builder:** types computed from query-builder generics.
- **type-level:** SQL parsed inside the TypeScript type checker.

**Nullability tiers:** N0 none or by hand · N1 `attnotnull` · N2 N1 plus EXPLAIN
for outer joins · N3 syntax-tree analysis · N4 full analyser.

| Tool                                                                                                                                                                 | Schema source                                             | Inference                                              | Nullability                                                           | Cardinality                                                                      | JSON / arrays / enums                                      | Composition                                             | DX                                                   | DBs                                                     | State (2026-12-11)                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **tssql prototype**                                                                                                                                                  | embedded (PGlite + schema files) or live DB               | describe                                               | N3 (libpg-query + catalog)                                            | none (`Row[]`)                                                                   | enums via describe; no JSON shapes                         | same-file fragments, `?:` variants (2^n)                | content mapper, no codegen, errors at column         | PG                                                      | Oct 2026 prototype                                                                                                           |
| [reylo](https://github.com/reylosql/reylo)                                                                                                                           | live DB; `.cache/` offline                                | describe + own Rust engine                             | N4                                                                    | inferred (unique key / `limit 1` → `Row\|null`, aggregate → `Row`, DML → `void`) | JSON shapes, enum/CHECK unions                             | one statement per `.sql` file                           | content mapper, loader, build plugins                | PG, MySQL, SQLite; ClickHouse and SQL Server in preview | v0.11.1 (12-09), 1917★                                                                                                       |
| [sqlc](https://github.com/sqlc-dev/sqlc)                                                                                                                             | static (DDL + migrations); live DB optional               | own (pg_query_go; pure-Go `oliphant` on main)          | N3 with many gaps                                                     | declared (`:one :many :exec`)                                                    | arrays always non-null elements; `json_agg` untyped; enums | `sqlc.narg`, `sqlc.slice`, `sqlc.embed`; no dynamic SQL | `sqlc generate`, `vet`; no editor integration        | PG, MySQL, SQLite (+4 on main)                          | v1.31.1 (2026-04-22); main very active                                                                                       |
| [sqlc-gen-typescript](https://github.com/sqlc-dev/sqlc-gen-typescript)                                                                                               | via sqlc                                                  | via sqlc                                               | via sqlc                                                              | via sqlc                                                                         | no enums; unknown types → `string`                         | –                                                       | wasm plugin                                          | PG, MySQL, SQLite                                       | v0.1.3 (2024-01), stale                                                                                                      |
| [sqlx](https://github.com/transact-rs/sqlx) (Rust)                                                                                                                   | live DB; `.sqlx/` offline cache                           | describe                                               | N2 (EXPLAIN VERBOSE; plan-dependent)                                  | by method (`fetch_one/optional/all`)                                             | overrides in alias (`"col!"`, `"col?: T"`)                 | literals only; `QueryBuilder` unchecked                 | compile-time macros; `prepare --check` in CI         | PG, MySQL, SQLite                                       | 0.9.1 (2026-11-17); moved to transact-rs                                                                                     |
| [sqlx-ts](https://github.com/JasonShin/sqlx-ts)                                                                                                                      | live DB                                                   | own (sqlparser-rs) + information_schema + PREPARE      | N1–N3 _(unverified)_                                                  | annotations                                                                      | `-- @result`/`@param` overrides                            | –                                                       | Rust CLI codegen                                     | PG, MySQL, SQLite                                       | v0.49.0 (10-11)                                                                                                              |
| [SQLDelight](https://github.com/sqldelight/sqldelight)                                                                                                               | static (`.sq` / `.sqm`)                                   | own (sql-psi grammar, function tables written by hand) | N3                                                                    | by method (`executeAsOne…`)                                                      | PG enums; `json_agg` wrongly non-null                      | –                                                       | Gradle codegen, IntelliJ plugin                      | SQLite, PG, MySQL, HSQL (Kotlin only)                   | 2.4.1 (2026-10)                                                                                                              |
| [PgTyped](https://github.com/adelsz/pgtyped)                                                                                                                         | live DB                                                   | describe                                               | N1 (outer joins missed, #551)                                         | none                                                                             | `Json` only; enum unions                                   | parameter expansions; no composition                    | watch-mode codegen                                   | PG                                                      | 2.4.3 (2025-03); maintenance mode                                                                                            |
| [SafeQL](https://github.com/ts-safeql/safeql)                                                                                                                        | live DB or shadow DB from migrations                      | describe + libpg-query AST                             | N3                                                                    | none                                                                             | `json_build_object` / `jsonb_agg` shapes; literal unions   | inlines postgres.js / Slonik fragments; skips ternaries | ESLint rule, autofix writes `sql<T>`; needs DB in CI | PG                                                      | 5.4.5 (11-23); v6 rewrite underway                                                                                           |
| [Prisma TypedSQL](https://www.prisma.io/docs/orm/prisma-client/using-raw-sql/typedsql)                                                                               | live DB at generate time                                  | describe                                               | N2 (EXPLAIN, "credits sqlx")                                          | none                                                                             | no JSON shapes; `-- @param` annotations                    | none                                                    | `prisma generate --sql`                              | PG, MySQL, SQLite                                       | Preview in 7; **not in Prisma 8.0** ([scorecard](https://github.com/prisma/orm/blob/main/scorecard/13-raw-and-typed-sql.md)) |
| [@pgkit/typegen](https://github.com/mmkal/pgkit/tree/main/packages/typegen)                                                                                          | live DB (`psql \gdesc`)                                   | describe + pgsql-ast-parser                            | N3                                                                    | none                                                                             | –                                                          | writes types back into source                           | codegen                                              | PG                                                      | 0.6.1 (2025-08), slowing                                                                                                     |
| [Kysely](https://github.com/kysely-org/kysely) + [kysely-codegen](https://github.com/RobinBlomberg/kysely-codegen)                                                   | live DB introspection or hand                             | builder                                                | `leftJoin` shadows the table as nullable; no `IS NOT NULL` narrowing  | `executeTakeFirst` → `T\|undefined`                                              | `jsonArrayFrom` with JSON-"dehydrated" types               | `$if` makes columns optional                            | editor-native; `sql<T>` untyped                      | PG, MySQL, SQLite, MSSQL, PGlite                        | 0.29.9; 0.30 beta                                                                                                            |
| [Drizzle](https://github.com/drizzle-team/drizzle-orm)                                                                                                               | hand (TS schema); `pull` introspects                      | builder                                                | left join makes the whole joined object nullable; aggregates `\|null` | arrays; `findFirst` → `\|undefined`                                              | `$type<T>()` assertion                                     | `$dynamic()`                                            | editor-native; `sql<T>` untyped                      | PG, MySQL, SQLite, +MSSQL/Cockroach in 1.0              | 0.45.4; 1.0.0-rc.6                                                                                                           |
| [ts-sql-query](https://github.com/juanluispaz/ts-sql-query)                                                                                                          | hand (classes)                                            | builder                                                | optional props; `forUseInLeftJoin()`                                  | strict: `executeSelectOne` rejects 0 or >1                                       | –                                                          | `*IfValue`, `dynamicPick`, `optionalJoin`               | editor-native; typed fragments checked at runtime    | 6 DBs                                                   | 1.69.0; 2.0 beta (12-10)                                                                                                     |
| [Zapatos](https://github.com/jawj/zapatos)                                                                                                                           | live DB introspection                                     | hand result type for `db.sql`; shortcuts typed         | NOT NULL only                                                         | `selectOne` / `selectExactlyOne`                                                 | `lateral` JSON nesting                                     | `db.sql` interpolations                                 | codegen of `schema.d.ts`                             | PG                                                      | 6.6.1 (2025-09), quiet                                                                                                       |
| Kanel / pg-to-ts / supabase gen types                                                                                                                                | live DB introspection                                     | none for queries                                       | NOT NULL; Kanel `resolveViews` parses view SQL                        | –                                                                                | branded IDs; pg-to-ts JSON types from comments             | –                                                       | codegen                                              | PG                                                      | Kanel 4.0.6 active                                                                                                           |
| [Slonik](https://github.com/gajus/slonik)                                                                                                                            | none                                                      | runtime Standard Schema                                | runtime                                                               | runtime-checked `one`/`maybeOne`/`many`                                          | –                                                          | `sql.fragment`, `sql.join`                              | no static types                                      | PG                                                      | 49.15.0 active                                                                                                               |
| [Gel/EdgeDB](https://docs.geldata.com/reference/using/js/queries)                                                                                                    | live server                                               | describe (`.edgeql`)                                   | server                                                                | server-reported `One` / `AtMostOne` / `Many`                                     | full                                                       | builder                                                 | codegen                                              | Gel                                                     | company sunset 2025-12                                                                                                       |
| [TypeSQL (karsli)](https://github.com/ismailkarsli/TypeSQL)                                                                                                          | static (DDL at type level) or Kysely/Drizzle/Prisma types | type-level (TS 7.1)                                    | N3                                                                    | –                                                                                | literal-key JSON                                           | `sql("…")` strings, not tagged templates                | no codegen; 4096-token cap, TS2589                   | PG, SQLite, MySQL                                       | 9.2.1 (11-21), 63★                                                                                                           |
| [typed-sql (Lojhan)](https://github.com/Lojhan/typed-sql)                                                                                                            | committed `schema.json` snapshot                          | own per-dialect grammar                                | N3                                                                    | inferred                                                                         | `jsonb_build_object` shapes                                | `sql` tag in `.ts` through overlay + LSP proxy          | `typed-sql check`; plain `tsc` sees `unknown`        | PG, MySQL, SQLite, MSSQL, DuckDB                        | v3.0.0 (11-11), 82★                                                                                                          |
| [typedpg](https://github.com/cubos/typedpg)                                                                                                                          | static (migrations, PG 19 parser)                         | own                                                    | N4 (claims)                                                           | used by lint rules                                                               | JSONB domains                                              | `sql("…")` overloads; `.sql` via mapper                 | gen + mapper + VS Code; ~60 lints                    | PG                                                      | v0.9.2 (12-11), 5★                                                                                                           |
| [sqlty](https://github.com/jirikuncar/sqlty)                                                                                                                         | static (schema dump / migrations)                         | own                                                    | N3                                                                    | –                                                                                | –                                                          | TS/JS tags via ESLint plugin; Python; Go                | lints + LSP                                          | PG, SQLite, MySQL                                       | v0.10.0 (12-01), beta                                                                                                        |
| [wsporto/typesql](https://github.com/wsporto/typesql)                                                                                                                | live DB                                                   | own ANTLR + DB                                         | N3 (`IS NOT NULL` refines)                                            | **inferred** from PK/unique / `LIMIT 1`                                          | nested results                                             | dynamic ORDER BY                                        | codegen                                              | MySQL, SQLite, libSQL, D1, PG (exp.)                    | v0.25.0 (11-06)                                                                                                              |
| PGlite mappers: [sqlsure](https://github.com/AfshinJalili/sqlsure), [trisql](https://github.com/hatappo/trisql), [bun-sqlgen](https://github.com/ilbertt/bun-sqlgen) | embedded (PGlite + DDL/migrations)                        | describe                                               | N1–N3                                                                 | sqlc-style annotations (sqlsure)                                                 | –                                                          | –                                                       | content mapper / codegen                             | PG                                                      | 1–115★, experimental                                                                                                         |
| [hyper-sql](https://github.com/RunicCore/hyper-sql)                                                                                                                  | scratch SQLite / rolled-back PG txn → `sql.lock`          | describe                                               | from lock                                                             | –                                                                                | –                                                          | comment annotations                                     | mapper reads lock; stale lock is an error            | SQLite, PG                                              | 0.1.0                                                                                                                        |
| [pg_describe (seralexeev)](https://github.com/seralexeev/pg_describe)                                                                                                | live PG with a C extension                                | PG's own analyser/rewriter                             | N4 (views expanded)                                                   | none / ≤1 / 1 / many                                                             | –                                                          | –                                                       | mapper + lock                                        | PG                                                      | one-day burst, Oct 2026                                                                                                      |
| [jOOQ DDLDatabase](https://www.jooq.org/doc/latest/manual/code-generation/codegen-meta-sources/codegen-ddl/)                                                         | DDL translated to in-memory H2                            | builder (Java DSL)                                     | –                                                                     | –                                                                                | –                                                          | –                                                       | codegen                                              | many                                                    | 3.21.10                                                                                                                      |
| [squawk](https://github.com/sbdchd/squawk), [Postgres LS](https://github.com/supabase-community/postgres-language-server)                                            | static (squawk) / DB snapshot + file DDL (PGLS)           | own semantics                                          | –                                                                     | –                                                                                | –                                                          | –                                                       | linters/LSP; **no TS types**                         | PG                                                      | active                                                                                                                       |
| Squirrel (Gleam), pggen (Go), postgresql-typed (Haskell), FSharp.Data.SqlClient                                                                                      | live DB                                                   | describe                                               | N1–N2                                                                 | annotations (`:one`, `SingleRow`)                                                | –                                                          | –                                                       | codegen / compile time                               | PG / MSSQL                                              | mixed                                                                                                                        |

## How the families work

### Describe-based: ask a database

PgTyped, SafeQL, Prisma TypedSQL, sqlx, Squirrel, reylo, pgkit and the tssql
prototype all send Parse/Describe and read back parameter and column type OIDs.
For columns that come straight from a table, they look up
`pg_attribute.attnotnull` via the table OID and column number. The type is exact
by construction: the database resolved overloads, casts, extensions and
search_path. What separates them is nullability:

- **N1, `attnotnull` only:**
  [PgTyped](https://github.com/adelsz/pgtyped/blob/master/packages/query/src/actions.ts)
  and pggen. Every computed column is nullable. The NOT NULL column of a
  left-joined table is typed non-null, which is wrong
  ([pgtyped#551](https://github.com/adelsz/pgtyped/issues/551)).
- **N2, plus `EXPLAIN (VERBOSE, FORMAT JSON)`:**
  [sqlx](https://github.com/transact-rs/sqlx/blob/main/sqlx-postgres/src/connection/describe.rs),
  Prisma
  ([quaint](https://github.com/prisma/prisma-engines/blob/main/quaint/src/connector/postgres/native/mod.rs),
  which credits sqlx) and Squirrel. The inner side of a left or right join
  becomes nullable, and both sides of a full join. The answer depends on the
  plan and so on table statistics
  ([sqlx#2800](https://github.com/transact-rs/sqlx/issues/2800), open). sqlx 0.9
  forces a generic plan to reduce this.
- **N3, an analysis of the syntax tree:** SafeQL (libpg-query,
  [generate.ts](https://github.com/ts-safeql/safeql/blob/main/packages/generate/src/generate.ts)),
  pgkit and the tssql prototype. SafeQL's changelog is a good list of what this
  takes: pessimistic aggregates, `IS NOT NULL` narrowing, LATERAL, CTEs that
  carry left-join nullability. Its open bugs show the risk when its inference
  overrides the type Postgres described
  ([#539](https://github.com/ts-safeql/safeql/issues/539)). It also rejects SQL
  that the parser's grammar is older than
  ([#540](https://github.com/ts-safeql/safeql/issues/540)).
- **N4, a full analyser:** reylo's engine and pg_describe (Postgres's own
  analyser in a C extension).

Parameter nullability can't be learned from Postgres. Everyone uses annotations
for it: PgTyped `:p!`, Prisma `$1:alias?`, reylo `::nullable(T)`, sqlc
`sqlc.narg`.

**Offline and CI.** sqlx's `.sqlx/query-<hash>.json` with
`cargo sqlx prepare --check`, reylo's `.cache/` and hyper-sql's `sql.lock` all
cache the database's answers. Regenerating any of them needs a database. SafeQL,
PgTyped and Prisma 7 have no cache and need a database in CI. SafeQL can at
least build a shadow database from migrations.

### Builders: types from a schema type plus generics

Kysely, Drizzle, ts-sql-query, Orchid and Zapatos's shortcuts compute result
types in TypeScript. Their raw-SQL escape hatch (`sql<T>`) is a trusted
assertion. Lessons for a raw-SQL typer:

- **Outer joins null the whole relation.** Kysely shadows the joined table as
  `Nullable<…>` and Drizzle nulls the joined object. A right or full join also
  nulls the relations already joined. Kysely admits it can't trace where a
  selection came from, so it nulls even literals.
- **Soundness leaks at aggregates and `IS NOT NULL`.** Kysely types `max`/`sum`
  as non-null and doesn't narrow on `is not null`; you fix it with
  `$narrowType`. Drizzle types aggregates `| null`.
- **Cardinality is a set of methods.** ts-sql-query's `executeSelectOne` rejects
  on zero rows _or_ more than one, while Kysely's `executeTakeFirst` silently
  drops extra rows.
- **JSON changes types.** Kysely's `ShallowDehydrate` turns `Date` into `string`
  and numeric types into `number` inside `jsonArrayFrom`.
- **Optional fragments make optional columns.** Kysely `$if` and ts-sql-query
  `dynamicPick`.
- **Type-checker cost is a real limit.** Kysely hits TS2589 at about 46
  unaliased outer joins
  ([#2374](https://github.com/kysely-org/kysely/issues/2374)), and Drizzle's
  `$inferInsert` grew quadratically
  ([#6391](https://github.com/drizzle-team/drizzle-orm/issues/6391)). Both
  publish instantiation benchmarks per release.

### Type-level parsers

TypeSQL (karsli), kuindji/typed-sql and dbtyper parse SQL inside TypeScript's
types. TypeSQL needs TS 7.1 and is capped at 4096 tokens per statement. Wide
selects, nested subqueries and long `IN` lists hit TS2589, TS5114 or TS5115. It
works with `sql("…")` strings only, because TypeScript doesn't expose a tagged
template's text to the type system
([limits](https://github.com/ismailkarsli/TypeSQL/blob/main/packages/docs/guide/limits.md)).
Unsupported syntax is a compile error, never `any`.

### Content mappers (TypeScript 7.1)

The protocol is JSON-RPC over stdio: `initialize`, `openProject`, `transform`,
`closeProject`
([typescript-go#4712](https://github.com/microsoft/typescript-go/pull/4712),
[TypeScript#63936](https://github.com/microsoft/TypeScript/pull/63936)).
Official docs are still an open PR
([TypeScript#65582](https://github.com/microsoft/TypeScript/pull/65582)).
`tsc --lsp --runExternalCode` landed 2026-12-07
([#65849](https://github.com/microsoft/TypeScript/pull/65849)).

There are many non-SQL precedents: Vue, Svelte, Astro, Ember, MDX, CSS Modules,
gql.tada, OpenAPI and colinhacks/motherload. Community SDKs exist
([sxzz/ts-content-mapper](https://github.com/sxzz/ts-content-mapper),
[colinhacks/content-mapper-starter](https://github.com/colinhacks/content-mapper-starter)).

typedpg reports the problem the prototype found: `tsc` treats mapper diagnostics
like syntax errors and then skips the semantic pass
([cubos/typedpg#109](https://github.com/cubos/typedpg/pull/109)). Legacy
tsserver plugins (ts-sql-plugin, typescript-sql-tagged-template-plugin) don't
load under TS 7
([TypeScript#64356](https://github.com/microsoft/TypeScript/issues/64356)), and
both have been unmaintained since 2023.

## Typing without a database

### Four ways to get a schema without a server

| Approach                    | Examples                                                                                                                                                            | Semantics come from                                   | Main weakness                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Real parser, own semantics  | sqlc (libpg_query; the pure-Go `oliphant` port of libpg_query 18 on main, [#4561](https://github.com/sqlc-dev/sqlc/pull/4561)), typedpg, sqlty, Postgres LS, squawk | Rebuilt by hand: function catalog, casts, nullability | Every Postgres rule has to be rewritten, and gaps become wrong types                                                                         |
| Own grammar, own semantics  | SQLDelight (sql-psi), wsporto/typesql (ANTLR), sqlx-ts (sqlparser-rs), TypeSQL (TS types)                                                                           | Hand-written tables                                   | Unknown syntax or function fails the build ([sqldelight#5051](https://github.com/sqldelight/sqldelight/issues/5051)) or needs ignore markers |
| Translate and run elsewhere | jOOQ DDLDatabase → H2                                                                                                                                               | H2                                                    | H2's semantics, not your database's: "cannot simulate your SQL"                                                                              |
| Embedded real engine        | PGlite (tssql prototype, sqlsure, trisql, bun-sqlgen, ts-sqlx), SQLite in-memory (hyper-sql)                                                                        | The real planner                                      | Extensions not compiled for the engine; startup time; nullability still needs analysis                                                       |

Atlas, which only diffs schemas, still requires a "dev database" because
"parsing schemas and migrations is not enough"
([atlasgo.io](https://atlasgo.io/concepts/dev-database)).

### Following migrations

- **sqlc** reads atlas, dbmate, golang-migrate, goose, sql-migrate and tern
  directories
  ([ddl.md](https://github.com/sqlc-dev/sqlc/blob/main/docs/howto/ddl.md)).
  - It skips down migrations and applies files in **lexicographic** order, so
    numbers need zero-padding.
  - `ALTER TABLE` support is limited to ADD COLUMN, DROP COLUMN and RENAME.
  - It strips psql meta-commands such as `\restrict`.
- **SQLDelight** applies numbered `.sqm` files (`deriveSchemaFromMigrations`).
  `verifySqlDelightMigration` checks them against `.db` snapshots in real
  SQLite.
- **sqlsure** skips goose and dbmate down sections when loading migrations into
  PGlite.
- **jOOQ** sorts semantically, alphanumerically or in Flyway order.
- **No static tool tracks dependencies.** TypeSQL lets you drop a column a view
  uses, and squawk only just added dependency tracking for DROP COLUMN.
- **An embedded engine gets all of this for free.** It just runs the files and
  rejects invalid DDL.

### Views

This is the hardest case, and both routes fail in their own way:

- **A real engine (describe, PGlite) under-reports.**
  - Postgres stores view columns with `attnotnull = false`, so describe-based
    tools type every view column as nullable. Affected: sqlx
    [#3372](https://github.com/transact-rs/sqlx/issues/3372), kysely-codegen
    (all materialized-view columns nullable), supabase gen types (users patch it
    with `MergeDeep`).
  - reylo documents materialized views as all-nullable
    ([limits](https://reylo.dev/docs/postgres.md)).
- **Static tools re-type the view body with their own inference and store it as
  a table.**
  - Examples: sqlc
    [view.go](https://github.com/sqlc-dev/sqlc/blob/main/internal/sql/catalog/view.go),
    SQLDelight.
  - Every gap in query inference becomes a gap in the view: sqlc types a scalar
    subquery inside a view as non-null
    ([#4262](https://github.com/sqlc-dev/sqlc/issues/4262)).
  - Materialized views fail to parse or rename in sqlc
    ([#2300](https://github.com/sqlc-dev/sqlc/issues/2300),
    [#3371](https://github.com/sqlc-dev/sqlc/issues/3371)).
- **What works is a hybrid: the real engine for types, and the tool's own
  nullability analysis run on the view's defining query.**
  - Kanel's `resolveViews` parses view SQL to recover nullability (documented as
    "use with caution").
  - pg_describe expands views through Postgres's rewriter.
  - A schema-file tool has the `CREATE VIEW` syntax tree already, and PGlite can
    return the normalized definition with `pg_get_viewdef`.
  - Analyse each view once, in dependency order, and treat its columns'
    nullability like table `NOT NULL`. Queries that read the view then get
    correct nullability, and so do views built on views.

### Functions

- **sqlc generates its built-in catalog from a real PG 16.** It has about 2,776
  functions in JSONL on main. **No PostgreSQL built-in is marked nullable**, so
  `sum`, `max` and `json_agg` come out NOT NULL
  ([#3028](https://github.com/sqlc-dev/sqlc/issues/3028)).
- **sqlc types user functions by their declared return type.**
  - The result is non-null by default
    ([#4121](https://github.com/sqlc-dev/sqlc/issues/4121)).
  - `SETOF` and record returns are weak
    ([#941](https://github.com/sqlc-dev/sqlc/issues/941),
    [#2916](https://github.com/sqlc-dev/sqlc/issues/2916)).
  - Unknown functions become `any` unless `strict_function_checks` is on.
- **SQLDelight keeps a `when` table of functions written by hand, per dialect.**
  It types `json_agg` as non-null JSON, although it returns NULL over zero rows
  ([PostgreSqlTypeResolver](https://github.com/sqldelight/sqldelight/blob/master/dialects/postgresql/src/main/kotlin/app/cash/sqldelight/dialects/postgresql/PostgreSqlTypeResolver.kt)).
  It has no `CREATE FUNCTION`.
- **No tool analyses PL/pgSQL bodies.** reylo falls back to declared types.
- **An embedded engine resolves overloads, polymorphic returns and user
  functions exactly.** It leaves only the nullability of function results to
  infer: strict functions propagate null, and aggregates are nullable without
  `GROUP BY`.

### Extensions

- **sqlc** loads function lists for 34 contrib extensions on `CREATE EXTENSION`.
  - The legacy path loads extension _functions_ but not extension _types_.
  - pgvector has a built-in Go mapping; PostGIS needs overrides.
- **PGlite** 0.6.0 (2026-11-23)
  [lists about 45 extensions](https://github.com/electric-sql/pglite/tree/main/docs/extensions),
  including pgvector, PostGIS, citext, hstore, ltree, pg_trgm, uuid-ossp,
  pgcrypto and Apache AGE.
  - TimescaleDB and anything not compiled to WASM are missing.
  - Extensions must be passed to the constructor, so a schema-file loader has to
    map each `CREATE EXTENSION x` to the matching PGlite import.
- **TypeSQL** skips extensions.

### Where static nullability is documented wrong

Test cases for tssql's analyser, whatever schema source it uses:

- **Join side:**
  - RIGHT or FULL joins don't null earlier joins
    ([sqlc#4690](https://github.com/sqlc-dev/sqlc/issues/4690)).
  - Left join to a subquery
    ([sqlc#4117](https://github.com/sqlc-dev/sqlc/issues/4117)).
  - Self-join ([sqlc#3269](https://github.com/sqlc-dev/sqlc/issues/3269)).
  - `sqlc.embed` on a left join
    ([sqlc#2997](https://github.com/sqlc-dev/sqlc/issues/2997)).
- **Casts drop nullability:** `expr::text` becomes non-null
  ([sqlc#3710](https://github.com/sqlc-dev/sqlc/issues/3710)).
- **UNION** uses only the left arm
  ([sqlc#2080](https://github.com/sqlc-dev/sqlc/issues/2080)). PgTyped goes the
  other way and makes everything nullable
  ([pgtyped#431](https://github.com/adelsz/pgtyped/issues/431)).
- **Arithmetic** is always `int NOT NULL`
  ([output_columns.go](https://github.com/sqlc-dev/sqlc/blob/main/internal/compiler/output_columns.go)).
- **CASE** looks only at `ELSE`, and **COALESCE** counts only column and
  constant arguments (same file).
- **COALESCE or CASE over a left-join column** was typed non-null
  ([sqldelight#6191](https://github.com/sqldelight/sqldelight/issues/6191)).
- **Scalar and correlated subqueries:**
  [sqlc#4262](https://github.com/sqlc-dev/sqlc/issues/4262),
  [sqldelight#3552](https://github.com/sqldelight/sqldelight/issues/3552).
- **Array elements** are always non-null
  ([sqlc#185](https://github.com/sqlc-dev/sqlc/issues/185), open since 2019).
- **Aggregates:** non-null in sqlc
  ([#3028](https://github.com/sqlc-dev/sqlc/issues/3028)). Over-cautious
  elsewhere: `COUNT(*)` is `Option` in sqlx
  ([#696](https://github.com/transact-rs/sqlx/issues/696)), and Prisma makes
  COALESCE, COUNT and CASE nullable
  ([#25168](https://github.com/prisma/orm/issues/25168)).
- **CTEs and LATERAL:** LATERAL can't see outer columns
  ([sqlc#4182](https://github.com/sqlc-dev/sqlc/issues/4182)), and COALESCE
  fails inside a CTE
  ([sqlc#3381](https://github.com/sqlc-dev/sqlc/issues/3381)).
- **`RETURNING old.*` after `ON CONFLICT DO NOTHING`** is typed non-null
  ([sqlx#4332](https://github.com/transact-rs/sqlx/issues/4332)).

### What sqlc's history shows

- **1.23 (2023):** added database-backed analysis to clear its backlog of
  `analyzer` bugs. The database overrides **types only**; nullability still
  comes from the static rules
  ([analyze.go](https://github.com/sqlc-dev/sqlc/blob/main/internal/compiler/analyze.go)),
  and enums regressed to `interface{}`
  ([#3948](https://github.com/sqlc-dev/sqlc/issues/3948)).
- **2025-12:** tried database-only analysis
  ([#4237](https://github.com/sqlc-dev/sqlc/pull/4237)).
- **2026-08-07:** removed it again
  ([#4545](https://github.com/sqlc-dev/sqlc/pull/4545)).
- **Now:** building a new static core.
  - Its catalog lives in SQLite.
  - "goldeneye" checks the dialect data byte for byte against live databases.
  - It has the correct rules: CASE nullable unless every branch is non-null,
    COALESCE nullable only if every argument is
    ([expr.go](https://github.com/sqlc-dev/sqlc/blob/main/internal/core/analyzer/expr.go)).
  - It sits behind `SQLCEXPERIMENT=coreanalyzer` and fails 292 cases against the
    legacy goldens ([#4618](https://github.com/sqlc-dev/sqlc/pull/4618)).

The lesson: a database gives types cheaply, but nobody gets nullability from a
database. It always takes an analyser, and that analyser is most of the work.

## Ideas for tssql

### Adopt

1. **Keep an embedded real engine as the schema interpreter for schema files.**
   PGlite gets the types of functions, operators, overloads, casts and many
   extensions right by construction. It also validates DDL and follows
   migrations by simply running them. The static route (sqlc after six years,
   SQLDelight) is still wrong on arithmetic, casts and function catalogs. Spend
   the effort on nullability, not on re-implementing type resolution.
2. **Type views by analysing their definitions.** Analyse each view's defining
   query (from the `CREATE VIEW` syntax tree, or `pg_get_viewdef` from PGlite)
   with tssql's own nullability analysis, in dependency order. Store the
   per-column results as if they were `NOT NULL` constraints. Materialized views
   work the same way. This fixes what both camps get wrong: everything nullable
   on describe tools, inherited gaps on static tools.
3. **Turn the documented failures above into a regression corpus.** Use the
   sqlc, SQLDelight, SafeQL, PgTyped and sqlx issues, each as a fixture with the
   expected type. The rules to encode:
   - a right or full join nulls everything joined before it;
   - COALESCE is non-null if any argument is;
   - CASE is non-null only if every branch is;
   - casts and strict functions carry nullability through;
   - aggregates without `GROUP BY` are nullable (except `count`);
   - scalar subqueries are nullable;
   - UNION merges both arms;
   - `json_agg` and `array_agg` are nullable;
   - array elements are nullable unless known;
   - `WHERE x IS NOT NULL` narrows.
4. **Infer cardinality.** The established rules (reylo, wsporto/typesql, Gel):
   - equality on a primary key, a unique key or every column of a composite
     unique key, or `LIMIT 1`, gives `Row | null`;
   - an aggregate without `GROUP BY` gives `Row`;
   - DML without `RETURNING` gives `void`;
   - anything else gives `Row[]`.

   Pair this with runtime-checked helpers that reject more than one row where
   one was promised (ts-sql-query `executeSelectOne`, Slonik `one`/`maybeOne`).

5. **Give each table one source of nullability.** Builders null the whole joined
   relation, and the analyser should track which relation each output column
   came from. Kysely can't do this and over-nulls as a result.
6. **Treat JSON results as their own type mapping.** Infer `json_build_object`
   and `json_agg` shapes (SafeQL, reylo, typed-sql). Inside JSON, map types the
   way JSON serialises them: `timestamptz` becomes `string`, `int8` and
   `numeric` become `number` or `string` (Kysely `ShallowDehydrate`).
7. **Write escape hatches in SQL, and use `unknown` for gaps.** Use the
   column-alias overrides people already know (`"col!"`, `"col?"`, `"col: T"`
   from sqlx and PgTyped), plus a parameter-nullability marker. Where analysis
   gives up, the type should be `unknown` or a diagnostic, never `any` or
   `string`; sqlc-gen-typescript falls back to `string`.
8. **For the live-database path, commit a cache or lock file and offer
   `--check`.** sqlx's `.sqlx`, reylo's `.cache` and hyper-sql's `sql.lock` all
   do this, so CI needs neither a database nor PGlite startup. Report a stale
   entry as a diagnostic (hyper-sql HSQL1003).
9. **Load migration directories the way sqlc and sqlsure do.**
   - Recognise goose, dbmate, golang-migrate and Prisma layouts.
   - Skip down sections.
   - Warn about lexicographic ordering of unpadded numbers.
   - Strip psql meta-commands.
   - Map `CREATE EXTENSION` to PGlite extension imports, and give a clear
     diagnostic for extensions PGlite lacks.
10. **Put error positions on the identifier.** SafeQL 5.4.1 moved its squiggle
    onto the offending column, table or function name. Postgres error positions
    refer to the expanded statement, so map them back through the variant span
    map.
11. **Coordinate upstream on diagnostic masking.** typedpg (#109) hit the same
    `tsc` problem the prototype found (mapper diagnostics suppress semantic
    errors), so it makes a stronger joint report to microsoft/TypeScript. Build
    on the published JSON schema; there is no official helper library yet.

### Avoid

1. **Rebuilding Postgres type resolution statically.** It has the longest tail
   of wrong types (sqlc's legacy rules, SQLDelight's hand-written tables, sqlc's
   new core at 292 failing cases), and it multiplies across dialects. If tssql
   ever needs a no-PGlite mode, cache PGlite's answers (a lock file) rather than
   writing a second type system.
2. **Nullability from `EXPLAIN` plans.** The answer depends on table statistics
   and the plan chosen
   ([sqlx#2800](https://github.com/transact-rs/sqlx/issues/2800)).
3. **Treating describe's `attnotnull = false` on views as truth.** It makes
   every view column nullable, and users of sqlx, kysely-codegen and Supabase
   complain about it.
4. **Assuming built-in or user functions are non-null** (sqlc), or **making
   every computed column nullable** (PgTyped). Both are common, and both push
   users into overrides.
5. **Parsing SQL in the type checker.** TypeSQL shows the cost: a 4096-token
   cap, TS2589 and TS5114 failures, and no tagged templates. A mapper that emits
   concrete types is cheaper for the checker.
6. **Requiring a database in CI with no cache** (SafeQL, PgTyped, Prisma 7).
   Prisma's own users report blocked offline and Docker builds
   ([#25124](https://github.com/prisma/orm/issues/25124)).
7. **Failing hard on syntax the parser doesn't know.** SafeQL rejects PG19
   syntax its libpg-query grammar predates
   ([#540](https://github.com/ts-safeql/safeql/issues/540)). If describe
   succeeds but the nullability parse fails, fall back to describe's types with
   conservative nullability and a warning, not an error.
8. **Competing on "`.sql` file in, types out."** That space now has reylo and
   about seven others. tssql's distinct value is the TypeScript host file:
   - many queries per file;
   - shared logic;
   - fragments and branching, typed as variants (no one else types conditional
     fragments; SafeQL skips them);
   - a schema-file path that needs no server.

## Sources

Links appear inline throughout. The main entry points:

- **Rebuild-statically tools:** sqlc
  [releases](https://github.com/sqlc-dev/sqlc/releases),
  [changelog](https://github.com/sqlc-dev/sqlc/blob/main/docs/reference/changelog.md),
  [analyze how-to](https://github.com/sqlc-dev/sqlc/blob/main/docs/howto/analyze.md);
  [SQLDelight migrations](https://github.com/sqldelight/sqldelight/blob/master/docs/common/migrations.md).
- **Describe-based tools:** sqlx
  [FAQ](https://github.com/transact-rs/sqlx/blob/main/FAQ.md) (why it won't
  parse schema files),
  [macros docs](https://github.com/transact-rs/sqlx/blob/main/src/macros/mod.rs);
  [SafeQL changelog](https://github.com/ts-safeql/safeql/blob/main/packages/eslint-plugin/CHANGELOG.md),
  [SafeQL v6 discussion](https://github.com/ts-safeql/safeql/issues/526);
  [PgTyped maintenance note](https://github.com/adelsz/pgtyped/issues/597);
  [Prisma ADR 019](https://github.com/prisma/orm/blob/main/docs/architecture%20docs/adrs/ADR%20019%20-%20TypedSQL%20as%20Separate%20CLI.md).
- **TypeScript 7.1:**
  [beta](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-beta/),
  [RC](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-rc/);
  [content mapper schema](https://unpkg.com/typescript@7.1.1-rc/schemas/contentmapper.schema.json).
- **Others:**
  [PGlite API](https://github.com/electric-sql/pglite/blob/main/docs/docs/api.md)
  (`describeQuery`);
  [jOOQ DDLDatabase source](https://github.com/jOOQ/jOOQ/blob/main/jOOQ-meta-extensions/src/main/java/org/jooq/meta/extensions/ddl/DDLDatabase.java);
  [Kanel](https://kristiandupont.github.io/kanel/);
  [Kysely](https://github.com/kysely-org/kysely/releases),
  [Drizzle](https://github.com/drizzle-team/drizzle-orm/releases) and
  [ts-sql-query](https://github.com/juanluispaz/ts-sql-query/releases) releases.

### Not verified

- sqlx-ts's exact nullability method.
- pg_describe's npm publication.
- Claims of very young projects with few stars (typedpg N4, sqltype, ts-sqlx):
  we read their READMEs and did not run them.
- The PGlite `describeQuery` detail: no table OID or column number, with
  `execProtocol` as the workaround. It comes from a low-weight source; the
  prototype's working code is the better reference.
