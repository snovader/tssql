# Linting and formatting .tssql files

Checked on 2026-12-12 on macOS arm64 (Apple M2 Pro, 10 cores), Node 26.13.1,
with:

| Tool                 | Version                                                            |
| -------------------- | ------------------------------------------------------------------ |
| oxlint               | 1.97.0                                                             |
| tsrs (`tsrs-lint`)   | 7.1.0-rc.3, TypeScript 7.1.1-rc, microsoft/TypeScript@752806420946 |
| oxfmt                | 0.82.0                                                             |
| typescript (`tsc`)   | 7.1.1-rc                                                           |
| @snovader/oxc-config | 0.5.0                                                              |

Every claim is marked **[ran]**, run on this machine, or **[read]**, read in
docs, source or issues and not run.

## Summary

- **Type-aware lint runs with the mapper.** `TSRS_LINT_RUN_EXTERNAL_CODE=1`
  gives `tsrs-lint` `--runExternalCode`. oxlint then lints `examples/kysely`,
  and its rules see the mapper's types. The lint scripts set it. **[ran]**
- **No rule runs in a `.tssql` file.** oxlint doesn't lint files of an extension
  that it doesn't know. `tsrs-lint` reports nothing there either, not even a
  type error with `--type-check`. Only an upstream change fixes this. **[ran]**
- **oxfmt formats `.tssql` files** with `associations`, as TypeScript. It leaves
  the text of each `` sql`…` `` template as it is. **[ran]**

## The gaps, as they were

With the repository's configuration, `examples/*` was in oxlint's
`ignorePatterns`. Without that, `yarn oxlint` fails on the example's
`tsconfig.json` **[ran]**:

```text
examples/kysely/tsconfig.json:20:5: error typescript(tsconfig-error): Invalid tsconfig help: Content mappers require the '--runExternalCode' command line flag to be enabled.
```

oxlint given a `.tssql` file alone **[ran]**:

```text
No files found to lint. Please check your paths and ignore patterns.
```

oxfmt given a `.tssql` file alone, exit code 2 **[ran]**:

```text
Expected at least one target file. All matched files may have been excluded by ignore rules.
```

## Linting

### Why the type-aware rules refused the project

`@snovader/oxc-config` turns on `typeAware`. oxlint 1.92.0 and later runs the
type-aware rules in `tsrs-lint` when `tsrs` is installed, in place of
`oxlint-tsgolint` **[read: tsrs README]**. oxlint starts it as
`<path> headless`, with no flags of its own, and `OXLINT_TSGOLINT_PATH` can name
another executable **[ran]**. `tsrs-lint` builds a program from each
`tsconfig.json`, and TypeScript refuses `contentMappers` without
`--runExternalCode`.

`tsrs-lint headless` takes `--runExternalCode`, and so does the environment:
`TSRS_LINT_RUN_EXTERNAL_CODE=1` **[ran]**. tsrs added both in 0.22.0, for
oxc-project/tsrs#876, and documents the variable in `docs/DEFAULTS.md`. Only `1`
turns it on **[read, and ran: `true` and an empty value are refused]**.

### The options

| Option                                                                                                   | Works                                | Cost                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TSRS_LINT_RUN_EXTERNAL_CODE=1` in the lint scripts                                                      | yes **[ran]**                        | Runs the mapper in each lint, as `tsc --runExternalCode` does. The root's lint went from 0.94 s to 1.16 s (3 runs each). Needs `tsrs`, not `oxlint-tsgolint`. Editors get it only if their oxlint server inherits it.                                                                                                                                                     |
| A wrapper on `OXLINT_TSGOLINT_PATH` that adds `--runExternalCode`                                        | yes **[ran]**                        | The same, plus a script to keep, which a Windows shell wouldn't run.                                                                                                                                                                                                                                                                                                      |
| `process.env.TSRS_LINT_RUN_EXTERNAL_CODE = '1'` in `oxlint.config.ts`                                    | yes, for the CLI **[ran]**           | Hides the opt-in to run code in a config that seems to hold only data. Not checked in an editor.                                                                                                                                                                                                                                                                          |
| A lint-only `tsconfig.json` without the mapper, with `.tssql` imports resolved to generated declarations | not built                            | `tsc --runExternalCode --declaration` writes `users.d.ts` **[ran]**, but also reports TS18125 under the example's settings. Imports of `./users.tssql` would need `users.d.tssql.ts` and `allowArbitraryExtensions`. A build step before each lint, declarations that go stale, and a second tsconfig, for what the variable gives.                                       |
| `.tssql` files linted as TypeScript without types                                                        | only on a copy named `.ts` **[ran]** | oxlint has no setting that maps an extension to a language. On copies of the example's `.tssql` files, it reported `no-negated-condition` on `posts.tssql`'s `search.authorId != null ? … : …`, and `explicit-function-return-type` on every query, whose return type the mapper writes. The reports name the copy, and import rules resolve from its folder. Not set up. |

The first is in place. It sits next to the type check's `--runExternalCode`,
where a reader of `package.json` sees what runs code.

`tsrs-lint` reports type errors in mapped files at their own ranges, and runs no
rules on them **[read: tsrs `docs/COMPATIBILITY.md`]**. That doesn't reach
oxlint's output, since oxlint never sends a `.tssql` file: a `.tssql` file with
a type error and a misspelt column, linted with `--type-check`, gave no report
**[ran]**.

### Upstream

oxc-project/oxc#30721 plans linting of `.vue`, `.svelte` and `.astro` files
through content mappers **[read]**:

- oxc-project/oxc#31011 (draft) adds `--run-external-code`, which sends files of
  those three extensions to `tsrs-lint`. It names the extensions in oxlint.
- oxc-project/tsrs#1257 maps rule reports back to the mapped file, and keeps
  only those on text that the user wrote.

Neither covers `.tssql`. A `.tssql` file needs oxlint to take it for TypeScript,
for its own rules, and to send it to `tsrs-lint`, for the type-aware ones. The
mapper keeps every character of the file and only adds type arguments, so a
report maps back as it is. The extensions could come from the `contentMappers`
of the tsconfig, or from a setting like oxfmt's `associations`.

With rules running in `.tssql` files, `explicit-function-return-type` would
report every query, whose return type the mapper gives. A project would turn it
off for `**/*.tssql`.

## Formatting

oxfmt 0.82.0 has `associations`, which formats files of a glob as a language
named by its Shiki id **[read: `configuration_schema.json`; ran]**:

```ts
associations: [{ files: ['**/*.tssql'], language: 'typescript' }];
```

With it, oxfmt formats the TypeScript of a `.tssql` file and the expressions in
each `${}`, as `${"%" + q + "%"}` becomes `${'%' + q + '%'}`. It leaves the text
of a template as it is **[ran: the mapper's fixtures, before and after]**. oxfmt
formats some languages in templates, such as CSS, but not SQL **[read:
`embeddedLanguageFormatting`]**.

The example's `.tssql` files were already formatted. 14 of the mapper's fixtures
weren't. Formatting them broke one test **[ran]**: oxfmt broke
`` export const byId = (id: string) => sql`…` `` after the arrow, so the
`// @ts-expect-error` above it no longer covered the statement. The directive
now sits on the line above the template.
