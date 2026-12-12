// Public analyze({ sql, url }) against PGlite served over pglite-socket, in the same process.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { analyze } from 'reylo';
import { statements } from './statements.mjs';

const PORT = Number(process.env.PORT ?? 55440);
const t0 = performance.now();
const db = new PGlite({ extensions: { citext } });
await db.exec(readFileSync('schema.sql', 'utf8'));
const server = new PGLiteSocketServer({
    db,
    port: PORT,
    host: '127.0.0.1',
    debug: !!process.env.DEBUG
});
await server.start();
const tReady = performance.now();
const url = `postgres://postgres@127.0.0.1:${PORT}/postgres`;
const out = {};
for (const [name, sql] of Object.entries(statements)) {
    const t = performance.now();
    try {
        out[name] = await Promise.race([
            analyze({ sql, url }),
            new Promise((_, rej) =>
                setTimeout(() => rej(new Error('timeout 20s')), 20000)
            )
        ]);
    } catch (e) {
        out[name] = { thrown: String(e?.message ?? e) };
    }
    out[name].__ms = +(performance.now() - t).toFixed(1);
}
console.error(
    JSON.stringify({
        readyMs: +(tReady - t0).toFixed(0),
        totalMs: +(performance.now() - t0).toFixed(0)
    })
);
console.log(JSON.stringify(out, null, 1));
await server.stop();
await db.close();
process.exit(0);
