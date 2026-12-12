# fixture-library

A library with a `.tssql` file, which `strip.test.ts` builds with tsc and the
content mapper, as its `tsconfig.json` says, into a copy of itself. tsc emits
`queries.d.ts` and rewrites `./queries.tssql` to `./queries.js`, but writes no
`queries.js`; `tssql strip src dist` writes it.
