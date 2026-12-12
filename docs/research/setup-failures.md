# What a user sees when the mapper doesn't load

Measured on 2026-12-12 with `typescript@7.1.1-rc` and `tsrs@7.1.0-rc.3`, on
macOS with Node 26.13.1, npm 11.20.0, pnpm 12.23.0 and Yarn 4.18.1. Each case is
a project of one `.tssql` file and a `.ts` file that imports it. The language
server is `tsc --lsp --stdio`, driven as `test/lsp.test.ts` of the mapper drives
it. tsrs printed what tsc printed in every case.

## Recommendation

- Add `tssql doctor` to the runtime's command. It looks where TypeScript looks,
  starts the mapper as TypeScript does, and names each problem with the message
  that TypeScript gives for it, and its fix.
- List each message in the mapper's README, with its cause.
- Don't add an ambient `declare module '*.tssql'`, for the reasons below.
- Install the repository with Yarn's `nodeLinker: pnpm`, in place of the
  example's `hoistingLimits`: it gives the example a link to the mapper, with no
  copies. snovader/tssql#32 did so. A user's monorepo under Yarn's node-modules
  linker needs one of the two as well.

## What TypeScript prints

| Setup                                          | tsc and tsrs                                                 | Language server                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| No `contentMappers` entry                      | TS2307 on each import                                        | TS2307                                                                                                              |
| Mapper not installed                           | TS2307 on each import, then TS18075 on tsconfig.json         | TS2307 on the `.ts` file, TS18075 published on tsconfig.json                                                        |
| `contentMappers` in an extended config         | TS18075 on the extended config, when only the project has it | TS2307, and TS18075 published on the project's tsconfig.json, at the line and column of the extended config's entry |
| `--runExternalCode` missing                    | TS2307 on each import, then TS18068 on tsconfig.json         | with `runExternalCode: false`: TS2307, and TS18068 published on tsconfig.json                                       |
| Mapper in a node_modules above the open folder | nothing: tsc finds it                                        | TS2307 on the `.ts` file, TS18124 published on tsconfig.json                                                        |
| Declarations in a package of another `type`    | TS18125 on each `.tssql` file                                | TS18125 on the `.tssql` file                                                                                        |
| Node can't run the mapper, or no `node`        | TS18069 on each `.tssql` file                                | TS18069 on the `.tssql` file, and TS2305 on each name the `.ts` file imports, measured where `node` can't run it    |

- The language server publishes a tsconfig.json's diagnostics whether or not the
  file is open. It answers a `.tssql` file that no project has with "no project
  found" rather than diagnostics.
- TypeScript resolves the mapper's package from the folder of the config that
  declares `contentMappers`, not from the project's.
- A CommonJS package types its `.tssql` files, with `noEmit`. TS18125 comes only
  where declarations go to a package of another `type`, and with `noEmit` as
  well, wherever `declaration` and an `outDir` are set.
- TS18069 says only "The content mapper process failed while handling the
  project request", whether `node` is missing or exits at once. tsc drops what
  the process writes to stderr. The language server logs it, as lines starting
  `[content mapper: @tssql/mapper] stderr:`, only when it's started with
  `logVerbosity: 1` (trace).
- `tsc --lsp --runExternalCode` fails with "flag provided but not defined" on
  7.1.1-rc. microsoft/TypeScript#65849 adds the flag; until then an editor
  allows external code only with the `runExternalCode` initialization option.

## Options that the mapper refuses

The mapper answers `openProject` with a diagnostic for each option that it
refuses, tssql1100, and types what it can.

| Options                         | tsc                                              |
| ------------------------------- | ------------------------------------------------ |
| `schema` that matches no file   | tssql1004 on the `.tssql` file, and no tssql1100 |
| A misspelt `schema`             | tssql1003 on the `.tssql` file, and no tssql1100 |
| `typer` that isn't one of three | tssql1100 on tsconfig.json                       |
| `maxVariants` that is no number | tssql1100 on tsconfig.json                       |

- In the four cases measured, tsc printed tssql1100 only where no `.tssql` file
  had an error.
- The mapper transforms a module without statements with no error in each case.
  `tssql doctor` transforms one statement, `select 1`, and prints both the
  options that the mapper refuses and what it says of the statement.

## The editor

On microsoft/TypeScript's `main` on 2026-12-12, VS Code's extension:

- sends `runExternalCode` as the setting `js/ts.contentMappers.enabled`, which
  is on by default;
- declares `untrustedWorkspaces: { supported: false }`, so it doesn't run at all
  in an untrusted workspace;
- sends `nodeExecutablePath: process.execPath`, which the language server puts
  in place of `node` in a mapper's `exec`. The mapper then runs on VS Code's
  Node, with `ELECTRON_RUN_AS_NODE=1`.

The released extension on this machine, `typescriptteam.native-preview` 1.0.2,
has the setting, and doesn't send `nodeExecutablePath`. VS Code Insiders 1.149's
extension host runs Node 24.22.3. Its main executable can't load oxc-parser's
native binding (macOS library validation: "different Team IDs"); the extension
host's executable, `Code - Insiders Helper (Plugin)`, which `process.execPath`
names there, can. The mapper typed statements under it, from the source and from
the packed build.

## Node versions

The packed mapper, installed with npm from the tarballs that `yarn pack` writes,
typed a statement under Node 22.23.5, 24.22.3 and 26.13.0, and under VS Code
Insiders' Node 24.22.3. Its package names Node 26, and only 26 is tested. A Node
without type stripping runs the build but not the source: the workspace's mapper
exits with `ERR_UNKNOWN_FILE_EXTENSION` for `source/main.ts`.

## An ambient module for `.tssql` files

TypeScript uses a pattern ambient module only where a module doesn't resolve, so
`declare module '*.tssql'` in tssql's declarations would apply only while the
mapper doesn't load. What it gives:

```text
src/main.ts(1,10): error TS2305: Module '"*.tssql"' has no exported member 'userById'.
```

- A named import, the usual kind, gets TS2305, which no text of the declaration
  can change. A namespace import gets TS2339 with the declaration's type in it,
  which can carry a message.
- A shorthand `declare module '*.tssql';` types every import as `any`, with no
  error at all.
- It would apply to a misspelt path too, which TS2307 names correctly.
- It reaches only a program that imports `tssql` somewhere outside the `.tssql`
  files, which aren't in the program while the mapper doesn't load.

## Monorepos

The language server judges a node_modules by its own path, not its real path: a
link in the package's node_modules to a store elsewhere loads.

| Package manager | Where the mapper goes by default              | Opened on the package alone | What makes it load                                    |
| --------------- | --------------------------------------------- | --------------------------- | ----------------------------------------------------- |
| npm 11          | the root's node_modules                       | TS18124                     | `install-strategy=linked`, or `nested`                |
| pnpm 12         | a link in the package's node_modules          | loads                       | nothing; `node-linker=hoisted` breaks it              |
| Yarn 4          | the root's node_modules (node-modules linker) | TS18124                     | `nodeLinker: pnpm`, or `hoistingLimits: "workspaces"` |

- npm's `linked` and `nested` were measured with the packed packages, installed
  with `--offline`, and the language server opened on the package.
- pnpm's layout was measured with a stand-in package without dependencies, since
  its store had none of the mapper's. The link is what npm's `linked` makes,
  which loads.
- Yarn was measured on a copy of this repository, installed offline from its
  cache. Without `hoistingLimits`, `examples/kysely` has no node_modules, and
  opened alone it shows TS18124. With `nodeLinker: pnpm` it loads, with no
  copies. With `hoistingLimits: "workspaces"`, its node_modules holds a copy of
  every dependency: 69 MB, of which 29 MB is TypeScript's native compiler and 27
  MB PGlite.
- In every case, opening the folder that holds the node_modules works.
