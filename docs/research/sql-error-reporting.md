# How SQL errors should reach TypeScript

Measured on 2026-12-11 with `typescript@7.1.1-rc`, `tsrs@7.1.0-rc.3` and
`typescript@7.2.0-dev.20261211.1`, on macOS with Node 26. The split by kind was
measured on 2026-12-12 with `typescript@7.1.1-rc`, `tsrs@7.1.0-rc.3`, PGlite
0.6.3, libpg-query 18.3.0 and Node 26.13.1.

## Recommendation

Report each error by its kind, as `"sqlErrors": "by-kind"` does by default, and
keep `"diagnostics"` as an option:

| Kind     | What it is                                                   | Reported as            |
| -------- | ------------------------------------------------------------ | ---------------------- |
| Syntax   | Postgres' parser refuses the statement                       | a transform diagnostic |
| Semantic | The parser takes it, and the rest of Postgres doesn't        | a directive            |
| Failure  | Nothing can type it: no database, too many variants, a crash | a transform diagnostic |

- A syntax error is the parse error that the protocol means by a transform
  diagnostic. `tsc` treats it as one, as it treats a syntax error in a `.ts`
  file: it prints it under `--noCheck` too, and no type errors beside it.
- A failure is not about the statement, and no run should drop it. As a
  directive, a CI job without a database passed `tsc --noCheck` with exit 0.
- A semantic error stays a directive, so that it prints with the type errors.
  This is the documentation's advice: transform diagnostics are not for semantic
  errors.

The two modes of 2026-12-11 were `"directives"`, the default, and
`"diagnostics"`. `"by-kind"` replaces `"directives"`:

- `"directives"` differs from `"by-kind"` only for syntax errors and failures.
  What it gave for them was type errors beside a syntax error, which TypeScript
  doesn't give for its own, at the cost of silence under `--noCheck`. The
  packages are unpublished, so no user's configuration breaks.
- `"diagnostics"` stays, for the two reasons of 2026-12-11: it is the fallback
  should a TypeScript release break the directives, and the only mode that
  reports semantic errors in a run that doesn't check.

## What a user sees, before and after

Each case is a project under `packages/mapper/test/fixtures/mixed-errors`:
`semantic`, `syntax`, `failure` and `combined`, with its type error in `main.ts`
(`tsconfig.json`) and without it (`tsconfig.alone.json`). The semantic error is
`nmae`, a misspelled column. The syntax error is a statement that ends in a
dangling `and` or `where`. The failure is a project with no schema files and no
database URL (tssql1003). `combined` has the semantic and the syntax error in
one file.

"Before" is `main` at b9ba7e8, with `"sqlErrors": "directives"` by default.
"After" is this change, with `"by-kind"`. `tsrs --fast` printed the same lines
and exit codes as `tsc` in every case, with and without `--noCheck`.

| Case                         | `tsc` before          | `tsc` after           | `--noCheck` before | `--noCheck` after    |
| ---------------------------- | --------------------- | --------------------- | ------------------ | -------------------- |
| Semantic error               | SQL error             | SQL error             | nothing, exit 0    | nothing, exit 0      |
| Semantic error, type error   | SQL error, type error | SQL error, type error | nothing, exit 0    | nothing, exit 0      |
| Syntax error                 | SQL error             | SQL error             | nothing, exit 0    | SQL error, exit 2    |
| Syntax error, type error     | SQL error, type error | SQL error only        | nothing, exit 0    | SQL error, exit 2    |
| No database                  | tssql1003             | tssql1003             | nothing, exit 0    | tssql1003, exit 2    |
| No database, type error      | tssql1003, type error | tssql1003 only        | nothing, exit 0    | tssql1003, exit 2    |
| Syntax, semantic, type error | all three             | syntax error only     | nothing, exit 0    | syntax error, exit 2 |
| The transform throws         | tssql1005, type error | tssql1005 only        | nothing, exit 0    | tssql1005, exit 2    |

- Every run that printed an error exited 2.
- `"diagnostics"` reports every error as a transform diagnostic, before and
  after. `semantic/tsconfig.diagnostics.json` printed only the SQL error, with
  and without `--noCheck`.
- The last row is the `failing` fixture, whose mapper throws on every file.
- With a syntax error in the project, `tsc` prints no semantic error either, in
  any file: a semantic error shows once the syntax errors are fixed. This is
  what TypeScript does for its own errors.

The language server checks every open file whatever the others have, so it shows
every SQL error and every type error, in either mode. For each of the four
projects, with both files open, `textDocument/diagnostic` gave the SQL errors of
`queries.tssql`, at their places with source `tssql`, and TS2322 in `main.ts`.
In `combined`, the syntax error comes before the semantic one: the transform
diagnostics come first. `packages/mapper/test/lsp.test.ts` asserts this. On
2026-12-11 the two modes gave the same answers.

## Telling a syntax error from a semantic one

A syntax error is one that Postgres' raw parser raises: the lexer (`scan.l`),
the grammar (`gram.y`), and `parser.c` between them. libpg-query is that parser,
so the static typer calls an error a syntax error where libpg-query refuses the
statement. Postgres says which source file raised an error, in the `F` field of
its ErrorResponse, which both PGlite and postgres.js expose.

SQLSTATE `syntax_error` (42601) does not draw the same line. Every statement of
the typer's corpus (1,650, the nine below included) and 21 probes, prepared in
PGlite 0.6.3, next to whether libpg-query 18.3.0 parses it:

| What Postgres reported                                 | Statements | libpg-query refuses it |
| ------------------------------------------------------ | ---------- | ---------------------- |
| 42601 from `scan.l`, `gram.y` or `parser.c`            | 38         | all                    |
| 42P20 `windowing_error` from `gram.y`                  | 7          | all                    |
| 22025 `invalid_escape_sequence` from `scan.l`          | 2          | all                    |
| 42601 from the analyzer (`analyze.c`, `parse_*.c`)     | 29         | none                   |
| 42601 from `postgres.c`: two statements in one         | 2          | none                   |
| 42601 from `rewriteHandler.c`: a column set twice      | 1          | none                   |
| 42601 from `jsonpath_scan.l`: a jsonpath value         | 1          | none                   |
| 42601 from `scan.l`, in the body of `create function`  | 1          | none                   |
| No error: Postgres 19 syntax, newer than libpg-query's | 1          | it does                |

- The analyzer's 42601 errors include
  `INSERT has more target columns than expressions` and
  `subquery has too few columns`. They are semantic.
- The one `scan.l` error of a statement that parses is a syntax error in the
  body of `create function`, which Postgres parses on its own. It counts as a
  syntax error. The static typer gives up on such a statement, so only Postgres
  reports it.
- The last row is the false error that the typer's README lists: the grammar is
  Postgres 18's.
- Where a server leaves out the file field, which the protocol allows, SQLSTATE
  42601 stands in for it.

`isSyntaxError` in `@tssql/typer` has the rule. The typer's corpus now checks
that the static typer and PGlite classify every error alike. Nine new statements
cover the parser's errors whose code isn't 42601, and errors of 42601 that the
parser doesn't raise. All 1,650 agree.

## What it costs

- **`--noCheck` and `// @ts-nocheck` drop semantic errors.** The checker reports
  unused directives, so `tsc --noCheck` exits 0 on a project whose only errors
  are semantic SQL errors. A `.tssql` file that starts with `// @ts-nocheck`
  reports none of its semantic errors either. With `"diagnostics"`, both still
  print them. Syntax errors and failures print in both.
- **A syntax error or a failure hides every type error in `tsc`**, in every
  file, and every semantic SQL error too. The language server still shows them.
- **If the directives stop working, semantic errors fail quietly.** They would
  disappear from `tsc` output and nothing else would change.
  `packages/mapper/test/tsc.test.ts` asserts the output of both modes, so an
  upgrade of the pinned `typescript` that breaks it fails `yarn check`. A user
  on a TypeScript version this repository hasn't tested has no such guard.
- **It is not what directives are for.** See "Upstream" below.

## Observed behaviour, 2026-12-11

What follows compares the two modes of 2026-12-11. `"directives"` reported every
error as a directive, as `"by-kind"` now reports a semantic error.

Each fixture is `src/queries.tssql` plus `src/main.ts`, which imports it. The
SQL error is a misspelled column, `nmae`. Type errors are a `string` assigned to
a `number` in `main.ts`, and in the `.tssql` file a `string` parameter passed
where the statement needs a `number`, plus a plain bad assignment.

### `tsc` and `tsrs`

`tsc`, `tsrs` and `tsrs --fast` printed the same lines and exit codes in all
nine cases. `tsc` 7.2 dev printed the same as 7.1.1-rc.

| Fixture                                  | `"diagnostics"`            | `"directives"`                       |
| ---------------------------------------- | -------------------------- | ------------------------------------ |
| SQL error only                           | SQL error                  | SQL error, and TS18046 in `main.ts`  |
| Type error only, in `main.ts`            | type error                 | type error                           |
| Type errors only, in the `.tssql` file   | both type errors           | both type errors                     |
| SQL error, type error in `main.ts`       | SQL error only             | SQL error, type error, TS18046       |
| SQL error and type errors, same file     | SQL error only             | SQL error, both type errors, TS18046 |
| SQL error, `--noCheck`                   | SQL error, exit 2          | nothing, exit 0                      |
| SQL error, `// @ts-nocheck` in file      | SQL error                  | TS18046 in `main.ts` only            |
| SQL error, emitting with `--declaration` | SQL error, files written   | both errors, files written           |
| The same with `--noEmitOnError`          | SQL error, nothing written | both errors, nothing written         |

- Every failing run exits 2, or 1 with `--noEmitOnError`, except the `--noCheck`
  run with directives.
- The SQL error is at the same place in both modes:
  `src/queries.tssql(3,55): error tssql1001: column "nmae" does not exist. …`.
- TS18046, `'user' is of type 'unknown'`, is a consequence of the SQL error and
  not of the mode. A statement that fails stays `Query<unknown>`, so code that
  reads its row fails to check. `"diagnostics"` hides it along with every other
  type error.

### The language server

`tsc --lsp --stdio`, driven as `packages/mapper/test/lsp.test.ts` drives it,
with both files open. The answers were the same in both modes for all five
fixtures, on 7.1.1-rc and on 7.2 dev.

| Request                                     | Answer in both modes                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------- |
| Diagnostics, `.tssql` file with a SQL error | source `tssql`, code 1001, range (3,55)–(3,59), exactly `nmae`         |
| Diagnostics, type errors in the same file   | source `ts`, at the `${id}` and at the bad assignment                  |
| Diagnostics, `main.ts`                      | its type error, and TS18046 when the statement it reads failed         |
| Hover on a query whose statement failed     | `const getUser: (id: number) => Query<unknown>`                        |
| Hover on a query whose statement types      | `const getPost: (id: number) => Query<{ id: number; title: string; }>` |
| Hover on `${id}` inside a template          | `(parameter) id: number`, in failed and typed statements alike         |
| Hover on SQL text inside a template         | nothing                                                                |
| Completion after `user.` in `main.ts`       | `id`, `name`; nothing when the statement failed                        |

## Upstream

- **microsoft/TypeScript#65462** was closed as not planned on 2026-11-14. A
  maintainer answered that transform diagnostics are parse errors on purpose,
  "specifically to discourage content mappers from doing semantic checks during
  transforming", and pointed to #45886, a 2021 proposal for diagnostic plugins
  that is open with no activity.
- **The documentation** (`docs/content_mappers/impl_content_mappers.md`, merged
  in #65582 on 2026-12-11) repeats that and links the issue. It says the errors
  block checking "for the virtual file"; what we measured is that they block it
  for the whole project.
- **Nobody upstream has commented on the directive trick.** The issue describes
  it in its last paragraph and the answer doesn't mention it. The README's
  earlier claim that the TypeScript team calls it a misuse isn't supported by
  the issue or the documentation, and the change of 2026-12-11 removed it. The
  reason given for closing the issue does apply to it, though: tssql checks SQL
  during `transform`, which is what the design discourages.
- **The trick uses only documented behaviour.** The documentation says
  TypeScript will "report unused `Expect` directives as diagnostics in the
  original content", with the mapper's own code and message. The schema on
  `main` now carries a comment that it is a permanent backward-compatibility
  contract.
- **Nothing in 7.1.1-rc or 7.2 dev changes it.** The commits to
  `tsc/internal/contentmapper` since the RC tag don't touch diagnostics or
  directives, and the nightly gives the same output.
- **One open issue is close to it.** #65899 reports that an unused-local
  diagnostic on unmapped code marks an `Expect` directive as used. Our directive
  covers an appended, unmapped `;`, where no such diagnostic can arise today. A
  fix that changed how directives over unmapped code are counted is the
  likeliest way for the trick to break.
- **Maintainers are wary of directives being stretched.** On #65516, which asks
  for code selectors on ignore directives, a maintainer wrote that it "makes me
  a little uneasy" how easily a mapper could disable TypeScript errors. #64932,
  which asks for warning severity, is open with no commitment.

Our reading: the trick is likely to keep working through 7.1 and 7.2, because it
depends on documented protocol behaviour and no change is planned. It is not
endorsed, and there is no supported way to report a semantic error from a
mapper.

## How this was measured

On 2026-12-12, the fixtures above, run with `tsc` and `tsrs` through the `tsc`
helper of `packages/mapper/test/helpers.ts`, once with this change and once with
`main`'s `packages/mapper/source` and `packages/typer/source` checked out over
it. The classification was measured by preparing every statement of the typer's
corpus in PGlite and reading the error's SQLSTATE, file and routine, next to
whether libpg-query parses the statement.

On 2026-12-11: scratch projects outside the repository, each with a `tsconfig`
per mode, linked to this workspace's `@tssql/mapper` and `tssql`, using the
schema in `packages/mapper/test/fixtures/basic/schema.sql`.

The cases that matter are kept as tests: `packages/mapper/test/tsc.test.ts` runs
each kind, alone and with a type error, under `tsc`, `tsrs` and `--noCheck`, and
`packages/mapper/test/lsp.test.ts` in the language server.
