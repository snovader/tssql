# Code and design guidelines

These repository guidelines apply when designing, implementing, reviewing, and
refactoring code. Use judgment about tradeoffs; existing code is evidence of
intent, not a requirement to preserve every detail.

## Responsibilities and architecture

- The workspace has three packages, each with a README that says what it does
  for its users:
  - `packages/tssql` is the runtime: the `sql` tag, the adapters for Kysely, pg
    and postgres.js, the ways to run and publish `.tssql` files, and
    `tssql doctor`, which says why the mapper doesn't type a project.
  - `packages/mapper` is the TypeScript content mapper that types the `sql`
    templates of `.tssql` files.
  - `packages/typer` types Postgres statements from SQL schema files, with no
    database.
- `examples/kysely` is an app that uses the packages from end to end, as a user
  would. The root's `yarn typecheck` and `yarn test` run its own scripts, since
  its type check needs `--runExternalCode`. The lint scripts set
  `TSRS_LINT_RUN_EXTERNAL_CODE=1`, the same switch for the type-aware rules, so
  that oxlint lints it with the types of its `.tssql` files.
- Give each function, class, and module a clear scope of responsibility. In the
  mapper, for example, `rpc.ts` frames the messages, `protocol.ts` has the
  protocol's types, `server.ts` answers its methods, `project.ts` holds one
  project's options and typer, `scan.ts` finds the templates, `variants.ts`
  expands optional fragments, `drivers.ts` says which drivers decode a row
  alike, `transform.ts` writes the type arguments, and `report.ts` decides how
  errors reach TypeScript. In the typer, `ddl.ts` builds the catalog from schema
  files, `resolve.ts` has Postgres' rules of type resolution, `infer.ts` types a
  statement, and `render.ts` writes Postgres types as TypeScript.
  `strictness.ts` holds what `infer.ts` and `nullability.ts` know of where
  Postgres' functions and operators are NULL. `describer.ts` types a statement
  that a Postgres described, for every describer alike: `database-catalog.ts`
  reads its types from `pg_type`, and `nullability.ts` reads what can be NULL.
  `pglite.ts` only speaks to PGlite.
- Each source file starts with a comment that says what the module is for and
  why it is as it is. Keep it true when the module changes.
- Search for existing implementations and related abstractions before adding
  code. Always consider reusability and where behavior belongs. Keep a helper
  local when its responsibility is local; share it when it has a coherent role
  across callers.
- Use classes for encapsulated state, identity, lifecycle, or meaningful
  behavior. Use functions for stateless operations. Caches can own mutable state
  when that is part of their purpose.
- Introduce interfaces at meaningful boundaries or useful substitution points,
  as the mapper types statements only through `Typer`, and `@tssql/typer` reads
  a database only through `Describer`. A hypothetical future implementation
  alone needs stronger justification.
- A stable domain-facing API can justify a thin delegating wrapper, provided its
  purpose is clear. Do not remove such a wrapper merely because it delegates.
- Respect package exports. Keep dependencies consistent with the responsibility
  of the package and consider their runtime costs.

## Functions and readability

- Prefer small, focused functions with intentional names. A single caller does
  not prevent extraction: naming a meaningful operation or clarifying its scope
  is sufficient. Avoid arbitrary function-length limits.
- Use whitespace deliberately to separate logical sections within a function,
  such as preparation, computation, side effects, and the result. Keep closely
  related statements together.
- Avoid chained calls with large inline function bodies. Extract substantial
  callbacks into named functions or methods so the overall operation stays easy
  to follow.
- Review adjacent multiline calls and deeply nested expressions for readability.
  Use blank lines between distinct steps and meaningful intermediate variables
  where they clarify the sequence. Preserve efficient execution when
  restructuring expressions; readability does not require extra copies or
  traversals.
- Use domain terminology consistently: statement, template, fragment, variant,
  typer, describer, catalog, schema files, driver, give-up. Comments should
  explain non-obvious constraints, algorithms, units, external behavior, or
  implementation tradeoffs. Document public contracts where callers need that
  information.

## Values and conditions

The shared lint configuration allows each of these, so that the code says what
it means rather than what a rule asks for. No rule keeps these conventions, so a
review does.

- Test a nullable string, number, or boolean by its truthiness, as `if (value)`,
  rather than by comparing it with `undefined` or `true`. Do so only where '',
  0, and false count as missing too, or can't occur. Otherwise compare.
- Check for a missing value with `== null` or `!= null`, which match both null
  and undefined. Compare strictly only where the two mean different things.
- Default a nullable value with `??`. Write `||` only where '' or 0 is replaced
  too, and say so.
- Sort or reverse a copy that the function owns in place, with `.sort()` or
  `.reverse()`. `toSorted()` and `toReversed()` are for an array that belongs to
  the caller.
- Give a regular expression the `u` flag only where its pattern needs it.
- Read an element by its index where the index is known to be in range. Use
  `.at()` where it may not be, and handle the undefined.
- Fix what the linter reports, rather than suppressing it. Where the code that a
  rule asks for reads worse, or a rule can't apply, keep the code, with a
  directive that names the rule and says why, as `scan.ts` does for its walk of
  oxc's untyped nodes. The linter reports a directive that suppresses nothing,
  so remove one along with what it was for.

## Encapsulation and API design

- Prefer private fields and method-style accessors, especially when access
  performs computation, validation, caching, or other logic. Use `readonly`
  where the field should not be reassigned. This preference can evolve when
  language features offer a compelling improvement.
- Make construction and conversion intentional, using named factories or
  conversion methods where they clarify semantics, as `Schema.load()` does.
- Make call sites understandable. Use options objects for related configuration.
- Use types to express contracts, including identifiers, units, and supported
  representations where useful. Follow the existing explicit return types and
  type-only imports at API boundaries.
- Decide failure behavior explicitly for each API. Consider possible inputs, who
  calls it, and how its output will be consumed before choosing exceptions,
  missing values, or fallbacks. Document and test that choice. The typer answers
  a statement with its types, an error, or a give-up, rather than throwing, and
  rejects only for what is not about the statement, such as a typer that is
  closed; opening a project in the mapper never throws, since an exception there
  would leave TypeScript with no project for the file.
- Validate external data at appropriate boundaries and establish internal
  invariants deliberately. The mapper's options, the schema files, and the
  `.tssql` files are the user's, and may be wrong in any way. Avoid silently
  replacing invalid results with plausible values unless that is the intended
  contract.
- Don't recheck at runtime what documented usage or the types already guarantee.
  Enforce correctness at the boundary that owns it, such as the API's contract.

## The content mapper

- TypeScript starts the mapper as a process and talks to it over the content
  mapper protocol. The mapper sees only syntax: TypeScript never answers it, so
  `scan.ts` takes a `${}` for a fragment only where the source shows that it is
  one, and for a value everywhere else.
- A `.tssql` file is TypeScript. The transform only adds type arguments, after
  each `sql` tag and to each `SqlType`, and every character of the file maps
  back as it is, so that hover, completion, rename, and go-to-definition work as
  in a `.ts` file. Keep it so.
- `protocol.ts` is written by hand from the schema that `typescript` ships, and
  `test/protocol.test.ts` checks its types and the mapper's messages against
  that schema. `typescript` stays a development dependency: the mapper never
  loads it.
- The mapper answers `initialize` at once, since TypeScript waits only seconds
  for it. Nothing loads PGlite, a database client, or the SQL parser until a
  project types its first statement, and a project whose statements all type
  never loads PGlite. Load such a module with `import()` where it's first
  needed. `test/startup.test.ts` checks what the process loads.
- The protocol has errors, but no warnings. What the user should know that
  leaves the types right goes into a column's documentation, which shows on
  hover, or into the debug log of `TSSQL_DEBUG=1`. Don't report it as an error,
  which would fail a build that has nothing wrong with it.
- SQL errors reach TypeScript through `report.ts` alone, as directives or as
  transform diagnostics, by the kind that the typer gives each error.
  `docs/research/sql-error-reporting.md` has the measurements behind the
  default.
- The mapper types statements only through the `Typer` interface in `typer.ts`,
  which imports nothing. Each of its own typers gets a `Typing` from
  `@tssql/typer`, which `statement-result.ts` alone writes as TypeScript, with
  `@tssql/typer/render`, so that a statement gets the same TypeScript from each,
  apart from NULL, cardinality, and the shapes of JSON built in a statement.
  Decide nothing about a Postgres type or its NULL in the mapper.
- What's known of TypeScript's behavior was measured on a version of it. Name
  the version with the measurement, and the issue or pull request of
  microsoft/TypeScript where there is one. Check a claim about `tsc` or the
  language server by running it, as `test/tsc.test.ts` and `test/lsp.test.ts`
  do, rather than from memory. The workspace pins `typescript` to an exact
  version, so a pull request that moves it reruns what depends on it.

## The static typer

- The static typer gives Postgres' answers without Postgres. A wrong type, a
  column wrongly called NOT NULL, or a wrong cardinality is a bug. Where it
  can't follow something that could change a type, it gives up, and says why: a
  give-up is always better than a guess. It doesn't promise to find every error.
- Follow Postgres' own rules, and name where they come from, as `resolve.ts`
  names the manual's chapter and `parse_func.c`. Check a claim about Postgres'
  behavior on PGlite.
- `yarn test` runs the static typer against PGlite over the corpus in
  `test/corpus`: statements, and DDL scenarios. `test/known.ts` lists every
  difference that is allowed, with its reason, and anything else fails. A change
  to what the typer follows adds statements to the corpus. A new entry in
  `known.ts` is a gap that the change accepts: say so in the pull request, and
  describe it under the README's known gaps. Don't list a difference to make a
  test pass that shows a wrong type.
- The README's table of counts comes from `node scripts/report.ts`. Update it
  with a change that moves the counts.
- `source/builtins.json` is generated from PGlite by `scripts/dump-builtins.ts`.
  Regenerate it rather than edit it, when PGlite's version of Postgres changes.
  The packages pin PGlite and libpg-query to exact versions for that reason: the
  catalog is one version of Postgres', and the grammar another's, which the
  README notes.
- Importing `@tssql/typer` never loads PGlite, an optional peer dependency. Only
  `@tssql/typer/pglite` imports it, and only when first needed.

## The runtime

- At run time a query is its `text` and its `values`, with the template's parts
  under a symbol, for a query that splices it in. Running a `.tssql` file only
  needs its types stripped, so use only erasable syntax in what `.tssql` files
  need, and add nothing that a `.tssql` file would have to be compiled for.
- `tssql` has no dependencies. The drivers and Vite are optional peer
  dependencies, each behind an entry point of its own, and the bundle imports
  them rather than including them. Adding a dependency needs strong
  justification.
- `tssql/register` and `tssql strip` strip types with Node's own type stripping,
  so that lines and columns stay those of the `.tssql` file. Keep the two alike:
  what fails in one fails in the other.

## CPU, memory, and measurement

- Design for CPU and memory efficiency from the outset. Avoid unnecessary
  copies, allocations, loops, conversions, and repeated computation. The mapper
  types a file on every keystroke in an editor, so cache by what an answer
  depends on, as the typers cache by a statement's text.
- Balance performance against complexity and clarity. When the tradeoff is
  uncertain, run the code, measure representative workloads, and evaluate the
  result. Do not rely solely on intuition about what should be faster.
- For performance changes, compare actual behavior before and after, including
  relevant CPU or memory costs. Preserve correctness and public contracts.
  Report the workload, results, and limitations of the measurement; distinguish
  measured results from expectations.

## Refactoring and language evolution

- Before undertaking a broader refactor discovered during a task, propose it to
  the user. Show concrete evidence of the problem, the proposed design, affected
  scope, benefits, and costs. Wait for a decision before implementing that
  broader change. Routine local structuring within the agreed task can proceed.
- Consider current language and platform capabilities. A built-in may replace
  custom code or a dependency when supported by the project's target runtimes
  and compatible with the required behavior. Preserve the intent of the design
  while evaluating better ways to express it.

## Tests

- Test the public API, not the implementation. Assert what a caller can observe,
  such as the types a statement gets, the diagnostics that `tsc` prints, and the
  errors raised. Do not assert private state or which code path ran.
- Tests are declared with hypotes and run on node:test. Each starts with a
  comment that says what it checks.
- Test the mapper as TypeScript runs it, where that is what's claimed:
  `test/tsc.test.ts` runs `tsc --runExternalCode` over the projects in
  `test/fixtures`, and `test/lsp.test.ts` drives the language server. The
  fixtures are projects of their own, which the workspace's type check and lint
  leave out: some have errors on purpose.
- Test the packages as they're published, where that is what's claimed:
  `tssql`'s `test/package.test.ts` packs the three packages and installs the
  tarballs, and `test/loaders.test.ts` builds a fixture with each bundler.
  Packing builds a package in place, and test files run at once, so no other
  test packs a package. `test/strip.test.ts` builds its fixture library with tsc
  and the mapper.
- A test that needs a Postgres starts PGlite, in the process or over a socket.
  No test needs a database that the machine provides.
- Prefer checks against an oracle to expected values written by hand, as the
  typer's corpus has Postgres for its oracle. Where the truth is written by
  hand, as a case's `nullable` is, say where it comes from.
- Use generic shapes in examples, tests, and fixtures, rather than the schemas
  of any one application.
- Add example tests where they document behavior, and regression cases for known
  failures. Cover boundary cases: empty and NULL values, quoted and mixed-case
  identifiers, names that shadow others, templates with no values, statements
  with many variants, and characters outside the Basic Multilingual Plane, where
  positions are in UTF-16 code units.
- Use meaningful test names and keep grouping shallow. Add `describe` blocks
  when they organize related behavior, rather than repeating the file's
  identity.
- Run the relevant code and checks, and state anything that could not be run.

## Package and runtime

- The workspace needs Node 26, which `@snovader/oxc-config` needs to load, and
  CI tests on the oldest and the latest of that line. Use a built-in only when
  every supported version has it. `tssql` names Node 24 in its `engines`, but
  only Node 26 is tested, as its README says.
- Node runs the TypeScript source as it is, by stripping its types, so use only
  erasable syntax, and import relative modules with their `.ts` extensions.
  Import another package of the workspace by the name that it exports, as
  `@tssql/typer/render`.
- Name TypeScript files and their folders in kebab-case, as `postgres-typer.ts`,
  whatever they export.
- In this repository, each package's exports name its source. Each package has a
  build for publishing: `yarn build` bundles each entry point into `dist/` with
  rolldown, and tsc writes the declarations, with `tsconfig.dist.json`. Its
  published exports, in `publishConfig`, name the bundle. A new entry point goes
  in `rolldown.config.ts`, in both exports, and in `tsconfig.dist.json`. What a
  module loads with `import()` stays a chunk of its own, so the bundle loads no
  more at first than the source. The typer's build copies `builtins.json` into
  `dist/`.
- Each package has a copy of the repository's `LICENSE`, which Yarn packs
  whatever `files` says. `tssql`'s `test/package.test.ts` checks that the copies
  match it, so change them together.
- Pack and publish only with Yarn, which replaces the exports and imports with
  those of `publishConfig`. Each package's `prepack` runs `require-yarn`, of
  `@snovader/pack`, which fails under any other package manager. The packages
  are at version 0.0.0 and unpublished: don't publish, tag, or change a version
  unless asked to.
- The mapper's manifest, under `typescript.contentMapper` in its `package.json`,
  is part of its API: the extension, the output extension, and the command that
  TypeScript starts. Yarn publishes the manifest as it is, so the command runs
  `mapper.js`, which imports `#main`: the package's imports name the source, and
  those of its `publishConfig` the bundle.

## Documentation

- Each package's `README.md` is for its users. It says what the package is, how
  to use it, what it guarantees, and what it doesn't. This file is for those who
  change the packages. Keep each fact in one of them.
- `docs/research/` holds findings with the measurements behind a decision. A
  finding names its date and the versions that it was measured on. Don't add
  other documentation files, such as a changelog or a contributing guide, unless
  asked to.
- Say why, not only what. Don't retell the source: describe what a caller does
  and sees.
- Write short sentences, one idea in each. Use a list or a table rather than a
  long sentence of alternatives. Leave out emoji, praise of the package, and
  sections that say nothing a reader needs.
- State only what was checked. Run every sample and command before committing
  it. Say in the pull request what was run, and what wasn't.
- A change to what a package exports, to the mapper's options, or to what the
  typer follows or gives up on changes its README in the same change.

## Formatting

- Follow the formatter and compiler configurations. oxfmt sets four-space
  indentation, single quotes, semicolons, no trailing commas, and contextual
  line widths. It formats Markdown too, and `.tssql` files as TypeScript.
  Intentional whitespace and readable structure still require judgment after
  automatic formatting.
- The formatting, the lint rules, and the compiler's options come from
  `@snovader/oxc-config` and `@snovader/tsconfig`, which benk, hypotes, and
  tafla share. `oxfmt.config.ts`, `oxlint.config.ts`, and `tsconfig.json` keep
  what is particular to tssql: the paths that they ignore and include, and the
  name `tssql` that oxfmt sorts after other packages. Change a shared setting in
  the packages, rather than overriding it here.
- `.yarnrc.yml` lets `@snovader/*` and `hypotes` past Yarn's minimal age gate,
  with `npmPreapprovedPackages`, so that a release of the shared configuration
  or of the test runner installs on the day that it's published. Other packages
  wait out the gate.

## Repository commands

- Run the checks from the repository's root: `yarn format:check`,
  `yarn lint:check`, `yarn typecheck`, and `yarn test`, or `yarn check` for all
  four. `.github/workflows/ci.yml` runs the same checks in CI.
- Lint through `yarn lint:check` and `yarn lint:write`, which set
  `TSRS_LINT_RUN_EXTERNAL_CODE=1`. `oxlint` run on its own stops at
  `examples/kysely/tsconfig.json` with a `tsconfig-error`, and exits with 1.
- `yarn typecheck` runs tsrs, the Rust port of tsc, over the one project of the
  root's `tsconfig.json`. The mapper's tests run both it and the pinned `tsc`.
- `yarn test` runs every package's tests, the typer's corpus included. Run one
  file with `node --test packages/typer/test/oracle.test.ts`.
- `yarn format:write` and `yarn lint:write` fix what they can.
