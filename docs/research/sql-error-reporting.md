# How SQL errors should reach TypeScript

Measured on 2026-12-11 with `typescript@7.1.1-rc`, `tsrs@7.1.0-rc.3` and
`typescript@7.2.0-dev.20261211.1`, on macOS with Node 26.

## Recommendation

Default to `"sqlErrors": "directives"`, and keep `"diagnostics"` as an option.
This change makes that flip.

- The two modes differ only in `tsc` and `tsrs`. The language server shows the
  same diagnostics, hovers and completions in both.
- With `"diagnostics"`, one SQL error anywhere hides every type error in the
  project, in `.ts` and `.tssql` files alike. With `"directives"`, everything
  prints in one run.
- TypeScript's content mapper documentation, merged on 2026-12-11, says
  transform diagnostics are parse errors and "you shouldn't use those
  diagnostics to return semantic errors". Most SQL errors are semantic, so
  `"diagnostics"` is the mode the documentation advises against.

`"diagnostics"` stays for two reasons: it is the fallback if a TypeScript
release breaks the directive trick, and it is the only mode that reports SQL
errors in a run that doesn't check.

## What it costs

- **`--noCheck` and `// @ts-nocheck` drop SQL errors.** The checker reports
  unused directives, so `tsc --noCheck` exits 0 on a project whose only errors
  are SQL errors. A `.tssql` file that starts with `// @ts-nocheck` reports none
  of its SQL errors either. With `"diagnostics"`, both still print them.
- **The same goes for the mapper's other errors**, since they take the same
  path: no database to type against (tssql1003), a database that can't be
  reached (tssql1004), too many variants. Under `--noCheck` they are silent too.
- **If the trick stops working, it fails quietly.** SQL errors would disappear
  from `tsc` output and nothing else would change.
  `packages/mapper/test/tsc.test.ts` asserts the output of both modes, so an
  upgrade of the pinned `typescript` that breaks it fails `yarn check`. A user
  on a TypeScript version this repository hasn't tested has no such guard.
- **It is not what directives are for.** See "Upstream" below.

## Observed behaviour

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
  the issue or the documentation, and this change removes it. The reason given
  for closing the issue does apply to it, though: tssql checks SQL during
  `transform`, which is what the design discourages.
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

## Left for later

Split the errors by kind instead of by one option:

- SQL syntax errors and failures of the mapper itself (no database, a connection
  that fails, a closed project) as transform diagnostics. They are the parse
  errors the protocol means, and they would survive `--noCheck`.
- Semantic errors (unknown column, wrong parameter type) as directives.

That needs the typer to say which kind an error is, which touches the typer
interface that is being joined to the mapper now, so it isn't done here.

## How this was measured

Scratch projects outside the repository, each with a `tsconfig` per mode, linked
to this workspace's `@tssql/mapper` and `tssql`, using the schema in
`packages/mapper/test/fixtures/basic/schema.sql`. The cases that matter are kept
as tests: `packages/mapper/test/tsc.test.ts` covers both modes with one SQL
error and one type error, under `tsc`, `tsrs` and `--noCheck`.
