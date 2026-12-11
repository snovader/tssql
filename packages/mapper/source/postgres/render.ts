// Postgres types as TypeScript types. A row's types are whatever the client decodes, which differs
// by driver (pg leaves an int8 as a string, PGlite makes it a number), so each driver has a profile.
// A parameter's type is what every driver accepts for it.
import type { Driver } from '../config.ts';
import type { Catalog, TypeInfo } from './catalog.ts';

const text = [
    'text',
    'varchar',
    'bpchar',
    'name',
    'char',
    'citext',
    'uuid',
    'inet',
    'cidr',
    'macaddr',
    'macaddr8',
    'xml',
    'tsvector',
    'tsquery',
    'bit',
    'varbit',
    'money',
    'time',
    'timetz'
];

const common: Record<string, string> = {
    bool: 'boolean',
    int2: 'number',
    int4: 'number',
    oid: 'number',
    float4: 'number',
    float8: 'number',
    numeric: 'string',
    json: 'unknown',
    jsonb: 'unknown',
    bytea: 'Uint8Array',
    date: 'Date',
    timestamp: 'Date',
    timestamptz: 'Date',
    ...Object.fromEntries(text.map(t => [t, 'string']))
};

const interval =
    '{ years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number }';

const profiles: Record<
    Driver,
    { base: Record<string, string>; parsesAllArrays: boolean }
> = {
    // node-postgres, and Kysely's PostgresDialect on top of it. pg-types parses arrays of built-in types only.
    pg: {
        base: {
            ...common,
            int8: 'string',
            interval,
            point: '{ x: number; y: number }',
            circle: '{ x: number; y: number; radius: number }'
        },
        parsesAllArrays: false
    },
    // postgres.js reads every array type from the catalog when it connects (fetch_types).
    postgres: {
        base: { ...common, int8: 'string', interval: 'string' },
        parsesAllArrays: true
    },
    pglite: {
        base: { ...common, int8: 'number', interval: 'string' },
        parsesAllArrays: false
    }
};

const union = (labels: string[]): string =>
    labels.length > 0
        ? labels.map(l => JSON.stringify(l)).join(' | ')
        : 'string';
const array = (element: string): string =>
    /[|&]/.test(element) ? `(${element})[]` : `${element}[]`;

export function outputType(
    oid: number,
    catalog: Catalog,
    driver: Driver
): string {
    const profile = profiles[driver];
    const render = (t: TypeInfo | undefined): string => {
        if (!t) {
            return 'unknown';
        }
        if (t.kind === 'd') {
            return render(catalog.type(t.base));
        }
        if (t.kind === 'e') {
            return union(t.labels);
        }
        if (t.category === 'A' && t.elem) {
            const elem = catalog.type(t.elem);
            // An array of a type the driver has no parser for arrives as its text: '{a,b}'.
            if (
                !profile.parsesAllArrays &&
                !(elem && elem.kind === 'b' && elem.name in profile.base)
            ) {
                return 'string';
            }
            return array(render(elem));
        }
        return profile.base[t.name] ?? 'string';
    };
    return render(catalog.type(oid));
}

const inputs: Record<string, string> = {
    ...common,
    int8: 'number | bigint | string',
    numeric: 'number | string',
    date: 'Date | string',
    timestamp: 'Date | string',
    timestamptz: 'Date | string',
    interval: 'string'
};

export function inputType(oid: number, catalog: Catalog): string {
    const render = (t: TypeInfo | undefined): string => {
        if (!t) {
            return 'unknown';
        }
        if (t.kind === 'd') {
            return render(catalog.type(t.base));
        }
        if (t.kind === 'e') {
            return union(t.labels);
        }
        if (t.category === 'A' && t.elem) {
            const element = render(catalog.type(t.elem));
            return `readonly ${array(element)}`;
        }
        if (t.name === 'unknown') {
            return 'string';
        }
        return inputs[t.name] ?? 'string';
    };
    return render(catalog.type(oid));
}
