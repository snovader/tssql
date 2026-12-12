# reylo hands-on scripts

These are the scripts behind the hands-on part of [`../reylo.md`](../reylo.md).
They were run on 2026-12-11 with Node 26 in a scratch npm project:

```sh
npm i reylo@0.11.1 @electric-sql/pglite@0.6.3 @electric-sql/pglite-socket@0.3.3 @bytecodealliance/preview2-shim
```

- `schema.sql`: the test schema.
- `statements.mjs` and `statements2.mjs`: the statements analyzed.
- `a-public.mjs`: the public `analyze({ sql, url })` against a Postgres with
  `schema.sql` applied. The script hardcodes
  `postgres://postgres@localhost:55439/postgres`.
- `c-pglite.mjs`: reylo's native engine (`reylo engine postgres`, JSON lines),
  with its needs answered from in-process PGlite. It deep-imports `EngineCore`,
  an internal.
- `d-wasm.mjs`: the playground WASM component from the release asset
  `reylo-playground-postgres.tar.gz`, with the same PGlite host. Set
  `REYLO_WASM_DIR` to the unpacked asset.

- `e-socket.mjs`: the public `analyze({ sql, url })` against in-process PGlite
  served over TCP by pglite-socket, one call at a time. `e-concurrent.mjs` runs
  the same 15 calls concurrently and compares them with `a-public.json` (the
  saved output of `a-public.mjs`).

Each script prints analyses as JSON on stdout and timings on stderr.
