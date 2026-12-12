// Drive reylo's native engine over its JSON-lines protocol, answering its needs from in-process PGlite.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import {
    EngineCore,
    AnswerCache
} from './node_modules/reylo/src/engine-core.js'; // not in the exports map: internals
import { statements } from './statements.mjs';

const BIN = './node_modules/@reylosql/engine-darwin-arm64/bin/reylo';
const t0 = performance.now();
const child = spawn(BIN, ['engine', 'postgres']);
let buf = '',
    next = 1;
const pending = new Map();
child.stdout.setEncoding('utf8').on('data', c => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const r = JSON.parse(line);
        pending.get(r.id)?.(r);
        pending.delete(r.id);
    }
});
child.stderr.on('data', d => process.stderr.write(d));
class LinesEngine extends EngineCore {
    constructor() {
        super(() => {
            throw new Error('sync call unused');
        });
    }
    ask(req) {
        const id = next++;
        return new Promise(res => {
            pending.set(id, res);
            child.stdin.write(JSON.stringify({ ...req, id }) + '\n');
        });
    }
}
const engine = new LinesEngine();
const ping = await engine.ask({ op: 'ping' });
const tEngine = performance.now();

const pg = new PGlite({ extensions: { citext } });
await pg.exec(readFileSync('schema.sql', 'utf8'));
const tPg = performance.now();

const enc = new TextEncoder();
const msg = (t, body) => {
    const b = new Uint8Array(5 + body.length);
    b[0] = t.charCodeAt(0);
    new DataView(b.buffer).setInt32(1, 4 + body.length);
    b.set(body, 5);
    return b;
};
const cat = ps => {
    const o = new Uint8Array(ps.reduce((n, p) => n + p.length, 0));
    let a = 0;
    for (const p of ps) {
        o.set(p, a);
        a += p.length;
    }
    return o;
};
const cstr = s => cat([enc.encode(s), new Uint8Array([0])]);
let turn = Promise.resolve();
const serial = f => {
    const n = turn.then(f, f);
    turn = n.catch(() => {});
    return n;
};
let describes = 0,
    queries = 0;
const io = {
    describe: text =>
        serial(async () => {
            describes++;
            const { messages } = await pg.execProtocol(
                cat([
                    msg(
                        'P',
                        cat([cstr(''), cstr(text), new Uint8Array([0, 0])])
                    ),
                    msg('D', new Uint8Array([83, 0])),
                    msg('S', new Uint8Array())
                ]),
                { throwOnError: false }
            );
            const out = { params: [], columns: [] };
            for (const m of messages) {
                if (m.name === 'error') {
                    const e = new Error(m.message);
                    e.code = m.code;
                    if (m.position) e.position = m.position;
                    throw e;
                }
                if (m.name === 'parameterDescription')
                    out.params = m.dataTypeIDs.map(oid => ({ oid }));
                if (m.name === 'rowDescription')
                    out.columns = m.fields.map(f => ({
                        name: f.name,
                        oid: f.dataTypeID,
                        table: f.tableID,
                        attnum: f.columnID,
                        typmod: f.dataTypeModifier
                    }));
            }
            return out;
        }),
    query: (text, params) =>
        serial(async () => {
            queries++;
            const r = await pg.query(text, params, { rowMode: 'array' });
            return r.rows.map(row =>
                row.map(v => (typeof v === 'bigint' ? v.toString() : v))
            );
        })
};
const cache = new AnswerCache({ session: 1e9, statement: 1e9 });
const out = {};
for (const [name, sql] of Object.entries(statements)) {
    const t = performance.now();
    const d0 = describes,
        q0 = queries;
    try {
        out[name] = await engine.analyze(sql, 'postgres', io, cache);
    } catch (e) {
        out[name] = { thrown: String(e) };
    }
    out[name].__ms = +(performance.now() - t).toFixed(1);
    out[name].__needs = { describes: describes - d0, queries: queries - q0 };
}
console.error(
    JSON.stringify({
        ping,
        engineStartMs: +(tEngine - t0).toFixed(1),
        pgliteLoadMs: +(tPg - tEngine).toFixed(1),
        totalMs: +(performance.now() - t0).toFixed(0)
    })
);
console.log(JSON.stringify(out, null, 1));
child.stdin.end();
await pg.close();
