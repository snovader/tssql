// Run the playground's WASM build of reylo's Postgres engine in-process in Node, answered by PGlite.
import { readFileSync } from 'node:fs';
import { WASIShim } from '@bytecodealliance/preview2-shim/instantiation';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import {
    EngineCore,
    AnswerCache
} from './node_modules/reylo/src/engine-core.js';
import { statements } from './statements.mjs';
const DIR = process.env.REYLO_WASM_DIR + '/'; // the unpacked reylo-playground-postgres.tar.gz release asset
const t0 = performance.now();
const component = await import(DIR + 'engine.js');
const mods = {};
for (const n of [
    'engine.core.wasm',
    'engine.core2.wasm',
    'engine.core3.wasm',
    'engine.core4.wasm'
])
    mods[n] = await WebAssembly.compile(readFileSync(DIR + n));
const tCompile = performance.now();
const exports = component.instantiate(
    n => mods[n],
    new WASIShim().getImportObject()
);
const core = new EngineCore(r => exports.call(r));
console.error(
    'ping',
    JSON.stringify(core.call({ op: 'ping' })),
    'exports',
    Object.keys(exports)
);
const tInst = performance.now();
const pg = new PGlite({ extensions: { citext } });
await pg.exec(readFileSync('schema.sql', 'utf8'));
const enc = new TextEncoder();
const msg = (t, b) => {
    const o = new Uint8Array(5 + b.length);
    o[0] = t.charCodeAt(0);
    new DataView(o.buffer).setInt32(1, 4 + b.length);
    o.set(b, 5);
    return o;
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
const io = {
    describe: text =>
        serial(async () => {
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
        serial(async () =>
            (await pg.query(text, params, { rowMode: 'array' })).rows.map(r =>
                r.map(v => (typeof v === 'bigint' ? v.toString() : v))
            )
        )
};
const cache = new AnswerCache({ session: 1e9, statement: 1e9 });
const out = {};
for (const [name, sql] of Object.entries(statements)) {
    const t = performance.now();
    out[name] = await core.analyze(sql, 'postgres', io, cache);
    out[name].__ms = +(performance.now() - t).toFixed(1);
}
// second pass, warm caches
const warm = {};
for (const [name, sql] of Object.entries(statements)) {
    const t = performance.now();
    await core.analyze(sql, 'postgres', io, cache);
    warm[name] = +(performance.now() - t).toFixed(1);
}
console.error(
    JSON.stringify({
        compileMs: +(tCompile - t0).toFixed(0),
        instantiateMs: +(tInst - tCompile).toFixed(0),
        warm
    })
);
console.log(JSON.stringify(out, null, 1));
await pg.close();
