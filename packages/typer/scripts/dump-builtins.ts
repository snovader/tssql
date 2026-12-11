// Writes source/builtins.json: the part of Postgres' own catalog (pg_catalog's types, ranges,
// casts, functions and operators) that the static typer resolves overloads against. It is
// generated from PGlite once, so the static typer needs no engine at run time; rerun it when
// PGlite's Postgres version changes, and keep PGlite's version pinned to the one it came from.
//
//   node packages/typer/scripts/dump-builtins.ts
import { writeFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const pg = await PGlite.create();

async function rows(text: string): Promise<unknown[][]> {
    const result = await pg.query<Record<string, unknown>>(text);
    return result.rows.map(row => Object.values(row));
}

const versionRows = await rows('show server_version');
const version = String(versionRows[0]?.[0]);

// [oid, name, typtype, category, preferred, elem, array, base]
const types = await rows(`
    select t.oid::int, t.typname::text, t.typtype::text, t.typcategory::text, t.typispreferred,
        t.typelem::int, t.typarray::int, t.typbasetype::int
    from pg_type t
    where t.typnamespace = 'pg_catalog'::regnamespace and t.typrelid = 0
    order by t.oid`);

// [range, subtype, multirange]
const ranges = await rows(`
    select rngtypid::int, rngsubtype::int, rngmultitypid::int from pg_range order by 1`);

// [source, target, context]: context i implicit, a assignment, e explicit.
const casts = await rows(`
    select castsource::int, casttarget::int, castcontext::text from pg_cast order by 1, 2`);

// [name, args, ret, retset, strict, kind, variadic, ndefaults, ndirect, argnames, outs]: kind f
// function, a aggregate, w window, o ordered-set aggregate, h hypothetical-set aggregate (the last
// two only with WITHIN GROUP, after their `ndirect` direct arguments); argnames are the input
// arguments' names, for named notation; outs the OUT columns of a function returning a record.
const procs = (
    await rows(`
        select p.proname::text, p.proargtypes::int[] as args, p.prorettype::int, p.proretset,
            p.proisstrict, coalesce(nullif(a.aggkind::text, 'n'), p.prokind::text) as kind,
            p.provariadic::int, p.pronargdefaults::int, coalesce(a.aggnumdirectargs, 0)::int,
            p.proargnames::text[], p.proargmodes::text[], p.proallargtypes::int[]
        from pg_proc p
        left join pg_aggregate a on a.aggfnoid = p.oid
        where p.pronamespace = 'pg_catalog'::regnamespace and p.prokind in ('f', 'a', 'w')
        order by p.proname, p.oid`)
).map(row => {
    const [
        name,
        args,
        ret,
        retset,
        strict,
        kind,
        variadic,
        ndefaults,
        ndirect
    ] = row;
    const names = (row[9] ?? []) as string[];
    const modes = row[10] as string[] | null;
    const all = (row[11] ?? args) as number[];
    const inputs: string[] = [];
    const outs: Array<[string, number]> = [];
    all.forEach((type, i) => {
        const mode = modes?.[i] ?? 'i';
        const argName = names[i] ?? '';
        if (mode === 'i' || mode === 'b' || mode === 'v') {
            inputs.push(argName);
        }
        if (mode === 'o' || mode === 'b' || mode === 't') {
            outs.push([argName, type]);
        }
    });
    const argnames = inputs.some(n => n !== '') ? inputs : null;
    return [
        name,
        args,
        ret,
        retset,
        strict,
        kind,
        variadic,
        ndefaults,
        ndirect,
        argnames,
        outs.length > 0 ? outs : null
    ];
});

// [name, kind, left, right, result, code]: kind b binary, l prefix; code is the function behind it.
const operators = await rows(`
    select o.oprname::text, o.oprkind::text, o.oprleft::int, o.oprright::int, o.oprresult::int,
        o.oprcode::regproc::text as code
    from pg_operator o
    where o.oprnamespace = 'pg_catalog'::regnamespace
    order by o.oprname, o.oid`);

await pg.close();

const out = { postgres: version, types, ranges, casts, procs, operators };
writeFileSync(
    new URL('../source/builtins.json', import.meta.url),
    `${JSON.stringify(out)}\n`
);
console.log(
    `Postgres ${version}: ${types.length} types, ${ranges.length} ranges, ${casts.length} casts, ` +
        `${procs.length} functions, ${operators.length} operators`
);
