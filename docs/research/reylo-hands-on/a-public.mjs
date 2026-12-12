import { analyze } from 'reylo';
import { statements } from './statements.mjs';
const url = 'postgres://postgres@localhost:55439/postgres';
const out = {};
let t0 = performance.now();
for (const [name, sql] of Object.entries(statements)) {
    const t = performance.now();
    out[name] = await analyze({ sql, url });
    out[name].__ms = +(performance.now() - t).toFixed(1);
}
console.error('total ms', (performance.now() - t0).toFixed(0));
console.log(JSON.stringify(out, null, 1));
process.exit(0);
