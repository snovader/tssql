# Typing a DATABASE_URL project with the static typer

Measured on 2026-12-14 with PGlite 0.6.3 (Postgres 19.0), libpg-query 18.3.0,
postgres.js 4.3.0, `@electric-sql/pglite-socket` 0.3.3 and Node 26.13.1, on an
Apple M2 Pro. The branch was `claude/described-none-cardinality`, at `c86adf9`.
Every number comes from a scratch prototype that is not part of the repository.

Review found cases where the replay gives a wrong answer: an index or a key that
isn't valid, and a materialized view whose rows predate its query's present
meaning. It also found a bug of the static typer that the replay inherited: a
column of a NOT NULL domain was taken to be NOT NULL, from schema files too.
snovader/tssql#47 fixed that apart from this proposal. All were checked on
2026-12-16, with PGlite 0.6.3 and Node 26.15.0, with scratch scripts that are
not part of the repository either. The keys and materialized views were checked
again on `main` at `c1d5ed5`. Section 2 says what the loader does about them.

## The question

A project on `DATABASE_URL` is typed by `DescribedTyper`. Postgres' describe
says only whether a statement returns rows. So every statement gets the
cardinality `many` or `none`, and the adapters' `one` and `oneOrNull` are type
errors for all of them. JSON that a statement builds is `unknown`.

A project on schema files gets more from the static typer: `one` and
`zero-or-one` from keys and the statement's shape, the shape of built JSON, and
more precise nullability. But the static typer reads only schema files.

Can the static typer type a `DATABASE_URL` project, with the database only
confirming?

## Recommendation

Build it. Replay the live catalog as DDL through `applySql`, rather than writing
a second loader.

- Every one of the 1,794 statements in the corpus gets the same answer from the
  replayed catalog as from the schema files. The DDL scenarios, a set of tricky
  catalog cases and a synthetic schema with 249 relations agree too. No
  difference was a wrong answer.
- The replay writes the catalog as it is now. Schema files say how it got there,
  in order, and two things depend on that: whether an index is valid, and what a
  materialized view's rows were computed from. The comparison can't show either,
  since its schema files hold the history. Section 2 says how the loader avoids
  both, at the cost of NOT NULL on a materialized view's columns.
- The static typer took a NOT NULL domain's NOT NULL for a column's, which
  Postgres doesn't promise. That was wrong from schema files too, and
  snovader/tssql#47 fixed it.
- `ddl.ts` stays the one place that decides what DDL means to the typer. The
  loader only writes DDL, using Postgres' own `pg_get_*def` functions.
- The loader reads the whole catalog in one statement, in one round trip. On a
  schema of corpus size this takes 9 to 23 ms, and the replay 0.4 to 22 ms.
- Every statement is still described by the database, as it is now. Postgres
  confirms the static typer's column names, the names of column and parameter
  types, and errors. Where they differ, Postgres' answer is used. So for those,
  a bug in the loader, or a Postgres version unlike PGlite's, costs precision,
  not correctness.
- Postgres confirms nothing else. `compare` in `pglite.ts` doesn't look at
  cardinality, at what can be NULL, or at a JSON shape, which a describe doesn't
  give. Those are the static catalog's answers alone. A loader that misses a
  key's deferrability, or a NOT NULL constraint that was dropped, gives a wrong
  `zero-or-one` or a wrong NOT NULL. So does a built-in function that is strict
  in `builtins.json`'s Postgres 19 and not in the database's 14 to 18. The
  replayed catalog has to be right for these, as the schema files' has to be.
- `compare` matches a type by its schema and name alone, so it doesn't look at
  an enum's labels either. A replay that misses a label keeps the wrong union
  under `confirm: 'all'`, while the database returns the missing value. On
  PGlite, with `('sad', 'ok')` replayed and `('sad', 'ok', 'happy')` in the
  database, `select m from t` was typed `"sad" | "ok"` and returned `happy`. The
  design below compares labels too. A range's subtype isn't compared either, but
  a range renders as the string Postgres sends, so it changes no TypeScript.

What it gives: in the corpus, 371 of the 1,341 statements that the static typer
types get `one` or `zero-or-one` (281 and 90), and 64 get a JSON shape. On a
database, each of these is `many` and `unknown` now. The corpus is not a sample
of real projects, so this shows what kinds of statements gain, not how many
would in a given project.

## 1. What StaticCatalog needs, and where it comes from

The prototype reads all of it in one `select json_build_object(...)`. Each part
returns JSON text, since postgres.js, as the mapper sets it up, doesn't decode
arrays. It runs under the session's own search_path: Postgres' deparse functions
qualify a name only where that path wouldn't find it. So the DDL replays under
the same path, and the query needs no `SET` and no transaction.

| What the catalog needs                                                      | Read from                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schemas                                                                     | `pg_namespace`                                                                                                                                                                                                                    |
| Tables, columns, defaults, identity, generated columns, collations          | `pg_class`, `pg_attribute`, `pg_attrdef` with `format_type` and `pg_get_expr`                                                                                                                                                     |
| NOT NULL                                                                    | `attnotnull`, except where a NOT NULL constraint is `NOT VALID` (`pg_constraint.convalidated`, Postgres 18 and later)                                                                                                             |
| Primary keys, unique and exclusion constraints, foreign keys, checks        | `pg_constraint` with `pg_get_constraintdef`. A primary key or unique constraint only where its index, `conindid`, has `indisvalid`                                                                                                |
| Unique indexes that are no constraint, partial and expression ones included | `pg_index` with `pg_get_indexdef`, where `indisvalid`. `ddl.ts` keeps ignoring the partial and expression ones                                                                                                                    |
| Enums, domains (NOT NULL, default, checks), composite types, ranges         | `pg_type`, `pg_enum` by `enumsortorder`, `pg_range`                                                                                                                                                                               |
| Views                                                                       | `pg_get_viewdef`, replayed as `create view`. `ddl.ts` infers the columns from the query again, as from a schema file                                                                                                              |
| Materialized views                                                          | Their columns' names and types from `pg_attribute`, replayed as typed NULLs on the null side of an outer join, `with no data`. Not their query: see section 2                                                                     |
| Functions, window functions                                                 | `pg_get_functiondef`. `ddl.ts` reads only the signature                                                                                                                                                                           |
| Aggregates                                                                  | `pg_aggregate`, written as `create aggregate`. Ordered-set ones give up, as in schema files                                                                                                                                       |
| Operators and casts                                                         | `pg_operator` and `pg_cast`, written as `create operator` and `create cast`                                                                                                                                                       |
| Triggers                                                                    | `pg_get_triggerdef`, then `disable trigger` where `tgenabled` is `D`. Clones in partitions (`tgparentid`) are made by `ddl.ts` with the parent's trigger. Each is then disabled on its own, with `only`                           |
| Rules                                                                       | `pg_get_ruledef`, but a view's `_RETURN`, then `disable rule`                                                                                                                                                                     |
| Inheritance                                                                 | `pg_inherits`. The child is created with all its columns in `attnum` order, then `alter table ... inherit`. `create table ... inherits` would put the parent's columns first, which is wrong for a column added to a parent later |
| Partitions                                                                  | `pg_get_partkeydef`, and `pg_get_expr(relpartbound)` for `partition of`                                                                                                                                                           |
| Extensions                                                                  | `pg_extension`, replayed as `create extension`. Their members are left out (`pg_depend.deptype = 'e'`), so the static typer treats them as unknown, as it does in schema files                                                    |
| search_path                                                                 | `current_schemas(false)` of the mapper's connection, which resolves `$user` and drops schemas that don't exist                                                                                                                    |
| The order to create things in                                               | `pg_depend`, sorted topologically, with OID order to break ties. A view depends through its `_RETURN` rule, a column default through `pg_attrdef`, a domain's check through `pg_constraint`                                       |
| Row-level security                                                          | Not needed: see below                                                                                                                                                                                                             |

Order mattered in two ways that the corpus found:

- A primary key must exist before a view whose `GROUP BY` depends on it. Keys
  are created with their table, not after every object.
- Identifiers must be quoted by Postgres (`format('%I')`). A column named `from`
  broke the first version.

Row-level security doesn't change a type or a cardinality. It only hides rows,
and `zero-or-one` and `many` allow for that. A write whose row it refuses raises
an error: on PGlite, `insert ... returning` and `on conflict do update` raise
`new row violates row-level security policy` rather than return no row. An
aggregate still returns one row.

## 2. What can't be read reliably, and where to give up

| Case                                                                                                                                                             | What happens                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres before 14                                                                                                                                               | The query reads `typsubscript` and `rngmultitypid`, new in 14. Read `server_version_num` first, and type the project as now                                           |
| A replay that `ddl.ts` refuses: a deparse that libpg-query's Postgres 18 grammar doesn't parse, say, or an object that `ddl.ts` doesn't model which a table uses | `Schema.load` throws `SchemaError`. Type the project as now, and say why in the debug log                                                                             |
| Built-in functions and types of another Postgres version than `builtins.json`'s 19.0                                                                             | Every statement is described anyway. Where the static typer's types or errors differ from the database's, the database's answer is used, as `"typer": "checked"` does |
| Extensions' types, functions and operators                                                                                                                       | Unknown to the static typer, as in schema files. The database describes what the static typer can't type                                                              |
| Ordered-set aggregates, and aggregates whose final function isn't followed                                                                                       | The static typer gives up on a call of the name, as in schema files                                                                                                   |
| Temporary tables                                                                                                                                                 | Another session's are invisible to the mapper's connection, which is right. A DDL scenario that creates one is the only difference that remains                       |
| A schema changed while the project is open                                                                                                                       | Not seen, as now. See the identity below                                                                                                                              |
| An index or a key that isn't valid: a `CREATE INDEX CONCURRENTLY` that failed, or a partitioned table's index or key made with `ONLY`                            | Left out, by `pg_index.indisvalid`, through `conindid` for a key. `pg_get_indexdef` and `pg_get_constraintdef` write it as if it were valid                           |
| A materialized view's rows                                                                                                                                       | Computed at its last refresh, against the catalog of then. Every column is taken to be nullable                                                                       |
| A column of a NOT NULL domain                                                                                                                                    | It can hold NULL. Nullable unless the column is NOT NULL itself, from schema files too, since snovader/tssql#47                                                       |

The replay writes the catalog as it is now, and two things depend on how it got
there.

An index that failed to build is still in the catalog, and `pg_get_indexdef`
doesn't say so. On PGlite, `create unique index concurrently t_c on t (c)`
failed over two rows with `c = 1`. It left `t_c` with `indisvalid` false, and
`pg_get_indexdef` wrote `CREATE UNIQUE INDEX t_c ON public.t USING btree (c)`.
Replayed, that made `select * from t where c = 1` `zero-or-one`, and the query
returned two rows. A third such row could be inserted too, as the index wasn't
ready either. So the loader takes only an index with `indisvalid`.

A key's index can be invalid too. A primary key or unique constraint that
`alter table only` adds to a partitioned table has an index that isn't valid
until every partition has one. On PGlite, with two rows of `x = 1` in a
partition, `alter table only p add constraint p_uk unique (x)` succeeded. The
constraint had `convalidated` true, its index had `indisvalid` false, and
`pg_get_constraintdef` wrote `UNIQUE (x)`. Created with its table, as the loader
writes keys, it made `select * from p where x = 1` `zero-or-one`, and the query
returned two rows. A primary key added so did the same. So the loader joins
`pg_constraint.conindid` to `pg_index.indexrelid`, and takes a primary key or
unique constraint only where that index has `indisvalid`. Left out, either key
gave `many`. With one of the two rows deleted, and the same key added to the
partition and attached with `alter index p_uk attach partition`, the index was
valid, and the key held: a second row with `x = 1` was refused, and the replay
gave `zero-or-one` rightly. Leaving an invalid key out agrees with Postgres,
which refused a foreign key to `p (x)`, `on conflict (x)` and
`on conflict on constraint p_uk` while the index was invalid. A partitioned
index made `ON ONLY` is left out by the same check. From schema files, `ddl.ts`
takes no key from `alter table only` or `on only` already.

A materialized view's rows are what its query returned at its last `REFRESH`.
`pg_get_viewdef` gives the query, which the replay infers against the catalog of
now. On PGlite, `select` from the materialized view was typed NOT NULL, and
returned NULL, in two cases:

- Its column `x` was NULL at the refresh. Then the table was updated, and
  `alter table ... alter x set not null` added NOT NULL.
- It read a view, `select null::int as a`, which was then replaced by
  `select 1::int as a`.

`CheckedTyper` with `confirm: 'all'` kept the NOT NULL in both, since a describe
says nothing of NULL. Schema files, applied in order, typed both nullable:
`ddl.ts` types a materialized view when it is created, and doesn't follow
`REFRESH`.

Postgres doesn't record when a materialized view was last refreshed, so the
loader can't tell whether its rows match its query. It writes the columns as
`pg_attribute` has them, and nothing of the query. Each is a typed NULL on the
null side of an outer join:

```sql
create materialized view public.mv as
    select c.*
    from (values (0)) as one (n)
    left join (select cast(null as integer) as x) as c on false
    with no data;
```

The outer join makes each column nullable whatever its type. A bare
`cast(null as d)` would rest on how the static typer types a cast to a NOT NULL
domain, which Postgres runs as an error: `domain d does not allow null values`.
Postgres takes the outer-join form, and a `REFRESH` of it too, as `on false`
leaves the cast unrun. The replay goes only to `ddl.ts`, which runs nothing, but
the statement is one that Postgres would run.

What this keeps and what it loses:

- The columns' names and types are the materialized view's own, so they're those
  of its rows.
- Every column is nullable. In the corpus, 3 of the 416 statements over the shop
  schema read its materialized view, `product_sales`. Each loses NOT NULL on the
  columns it reads from it, and keeps its cardinality.
- A column of a NOT NULL domain is nullable too, since snovader/tssql#47. On
  `main`, the shop schema's cost is still the same 3 statements.
- Its unique indexes are still keys, since Postgres holds the rows to them.
  `select * from product_sales where product_id = $1` stays `zero-or-one`.
- A JSON column read from a materialized view gets no shape, from its query or
  from its columns, as one read from a table doesn't.

Reading the rows for NULLs instead would scan every materialized view at open.
The rows change at each refresh, which the project's identity doesn't see.

Before snovader/tssql#47, a column of a NOT NULL domain was NOT NULL to the
static typer wherever it was read: `#columnOf` in `infer.ts` took the domain's
NOT NULL for the column's. Postgres doesn't promise it, as the notes of its
`CREATE DOMAIN` say. On PGlite, with `create domain d as int not null`, each of
these was typed NOT NULL from schema files, and returned NULL:

- a table's column of `d`, after
  `insert into t (x) values ((select x from t where false))`;
- a view's column of `d`, from the null side of a left join;
- a materialized view's column of `d`, likewise.

So a materialized view replayed from its columns got NOT NULL back from a
domain, whatever query the loader wrote, and `confirm: 'all'` kept it. That was
a bug of the static typer, apart from this design, as the `DEFERRABLE` key was.
snovader/tssql#47 types such a column nullable unless the column is NOT NULL
itself, a table's included. On `main`, the outer-join form types the review's
materialized view nullable, as its rows are.

Things that schema files can't follow, the database can. These are differences
from the schema files, but Postgres confirms every one, by `compare` in
`pglite.ts` against PGlite's describe:

- 17 statements in DDL scenarios whose schema runs DDL in a `DO` block.
- An aggregate in the old syntax.
- A function with `%TYPE` in its signature. `pg_get_functiondef` writes the
  resolved type.

One case found a bug of the static typer, which schema files had too. A
`DEFERRABLE` unique constraint was taken for a key. Inside a transaction it can
be broken until the commit: on PGlite, `select * from t where c = 1` returned
two rows, where the static typer said `zero-or-one`. snovader/tssql#37 fixes it
in `ddl.ts`, apart from this design: a deferrable key pins no row.

## 3. Replaying DDL, or loading the catalog directly

Replay is simpler, and keeps one place for the catalog's meaning.

A direct loader would fill `StaticCatalog` through `addType`, `addProc` and
`relations`. It would still have to infer each view's columns with `Inferrer`,
which `ddl.ts` does in `defineView`. It would have to repeat what `ddl.ts`
decides: which unique indexes are keys, how a partition gets its parent's
triggers, which columns a child inherits and in what order, what a generated
column's NOT NULL is, which functions are followed. Each of these would be a
second implementation that could drift from the first.

Replay writes DDL with Postgres' own deparse functions, and `applySql` decides
what it means, as for a schema file. Its costs:

- The DDL must come out in an order that `ddl.ts` accepts. `pg_depend` gives it,
  with keys kept beside their tables.
- Parsing it takes time. It is measured below, and small.
- A replay that `ddl.ts` refuses falls back to describing. None in the corpus
  did.

## 4. How it was checked

`scratch/compare.ts` loads each corpus suite twice: into the static typer from
the files, and into PGlite. It then dumps PGlite's catalog and replays the DDL
into a second static typer. Every statement goes through both static typers, and
their answers are compared whole: columns, types, nullability, JSON shapes,
parameters, cardinality, errors and give-ups. Where they differ, the replayed
answer is compared with PGlite's describe.

| Source                                                                                                                                                     | Statements | Agree | Differ                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------: | ----: | -------------------------------------------------------- |
| The 16 corpus suites                                                                                                                                       |      1,794 | 1,794 | 0                                                        |
| The 79 DDL scenarios that Postgres takes, with `select *` from every relation                                                                              |        343 |   323 | 20: 19 that only the database follows, 1 temporary table |
| 8 scratch scenarios: unique indexes of every kind, views over views, functions, casts, NOT VALID, extensions, mutual foreign keys, `$user`, trigger states |         46 |    46 | 0                                                        |
| A synthetic schema: 200 tables, 50 views, 50 functions, 20 triggers, enums and domains                                                                     |        498 |   498 | 0                                                        |

The other 46 DDL scenarios are scripts that Postgres refuses, so there is no
catalog to load.

The comparison found five bugs of the prototype, each fixed before the numbers
above:

- keys created after the views;
- identifiers quoted by the loader rather than by Postgres;
- inherited columns out of order;
- a trigger disabled on a partitioned table only, which disabled its clones;
- `NOT NULL NOT VALID` taken for NOT NULL.

The comparison is the test to keep: `test/oracle.ts` already opens PGlite with
each suite, so dumping and replaying there costs about 10 ms a suite.

It found none of the cases of section 2, and the numbers above predate their
fixes. Replaying materialized views from their columns changes 3 statements of
the corpus, which lose NOT NULL. DDL scenarios would let the comparison cover
two of the cases: a key that `alter table only` adds to a partitioned table, and
NOT NULL added after a materialized view. A failed `CREATE INDEX CONCURRENTLY`
can't be in a schema file that Postgres takes, so the loader needs a test of its
own for it. snovader/tssql#47 added the NOT NULL domain's cases to the corpus.

The corpus has few of some objects. Its suites' schema files have 16 views, 17
triggers and rules, 14 functions, aggregates, operators and casts, and 2 unique
indexes. The scratch scenarios add more of each.

## 5. Cost at project open

TypeScript waits for `initialize`, which is unaffected: nothing is read until a
project opens. A `DATABASE_URL` project connects when it opens, and runs one
fingerprint query for its identity.

Measured through postgres.js, as the mapper's describer sets it up, over
`PGLiteSocketServer` on localhost, where a round trip took 0.2 ms. The first
dump and replay are in a fresh process. The replay includes loading libpg-query,
which the first statement loads now anyway. Warm is the median of five. The
fingerprint was not timed for the two smallest schemas.

| Schema                  | Relations | DDL     | Fingerprint now | Dump, first | Dump, warm | Replay, first | Replay, warm |
| ----------------------- | --------: | ------- | --------------: | ----------: | ---------: | ------------: | -----------: |
| blog                    |         2 | 0.9 kB  |               — |       17 ms |       9 ms |         13 ms |       0.4 ms |
| shop                    |        13 | 5.2 kB  |               — |       21 ms |      10 ms |         21 ms |         2 ms |
| review                  |        16 | 11.5 kB |          1.5 ms |       23 ms |      11 ms |         22 ms |         2 ms |
| synthetic, 200 tables   |       249 | 108 kB  |          4.5 ms |       65 ms |      38 ms |         41 ms |        13 ms |
| synthetic, 1,000 tables |     1,249 | 540 kB  |           16 ms |      245 ms |     171 ms |        107 ms |        64 ms |

At 1,000 tables, 82 ms of the dump's 171 ms is the relations' part: their
columns and `pg_get_viewdef`. `pg_depend` takes 21 ms.

These are PGlite's numbers. A native Postgres may be faster at the catalog
query, and a remote one adds one round trip. The prototype's first version took
16 round trips, which over a network would cost far more than the query.

## The design

In `@tssql/typer`:

- A loader that takes a `Query`, the describer's, and gives `Schema`: the
  catalog query, the DDL it writes, and `Schema.load` over that DDL. It belongs
  in the typer, since it builds the typer's catalog, and needs no driver.
- `CheckedTyper` moves out of `pglite.ts` into a module of its own. It isn't
  PGlite's: its describer is an option already. The mapper's database path
  should not import a module named for PGlite.
- The corpus comparison above, in `test/oracle.ts` and `test/ddl.ts`: every
  suite and scenario typed from the replayed catalog must agree with the schema
  files, but where `known.ts` lists the gains and the materialized views' lost
  NOT NULL, with their reasons. Scenarios add a key with `alter table only` to a
  partitioned table, and NOT NULL after a materialized view. A test of the
  loader has a unique index whose build failed.
- The README says what is followed on a database, and the gaps above.

In the mapper, for a project on `DATABASE_URL`:

- When it opens: run the catalog query in place of the fingerprint. Its text,
  hashed, is the project's identity. The current fingerprint covers columns and
  enum labels only. With the static typer, a key, a view, a trigger or a
  function changes a type too, and the identity lands in tsbuildinfo, so it must
  cover them.
- With the first statement: replay the DDL into a `Schema`, and type with
  `CheckedTyper` over it, with `DescribedTyper` over the connection as its
  describer, confirming every statement (`confirm: 'all'`). Its notes, which
  name PGlite now, name the database. Every statement is described, as now, in
  one round trip. The static answer stands where its names and types agree with
  the database's, an enum's labels included. `compare` doesn't check labels now,
  but `DescribedTyper` reads them from `pg_enum`, so comparing them costs no
  query.
- Where the server is older than 14, or the replay fails: `DescribedTyper`
  alone, as now, with the reason in the debug log.

What it costs a project: at open, the catalog query instead of the fingerprint,
about 10 to 20 ms more on schemas of corpus size, and about 230 ms more at 1,000
tables. With the first statement, the replay: 13 to 22 ms, most of it loading
libpg-query, or about 100 ms at 1,000 tables. PGlite is never loaded.

An alternative keeps the fingerprint at open and runs the catalog query with the
first statement. Open then costs what it does now, but the fingerprint must grow
to cover keys, views, triggers, rules and functions, which is most of the
catalog query.

## Not measured

- A native Postgres, or one over a network. Only PGlite was run, as the
  repository's tests require.
- Postgres 14 to 18. Their deparse output and catalogs were not checked. The
  loader's catalog columns all exist from 14.
- A schema of a real application beyond the corpus and the synthetic one.
- The prototype with the fixes of section 2. The 3 statements were counted with
  the schema files, each materialized view's statement replaced by the one that
  the loader would write from PGlite's `pg_attribute`.
- What libpg-query's grammar does with deparse output of a Postgres newer than
  PGlite's.
