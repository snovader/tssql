# fixture-library

A library with a `.tssql` file, built as tsc builds it with the content mapper:
`dist/` holds what tsc emits, written by hand, so that the runtime's tests need
no mapper. tsc emits `queries.d.ts` and rewrites `./queries.tssql` to
`./queries.js`, but writes no `queries.js`; `tssql strip src dist` writes it.
