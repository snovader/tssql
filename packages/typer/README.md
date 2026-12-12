# @tssql/typer

Types Postgres statements from SQL schema files, with no database: row and
parameter types, nullability and cardinality. `Schema.load(files)` applies the
schema files in order; `schema.type(sql)` returns the statement's types, the
error Postgres would report, or a give-up. `@tssql/typer/pglite` adds a
cross-check against Postgres itself (PGlite), which answers what the static
typer refuses or gives up on.

## How it is checked

`yarn test` runs the static typer against PGlite (Postgres 19) over a corpus:

- **Statements** (`test/corpus`, 1,650 statements in 13 suites). Column names,
  column types, parameter types and errors (message, position, and whether it is
  a syntax error) must agree with Postgres. Two suites, `review` and
  `review-extra`, come with seed rows: every statement of theirs that both
  typers accept is also run, and a column the static typer calls NOT NULL must
  hold no NULL, and the row count must fit the cardinality.
- **DDL scenarios** (`test/corpus/ddl`, 111 schema scripts). Postgres and the
  static catalog must refuse the same scripts, and after the others agree on
  every table and view: its columns, their types, and NOT NULL.

`test/known.ts` lists every difference that is allowed, with its reason;
anything else fails the tests. `node scripts/report.ts` prints the differences
and the counts.

|               | checked                 | agree      | false error | missed error | wrong type | gave up | message differs | unsound when run |
| ------------- | ----------------------- | ---------- | ----------- | ------------ | ---------- | ------- | --------------- | ---------------- |
| Statements    | 1,650                   | 1,588      | 1           | 30           | 0          | 22      | 9               | 0 of 437 run     |
| DDL scenarios | 111 scripts, 446 checks | 89 scripts | 1           | 8            | 0          | 22      | 2               | 0                |

## What is guaranteed, and what is not

A wrong type, a column wrongly called NOT NULL, or a wrong cardinality is a bug:
none is known. Where the static typer cannot follow something that could change
a type, it gives up instead, and says why.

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

Where Postgres types a statement in the static typer's place, after an error
that it doesn't confirm or a give-up, the answer has a note that says so.
Postgres describes types only, so in that answer every column can be NULL, no
parameter can, and a statement that returns rows has the cardinality `many`.

## Known gaps

### Statements the static typer gives up on

MERGE, CALL, `JSON_TABLE`, `TABLESAMPLE`, `JSON_ARRAY(query)`, a `*` outside a
select list (`row(t.*)`), fields of anonymous records, writing through a view,
`UPDATE ... SET (a, b) = (subquery)`, `UPDATE` of a field of a composite column,
a recursive query with SEARCH or CYCLE, and reading a view whose query it gave
up on.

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
- **ROLLBACK** undoes what the file did since it began or last committed, as
  when the file is sent as one query; a tool that sends statement by statement
  (psql) would keep what came before BEGIN.
- **Not refused, though Postgres refuses the script:** a default of the wrong
  type; a SQL function whose body is wrong (bodies are not read); dropping a
  function a view uses; dropping a CHECK constraint that does not exist; an
  extension Postgres does not have; rows that break a constraint.
- **Dropping or retyping a column a view uses** is found by typing the view's
  query again. A view that reads the column only inside a subquery's `*` can be
  missed, and then stays as it was.
- **Sequences** are not relations (`select last_value from seq` is a false
  error), and procedures are not followed.
- **NOT NULL ... NOT VALID** leaves the column nullable, because old rows may
  hold NULLs, though Postgres marks it NOT NULL.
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
