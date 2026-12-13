// Calls every strict function of pg_catalog on PGlite with edge values of its arguments' types,
// and prints each one that gave NULL though strictMayReturnNull() doesn't say it may: the
// exceptions to strictness that the static typer would miss. Rerun it when PGlite's Postgres
// version changes, as dump-builtins.ts is, and add what it prints to strictness.ts. It leaves out
// what changes the server's state or reads its files, and Postgres' internal functions; an
// argument of a type it has no values for leaves the overload out.
//
//   node packages/typer/scripts/strictness-sweep.ts
import { PGlite } from '@electric-sql/pglite';
import {
    rangeBounds,
    srfMayYieldNull,
    strictMayReturnNull
} from '../source/strictness.ts';
import { callIsNull, edgeCalls, setup } from '../test/edge-values.ts';

/** Functions not to call: they change the server's state, read its files, or are internal. */
const left = new RegExp(
    [
        // State: backends, locks, replication, WAL, sequences, settings, statistics, large objects
        '^(binary_upgrade|pg_terminate|pg_cancel|pg_promote|pg_reload|pg_rotate|pg_sleep)',
        '^(pg_log|pg_switch|pg_create|pg_drop|pg_replication|pg_backup|pg_wal_replay)',
        '^(pg_import|pg_stop|pg_copy|pg_sync|pg_logical|pg_extension|pg_advisory|pg_try_advisory)',
        '^(pg_stat_reset|pg_stat_clear|pg_stat_force|pg_restore|pg_clear|pg_set|pg_truncate)',
        '^(set_config|setval|nextval|pg_notify|pg_nextoid|brin_|gin_clean|lo_|lo$|loread|lowrite)',
        // Files
        '^(pg_read|pg_file|pg_numa)',
        // Internal: type I/O, selectivity, index and text search support, handlers, validators
        '(_in|_out|recv|send|sel|support|typanalyze|_validator|handler|_ops)$',
        '^(fmgr|plpgsql|dsnowball|dsimple|dispell|dsynonym|thesaurus|prsd_|spg_|gist_|gin_)',
        '^(gtsvector|gtsquery)'
    ].join('|')
);

const pg = await PGlite.create();
await pg.exec(setup);

const procs = (
    await pg.query<{ name: string; args: string[] }>(
        `select p.proname as name,
            array(select format_type(t, null) from unnest(p.proargtypes) t) as args
        from pg_proc p
        where p.pronamespace = 'pg_catalog'::regnamespace and p.prokind = 'f' and p.proisstrict
            and not ('internal'::regtype = any(p.proargtypes))
            and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype,
                'internal'::regtype, 'void'::regtype)
        order by p.proname, p.oid`
    )
).rows.filter(p => !left.test(p.name));

const found = new Map<string, string>();
let reached = 0;
for (const p of procs) {
    const calls = edgeCalls(p);
    if (calls.length > 0) {
        reached++;
    }
    const listed = strictMayReturnNull(p.name) || srfMayYieldNull.has(p.name);
    if (listed || found.has(p.name)) {
        continue;
    }
    for (const call of calls) {
        if ((await callIsNull(pg, call)) === true) {
            found.set(p.name, call);
            break;
        }
    }
}
await pg.close();

console.log(
    `Edge values for ${reached} of ${procs.length} overloads of strict functions.`
);
for (const [name, call] of found) {
    // lower() and upper() of a range, and substring() by a pattern, are told apart where they're read
    if (!rangeBounds.has(name) && name !== 'substring') {
        console.log(`${name}: ${call}`);
    }
}
