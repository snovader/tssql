# tssql

The runtime of `.tssql` files: a `sql` tag that builds a parameterized
statement, adapters that run it with Kysely, pg or postgres.js, and the ways to
run and publish `.tssql` files.

A `.tssql` file is a TypeScript module. The content mapper types its `sql`
templates from the database; at run time a query is a plain `{ text, values }`
with `$1`, `$2`, … placeholders. Running a `.tssql` file only needs its types
stripped.

Requires Node.js 24 or later. Only Node 26 is tested.

## Exports

| Import            | What it is                                                  | Needs      |
| ----------------- | ----------------------------------------------------------- | ---------- |
| `tssql`           | `sql`, `sql.fragment`, `isFragment`, and the `Query` types  |            |
| `tssql/kysely`    | `compile(query)` and `execute(db, query)`                   | `kysely`   |
| `tssql/pg`        | `prepared(query)`, `run(client, query)` and `statementName` | `pg`       |
| `tssql/postgres`  | `run(sql, query)`                                           | `postgres` |
| `tssql/register`  | `node --import tssql/register`, which runs `.tssql` imports |            |
| `tssql/vite`      | `tssql()`, a Vite plugin                                    | `vite` 8   |
| `tssql` (command) | `tssql strip <rootDir> <outDir>`, for libraries             |            |

The drivers and Vite are optional peer dependencies. The package has no
dependencies of its own.

## Drivers

```ts
import { execute } from 'tssql/kysely';
import { run } from 'tssql/pg';
import { activeUsers } from './queries.tssql';

// Kysely: a Kysely instance or a transaction
const rows = await execute(db, activeUsers(true));

// pg: a Client, Pool or PoolClient. pg prepares the statement on the server
// under a name derived from its text.
const rows2 = await run(pool, activeUsers(true));
```

`tssql/postgres`'s `run(sql, query)` takes a postgres.js `sql`, a reserved
connection or a transaction, and runs the query as a prepared statement.

## Running `.tssql` files

### Node

```sh
node --import tssql/register main.ts
```

The hook hands `.tssql` files to Node's own type stripping, which also strips
`main.ts`. It works under `--no-strip-types` as well. Stack traces show the
`.tssql` file's own lines and columns, since Node replaces types with spaces.

Node doesn't strip types inside `node_modules`, so a library publishes the
JavaScript of its `.tssql` files ([below](#publishing-a-library)).

### Vite

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { tssql } from 'tssql/vite';

export default defineConfig({ plugins: [tssql()] });
```

The plugin compiles `.tssql` files with Vite's own TypeScript transform, in the
dev server and in builds.

### esbuild

No plugin: tell esbuild that `.tssql` files are TypeScript.

```js
await esbuild.build({
    entryPoints: ['src/main.ts'],
    bundle: true,
    loader: { '.tssql': 'ts' }
});
```

### rolldown

No plugin either:

```js
export default defineConfig({
    input: 'src/main.ts',
    moduleTypes: { '.tssql': 'ts' }
});
```

## Publishing a library

With the content mapper, `tsc` emits `queries.d.ts` for `queries.tssql`, and
rewrites imports of `./queries.tssql` to `./queries.js`, but writes no
`queries.js`. `tssql strip` writes it:

```json
{
    "type": "module",
    "scripts": {
        "build": "tsc && tssql strip src dist"
    }
}
```

`tssql strip <rootDir> <outDir>` writes the JavaScript of each `.tssql` file
under `rootDir` to the same path under `outDir`, with `.js` for `.tssql`, as
`tsc` does for `.ts` files with `rewriteRelativeImportExtensions`:

- It strips types with Node's own type stripping, as `tssql/register` does, so
  syntax that needs more than stripping, such as an `enum`, fails in both.
- It rewrites relative imports of `.ts`, `.tsx`, `.mts`, `.cts` and `.tssql`
  files to `.js`, `.js`, `.mjs`, `.cjs` and `.js`. Imports whose specifier isn't
  a string, such as ``import(`./${name}.ts`)``, stay as they are.
- Lines and columns stay those of the `.tssql` file, except on a rewritten
  import, so the output needs no source map.
- It writes ES modules, and fails where a `.js` file in `outDir` would load as
  CommonJS.

Pass `tsc`'s `rootDir` and `outDir`. It skips `node_modules` and hidden
directories.

## Developing

`yarn build` bundles the package into `dist/` with rolldown and writes the
declarations with `tsc`. The exports of `package.json` name the source, and
those of its `publishConfig` name `dist/`, which `yarn pack` and
`yarn npm publish` use; npm would pack the source's, so `prepack` refuses any
package manager but Yarn.
