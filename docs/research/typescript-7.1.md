# TypeScript 7.1 content mappers: beta to RC, and what it means for tssql

> This records the state on 2026-12-11. Paths that it mentions may refer to the
> old prototype.

Checked on 2026-12-11 against the prototype (draft PR
[snovader/tssql#1](https://github.com/snovader/tssql/pull/1), merged into this
branch from `prototype`).

Every claim below is marked either **[ran]**, meaning I ran it on this machine
(macOS arm64, Node 26.13.1, pnpm 12.11.2), or **[read]**, meaning it comes from
PRs, issues, docs or posts I read and did not run.

## Summary

- **No stable 7.1 yet.** The newest 7.1 build is `7.1.1-rc` (4 December 2026).
  There was never a `7.1.0-rc`. The RC post says stable comes "in the next two
  weeks", and the iteration plan's stable date is now `2026-12-??`. **[read]**
- **The protocol did not change.** The four methods and all message shapes the
  prototype uses (`protocol.ts`) are the same in the RC and in 7.2 dev. **[ran +
  read]**
- **One thing broke on the RC: the language server.** It now loads a mapper only
  from a `node_modules` inside an open workspace folder. The prototype's 4 LSP
  tests failed with TS18124 until the test opened the fixtures folder as the
  workspace, a one-line fix that is committed here. After the fix, all 48 tests
  pass on `7.1.0-beta`, on `7.1.1-rc` and on `7.2.0-dev.20261211.1`. **[ran]**
- **The three big limits from PR #1 still hold, and TypeScript means to keep
  them:**
  - the mapper still sees only syntax;
  - there is still no JavaScript emit for mapped files;
  - `tsc` still hides every type error when any mapper diagnostic exists. The
    TypeScript team declined to change this. **[ran + read]**
- **There is no official helper library.** What did ship is a JSON schema of the
  protocol in the `typescript` package, plus the protocol enums exported from
  `typescript/ast`. **[ran + read]**
- **New since the beta and useful to tssql:**
  - `outputExtensions` in the manifest: verified, it gives `queries.d.ts` and
    rewrites imports to `./queries.js`;
  - default `extensions` in the manifest;
  - an `include` filter on the tsconfig entry;
  - relative `package` paths;
  - a check that the virtual file's module format matches its declaration output
    (TS18125). **[ran + read]**

## 1. The state of 7.1

### npm (`npm view typescript`, 2026-12-11) [ran]

| dist-tag | version              | published  |
| -------- | -------------------- | ---------- |
| `latest` | 7.0.2                | 2026-07-08 |
| `beta`   | 7.1.0-beta           | 2026-10-20 |
| `rc`     | 7.1.1-rc             | 2026-12-04 |
| `next`   | 7.2.0-dev.20261211.1 | 2026-12-11 |

- The only non-dev 7.1 versions are `7.1.0-beta` and `7.1.1-rc`.
- The last 7.1 nightly is `7.1.0-dev.20261202.1`. Nightlies moved to `7.2.0-dev`
  on 2026-12-04.

### Releases and schedule [read]

- The
  [7.1 iteration plan, microsoft/TypeScript#63703](https://github.com/microsoft/TypeScript/issues/63703):
  - beta planned 2026-10-06, shipped 10-20;
  - RC planned 12-01, shipped 12-04;
  - stable "2026-12-??". PR #1's dates (RC 11-10, stable 11-24) are out of date.
- The
  [RC post](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-rc/)
  (2026-12-04):
  - expects stable within two weeks;
  - says focus moves to 7.2.
- Neither post explains the `.1` in `7.1.1-rc`.
- Release tags: `v7.1-beta` (3e9236361) and `v7.1-rc` (752806420), in
  [microsoft/TypeScript](https://github.com/microsoft/TypeScript/releases). The
  branch is `release-7.1`.

### Where the code lives now [read]

- `microsoft/typescript-go` was **archived** on 2026-08-20
  ([#4919](https://github.com/microsoft/typescript-go/pull/4919)).
- The Go compiler moved into `microsoft/TypeScript` under `tsc/`:
  - the mapper host is `tsc/internal/contentmapper/`;
  - the config parsing is `tsc/internal/tsoptions/contentmappers.go`.
- All mapper work after microsoft/typescript-go#4712 is in microsoft/TypeScript
  PRs. Searching typescript-go finds nothing after August.

## 2. Content mapper changes since the beta [read unless marked]

The "In" column says which build first has the change. I checked it with
`gh api compare` against the `v7.1-beta` and `v7.1-rc` tags.

- **RC**: in `7.1.1-rc`.
- **7.1 stable**: picked onto `release-7.1` after the RC.
- **7.2**: on `main` only.

### Protocol and registration

| PR                                                                                                                         | In   | Change                                                                                                                                                                                                                                                             | Effect on tssql                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| [#65565](https://github.com/microsoft/TypeScript/pull/65565)                                                               | RC   | JSON schema of the protocol, shipped as `typescript/schemas/contentmapper.schema.json`; Go types are generated from it.                                                                                                                                            | Can replace hand-written types or check them (§3). **[ran: exported, 4 methods]**                                 |
| [#65847](https://github.com/microsoft/TypeScript/pull/65847), [#65865](https://github.com/microsoft/TypeScript/pull/65865) | 7.2  | `compileroptions.schema.json`, referenced from the mapper schema. The schema now says it is a "permanent backward-compatibility contract", where "Non-backward-compatible changes are never allowed".                                                              | Good news for stability. **[ran: diffed RC and 7.2 schema; only these additions]**                                |
| [#65047](https://github.com/microsoft/TypeScript/pull/65047)                                                               | RC   | The manifest may list default `extensions`, so a tsconfig entry may omit them. A tsconfig entry may add an `include` glob to filter which files the mapper handles.                                                                                                | `{ "package": "tssql" }` can be the whole entry. **[ran: works on RC; beta reports TS5024 without `extensions`]** |
| [#65105](https://github.com/microsoft/TypeScript/pull/65105)                                                               | RC   | `"package"` may be a relative path (resolved from the declaring tsconfig) or an absolute path. In the editor it must be inside the workspace.                                                                                                                      | Fixtures could point at the package without the symlink trick.                                                    |
| [#64581](https://github.com/microsoft/TypeScript/pull/64581)                                                               | beta | Manifest `outputExtensions`, for example `{ ".tssql": ".js" }`: declarations are named `x.d.ts`, and relative imports are rewritten to `.js`. Requires `rewriteRelativeImportExtensions` (TS18120).                                                                | Fixes the publish story (§6). **[ran]**                                                                           |
| [#65289](https://github.com/microsoft/TypeScript/pull/65289)                                                               | RC   | `--disableDynamicImportExtensionRewriting`, for `outputExtensions` together with an `include` filter.                                                                                                                                                              | Only matters with both.                                                                                           |
| [#65432](https://github.com/microsoft/TypeScript/pull/65432)                                                               | RC   | The virtual file's module format now follows its `extension` (this fixes `.cts`/`.mts`). There is a new error when the extension's format disagrees with the declaration output's format. The author calls it a breaking change for mapper authors since the beta. | **[ran]** A `.ts` result with `outDir` outside the `"type": "module"` scope now fails with TS18125.               |
| [#63936](https://github.com/microsoft/TypeScript/pull/63936)                                                               | beta | (Before the beta, listed for completeness.) `protocolVersion` removed; future changes come as LSP-like capabilities in `initialize`; diagnostic `code` required; overlapping original spans allowed; no fake definition fallback.                                  | Already in the prototype.                                                                                         |

### Language server and editor

| PR                                                                                                                                                                                                                                                                                                                                                                                 | In         | Change                                                                                                                                                                                | Effect on tssql                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [#64837](https://github.com/microsoft/TypeScript/pull/64837)                                                                                                                                                                                                                                                                                                                       | RC         | The language server loads mappers only from a `node_modules` inside an open workspace folder. Otherwise it reports TS18124 on the tsconfig entry.                                     | **[ran]** Broke the 4 LSP tests; fixed in the test.                                                             |
| [#65879](https://github.com/microsoft/TypeScript/pull/65879) → [#65885](https://github.com/microsoft/TypeScript/pull/65885)                                                                                                                                                                                                                                                        | 7.1 stable | The same check, done after realpath, and case-sensitive on macOS.                                                                                                                     | **[ran on 7.2 dev]** Fixtures still load with the fixtures folder as the workspace.                             |
| [#65446](https://github.com/microsoft/TypeScript/pull/65446)                                                                                                                                                                                                                                                                                                                       | RC         | Saving an open `watchedFiles` file re-runs `openProject`.                                                                                                                             | Schema edits in the editor refresh types. Fixes [#65084](https://github.com/microsoft/TypeScript/issues/65084). |
| [#65009](https://github.com/microsoft/TypeScript/pull/65009), [#65554](https://github.com/microsoft/TypeScript/pull/65554), [#65557](https://github.com/microsoft/TypeScript/pull/65557), [#65417](https://github.com/microsoft/TypeScript/pull/65417), [#65737](https://github.com/microsoft/TypeScript/pull/65737), [#64921](https://github.com/microsoft/TypeScript/pull/64921) | RC         | Go to a mapped file from its module specifier, LSP fallbacks and a panic fix after a mapper failure, `moduleSuffixes`, `.d.*.ts` fallback outside `include`, a clearer error message. | Bug fixes.                                                                                                      |
| [#65848](https://github.com/microsoft/TypeScript/pull/65848) → [#65858](https://github.com/microsoft/TypeScript/pull/65858); [#65881](https://github.com/microsoft/TypeScript/pull/65881) → [#65889](https://github.com/microsoft/TypeScript/pull/65889)                                                                                                                           | 7.1 stable | Project references with mappers in `tsc` and in the editor.                                                                                                                           | Matters for monorepos.                                                                                          |
| [#65492](https://github.com/microsoft/TypeScript/pull/65492)                                                                                                                                                                                                                                                                                                                       | RC         | Pending mapper requests are cancelled before host shutdown.                                                                                                                           | None.                                                                                                           |
| [#64898](https://github.com/microsoft/TypeScript/pull/64898)                                                                                                                                                                                                                                                                                                                       | RC         | Fixes the quadratic no-op `tsc -b` regression in the beta.                                                                                                                            | Faster builds.                                                                                                  |

### 7.2 only (main)

| PR / issue                                                                                                                                                                                                                                                                                                                           | Change                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#65901](https://github.com/microsoft/TypeScript/pull/65901)                                                                                                                                                                                                                                                                         | `initialize` timeout raised from 5 s to 10 s, counting from process start. On 7.1 a mapper must answer `initialize` within 5 s of spawn. The prototype answers at once and starts PGlite lazily, so this is fine.               |
| [#65670](https://github.com/microsoft/TypeScript/pull/65670)                                                                                                                                                                                                                                                                         | The JS API's build orchestrator can run mappers in trusted sessions.                                                                                                                                                            |
| [#65866](https://github.com/microsoft/TypeScript/pull/65866)                                                                                                                                                                                                                                                                         | JSDoc type imports in files mapped to JS. Not relevant.                                                                                                                                                                         |
| Open: [#65896](https://github.com/microsoft/TypeScript/issues/65896), [#65899](https://github.com/microsoft/TypeScript/issues/65899), [#65902](https://github.com/microsoft/TypeScript/issues/65902), [#65795](https://github.com/microsoft/TypeScript/issues/65795), [#65651](https://github.com/microsoft/TypeScript/issues/65651) | `dynamicConfig` init-timeout reporting; Expect directives consumed by TS6133 or limited to one range; `--showConfig` failing with `contentMappers`; a panic on option diagnostics for entries inherited through `extends`.      |
| Open: [#65313](https://github.com/microsoft/TypeScript/issues/65313)                                                                                                                                                                                                                                                                 | "Content mappers for tagged template literals": mappers keyed by tag, not file extension. It is exactly tssql's shape inside ordinary `.ts` files. Only a suggestion, with no team response yet. Worth watching and supporting. |

### Docs [read]

- The first official docs are an open PR,
  [#65582](https://github.com/microsoft/TypeScript/pull/65582)
  (`docs/content_mappers/intro_content_mappers.md` and
  `impl_content_mappers.md`, updated 2026-12-10).
- The team plans to link them from the 7.1 release post.
- They are the best current description of the protocol. Until they land,
  microsoft/typescript-go#4712 stays the main write-up.

## 3. Helper library

**No official JS helper library shipped** **[read + ran]**:

- the draft docs don't mention one;
- `packages/` in microsoft/TypeScript has none;
- `@typescript/content-mapper`, `content-mapper` and similar names don't exist
  on npm;
- the docs say only that mappers may be written in any language.

What ships instead, in the `typescript` package itself (from 7.1 RC; the beta
had none of it):

- **`typescript/schemas/contentmapper.schema.json`** **[ran]**
  - JSON Schema with an `x-methods` map: `initialize`, `openProject`,
    `closeProject`, `transform`, each with params and result definitions.
  - Exported in `package.json` `exports`, so
    `import schema from "typescript/schemas/contentmapper.schema.json" with { type: "json" }`
    works.
- **`typescript/ast`** **[ran]**
  - Exports the runtime enums `SpanMapKind`, `SpanMapFeature`, `SpanMapFidelity`
    and `DiagnosticDirectivePolicy`, and the type `SpanMapSegmentTuple`.
  - It does **not** export TypeScript types for the request and response
    messages.
  - Importing it takes about 19 ms.

Third-party options **[read]**:

- `ts-content-mapper` (sxzz, 0.1.1, 2026-10-29, built on `vscode-jsonrpc`) calls
  itself a type-safe SDK.
- Several published mappers (Astro, Svelte) use `vscode-jsonrpc` directly.
- reylo 0.11.1 lists no runtime dependencies.

**Can these replace `protocol.ts` and `rpc.ts`?**

- **`protocol.ts`: partly.** Its types match the schema field for field. I
  compared `InitializeParams/Result`, `OpenProjectParams/Result`,
  `OptionDiagnostic` (now called `OptionDiagnosticResult`),
  `TransformParams/Result`, `SpanMapping`, `SpanMapKind`, `SpanMapFeature` and
  `Diagnostic`. The prototype has only a subset of `SpanMapFeature`, and lacks
  `supplemental` and `diagnosticDirectives`.
  - Option 1: generate the types from the schema at build time
    (`json-schema-to-typescript`).
  - Option 2: keep the 50 hand-written lines and add a test that checks them
    against the schema.
  - I would not import the enums from `typescript/ast` at runtime. That makes
    `typescript` a runtime dependency of the mapper process, and the copy it
    resolves may differ from the `tsc` that spawned it.
- **`rpc.ts`: no official replacement.** It is 45 lines of LSP framing.
  `vscode-jsonrpc` is the common choice in other mappers. The framing hasn't
  changed, so keeping `rpc.ts`, or swapping in `vscode-jsonrpc`, is a matter of
  taste.
- **`project.ts`, `main.ts`, `transform.ts`** need no protocol changes.

## 4. PR #1's "What we learned" rechecked against 7.1.1-rc

| Claim in PR #1                                                                                     | Status on 7.1.1-rc                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | How checked                       |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| The mapper only sees syntax: TypeScript sends every request, and the mapper can't ask the checker. | **Still true.** The schema's `x-methods` has the same four methods. The docs say a mapper "must not send requests or notifications". The team wants transforms fast and single-file ([#65462](https://github.com/microsoft/TypeScript/issues/65462) comment). The JS API's new checker queries ([#65589](https://github.com/microsoft/TypeScript/pull/65589)) are for API clients, not for a mapper inside a compile.                                                                                                                                                                                                                                                                                                                                                   | [ran] schema; [read] docs, #65462 |
| No JavaScript emit for mapped files; declaration emit works (`queries.d.tssql.ts`).                | **Still true**, on beta, RC and 7.2 dev: `tsc` emits `main.js`, `main.d.ts` and `queries.d.tssql.ts`, but no `queries.js`. The docs say virtual files "are not emitted to JavaScript". **New:** manifest `outputExtensions: { ".tssql": ".js" }` gives `queries.d.ts` and rewrites `./queries.tssql` to `./queries.js` in emitted JS, so an external type-strip step can produce `queries.js`.                                                                                                                                                                                                                                                                                                                                                                          | [ran]                             |
| `tsc` treats mapper diagnostics like syntax errors and then skips type errors.                     | **Still true, and intended.** In a fixture with one SQL error and two type errors, beta, RC and 7.2 dev all print only the three `tssql1001` errors. The upstream request [#65462](https://github.com/microsoft/TypeScript/issues/65462) (by colinhacks, reylo) was closed as not planned: "super intentional", to discourage semantic checks in `transform`. The draft docs now say not to use transform diagnostics for semantic errors. **Workaround** that #65462 itself describes: return each error as an unused `Expect` diagnostic directive over an empty statement appended to the virtual text. With a minimal mapper this prints both the mapper error, at its original position with the mapper's code, and the TS2322 in another file, on RC and 7.2 dev. | [ran] fixtures and probe mapper   |
| Option diagnostics land on the exact value in `tsconfig.json`.                                     | **Still true.** The `bad-options` test passes. Open bug [#65651](https://github.com/microsoft/TypeScript/issues/65651): a panic when the entry is inherited through `extends`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [ran]                             |
| Transforms arrive concurrently, so database access must be serialized.                             | **Still true.** `TS_CONTENT_MAPPER_DEBUG=1` on six `.tssql` files shows all six `transform` requests before any response. The team recommends a worker pool in the mapper ([#64075](https://github.com/microsoft/TypeScript/issues/64075), closed as not planned). One process serves every project, deduplicated by package name and version.                                                                                                                                                                                                                                                                                                                                                                                                                          | [ran]                             |
| postgres.js with `fetch_types: false` can't serialize JS arrays.                                   | Not a TypeScript question; not rechecked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | n/a                               |
| (Status) the language server: completion, hover, definition, diagnostics.                          | **Works on RC only with the mapper's `node_modules` inside an open workspace folder**, as described above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | [ran]                             |

## 5. Verified by running

Each step started from a clean `pnpm install --frozen-lockfile` at the root, as
the prototype does.

| TypeScript                                         | runtime tests | mapper tests                | example (`tsc --runExternalCode`, `node --import tssql/register`) |
| -------------------------------------------------- | ------------- | --------------------------- | ----------------------------------------------------------------- |
| 7.1.0-beta                                         | 7/7           | 41/41                       | typechecks                                                        |
| 7.1.1-rc, unchanged prototype                      | 7/7           | **37/41**: 4 LSP tests fail | typechecks                                                        |
| 7.1.1-rc, with the one-line test fix               | 7/7           | 41/41                       | typechecks and runs; `pnpm typecheck` passes                      |
| 7.2.0-dev.20261211.1, with the fix (not committed) | 7/7           | 41/41                       | typechecks                                                        |

**Why the 4 LSP tests failed on the RC.**

- `test/lsp.test.ts` opened `test/fixtures/basic` as the only workspace folder.
- The fixture resolves `@tssql/mapper` from `test/fixtures/node_modules`, which
  is outside it.
- The server reported TS18124 on the tsconfig entry: "The content mapper package
  '@tssql/mapper' is outside the open workspace and will not be loaded."
- The `.tssql` file then had no project, so completion, hover and diagnostics
  all came back empty or as errors, and `main.ts` got TS2307.

**The fix** opens `test/fixtures` as the workspace folder. It is committed with
the bump to `7.1.1-rc`. It also works on 7.2 dev, which has the realpath version
of the check.

**Other things run:**

- **Emit.** Without `--emitDeclarationOnly`: no `queries.js`, on any version.
- **Emit outside the ESM scope.** With `outDir` outside the `"type": "module"`
  package, the RC and 7.2 report TS18125 ("returned virtual extension '.ts',
  whose module format does not match declaration output 'queries.d.tssql.ts'").
  The beta did not.
- **`outputExtensions`.** A scratch manifest with
  `outputExtensions: { ".tssql": ".js" }` and no `extensions` in the tsconfig
  entry gives `queries.d.ts`, and `main.js` imports `./queries.js`. Without
  `rewriteRelativeImportExtensions` the build reports TS18120. The beta also
  rejects the entry without `extensions`, with TS5024.
- **Expect-directive workaround.** Checked with a 30-line standalone mapper, not
  with tssql.
- **Schema and enums.** `import("typescript/ast")` and the schema JSON import
  both load.
- **`shutdown` params.** The RC's language server answers `shutdown` and `exit`
  sent with `params: {}` with InvalidParams. The test still passes, because it
  only kills the server afterwards.
- **pnpm.** Installing the day-old 7.2 dev build made pnpm 12 add
  `minimumReleaseAgeExclude` entries to `pnpm-workspace.yaml`. I reverted that.

## 6. 7.2 dev builds

- The full suite passes on `7.2.0-dev.20261211.1`. **[ran]**
- Mapper-related changes on `main` are listed in §2 ("7.2 only"). **[read]** The
  ones that touch tssql:
  - the 10 s `initialize` timeout;
  - the schema's backward-compatibility promise.
- There is no protocol change and no capability negotiation yet.

## 7. What the rebuild should do differently

1. **Target 7.1.1-rc now and stable when it ships.** Pin exactly; the protocol
   is stable, and the schema is now promised backward compatible.
2. **Stop reporting database errors as transform `diagnostics`.**
   - TypeScript treats them as parse errors, hides every type error in the
     project, and won't change that
     ([#65462](https://github.com/microsoft/TypeScript/issues/65462)).
   - Return each error as an unused `Expect` diagnostic directive over an
     appended empty statement, which I verified works on RC and 7.2. Keep real
     `diagnostics` for text the mapper cannot parse.
   - Track [#65899](https://github.com/microsoft/TypeScript/issues/65899) and
     [#65902](https://github.com/microsoft/TypeScript/issues/65902) for
     directive edge cases.
   - Note the team calls this a misuse. If they object, the fallback is the
     current behaviour.
3. **Declare `outputExtensions: { ".tssql": ".js" }` and default
   `extensions: [".tssql"]` in the manifest.**
   - Users write `{ "package": "tssql" }`.
   - Declarations become `queries.d.ts`, and emitted imports point at
     `./queries.js`. A type-strip step (esbuild `loader: { ".tssql": "ts" }`, or
     Node's stripper in a build script) writes that file.
   - This gives a publish story and removes the runtime loader for built code.
   - It requires `rewriteRelativeImportExtensions` in user projects; document
     it.
4. **Pick the virtual `extension` with TS18125 in mind.** `.ts` fails when the
   declaration output's module format differs, for example `outDir` outside a
   `"type": "module"` scope. With `outputExtensions` to `.js`, the format
   follows the output's package.json. Test both ESM and CJS consumers.
5. **Generate or check the protocol types against
   `typescript/schemas/contentmapper.schema.json`**, rather than hand-copying
   from a PR description. Don't take a runtime dependency on `typescript`.
   `rpc.ts` can stay, or become `vscode-jsonrpc`.
6. **Run `transform` work off the dispatcher.** Requests are concurrent by
   design and one process serves all projects. Serialize database access per
   project, and consider a worker pool for parsing and nullability analysis
   ([#64075](https://github.com/microsoft/TypeScript/issues/64075)).
7. **Answer `initialize` immediately and keep start-up light.** The limit is 5 s
   from spawn on 7.1 and 10 s on 7.2. PGlite and database connections must stay
   lazy, as in the prototype.
8. **Editor setups and tests must have the mapper in a `node_modules` inside an
   open workspace folder.**
   - For tests, open the fixtures root as the workspace, or use a relative
     `"package"` path
     ([#65105](https://github.com/microsoft/TypeScript/pull/65105)) inside the
     workspace instead of the symlink.
   - For users, document TS18124 for mappers installed outside the opened
     folder.
9. **Use the tsconfig entry's `include` filter**, for example to map only
   `src/**/*.tssql`. Expect `watchedFiles` refresh on save to work in the
   editor, which fixes the "schema change needs a restart" gap for schema files.
   Live-database changes still need `configIdentity` to change.
10. **Watch [#65313](https://github.com/microsoft/TypeScript/issues/65313)**
    (mappers for tagged templates). If it lands, `sql` templates inside plain
    `.ts` files become possible, which changes the file-format decision.
    Consider commenting there with tssql as a use case.
