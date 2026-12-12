# reylo, December 2026

> This records the state on 2026-12-11. Paths that it mentions may refer to the
> old prototype.

The prototype handoff
([snovader/tssql#1](https://github.com/snovader/tssql/pull/1)) compared tssql
with reylo when reylo was two days old. This note covers what reylo has become
by 0.11.1 (2026-12-09), where its types come from, whether tssql can call its
engine per statement, and what tssql should do about it.

Researched on 2026-12-11 against `main` at `119baeba` and the npm release
0.11.1. **Read** sections rely on the repository, release notes and docs.
**Hands-on** sections report what I ran myself. The scripts are in
[`reylo-hands-on/`](./reylo-hands-on).

## Conclusions

- **reylo's engine can be used per statement, and it fits tssql.** Its core is a
  pure loop: you give it one statement, it asks its host to _describe_ a
  statement or _run_ a catalog query, and after a few rounds it returns the
  analysis. Hands-on, I ran that loop with in-process PGlite loaded from a
  `schema.sql`, through both the native binary and the WASM component. I got the
  same answers as against a live Postgres 17 on all 15 test statements:
  outer-join nullability, cardinality (including through a view), and full JSON
  Schema shapes for built JSON. It accepts tssql's `$n` placeholders as they
  are.
- **Those hooks are internals, not a supported interface.** The supported
  surfaces are `analyze({ sql, url })`, `reylo analyze`, the `reylo generate`
  JSON-RPC protocol and the Reylo Type Defs format. All four are "preview until
  1.0", and the first two need a database URL. The host loop tssql needs has
  these problems:
  - `EngineCore` is not in the package's `exports` map.
  - The JSON-lines `op: "analyze"` protocol is undocumented.
  - The WASM build is a playground asset attached to each GitHub release, not an
    npm package.
  - The project has had 89 breaking (`!`) commits since 2026-10-21, 19 of them
    in the engine, and one person wrote 1,307 of the roughly 1,350 commits.
- **The public `analyze({ sql, url })` also works without a database server.**
  Hands-on (route E), I pointed it at PGlite served over TCP by
  `@electric-sql/pglite-socket`. The results matched live Postgres on all 15
  statements. It took about 100 ms per statement, because each call reads the
  catalog again, and one TCP connection served every call. So tssql can type
  from schema files using only reylo's documented API, at the cost of a socket
  and speed.
- **Recommendation: build tssql's inference on reylo's engine, keep everything
  else, and keep the engine replaceable.** In practice:
  - Put the engine behind tssql's own "typer" interface (statement in,
    descriptor out).
  - Start with the public `analyze({ url })`, pointed at pglite-socket for
    schema files or at a live database.
  - Move to hosting the replay loop yourself (in-process PGlite, 3–80 ms per
    statement) if speed requires it, or once that interface is supported.
  - Pin an exact reylo version.
  - Map Reylo Type Defs to TypeScript in tssql, per driver.
  - Don't use reylo's runtime, content mapper or TypeScript rendering. They
    assume reylo's own value decoders and one `.sql` file per statement.
  - Before depending on it, ask the maintainer whether the replay protocol, or
    the WASM component, could become supported. CONTRIBUTING asks for an issue
    before anything touches the public API.
  - Writing a comparable engine yourself is not realistic. The Postgres crate
    alone has about 20 modules, backed by a soundness oracle and nightly
    generated-statement runs.
  - If the dependency proves too unstable, fall back to borrowing ideas, listed
    below. The protocol is small (two kinds of need), so the adapter is cheap to
    replace.
- **reylo does not type from schema files without a database.** Its type check
  reads a live dev database, or a `reylo/.cache/` filled earlier from one. It
  added a `schema` key for SQL files on PGlite on 2026-10-22 and removed it the
  same day "until their design is settled"
  ([#6](https://github.com/reylosql/reylo/pull/6)). Its playground still runs
  the engine on PGlite fed with DDL. So reylo's engine plus PGlite is a working
  base for the schema-file spike, and the database-free mode remains something
  tssql offers that reylo doesn't.
- **What tssql still offers:**
  - Many queries per TypeScript file, with shared TypeScript logic.
  - Fragments and branches, where every variant is prepared and typed at
    type-check time. reylo's new `.extend()` clauses are a runtime wrapper.
  - A plain `{ text, values }` that goes to any driver or query builder. reylo
    refuses Kysely and Prisma clients.
  - No analysis engine at run time or build time: `.tssql` is TypeScript, and
    the loader only strips types.
  - Typing from schema files with no database.

## Sources

- Repository: <https://github.com/reylosql/reylo>. It moved from
  `colinhacks/reylo`, which redirects. MIT licence. 1,917 stars on 2026-12-11.
- Releases v0.0.1 to v0.11.1: <https://github.com/reylosql/reylo/releases>. npm:
  <https://www.npmjs.com/package/reylo>.
- Docs: <https://reylo.dev/docs>, in particular:
  - [Inference](https://reylo.dev/docs/inference)
  - [CLI](https://reylo.dev/docs/cli)
  - [Protocol](https://reylo.dev/docs/protocol)
  - [Type Defs](https://reylo.dev/docs/typedefs)
  - [CI](https://reylo.dev/docs/deployment)
  - [FAQ](https://reylo.dev/docs/faq)
- In-repo: the engine's README
  [`engine/README.md`](https://github.com/reylosql/reylo/blob/main/engine/README.md),
  [`AGENTS.md`](https://github.com/reylosql/reylo/blob/main/AGENTS.md),
  [`CONTRIBUTING.md`](https://github.com/reylosql/reylo/blob/main/CONTRIBUTING.md),
  [`src/engine-core.ts`](https://github.com/reylosql/reylo/blob/main/src/engine-core.ts),
  and the playground's PGlite host
  [`site/lib/live/pg-io.ts`](https://github.com/reylosql/reylo/blob/main/site/lib/live/pg-io.ts).
- Issues and PRs are linked where they're cited. The repository has 144 issues
  (22 open), about 735 PRs and no Discussions.

## How reylo evolved (read)

| Version                 | Date      | What changed                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.0.1–0.3.0             | Oct 22    | First release. One WASM engine package per database: Postgres, MySQL and SQLite. Parameter nullability rules, Drizzle, editor hovers, Durable Objects, a check of the app's own SQLite. An offline build from the `.reylo/` cache. Schema files were added and then removed ([#6](https://github.com/reylosql/reylo/pull/6)).                                                                                                                   |
| 0.4.0                   | Oct 23    | A `.sql` file may hold any one statement, including DDL. Several statements are still an error. Column comments show in hovers. A sqlcommenter `file=` tag on every statement. Cloudflare D1 checks.                                                                                                                                                                                                                                            |
| 0.5.0                   | Oct 23    | The `::nullable(type)` cast marks optional parameters. `coalesce` no longer does.                                                                                                                                                                                                                                                                                                                                                               |
| 0.6.0                   | Oct 27    | `.try()` with errors narrowed to the table's constraints. Slonik. `reylo play`. More `Row \| null` through subqueries, CTEs and views.                                                                                                                                                                                                                                                                                                          |
| 0.7.0                   | Nov 3     | **One native engine binary** per platform replaces the WASM packages ([#152](https://github.com/colinhacks/reylo/pull/152)): first analysis 64–69 ms instead of 230–274 ms, later ones 1.2–1.7 ms. DuckDB was added (and removed again in 0.8).                                                                                                                                                                                                 |
| 0.8.0                   | Nov 21    | **Reylo Migrate**: a declarative `reylo/schema.sql`, migrations checked on a shadow database ([#179](https://github.com/reylosql/reylo/pull/179)). A standalone `reylo` CLI (Homebrew, curl, Docker). `reylo analyze` and **Reylo Type Defs**, the JSON descriptor format. Inference through SQL function bodies. Structured values come back as objects. Rust: `#[reylo::query]` on sqlx ([#255](https://github.com/reylosql/reylo/pull/255)). |
| 0.8.1–0.8.3             | Nov 21–23 | Turso's sqlean functions. `reylo analyze` prints JSON or TypeScript ([#365](https://github.com/reylosql/reylo/pull/365)). `reylo lsp`, a language server for `.sql` files ([#347](https://github.com/reylosql/reylo/pull/347)). Migrate polish.                                                                                                                                                                                                 |
| 0.9.0                   | Nov 25    | ClickHouse (preview). `reylo generate typescript` writes one TypeScript module for all queries ([#437](https://github.com/reylosql/reylo/pull/437)).                                                                                                                                                                                                                                                                                            |
| 0.10.0                  | Dec 2     | Bundles 2.6–4.6× smaller. `migrate()` on the app's own client. `reylo lint` for unindexed filters. Aurora DSQL, Turso's engine, Effect SQL, Postgres 19.                                                                                                                                                                                                                                                                                        |
| 0.11.0                  | Dec 8     | `js.codecs` (Temporal, decimal libraries and others). SQL Server (preview). Third-party code generators over stdio JSON-RPC ([#762](https://github.com/reylosql/reylo/pull/762)). `AbortSignal`, D1 `batch()`.                                                                                                                                                                                                                                  |
| 0.11.1                  | Dec 9     | Ad-hoc generators. JSON descriptors become pure JSON Schema. `.with()` and `.bind()` renamed to `.bindClient()` and `.bindParams()`.                                                                                                                                                                                                                                                                                                            |
| after 0.11.1, on `main` | Dec 9–11  | Dynamic queries `.extend(where…, orderBy…, limit(n), count())`, preview ([#676](https://github.com/reylosql/reylo/pull/676), [#838](https://github.com/reylosql/reylo/pull/838)). `.watch()`. Go generators `go-pgx` and `go-sql` ([#811](https://github.com/reylosql/reylo/pull/811)). The TypeScript module emitter moved into the Rust binary ([#861](https://github.com/reylosql/reylo/pull/861)).                                          |

**Where it is heading.** reylo is turning into a SQL-first toolchain built
around one Rust binary. The pieces are a type checker for TypeScript, Rust and
Go, migrations, a linter, a language server and a code-generator platform. Reylo
Type Defs is the interchange format between them.

The open issues are mostly new databases (#463–#476: Oracle, Snowflake,
BigQuery, CockroachDB, MariaDB and others), plus:

- several dev databases in one project
  ([#141](https://github.com/reylosql/reylo/issues/141));
- column types inside nested JSON
  ([#534](https://github.com/reylosql/reylo/issues/534));
- branded types ([#22](https://github.com/reylosql/reylo/issues/22)).

CONTRIBUTING sets the scope:

- "SQL first": the project file holds no schema information.
- Only what the database enforces reaches the types.
- Refusing beats guessing.
- Inference "doesn't … prepare fragments of a statement to probe the server".
  That rules out tssql-style variant expansion inside reylo.

Pace: about 1,350 commits in 7 weeks, with 1,307 by Colin McDonnell and 35 by
the next contributor. There have been 89 breaking commits, and every minor
release lists breaking changes.

## Comparison, updated

|                      | reylo 0.11.1 (Oct 2026 in brackets)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | tssql prototype                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| File                 | Still one statement per `.sql` file. Several statements are an error. There are no fragments or imports. Optional filters use `::nullable()` parameters and dynamic sorting uses `case` in one statement ([#372](https://github.com/reylosql/reylo/issues/372)). **New:** runtime `.extend()` wraps a list query as `select * from (<stmt>) where … order by … limit …`. The `$col` references are typed, but the wrapped statement isn't prepared at type-check time. It is a preview, works on Postgres, MySQL and SQLite only, and refuses statements with an outer `order by` or `limit`. _(One statement per file.)_                               | A TypeScript host file with many queries. Fragments and `cond ? a : b` branches expand to 2^n variants, each typed. |
| Generated TypeScript | The content mapper still emits declarations only: per file, `declare const q: Query<Params, Row, Cardinality, Dialect, QueryError> & QueryColumns<Row>`, plus exported `Params`, `Row`, `sql`, `raw` and `params`. JavaScript comes from the preload or a bundler plugin, which run the engine. **New:** real codegen through `reylo generate typescript`, Rust (sqlx) and Go (pgx, database/sql), and third-party generators over JSON-RPC. _(Declarations only.)_                                                                                                                                                                                     | The file itself plus inserted type arguments, mapped verbatim.                                                      |
| Inference            | Nullability, cardinality (`one`, `at_most_one`, `many`, `none`) and JSON shapes, as before. **New:** unions from enums and `CHECK … IN` lists; JSON Schema for built JSON and for JSON columns with a JSON Schema check; typed JSON, `::rows()` and `::row()` parameters for bulk and nested inserts; inference through SQL function bodies and views; result keys, uniqueness and order; error-field narrowing for `.try()`; `readOnly` and capabilities (tables read and written); column comments; refusals of unreasonable SQL (a parameter as a whole `ORDER BY` key, duplicate column names); unindexed-filter warnings. _(Stronger than tssql.)_ | Describe plus libpg-query heuristics. No cardinality.                                                               |
| Runtime and build    | `.run(db, params)` on your own driver, with reylo's own decoders: `int8` → `bigint`, dates as ISO strings, configurable through `js.codecs`. Also `.runSync`, `.try`, `.watch`, `.extend`, cancellation and a tracing channel. The Node preload needs the native engine in production. Bundler builds need the database or `reylo/.cache/`. The minified runtime is about 30 KB per dialect. _(Build plugins embed the analysis.)_                                                                                                                                                                                                                      | Plain tag. `{ text, values }` goes to Kysely, pg or postgres.js. The loader only strips types.                      |
| Databases            | Postgres 14–19, MySQL 8.0.38+, SQLite (D1, Turso, Durable Objects), ClickHouse 25.11+ (preview), SQL Server 2019+ (preview), plus hosted variants such as Neon, PlanetScale, Aurora DSQL and Supabase. _(Postgres, MySQL, SQLite.)_                                                                                                                                                                                                                                                                                                                                                                                                                     | Postgres (PGlite or live).                                                                                          |
| Editor               | Through the TypeScript 7 extension's content mapper (VS Code, Cursor, Zed): hover, go to the column in the `.sql` file, find references. **New:** `reylo lsp` for `.sql` files (syntax errors, hover, completion, definition) and the `reylo play` local playground.                                                                                                                                                                                                                                                                                                                                                                                    | `tsc --lsp` features in the TypeScript parts. No SQL completion.                                                    |
| Other languages      | **New:** Rust and Go.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | None.                                                                                                               |

## Where reylo's schema knowledge comes from (read, partly checked hands-on)

- **A live database at type-check time.** `DATABASE_URL`, or `direct_url` in
  `.reylo.yaml`. The engine prepares each statement without running it and reads
  the rest from the catalog with its own queries. On SQLite, the engine prepares
  inside its own patched SQLite from the schema in the database file. CI must
  start a database and apply migrations first
  ([CI docs](https://reylo.dev/docs/deployment)).
- **The `reylo/.cache/` cache**, keyed by a schema fingerprint. A build that
  can't reach the database reads earlier analyses from it, and a query missing
  from it fails the build ([FAQ](https://reylo.dev/docs/faq)). Git ignores the
  cache.
- **Shadow databases, for migrations only.** Reylo Migrate applies `schema.sql`
  or the migrations to a throwaway database on a real server. The type check
  doesn't use these, except that `reylo migrate deploy --dry-run -- next build`
  builds against a shadow.
- **No DDL analysis of its own, and no schema files for typing.** Removed in
  [#6](https://github.com/reylosql/reylo/pull/6), as quoted above. The PR's note
  says "running the project's own migration command against a throwaway database
  may replace reading migration files directly". `reylo lsp` reads `schema.sql`
  and migrations only for go-to-definition.
- **Optional server-side extension.** A `reylo` Postgres extension can host the
  engine inside the server to save round trips
  (`engine/postgres/src/extension.rs`). Without it nothing changes. The engine's
  first catalog query checks `pg_extension` for it, which I saw hands-on.

**Views, functions, extensions and custom types.**

- **Views.** Read as SQL. Nullability and unique keys carry through. Hands-on:
  `select * from user_post_counts where user_id = :id` gave `at_most_one`, with
  `name` and `post_count` non-null and `last_post` nullable. Materialized and
  foreign tables appear in the schema descriptor.
- **Functions.** SQL function bodies are inlined for inference (`bodies.rs`,
  from 0.8). Built-in overloads are audited against a trusted list. A user's
  implicit casts make a call untrusted. Hands-on: two SQL functions cost 22
  describes, and `slugify(title)` was still typed nullable, even though
  `slugify` is `strict` and `title` is `not null`. That's conservative, not
  wrong. PL/pgSQL bodies are not inferred.
- **Extensions.** Types are mapped for pgvector (`number[]`), hstore
  (`Record<string, string | null>`), PostGIS (GeoJSON via a codec) and citext
  (text, labelled `public.citext`). Turso's sqlean functions are covered. The
  schema descriptor lists installed extensions.
- **Custom types.**
  - Enums become unions.
  - Domains resolve to their base type. A `not null` domain refuses null, and
    enforced checks fold into the type.
  - Composites and ranges come back as objects
    ([#393](https://github.com/reylosql/reylo/issues/393)).
  - Hands-on: the `email` domain over citext was reported by its base
    (`public.citext`). Its `like` check is not expressible, so it was dropped.

## Hands-on: calling the engine per statement

**Setup.**

- macOS arm64 and Node 26.13.1.
- `npm i reylo@0.11.1 @electric-sql/pglite@0.6.3`, which also installs the
  optional `@reylosql/engine-darwin-arm64` package holding the binary.
- A throwaway Postgres 17.12 on localhost.
- The schema is [`schema.sql`](./reylo-hands-on/schema.sql): citext, an enum, a
  domain, `users` and `posts` with a foreign key and a check, a grouped view
  over a left join, and two SQL functions.
- The 15 statements are in [`statements.mjs`](./reylo-hands-on/statements.mjs),
  plus four more in `statements2.mjs`.

### Four ways in

| Route                                                                                                                                                                                                                                        | Status                                                           | Input → output                                                                                                                                                          | Result                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. `import { analyze } from "reylo"` ([a-public.mjs](./reylo-hands-on/a-public.mjs))                                                                                                                                                         | **Public** (documented, `@preview`)                              | `{ sql, url? }` → `StatementDescriptor` (Reylo Type Defs JSON)                                                                                                          | Works. 51–170 ms per call, 1.26 s for 15 statements. Each call reads the catalog again (as its doc comment says). Needs a database URL.                                                                                                                                                |
| B. `reylo analyze --sql … [--format json\|typescript]`                                                                                                                                                                                       | **Public** (preview)                                             | SQL on argv, stdin or files → NDJSON descriptors, or TypeScript `Params` and `Returns` types                                                                            | Works. 0.36 s for one statement, process start included.                                                                                                                                                                                                                               |
| C. Native binary `reylo engine postgres`, JSON lines on stdin and stdout, driven by `EngineCore` from `node_modules/reylo/src/engine-core.js`, with needs answered from in-process PGlite ([c-pglite.mjs](./reylo-hands-on/c-pglite.mjs))    | **Internal** (not in `exports`, undocumented)                    | `{op:"analyze", sql, dialect, answers}` → `{status:"need", needs:[{kind:"describe"\|"query", id, sql, params?, scope}]}` repeated, then `{status:"analysis", analysis}` | Works with **no database server**. Results are identical to route A on all 15 statements.                                                                                                                                                                                              |
| D. The WASM component from the release asset `reylo-playground-postgres.tar.gz`, `jco`-transpiled, in Node through `@bytecodealliance/preview2-shim`, with the same `EngineCore` and PGlite host ([d-wasm.mjs](./reylo-hands-on/d-wasm.mjs)) | **Internal** (a playground artifact)                             | Same protocol through the export `call(request: string): string`. The other export, `serve`, is for connections the engine opens itself.                                | Works, in-process and synchronous. Results are identical to route C on all 15 statements, including the full column types.                                                                                                                                                             |
| E. Route A's `analyze({ sql, url })`, with `url` pointing at in-process PGlite served by `@electric-sql/pglite-socket` 0.3.3 on 127.0.0.1 ([e-socket.mjs](./reylo-hands-on/e-socket.mjs))                                                    | **Public** API. pglite-socket is a separate ElectricSQL package. | Same as A                                                                                                                                                               | Works with **no database server**. Results are identical to route A on all 15 statements, compared including the full type descriptors. 76–272 ms per call, 1.9 s for 15 statements after a 0.8 s PGlite start. The descriptor reports `postgres 19.0`, the version PGlite 0.6.3 runs. |

Route E in detail, from pglite-socket's debug log:

- `analyze()` opened **one** TCP connection for all 15 calls, matching its doc
  comment ("calls with the same URL share one connection"). pglite-socket's
  default `maxConnections: 1` was enough.
- The 15 analyses took 2,831 protocol messages, about 190 per statement. That is
  why route E costs about 100 ms per statement where route C costs 3–80 ms.
- The engine's TLS handshake and its read-only session both worked against
  pglite-socket without any settings.
- **Concurrent calls** ([e-concurrent.mjs](./reylo-hands-on/e-concurrent.mjs)):
  TypeScript sends transforms for several files at once, so I also ran all 15
  `analyze()` calls with `Promise.allSettled`. All 15 succeeded, with whole
  descriptors identical to live Postgres. It still used one connection, nothing
  was left queued, and the batch took 616 ms, about 40 ms per statement.

The host contract (from `engine-core.ts`; the playground's
[`pg-io.ts`](https://github.com/reylosql/reylo/blob/main/site/lib/live/pg-io.ts)
is the reference):

```ts
interface EngineIo {
  // Postgres Parse + Describe + Sync. RowDescription's tableID and columnID drive nullability.
  describe(sql: string): Promise<{ params: { oid: number }[]; columns: { name: string; oid: number; table: number; attnum: number; typmod?: number }[] }>;
  query(sql: string, params: unknown[]): Promise<unknown[][]>; // catalog reads, rows as arrays
}
// new EngineCore(call).analyze(sql, "postgres", io, new AnswerCache()) → Analysis
```

On PGlite, `describe` is a raw Parse/Describe/Sync through `pg.execProtocol`,
because PGlite's `describeQuery` drops the table and column ids. Database errors
have to be passed back as `{ error: { message, code, position } }`. The engine
turns them into diagnostics positioned in the statement.

### What came back (same on all routes)

| Statement                                                           | Cardinality     | Notable types                                                                                                                       |
| ------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `users u left join posts p`                                         | many            | `p.title` and `p.status` nullable. `status` is an enum `draft \| published \| archived`.                                            |
| …the same with `where p.id is not null`                             | many            | `title` non-null (strict `where` test)                                                                                              |
| `count(*), max(created_at), avg(rating) … where user_id = :uid`     | **one**         | `count` is `int8` non-null. `max` and `avg` are nullable. `avg` is `numeric`.                                                       |
| `… group by user_id`                                                | many            | `count` non-null                                                                                                                    |
| `users where id = :id`                                              | **at_most_one** | `email` (domain over citext) nullable                                                                                               |
| `json_build_object(… json_agg(…) filter (…)) … group by u.id`       | at_most_one     | `doc`: JSON Schema `{name: string, posts: {id: int32, title: string, status: enum}[]}`, all required, `additionalProperties: false` |
| `(select jsonb_agg(jsonb_build_object('t', title, 'r', rating)) …)` | many            | the column is nullable. Its items are `{t: string, r: int32 \| null}`.                                                              |
| `select * from <view> where user_id = :id`                          | **at_most_one** | nullability carried through the view                                                                                                |
| `slugify(title), author_name(id)`                                   | many            | both nullable (see above)                                                                                                           |
| `insert … values (:name, :email, :bio) returning id, email`         | **one**         | `email` and `bio` parameters nullable (they're written to nullable columns)                                                         |
| `update … set status = :status where id = :id`                      | **none**        | parameter `status` typed as the enum                                                                                                |
| `select count(*) from users`                                        | one             | `value: true` (a single unnamed column returns its values)                                                                          |
| `$1`/`$2`/`$3` positional `insert … returning id`                   | one             | parameters named `"1"`, `"2"`, `"3"`. `body` is nullable.                                                                           |
| `with recent as (… order by …) select title from recent limit 1`    | at_most_one     |                                                                                                                                     |
| `select u.emial …`                                                  | —               | diagnostic `column u.emial does not exist (42703)` at the column                                                                    |

Besides `params`, `columns` and `cardinality`, the internal `Analysis` carries:

- `rewritten` (the SQL with `$n`, and the parameter order),
- `capabilities`, `readOnly`, `key`, `unique`, `order`, `outer`,
- `errors` (constraint names for each error code), `notes`, `diagnostics`,
  `places` (column-name offsets).

The public `StatementDescriptor` is a cleaned-up subset of this.

### Size, startup and cost

|                                     | Native binary (darwin-arm64)                                                                  | WASM component                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Size                                | 34.4 MB unpacked. The release tarball is 15.6 MB. npm installs 33 MB plus 4.3 MB for `reylo`. | `engine.core.wasm` 10.7 MB plus 0.94 MB of JS glue. The release tarball is 2.7 MB. Postgres only. |
| Startup                             | spawn plus `ping`: 6.8 ms                                                                     | `WebAssembly.compile` 20 ms, instantiate 12 ms                                                    |
| PGlite 0.6.3 with the schema loaded | 707 ms                                                                                        | same                                                                                              |
| First statement                     | 183 ms: 27 session-scoped catalog queries, cached afterwards                                  | 206 ms                                                                                            |
| Later statements, cold answer cache | 3–72 ms. The function-calling statement took 161 ms (22 describes).                           | 3–83 ms, functions 166 ms                                                                         |
| Second pass, answer cache warm      | —                                                                                             | 3–28 ms, functions 72 ms                                                                          |

A tssql file with `maxVariants` 64 would therefore cost on the order of a second
for its first analysis on PGlite. The answer cache matters: it keys on each
need's id, and session-scoped answers are reusable until the schema changes.

**Licence.** MIT (`LICENSE`, © 2026 Colin McDonnell). The engine also carries
third-party code under other licences, listed in each crate's `NOTICE.md`:

- PostgreSQL licence for the parser generated from `gram.y` and `scan.l`;
- BSD-3 for libpg_query parts;
- Apache-2.0 for TiDB's grammar in `reylo-sql`;
- SQLite's "blessing" for the SQLite and migrate crates.

All of these are permissive. Vendoring a binary or the WASM means shipping those
notices.

**Public or internal.** Public and documented, all marked preview until 1.0:

- `analyze()`;
- `reylo analyze`;
- `reylo generate` and its JSON-RPC protocol;
- Reylo Type Defs (`spec/typedefs.schema.json`, served at
  `reylo.dev/typedefs/preview.json`).

Internal:

- the `reylo engine <db>` JSON-lines program;
- `EngineCore` and `AnswerCache`, which a consumer can only deep-import by file
  path;
- the WASM component.

The Rust crates `reylo-engine`, `reylo-engine-core`, `reylo-engine-postgres` and
`reylo-sql` are published on crates.io at 0.11.1, but not documented as an API.
They would let tssql build its own WASM if the release asset stopped being
attached.

## What tssql should take

**Build on (through an adapter):**

- reylo's Postgres engine, called through the replay protocol.
- A tssql-owned host that answers needs from PGlite (schema files) or a live
  database (postgres.js).
- An exact version pin, and a fingerprint check through `ping`.

A lower-risk first step uses only public APIs: `analyze({ url })` against
pglite-socket for schema files, or against a live database (route E). It costs
about 100 ms per statement, a TCP port, and a native engine process. Swap in the
replay host later behind the same typer interface.

Prefer the WASM component (in-process, one platform-independent file, 2.7 MB
compressed) if it can be obtained in a stable way. Otherwise use the native
binary through the optional platform packages.

**Use the descriptor, not reylo's TypeScript.** Map Reylo Type Defs kinds to
TypeScript per target driver. reylo's own TS types assume its decoders, for
example `int8` → `bigint` and `timestamptz` → string. pg and postgres.js decode
those differently.

**Borrow ideas, whether or not tssql uses the engine:**

- Cardinality in the query type: `Row`, `Row | null`, `Row[]` or `void`.
- `::nullable(type)` for optional parameters, instead of guessing from
  `coalesce`.
- JSON Schema for built JSON, rendered to TypeScript.
- Unions from enums and `CHECK` lists.
- Column comments as doc comments.
- Refusing unreasonable SQL with a rewrite hint, such as a parameter as an
  `ORDER BY` key.
- A schema-fingerprinted cache for offline type checks.
- sqlcommenter `file=` tags.
- An LSP for SQL, which would cover the "no SQL completion" gap.

**Keep separate, because reylo's scope excludes it:**

- TypeScript host files with many queries and fragments;
- variant expansion with every variant prepared;
- the plain `{ text, values }` runtime for Kysely, pg and postgres.js;
- no engine at run time;
- typing from schema files.

**Open questions, not checked:**

- Whether the WASM component runs inside the TypeScript 7.1 content-mapper
  process with the same timings.
- How PGlite handles extensions that real schemas use. citext worked. PostGIS
  and others would need PGlite builds.
- Whether the maintainer would support the replay protocol, or ship the WASM on
  npm.
