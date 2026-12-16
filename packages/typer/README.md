# @tssql/typer

Types Postgres statements from SQL schema files, with no database: row and
parameter types, nullability and cardinality. `Schema.load(files)` applies the
schema files in order; `schema.type(sql)` returns the statement's types, the
error Postgres would report, or a give-up. `@tssql/typer/pglite` adds a
cross-check against Postgres itself (PGlite), which answers what the static
typer refuses or gives up on.

## How it is checked

`yarn test` runs the static typer against PGlite (Postgres 19) over a corpus:

- **Statements** (`test/corpus`, 1,859 statements in 17 suites). Column names,
  column types, parameter types and errors (message, position, and whether it is
  a syntax error) must agree with Postgres. Six suites, `review`,
  `review-extra`, `triggers`, `nullability`, `json` and `keys`, come with seed
  rows: every statement of theirs that both typers accept is also run, and a
  column the static typer calls NOT NULL must hold no NULL, the row count must
  fit the cardinality, and every JSON value must fit its shape (218 values).
- **DDL scenarios** (`test/corpus/ddl`, 165 schema scripts). Postgres and the
  static catalog must refuse the same scripts, and after the others agree on
  every table and view: its columns, their types, and NOT NULL.
- **What can be NULL in a described statement.** PGlite's answer to each
  statement gets its nullability from `describedNullability()`, described below.
  It must call nullable every column that can be NULL: by the hand-written truth
  where a statement has one (153 statements), and otherwise by the static
  typer's answer, where its types agree with Postgres'.
- **Functions that keep a value.** Each function that the analysis calls NOT
  NULL over non-null arguments is called on PGlite with edge values of its
  arguments' types: empty, zero, NaN, infinity, the first and last dates and
  times, an empty array, a JSON null. None may give NULL. So is each call that
  both typers tell apart by its field or its overload, as `extract()` of each
  field over each type of value.

`test/known.ts` lists every difference that is allowed, with its reason;
anything else fails the tests. `node scripts/report.ts` prints the differences
and the counts.

|               | checked                 | agree       | false error | missed error | wrong type | gave up | message differs | unsound when run |
| ------------- | ----------------------- | ----------- | ----------- | ------------ | ---------- | ------- | --------------- | ---------------- |
| Statements    | 1,859                   | 1,793       | 1           | 30           | 0          | 26      | 9               | 0 of 633 run     |
| DDL scenarios | 165 scripts, 716 checks | 143 scripts | 1           | 8            | 0          | 22      | 2               | 0                |

## What is guaranteed, and what is not

A wrong type, a column wrongly called NOT NULL, or a wrong cardinality is a bug.
Where the static typer cannot follow something that could change a type, it
gives up instead, and says why. The known gaps below include one that can give a
wrong NOT NULL: a function of Postgres' own that is NULL for some non-null
arguments, which no check has found.

A table's triggers and rules count. A BEFORE ROW trigger may skip the row it
runs for, or change it, so the static typer takes every enabled one to do both;
it doesn't read the trigger's function.

- An INSERT of one row that returns rows is `zero-or-one`, not `one`, where a
  BEFORE ROW trigger on INSERT may fire: the table's own, or one of the
  partition the row goes to. With ON CONFLICT DO UPDATE, one on UPDATE counts
  too.
- Where a BEFORE ROW trigger on UPDATE may fire, a column that WHERE tests with
  `IS NOT NULL` can be NULL in RETURNING. A DELETE returns the old row, which no
  trigger changes.
- A trigger enabled for REPLICA counts, since a session can be a replica's.
- Row-level security changes no answer. A write that the policies refuse fails;
  it doesn't return fewer rows.

A key pins a row only where Postgres checks it before the statement ends. A
DEFERRABLE primary key or UNIQUE constraint doesn't, `INITIALLY IMMEDIATE` or
not: `SET CONSTRAINTS` can defer it to the commit, and until then a transaction
may hold rows that break it. So `select * from t where k = $1` over a deferrable
key `k` is `many`.

- The columns of a deferrable primary key are NOT NULL all the same, since no
  transaction defers NOT NULL.
- A deferrable primary key makes no column functionally dependent on it, so
  GROUP BY its columns doesn't let a statement select the table's others.
- ON CONFLICT on a deferrable key types, as Postgres describes it. Postgres
  refuses it only when it plans the statement.
- A partitioned table's immediate key pins no row either, where a partition has
  a deferrable key over the same columns. Postgres attaches that partition's
  index to the table's as it is, so a transaction may hold rows of the partition
  that break the table's key. The typer goes by the columns alone, so it also
  says `many` for a few tables where Postgres made the partition an index of its
  own.

Nor does a key that `CREATE UNIQUE INDEX ON ONLY` or `ALTER TABLE ONLY` adds to
a table that has partitions. Its index is invalid until an index of each
partition is attached to it, which the typer doesn't follow, and it checks no
row until then. The partitions get no key from it.

A NOT NULL domain doesn't make a column NOT NULL. Postgres checks the domain's
NOT NULL only where it converts a value to the domain. A NULL that is of the
domain's type already gets in unchecked, as CREATE DOMAIN's notes say.

- A column of a table, a view or a materialized view whose type is the domain is
  nullable, unless the column is NOT NULL itself. A NULL from an empty scalar
  sub-SELECT, or from an outer join's null side, is of the column's type.
- A parameter that a write assigns to such a column is NOT NULL. Postgres
  refuses a NULL for it as it converts the parameter's value.

What it does not promise is to find every error. A statement it types may still
be one Postgres refuses, and an error it reports may be worded differently. The
cross-check (`CheckedTyper` with `confirm: 'all'`, or `verify`) closes that gap
where it matters.

An error says whether it is a syntax error, in `syntax`: one that Postgres'
parser raises, rather than its analyzer. The static typer's parser is
libpg-query, which is Postgres' parser, so the two agree, and the corpus checks
that they do. SQLSTATE doesn't draw this line: the analyzer raises
`syntax_error` (42601) for `INSERT has more target columns than expressions`,
and the parser raises `windowing_error` (42P20) for a frame that starts after it
ends. `isSyntaxError` classifies an error that a Postgres returns by the source
file that raised it, and by SQLSTATE 42601 where the server leaves the file out.

A schema file that is refused throws `SchemaError`. Its message names the place
first, as a compiler does, and its fields hold the parts: `file`, `line`,
`column` and `position` (1-based, in UTF-16 code units, as TypeScript counts),
and `reason`, the message without the place.

```text
migrations/002_posts.sql:4:1: relation "accounts" does not exist
```

`runSchemaFile(pg, sql, file)` of `@tssql/typer/pglite` runs one schema file in
a PGlite, as one query, the way `PgliteDescriber.open` runs each. Postgres gives
no position for an error that it finds while running a statement, such as a
foreign key to a table that doesn't exist. `SchemaError` then places it at the
start of that statement, which the statements Postgres completed before it say.
The static typer may place the same error at the name, so the corpus compares
the reasons of the two, not the places.

Where Postgres types a statement in the static typer's place, after an error
that it doesn't confirm or a give-up, the answer has a note that says so.
Postgres describes types only, so what can be NULL in that answer is read from
the statement by `describedNullability()`, and a statement that returns rows has
the cardinality `many`.

## A statement that a database describes

`DescribedTyper` types statements by a Postgres that describes them: one that
prepares a statement without running it, and says what types it has. It takes a
`Describer`, which has two functions:

- `describe(sql)` gives each column's name, type OID, table OID and column
  number (0 for an expression), and the parameters' type OIDs, or the error that
  Postgres reports.
- `query(text, values)` gives a query's rows as objects. The typer reads the
  catalog with it. Its queries take and return no arrays, so any client will do.

`PgliteDescriber` of `@tssql/typer/pglite` is a describer over PGlite with the
schema files in it. The mapper has one over postgres.js, for a database.

Every describer gets the same answer for a statement, a `Typing` as the static
typer's: the types as plain data, read from `pg_type`; what can be NULL, as
described below; and the cardinality `many`, or `none` where the describer says
that the statement returns no rows. The typer keeps the answers of the last
1,000 statements by their text, as `CheckedTyper` does. It rejects where the
describer does, as for a lost connection, and doesn't keep that.

`PgliteDescriber.open(files, options)` starts PGlite and runs the schema files
in it. It loads the extensions that the files create from PGlite's contrib
bundles, where PGlite has them. Statements are described with the search_path
that the files leave. Where they leave it empty, as pg_dump's files do, it is
`public`, as the static typer has it. `options.searchPath` sets another.

## What can be NULL in a described statement

A database's describe gives a statement's types, but not what can be NULL.
`describedNullability(text, described, catalog)` reads that from the statement
next to the database's catalog. `described` is what the describe gave: each
column's table OID and column number (0 for an expression), and the parameters'
types. `catalog` is a `DatabaseCatalog`, which reads the database through a
query function, `(text, values) => rows`, and caches what it read for its life.
The answer says, for each column, whether it can be NULL, and for each
parameter, whether it may be. `DescribedTyper` and `PgliteDescriber.type()` use
it for their answers.

It follows fewer of the static typer's rules, from the same knowledge:
builtins.json, and the exceptions to strictness in `strictness.ts`. It may call
a column nullable that is not, but it is meant never to call NOT NULL one that
can be NULL. A column is nullable where it comes from:

- a CTE, a subquery or a function in FROM, a set operation, or a write that a
  rule may rewrite;
- a function or an operator that the schema or an extension defines, or one
  whose overloads it can't tell apart, where one of them may be NULL;
- a function of Postgres' own that it doesn't list as giving a value for
  non-null arguments, which the static typer may call NOT NULL;
- an aggregate other than `count()`, or a window function other than
  `row_number()` and the ranks, or `ntile()` of a NULL;
- a VARIADIC call whose array may be NULL, as in `concat(variadic tags)`;
- a row that RETURNING reads but that may not be there: OLD of an INSERT, or NEW
  of a DELETE, as `old.*`, `old.k` or `(old).k`. Beside such a read, a column of
  the row that the analysis can't line up with its target, as one of a `*`, is
  nullable too;
- a column that two FROM items have, a USING column among them.

A function call is NOT NULL only where the function is listed. Postgres' strict
functions are NULL for a NULL argument, and the static typer takes the others to
give a value. But the catalog's and the system's functions give NULL for an
object that isn't there, as `obj_description()`, `has_table_privilege()` and
`to_regrole()` do, and others give it for a value such as infinity or NaN, as
`extract(day from ...)` and `scale()` do. They are too many to be sure of
listing as exceptions. The list holds the functions that statements commonly
call, each checked with edge values on PGlite. Operators are decided by their
exceptions, which are few.

A few functions are NULL for some calls only. Both typers tell those calls apart
by the overload that the call resolves to, and by its literal arguments:

- `extract()` and `date_part()` are NULL of an infinite date, timestamp or
  interval, for a field that doesn't grow with it, as the day of a timestamp or
  the minute of an interval. Of a date or a timestamp, the year, decade,
  century, millennium, epoch, Julian day and ISO year give a value. Of an
  interval, the year, decade, century, millennium, day, hour and epoch do. Every
  field of a time of day gives a value or an error. A field that isn't a literal
  may be any.
- `time()` and `timetz()` are NULL of an infinite timestamp, but not of a time
  of day or an interval.
- `area()` is NULL of an open path, but not of a box or a circle.
- `to_number()` is NULL for an empty format. A literal format that isn't empty
  gives a value.

`scale()` and `min_scale()` stay nullable: any numeric may be NaN or infinite.
The analysis knows an argument's type where it is a table's column, a cast or a
parameter. Where it doesn't, as for an expression, every overload counts.

A table's alias with column names, as in `things as x(a, b)`, renames its
columns. A strict test ANDed into WHERE narrows the column it names, and no
other of the same name. In an UPDATE's RETURNING it narrows neither what SET
assigns, nor a generated column, nor, where a BEFORE UPDATE row trigger may
fire, any column. A strict test in an inner join's ON narrows nothing.

## JSON built in a statement

Postgres describes a json or jsonb column as json, whatever it holds. Where the
statement builds the value, the column's `json` holds its shape, and
`columnType()` renders it, since every driver parses JSON with `JSON.parse`:

```ts
// select u.id, coalesce(json_agg(json_build_object('id', p.id, 'tags', p.tags))
//     filter (where p.id is not null), '[]') as posts
// from users u left join posts p on p.author_id = u.id group by u.id
{ id: number; posts: { id: number; tags: unknown[] }[] }
```

A shape is worked out of:

- `json_build_object` and `jsonb_build_object` whose keys are string or integer
  literals, and `json_build_array` and `jsonb_build_array`, called without
  VARIADIC.
- `to_json`, `to_jsonb` and `row_to_json` of any value: a row of a table, view,
  subquery, CTE or VALUES, a `ROW(...)`, a composite column.
- `json_agg`, `jsonb_agg` and `array_agg`, and `json_object_agg` and
  `jsonb_object_agg`, with their `_strict` and `_unique` forms. ORDER BY and
  DISTINCT change nothing. The strict tests of a FILTER rule NULL out of what
  the aggregate's arguments read, as WHERE does: in
  `json_agg(p) filter (where p.id is not null)`, `p` is no outer join's NULL
  row.
- What carries a shape on: COALESCE and CASE, with a json literal such as `'[]'`
  among them; casts between json and jsonb; scalar and ARRAY subqueries;
  subqueries, CTEs and VALUES in FROM; UNION; RETURNING; and `ARRAY[...]`.

A value is written into JSON as Postgres writes it (`json_categorize_type`):

| Type                                                | In JSON                                          | TypeScript                                     |
| --------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------- |
| bool                                                | true or false                                    | `boolean`                                      |
| int2, int4, int8                                    | a number                                         | `number`                                       |
| float4, float8, numeric                             | a number, but NaN and the infinities are strings | `number \| "NaN" \| "Infinity" \| "-Infinity"` |
| date, timestamp, timestamptz                        | an ISO 8601 string, `infinity` or `-infinity`    | `string`                                       |
| an enum                                             | its label                                        | the labels                                     |
| a row, a composite                                  | an object                                        | an object                                      |
| an array                                            | an array, nested by dimension                    | `unknown[]`, or `(T \| null)[]` below          |
| json, jsonb                                         | the value as it is                               | its shape, or `unknown`                        |
| a type with a cast to json of the schema's own      | what the cast's function returns                 | `unknown`                                      |
| anything else: bytea, interval, uuid, time, a range | its text                                         | `string`                                       |

A NULL inside is a JSON `null`. An int8 or numeric beyond 2^53 loses precision
in `JSON.parse`. An array's dimensions are no part of its type, so an array
column is `unknown[]`. Only `ARRAY[...]` of values, `ARRAY(subquery)` and
`array_agg` of values are known to have one dimension. A composite column's
fields may each be NULL, as no constraint binds a composite value, while the
fields of a table's row have its columns' nullability. A table's or view's row
keeps its column names under an alias that renames them, as in Postgres.

Where the shape can't be told, the column stays `unknown`:

- a json column read from a table or view;
- `json_build_object` with a key that is no literal, or called with VARIADIC;
- the row of a function in FROM, whose fields the function may name;
- the SQL/JSON constructors (`JSON_OBJECT`, `JSON_ARRAY`, `JSON_OBJECTAGG`,
  `JSON_ARRAYAGG`), and operators and functions over json (`->`, `||`,
  `jsonb_set`);
- text cast to json, and json returned by a function of the schema's own;
- a column of a recursive CTE, whose recursive term may build other JSON.

## Known gaps

### Statements the static typer gives up on

MERGE, CALL, `JSON_TABLE`, `TABLESAMPLE`, `JSON_ARRAY(query)`, a `*` outside a
select list (`row(t.*)`), fields of anonymous records, writing through a view,
`UPDATE ... SET (a, b) = (subquery)`, `UPDATE` of a field of a composite column,
a recursive query with SEARCH or CYCLE, reading a view whose query it gave up
on, and a write that a rule rewrites: one with RETURNING on a table with a DO
INSTEAD rule on its event, and an INSERT with ON CONFLICT or a write in WITH on
a table with any rule on its event.

### Nullable where Postgres' answer isn't

The static typer calls a column nullable where it can't be in two cases that the
corpus shows. `test/known.ts` lists them, since the analysis of the described
statement calls the column NOT NULL, and the static typer's answer stands in for
the truth there.

- Under ROLLUP, CUBE or GROUPING SETS, whatever reads a grouped column is
  nullable, as `coalesce(status::text, 'all')` and `clinic_id is null` are,
  though neither is NULL in the subtotal rows.
- The fields of `(p).*` are a composite type's, which have no NOT NULL, though
  `p` is a table's row.

### NOT NULL where Postgres gives NULL

- **Functions of Postgres' own.** The static typer calls a strict function NOT
  NULL over non-null arguments, unless `strictness.ts` lists it as one that may
  be NULL. `node scripts/strictness-sweep.ts` makes the list: it calls every
  strict function of `pg_catalog` on PGlite with edge values of its arguments'
  types, and prints those that gave NULL and aren't listed. It leaves out what
  changes the server's state or reads its files, Postgres' internal functions,
  and overloads with an argument of a type it has no values for: it has values
  for 2,054 of the other 2,258. A function it left out, or a value it didn't
  try, may be NULL where the static typer says it isn't. The analysis of a
  described statement doesn't have this gap.

### A database of another version

`builtins.json` holds Postgres 19's functions, operators and casts. The analysis
of a described statement reads them for a database that `DATABASE_URL` names
too, whatever its version. A function or operator that the database has and
Postgres 19 doesn't is nullable; one whose strictness or result differs between
the versions is read as Postgres 19 has it.

### Errors it does not report (the statement is typed)

- **Literals.** Input is checked for integers, numerics, floats, booleans, uuid,
  json, enums, arrays, dates and times, intervals, inet, macaddr, bytea, bit
  strings, ranges and composites. For dates, times and intervals only what is
  certainly wrong is refused (no digit and no special word, an ISO date or a
  time of day out of range, one quantity of an unknown unit), because Postgres
  accepts many spellings. Not checked: time zone names and offsets, jsonpath,
  `regclass` names (`nextval('no_such_sequence')`), and a literal compared with
  a composite column.
- **Comparability.** Whether a type has the equality or ordering operator that
  DISTINCT, GROUP BY, ORDER BY or UNION needs (json has neither).
- **GROUP BY validity** through grouping sets, `GROUPING()`, and subqueries that
  read ungrouped outer columns.
- **Recursive queries.** The form Postgres requires of them: no aggregate, ORDER
  BY, outer join or subquery around the recursive reference.
- **Set-returning functions** in WHERE, CASE or an aggregate's arguments.
- **Others.** ORDER BY after a set operation that is not an output column;
  `DISTINCT ON` against ORDER BY; ORDER BY inside an aggregate with DISTINCT;
  the column count of an `IN (subquery)`; a data-modifying WITH below the top
  level; type modifiers (`numeric(2000)`, `text(5)`); collation names.

### Errors worded differently

- A reference Postgres cannot reach (`select patients.x from patients p`, a
  non-LATERAL subquery reading its neighbour) is reported as a missing
  FROM-clause entry, where Postgres says the reference is invalid.
- A parameter used with two types is reported as the type mismatch it causes,
  where Postgres says the types deduced are inconsistent.
- A malformed recursive query is reported as a missing relation.
- `count(*) WITHIN GROUP (...)` is reported as a missing function; calling a
  procedure as a function likewise.
- `row(...)::composite` with too many fields: Postgres converts the fields
  before it counts them.

### False error

- The grammar is libpg-query's, of Postgres 18, while the built-in catalog is
  Postgres 19's: Postgres 19 syntax (`lag(x) IGNORE NULLS`) is a syntax error
  here.
- `RETURNING WITH (OLD AS o, NEW AS n)`: the static typer doesn't know the new
  names, and reports `o.*` as a missing FROM-clause entry.

### Schema files

- **A DO block that may run DDL** leaves the catalog unknowable: its body
  mentions CREATE, ALTER, DROP, EXECUTE or RENAME, it CALLs a procedure, or a
  PERFORM statement in it calls, anywhere in the statement, a function that is
  not pg_catalog's (one of the schema's, or an extension's). `Schema.unfollowed`
  then says why and in which file, every statement gives up with that reason,
  and an error in a later statement of the files (the type a guarded
  `CREATE TYPE ... EXCEPTION WHEN duplicate_object` made) is a warning, not a
  `SchemaError`. A DO block that does none of these, or performs only built-ins
  (`perform pg_sleep(1)`, `perform set_config(...)`), is ignored. A call made
  otherwise (`select app.migrate()` at the top level of a file, or inside the
  block with SELECT or an assignment) is not followed.
- **An ALTER TABLE subcommand that the static typer can't follow**, such as
  `ADD CONSTRAINT ... USING INDEX` of an index over an expression, is skipped
  with a warning. The statement's other subcommands are followed, since Postgres
  ran them all: a DROP CONSTRAINT beside it still drops its key. An error in any
  subcommand refuses the whole statement, as in Postgres.
- **ROLLBACK** undoes what the file did since it began or last committed, as
  when the file is sent as one query; a tool that sends statement by statement
  (psql) would keep what came before BEGIN.
- **Not refused, though Postgres refuses the script:** a default of the wrong
  type; a SQL function whose body is wrong (bodies are not read); dropping a
  function a view uses; dropping a CHECK constraint that does not exist;
  dropping or renaming a child's inherited NOT NULL constraint on its own; an
  extension Postgres does not have; rows that break a constraint.
- **Dropping or retyping a column a view uses** is found by typing the view's
  query again. A view that reads the column only inside a subquery's `*` can be
  missed, and then stays as it was.
- **Sequences** are not relations (`select last_value from seq` is a false
  error), and procedures are not followed.
- **Triggers and rules** are followed as they are created, replaced, renamed,
  enabled, disabled and dropped, with the clones of a partitioned table's row
  triggers in its partitions. A trigger stays when DROP FUNCTION ... CASCADE
  drops its function, and an INSTEAD OF or BEFORE trigger on the wrong kind of
  relation is not refused.
- **The names of keys and foreign keys** are Postgres': a key that its statement
  doesn't name takes the table's name, its columns' and `pkey`, `key` or `idx`,
  and a foreign key takes the table's, its referencing columns' and `fkey`. The
  name is cut to 63 bytes. A key's takes a number (`t_a_key1`) where a relation
  of the schema, or a constraint, has the name. A foreign key's takes one where
  a constraint has it, and Postgres names it after the other constraints of its
  statement. DROP CONSTRAINT, DROP INDEX, RENAME and ON CONFLICT ON CONSTRAINT
  find a key by its name. A key that LIKE or a partition copies is named after
  the names that its index has for its columns, which RENAME COLUMN leaves as
  they were. Postgres copies a table's indexes in the order they were made, so
  where the table has an index that makes no key, a copied unique index is
  unsure of its name. The catalog keeps the names of sequences, of indexes that
  make no key, of CHECK, EXCLUDE and trigger constraints, and of domains'
  constraints, though it doesn't follow them. Where one of those may have a
  default name, Postgres may have numbered it, and the catalog can't tell. A
  DROP that may name that key drops it, a RENAME lets it go with a warning, and
  ON CONFLICT ON CONSTRAINT by any of its names gives up. A RENAME lets such a
  foreign key go too, which changes no type. A RENAME or a DROP INDEX of an
  index without a schema finds it by the search path. Where several schemas of
  the path may have the name, up to the first that surely has it, it lets go the
  keys of the name in each: Postgres renames or drops only one of them. A
  deferrable constraint made USING INDEX of such a key is given up on, and the
  key pins no row from then on. An ALTER TABLE drops before it adds, as Postgres
  does, so that `ADD UNIQUE (a), DROP CONSTRAINT t_a_key` names the new key
  `t_a_key`. DROP CONSTRAINT leaves a unique index that is no constraint,
  whatever its name. A foreign key goes with the table, the column or the key
  that it references, a key that goes with its INCLUDE column included, and its
  name is free again. A name can still be numbered differently for one that the
  catalog never sees: an identity column's sequence named in its options, an
  index that `ALTER TABLE ... SET SCHEMA` moves into the schema, or the foreign
  key that a partition in another schema takes from its partitioned table.
- **The names of NOT NULL constraints** are Postgres' too, since DROP CONSTRAINT
  finds one by its name, and a column whose constraint Postgres dropped would
  stay NOT NULL here. One that its statement doesn't name takes the table's
  name, the column's and `not_null`, cut to 63 bytes, and numbered
  (`t_a_not_null1`) where a constraint of the schema has the name. Where a name
  that the catalog keeps may be a constraint's, the NOT NULL constraint is
  unsure of its name. A DROP that may name it drops it, and it stays unsure
  after a RENAME that may name it. LIKE copies a table's NOT NULL constraints
  under their names, whatever its options. A child of INHERITS or PARTITION OF
  has its parents' under theirs, but for those it declares itself, with a
  column's NOT NULL, a table's, or a PRIMARY KEY, and an attached partition
  keeps its own. `NOT NULL NO INHERIT` is the table's alone. Dropping a parent's
  NOT NULL constraint drops the children's that are the parent's alone, and
  renaming it renames theirs, but renaming a key doesn't. A child of two parents
  keeps the constraint while either parent has it. Where the catalog can't tell,
  it calls a column nullable that Postgres keeps NOT NULL:
  - `ALTER COLUMN ... DROP NOT NULL` on one of two parents drops the child's
    here, whatever the other parent has;
  - `ALTER CONSTRAINT ... INHERIT` gives the children the constraint in
    Postgres, and none here.
- **A foreign key's default name** is not cut to 63 bytes, nor numbered.
- **NOT NULL ... NOT VALID** leaves the column nullable, because old rows may
  hold NULLs, though Postgres marks it NOT NULL. Its name is taken all the same,
  and SET NOT NULL validates it under that name. The catalog keeps the name
  among those it doesn't follow, so a NOT NULL that would take it is unsure of
  its name. LIKE and a child copy it as a valid NOT NULL constraint, which the
  catalog leaves nullable.
- **CREATE OPERATOR, CREATE CAST and CREATE AGGREGATE** are followed in their
  plain forms (the result of a user-defined operator or aggregate is always
  nullable). Ordered-set aggregates, the old aggregate syntax, an operator whose
  function isn't found, and a function with `%TYPE` in its signature are skipped
  with a warning, and a statement that uses one by its name gives up. Operator
  classes are skipped with a warning.
- **Extensions.** Their types are kept opaque and their functions and operators
  unknown: statements that use them give up. A type that nothing in the schema
  files defines is taken for an extension's where the files create one, with a
  warning; otherwise it is the file's error. Each warning in `Schema.warnings`
  names the file it comes from.

## Developing

`yarn build` bundles the package into `dist/` with rolldown, with
`builtins.json` beside it, and writes the declarations with `tsc`. The exports
of `package.json` name the source, and those of its `publishConfig` name
`dist/`, which `yarn pack` and `yarn npm publish` use; npm would pack the
source's, so `prepack` refuses any package manager but Yarn.

When PGlite's version of Postgres changes, `node scripts/dump-builtins.ts`
writes `builtins.json` again, and `node scripts/strictness-sweep.ts` prints the
functions that `strictness.ts` should then list as exceptions.
