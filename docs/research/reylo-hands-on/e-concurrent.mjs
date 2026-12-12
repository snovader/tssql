// Route E with all 15 analyze() calls in flight at once.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { analyze } from 'reylo';
import { statements } from './statements.mjs';
const PORT = 55443;
const db = new PGlite({ extensions: { citext } });
await db.exec(readFileSync('schema.sql', 'utf8'));
const server = new PGLiteSocketServer({ db, port: PORT, host: '127.0.0.1' });
let connections = 0;
server.addEventListener('connection', () => connections++);
await server.start();
const url = `postgres://postgres@127.0.0.1:${PORT}/postgres`;
const t = performance.now();
const results = await Promise.allSettled(
    Object.values(statements).map(sql => analyze({ sql, url }))
);
const ms = performance.now() - t;
const a = JSON.parse(readFileSync('a-public.json', 'utf8'));
const names = Object.keys(statements);
const strip = v => {
    const { __ms, ...rest } = v;
    return JSON.stringify(rest);
};
const same = results.filter(
    (r, i) =>
        r.status === 'fulfilled' &&
        strip(r.value) === strip({ ...a[names[i]], dialect: r.value.dialect })
).length;
console.log(
    JSON.stringify({
        fulfilled: results.filter(r => r.status === 'fulfilled').length,
        rejected: results
            .filter(r => r.status === 'rejected')
            .map(r => String(r.reason).slice(0, 200)),
        identicalToLivePostgres: same,
        connectionEvents: connections,
        stats: server.getStats?.(),
        ms: Math.round(ms)
    })
);
await server.stop();
await db.close();
process.exit(0);
