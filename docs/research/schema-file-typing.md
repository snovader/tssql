# Typing statements from schema files, with no database

> This records the state on 2026-12-11. Paths that it mentions may refer to the
> old prototype.

2026-12-11. Branch `claude/gifted-mendel-0cf047`, on top of the prototype
(`git merge prototype`).

**Question.** Can tssql give each `sql` template its row and parameter types
from the project's SQL schema files alone, with no connection and no engine?
Three options were compared:

1. **PGlite with the schema files** (the prototype today): no connection, but a
   whole Postgres in process.
2. **Pure static analysis**: parse the DDL with libpg-query into a catalog
   model, then infer each statement's types from its parse tree.
3. **A hybrid**: a static catalog with an engine only where static inference
   gives up, or answers computed once and cached in a file.

**Answer.** Yes. A 2,400-line spike of option 2 agrees with PGlite on column
names, column types and parameter types for 231 of 233 statements. That count
includes 80 statements written by a separate agent that never saw the spike. The
static typer also gets nullability right far more often than the prototype. It
starts 20–30 times faster than PGlite, reloads a changed schema in milliseconds
instead of a second, and uses about a seventh of the memory.

**Recommendation: option 3, built static-first.** The static typer (option 2)
types every statement in the editor. An engine comes in for two jobs only:

- **Fallback**: statements the static typer declines (in practice, an
  extension's functions and operators). Use `DATABASE_URL` when it is set, or
  PGlite started lazily, the first time a statement needs one.
- **Verification**: a `tssql verify` command for CI that diffs the static
  answers against Postgres, as `test/static.test.ts` does here.

The cached-file variant of option 3 is not worth building for the editor.
Details follow.

## What was built

All of it is beside the prototype's code, in `packages/mapper`:

| File                                                                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/dump-builtins.ts` → `src/static/builtins.json`                 | Dumps pg_catalog's types, casts, functions (with strictness, aggregate kind, variadic, defaults) and operators from PGlite **once, at build time**: 329 types, 235 casts, 3,402 functions, 799 operators; 220 KB, 31 KB gzipped. The static typer resolves overloads against Postgres' real catalog, not a hand-written table.                                                                                                                                                                       |
| `src/static/catalog.ts`                                                 | The catalog model: types (base, enum, domain with NOT NULL, composite, arrays), relations (tables, views, materialized views) with keys and foreign keys, functions, schemas, search_path.                                                                                                                                                                                                                                                                                                           |
| `src/static/ddl.ts`                                                     | Applies DDL in order: CREATE/ALTER/DROP TABLE, RENAME, CREATE TYPE (enum, composite), ALTER TYPE ADD VALUE, CREATE DOMAIN, CREATE [MATERIALIZED] VIEW, CREATE TABLE AS, CREATE FUNCTION (signature, RETURNS TABLE, STRICT), CREATE SCHEMA, SET search_path, unique indexes, INHERITS/PARTITION OF/LIKE, generated and identity columns, DROP ... CASCADE. A migrations directory is just the file list in name order.                                                                                |
| `src/static/resolve.ts`                                                 | Postgres' type resolution rules, from parse_func.c and parse_coerce.c: implicit and assignment coercion, `select_common_type`, `func_select_candidate` (exact matches, preferred types, unknown-literal rules, the last-gasp rule), and polymorphic families (`anyelement`, `anyarray`, `anycompatible`...).                                                                                                                                                                                         |
| `src/static/infer.ts`                                                   | Row and parameter inference. It covers SELECT, VALUES, INSERT/UPDATE/DELETE ... RETURNING, ON CONFLICT with `excluded`, joins with USING and NATURAL, aliases, `*` and `t.*`, LATERAL, subqueries, CTEs (recursive and data-modifying), set operations, set-returning functions in FROM (WITH ORDINALITY, column definition lists), aggregates, FILTER, window functions, GROUPING SETS, system columns, RETURNING `old`/`new` (Postgres 18), `$n` typed from context, nullability, and cardinality. |
| `src/static/typer.ts`                                                   | `StaticTyper`, which implements the mapper's existing `Typer` interface and reuses `render.ts`. The transform could swap it in for `PostgresTyper` unchanged.                                                                                                                                                                                                                                                                                                                                        |
| `test/static/oracle.ts`, `test/static/corpus.ts`, `test/static.test.ts` | PGlite as the oracle: the same schema files loaded into both, every statement compared. Plus unit tests for DDL, views and cardinality. 244 tests, all passing. The prototype's own 41 still pass.                                                                                                                                                                                                                                                                                                   |
| `test/fixtures/static/migrations/`                                      | A wider schema written as four migrations. It has enums, domains (one NOT NULL), a composite type, identity, serial, a generated column, ALTERs (add, drop, rename, retype, SET NOT NULL), a second schema, a unique index, six views (outer join, view on view, `SELECT *` before a later ADD COLUMN, renamed columns, CTE + UNION, scalar subquery), a materialized view, and SQL and PL/pgSQL functions.                                                                                          |
| `test/fixtures/static/heldout.json`                                     | 80 statements written by a separate agent from the schema files alone, without seeing the spike.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `scripts/static-report.ts`                                              | Prints every disagreement as markdown.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `bench/schema-typing.ts`                                                | The measurements below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

To run them, from `packages/mapper`:

```bash
node --test test/static.test.ts
```

```bash
node scripts/static-report.ts --types
```

```bash
node bench/schema-typing.ts
```

## Results against the oracle

PGlite gives the truth for types and errors. It does not say which columns can
be NULL. For nullability, the comparison is with the prototype's PGlite path
(describe, then `nullability.ts` over the catalog), and with hand-written truth
on 44 statements where the answer is not obvious.

| Suite                                                                | Statements | Names + types + param types agree | Static gave up |
| -------------------------------------------------------------------- | ---------- | --------------------------------- | -------------- |
| prototype `basic` fixture (+ its `sql-errors` fixture), all variants | 15         | 15                                | 0              |
| prototype Kysely example, all variants                               | 13         | 13                                | 0              |
| the prototype's typer tests                                          | 15         | 15                                | 0              |
| shop migrations (written alongside the spike)                        | 110        | 109                               | 0              |
| held-out (written independently)                                     | 80         | 79                                | 0              |
| **total**                                                            | **233**    | **231**                           | **0**          |

Errors: in all 23 statements where Postgres reports an error and so does the
static typer, the message is the same. Where PGlite gives a position, so does
the static typer, and it is the same one. Two examples are
`operator does not exist: order_status = integer` at 36, and
`missing FROM-clause entry for table "x"` at 8. Quirks match too.
`placed_at > $1 - interval '1 day'` resolves `$1 - interval` to interval −
interval, then fails the comparison, exactly as Postgres does.

### Every type mismatch

1. `tags || 'new'`: Postgres resolves `text[] || unknown` to
   `anycompatiblearray || anycompatiblearray` and then rejects `'new'` as a
   malformed array literal. The static typer picks the same operator, but it
   does not parse literals, so it reports no error. _Error only Postgres
   reports._
2. `select id, count(*) from orders`: Postgres reports that `orders.id` must
   appear in GROUP BY. The spike does not check grouping. _Implementable_: the
   check is syntactic, plus functional dependency on a primary key, which the
   static catalog knows.

The other differences were cosmetic. In 3 of the 23 error cases PGlite gives no
position (for example
`cannot insert a non-DEFAULT value into column "total_cents"`) and the static
typer does.

### Bugs the oracle found in the spike while building it

These were fixed, and are listed because they show where a static typer goes
wrong first:

- domains: Postgres describes a domain-typed result column as its base type;
- `select $1`: Postgres makes an untyped parameter in a select list `text`;
- `rank()`: needs `pg_aggregate.aggkind` to keep hypothetical-set aggregates out
  of window calls;
- `text[] || 'x'`: the last-gasp rule must check polymorphic consistency;
- set-operation branches: bare `$n` take the branch's common type;
- `xmax = 0` after an upsert: system columns.

On the held-out set, the one nullability bug was `unnest(tags)` in a select list
typed NOT NULL. An array's elements can be NULL.

### Nullability

|                                      | static                            | prototype (PGlite + nullability.ts) |
| ------------------------------------ | --------------------------------- | ----------------------------------- |
| hand-judged statements right (of 44) | 44*                               | 24                                  |
| columns where the two disagree       | static nullable, prototype not: 5 | prototype nullable, static not: 148 |

\* The checker scores one statement wrong only because two of its columns share
a name (`total_cents` in `big_orders join order_summaries using (id)`). Read
column by column, the static answer is right.

All five columns that only static calls nullable really can be NULL. Two are
columns of ROLLUP/GROUPING SETS, one is a `->>` result, and one is a parameter
assigned to a nullable column through `SET (status, note) = ($1, $2)`. The
prototype says NOT NULL for each.

I checked the 148 columns the other way by hand. Apart from the `unnest` bug
above, the static answer holds. The prototype calls them nullable because it
does not follow these:

- **views and materialized views**: Postgres keeps no NOT NULL for view columns,
  so the PGlite path makes every view column nullable. That covers all 9 view
  statements in the corpus;
- subqueries in FROM, CTEs, set operations, VALUES, and functions in FROM;
- strict built-in functions (`lower(name)`, `date_trunc`, `extract`,
  `greatest`), and `count(*)` in a lateral subquery;
- aggregates under GROUP BY: `max(x)` of a NOT NULL `x` over a non-empty group;
- NOT NULL domains (`price positive_cents`);
- generated columns over NOT NULL inputs: `total_cents = qty * unit_cents` is
  never NULL, though Postgres does not mark it.

The static rules are written out at the top of `src/static/infer.ts`.
User-defined functions are treated as nullable, because a STRICT SQL function
like `order_total` can still return NULL (a `sum` over no rows). That is the one
place where "strict over non-null inputs ⇒ non-null" is unsound.

## Views

A view's columns are the result of its query. So views need exactly the
inference that statements need, and the catalog cannot be built without it. sqlc
does the same. The spike types each view, and each materialized view, **when its
CREATE runs**, against the catalog as it stands at that point. It stores the
resulting columns, nullability included, as the view's own.

What makes views hard, and how the spike handles it:

- **They need the full typer at DDL time.** A catalog of tables alone would be
  easy. Views pull in joins, aggregates, CTEs, set operations and function
  resolution. One gap in the statement typer becomes a gap in the catalog. A
  view the static typer cannot type becomes a warning, and any statement using
  it goes to the fallback.
- **Dependency order.** Postgres refuses a view over something that does not
  exist yet, so schema files that Postgres (or PGlite) accepts are already in
  dependency order. Replaying the statements in order gives the right order for
  free, with no dependency graph. Files that are not in order fail in PGlite
  too.
- **Snapshot semantics.** Postgres binds a view when it is created:
  - `SELECT *` is expanded then, and a later `ALTER TABLE ADD COLUMN` does not
    reach the view. The `all_products` view has no `weight_grams`; the held-out
    agent even wrote an invalid statement that relies on this;
  - a base column renamed later keeps its old name in the view;
  - a renamed table does not break the view.

  Storing the columns at creation reproduces all of these. Re-inferring lazily
  would get them wrong. `DROP` without CASCADE is refused while views depend on
  a table, and with CASCADE the views go too.

- **Nullability through views.** This is where the static typer beats the
  engine. Postgres has nowhere to record a view column's nullability, so any
  approach that asks the engine sees views as all-nullable. The static catalog
  carries inferred nullability through views on views:
  - outer joins make the null side nullable;
  - aggregates with GROUP BY keep non-null inputs non-null;
  - `coalesce` makes a column non-null;
  - a strict test in a view's WHERE narrows a column for every view above it
    (`big_orders` has `total_cents > 10000`, so its `total_cents` is not NULL).
- **Materialized views** work the same way. A unique index on one gives it a
  key, which cardinality uses. A table made by CREATE TABLE AS gets no NOT NULL,
  since later rows may hold NULLs.
- **Still open**:
  - a view keeps the nullability it had at CREATE, so
    `ALTER TABLE ... SET NOT NULL` afterwards leaves it conservatively nullable;
  - RECURSIVE views, writing through updatable views, and CREATE RULE are not
    modelled;
  - a view over an extension's function cannot be typed statically.

## What static analysis cannot know, or would cost a lot

| Topic                                         | What the spike does                                                                                                                                                                                                                                                                                   | Verdict                                                                                                                                                                                                                                                 |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Function and operator overload resolution** | Postgres' algorithm re-implemented in 240 lines over the real pg_proc/pg_operator/pg_cast, dumped from PGlite. It matched Postgres on every corpus statement, quirks included. Missing: named-argument notation (it ignores the names), VARIADIC in a call, ranges and multiranges beyond the basics. | **Solved by dumping the catalog**, not by hand-writing it. Risk: edge rules. Mitigation: the verification run.                                                                                                                                          |
| **Implicit casts**                            | pg_cast's implicit and assignment contexts, domain-to-base, array element coercion, I/O conversion to string types on assignment.                                                                                                                                                                     | Solved the same way.                                                                                                                                                                                                                                    |
| **Postgres version**                          | builtins.json is one major version (18.6).                                                                                                                                                                                                                                                            | **Better than PGlite.** Ship one dump per major and let `postgresVersion` pick one (a function added in 17 would be an error for a 16 database). PGlite offers only the version it embeds.                                                              |
| **Extensions**                                | `CREATE EXTENSION` is recorded. Unknown types become opaque (a `citext` column still types as string), and calls to unknown functions or operators make the typer give up, so the statement goes to the fallback.                                                                                     | **The real gap.** It is closable for common extensions by dumping their catalogs from PGlite's bundled ones (citext, pgcrypto, uuid-ossp, hstore, ltree, pgvector...) with the same script. PostGIS-sized extensions are where an engine stays cheaper. |
| **search_path**                               | `SET search_path` in schema files is followed; `pg_catalog` comes first.                                                                                                                                                                                                                              | The same limit as PGlite: a path set per role or per database outside the schema files is invisible to both.                                                                                                                                            |
| **PL/pgSQL**                                  | The declared signature is all typing needs; bodies are never parsed. Results of user functions are nullable.                                                                                                                                                                                          | Fine. `DO` blocks that run dynamic DDL are invisible (a warning); PGlite would run them. SQL-language bodies could be inferred to get better nullability.                                                                                               |
| **Generated columns**                         | Declared type, no INSERT into them (Postgres' own error), non-null when the expression is strict over NOT NULL columns.                                                                                                                                                                               | **Better than PGlite.**                                                                                                                                                                                                                                 |
| **Errors only Postgres reports**              | Literal syntax (malformed array literal, `'abc'::int`, enum labels), GROUP BY validity, ON CONFLICT without a matching unique index, permissions, every runtime error.                                                                                                                                | Mostly implementable statically: enum labels and the ON CONFLICT check need only the catalog, and the common literal types are a small parser. Runtime errors are out of reach for both options. The verification run catches the rest.                 |
| **Other DDL**                                 | Not modelled, with a warning: RULE, ALTER ... SET SCHEMA, ALTER TYPE ... RENAME ATTRIBUTE, range types, inheritance details.                                                                                                                                                                          | Small, incremental work.                                                                                                                                                                                                                                |

## Measurements

These are for an editor: the mapper is a long-lived process. Apple M2 Pro, Node
26.13, PGlite 0.5.11 (Postgres 18.6), libpg-query 18.1.5. Each option runs in
its own process; each figure is the median of three runs.

- **Cold start**: from nothing to ready. PGlite runs initdb and the schema
  files; static loads libpg-query's WASM, parses builtins.json and applies the
  DDL.
- **Per statement**: a statement the typer has not seen.
- **Schema reload**: after a schema file changes.
- **RSS added**: memory beyond what the process held before the option loaded.

| Schema                                                 | Option       | Cold start | Per statement (median / p95) | Schema reload | RSS added | JS heap |
| ------------------------------------------------------ | ------------ | ---------- | ---------------------------- | ------------- | --------- | ------- |
| shop, 4 files (110 stmts)                              | 1 PGlite     | 788 ms     | 0.07 / 0.16 ms               | 533 ms        | 827 MiB   | 18 MiB  |
|                                                        | 2 static     | 35 ms      | 0.04 / 0.12 ms               | 1 ms          | 82 MiB    | 14 MiB  |
|                                                        | 3 cache file | 0 ms       | lookup                       | n/a           | ≤ 57 MiB  | 15 MiB  |
| synthetic: 300 tables, 40 enums, 100 views (160 stmts) | 1 PGlite     | 1,171 ms   | 0.07 / 0.09 ms               | 861 ms        | 844 MiB   | 18 MiB  |
|                                                        | 2 static     | 65 ms      | 0.03 / 0.07 ms               | 23 ms         | 123 MiB   | 30 MiB  |
|                                                        | 3 cache file | 0 ms       | lookup                       | n/a           | ≤ 108 MiB | 24 MiB  |

Broken down: libpg-query's WASM loads in about 6 ms, and builtins.json parses in
about 2 ms. PGlite's memory is mostly the WASM heap it reserves; its JS heap
stays small. The PGlite per-statement figure already includes the prototype's
catalog reads, which are cached after the first statement.

What the numbers mean:

- **Per-statement time does not tell the options apart.** All of them are well
  under a millisecond.
- **Cold start and reload do.** With PGlite, every schema edit costs 0.5–0.9 s
  of re-initialisation, and the language server may run a mapper per project.
  With the static typer, an edit is a 1–23 ms replay, and it could be made
  incremental by replaying only from the changed file on.
- **Memory**: about 830 MiB against about 80–120 MiB per mapper process.

### What each option needs from the user's setup

|                            | 1 PGlite                                           | 2 static                                          | 3a static + fallback                          | 3b cache file                                                        |
| -------------------------- | -------------------------------------------------- | ------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| Schema files               | yes                                                | yes                                               | yes                                           | to regenerate                                                        |
| Install size               | PGlite: 17 MB of WASM and data                     | libpg-query: 1.7 MB WASM, plus 220 KB of builtins | both, but PGlite loads only on fallback       | none at run time                                                     |
| Database                   | no                                                 | no                                                | only for statements the static typer declines | to regenerate                                                        |
| Postgres version           | whatever PGlite embeds                             | chosen (one dump per major)                       | chosen                                        | whatever generated it                                                |
| Extensions                 | only those PGlite bundles, and they must be loaded | only those with a dumped catalog                  | yes, through the fallback                     | yes                                                                  |
| Stays current while typing | yes                                                | yes                                               | yes                                           | **no**: every new or edited statement misses until it is regenerated |

The cache file (3b) fails the editor's main case: the statement being typed is
never in the cache. It is useful only as a build artifact, so CI or a publish
step could skip the engine, and a static typer that answers in microseconds
makes even that unnecessary.

## What else a static catalog gives tssql

- **Cardinality from keys.** `src/static/infer.ts` already computes `one`,
  `zero-or-one` or `many`:
  - a primary or unique key pinned by `col = value` in WHERE;
  - joins that follow a foreign key to its key
    (`orders o join customers c on c.id = o.customer_id where o.id = $1` is
    zero-or-one; joining `order_lines` the other way is many);
  - aggregates without GROUP BY;
  - single-row INSERT (ON CONFLICT DO NOTHING makes it zero-or-one);
  - UPDATE or DELETE by key, and LIMIT 1.

  This would let tssql type `.one()`, `.maybeOne()` and `.many()` without asking
  the user. An engine cannot give it: describe reports no keys.

- **No restart when the schema changes.** Replay the DDL, which takes
  milliseconds, or replay from the changed migration on.
- **Nullability where an engine is blind**: views, generated columns, NOT NULL
  domains.
- **Errors placed in the schema files.** A DDL error is reported at its
  statement in its file, and view type errors at the view.
- **Editor features on the schema**: go to a column's or table's definition from
  a statement, hover docs from `COMMENT ON`, completion of table and column
  names. All of it comes from the same model.
- **Lints a database cannot give**: an INSERT that leaves out a NOT NULL column
  with no default, enum label typos, ON CONFLICT targets with no unique index.
- **The Postgres version as an option**, as above.
- **No WASM Postgres in every language server process.**

## Recommendation

Option 3, built static-first:

1. **Make the static typer (option 2) the mapper's typer for `schema`.** It
   needs no engine, starts in tens of milliseconds, reloads on every schema
   edit, and answers better on nullability. It implements the existing `Typer`
   interface, so the transform does not change.
2. **Keep an engine only behind it**:
   - **fallback**: for statements it declines (in practice an extension's
     functions and operators), use the database at `DATABASE_URL` when one is
     configured, or start PGlite on first need;
   - **verify**: a CI command that runs every statement through both and fails
     on a difference. That is this spike's oracle harness, productised. It turns
     the risk of static analysis (a rule Postgres applies that the typer does
     not) into a test failure, not a wrong type in someone's editor.
3. **Do not build the cache file for the editor.**

Pure option 2 with no engine at all would also be defensible for projects
without extensions: the spike gave up on no statement in the corpus. But the
fallback is cheap insurance, and verification needs an engine anyway. Option 1
alone is the weakest of the three: it is the slowest to start and reload, uses
the most memory, and is the least precise on nullability. Its one advantage is
fidelity on things static analysis does not do (literal parsing, DO blocks,
extensions), and the hybrid keeps that advantage.

### Work to make option 2 production-grade

Roughly in order of value:

- GROUP BY validity, enum label and literal checks, and the ON CONFLICT target
  check;
- catalogs for common extensions, dumped from PGlite;
- one builtins dump per Postgres major;
- named arguments, VARIADIC calls, ranges and multiranges, composite field
  access, ROWS FROM, JSON_TABLE, MERGE;
- inferring SQL-language function bodies for nullability;
- incremental replay;
- error message parity as a test suite.

The spike's structure (catalog, resolver, inferrer) holds up; none of this needs
a redesign.

## Notes for the rebuild

- The spike follows the prototype's layout (`src/`, pnpm). The rebuild on `main`
  uses Yarn and `source/`, per the tooling session's notes; port the code into
  that layout.
- libpg-query's locations are byte offsets. `src/static/typer.ts` converts them
  to Postgres' 1-based character positions.
- reylo (see `docs/research/reylo.md` on its branch) also needs a database or
  PGlite for schema files. So a static catalog would be a real difference
  between the two libraries.
