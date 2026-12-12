// Postgres types as TypeScript types, as source text. A row's types are whatever the client
// decodes, which differs by driver (pg leaves an int8 as a string, PGlite makes it a number), so
// each driver has a profile. A parameter's type is what every driver accepts for it. A json or
// jsonb column whose shape the typer worked out renders as that shape: every driver parses JSON
// with JSON.parse. This module imports no code: it renders `SqlType` and `JsonShape` data, wherever
// it came from.
import type { JsonShape } from './json.ts';
import type { ColumnType, ParamType, SqlType } from './typer.ts';

/** The client that decodes the rows. */
export type Driver = 'pg' | 'postgres' | 'pglite';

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
    // node-postgres, and Kysely's PostgresDialect on top of it. pg-types parses arrays of
    // built-in types only.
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

const inputs: Record<string, string> = {
    ...common,
    int8: 'number | bigint | string',
    numeric: 'number | string',
    date: 'Date | string',
    timestamp: 'Date | string',
    timestamptz: 'Date | string',
    interval: 'string'
};

const union = (labels: string[]): string =>
    labels.length > 0
        ? labels.map(l => JSON.stringify(l)).join(' | ')
        : 'string';

const array = (element: string): string =>
    /[|&]/.test(element) ? `(${element})[]` : `${element}[]`;

const orNull = (type: string, nullable: boolean): string =>
    nullable ? `${type} | null` : type;

/**
 * The type the driver decodes a value of the Postgres type to, NULL apart. A domain is its base
 * type, an enum the union of its labels, and what the driver has no parser for (a range, a
 * composite, an extension's type) the string Postgres sends.
 */
export function outputType(type: SqlType | undefined, driver: Driver): string {
    const profile = profiles[driver];
    const render = (t: SqlType | undefined): string => {
        if (t == null) {
            return 'unknown';
        }
        if (t.kind === 'domain') {
            return render(t.base);
        }
        if (t.kind === 'enum') {
            return union(t.labels ?? []);
        }
        if (t.kind === 'array') {
            const element = t.element;
            // An array of a type the driver has no parser for arrives as its text: '{a,b}'.
            if (
                !profile.parsesAllArrays &&
                !(element?.kind === 'base' && element.name in profile.base)
            ) {
                return 'string';
            }
            return array(render(element));
        }
        return profile.base[t.name] ?? 'string';
    };
    return render(type);
}

/** The type every driver accepts as a parameter of the Postgres type, NULL apart. */
export function inputType(type: SqlType | undefined): string {
    const render = (t: SqlType | undefined): string => {
        if (t == null) {
            return 'unknown';
        }
        if (t.kind === 'domain') {
            return render(t.base);
        }
        if (t.kind === 'enum') {
            return union(t.labels ?? []);
        }
        if (t.kind === 'array') {
            return `readonly ${array(render(t.element))}`;
        }
        return inputs[t.name] ?? 'string';
    };
    return render(type);
}

/** A JSON value as JSON.parse gives it: `{ id: number; tags: string[] }`. */
export function jsonType(shape: JsonShape): string {
    switch (shape.kind) {
        case 'unknown':
            return 'unknown';
        case 'null':
        case 'boolean':
        case 'number':
            return shape.kind;
        case 'string':
            return shape.values == null ? 'string' : union(shape.values);
        case 'array':
            return array(jsonType(shape.element));
        case 'tuple':
            return `[${shape.elements.map(e => jsonType(e)).join(', ')}]`;
        case 'object':
            // An object with no keys: `{}` would take any value but null.
            return shape.fields.length === 0
                ? 'Record<string, never>'
                : `{ ${shape.fields.map(f => `${propertyName(f.name)}: ${jsonType(f.value)}`).join('; ')} }`;
        case 'record':
            return `Record<string, ${jsonType(shape.value)}>`;
        case 'union':
            return shape.members.map(m => jsonType(m)).join(' | ');
    }
}

const identifier = /^[A-Za-z_$][\w$]*$/;

const propertyName = (name: string): string =>
    identifier.test(name) ? name : JSON.stringify(name);

/** A row's column as the driver decodes it: `string | null`. */
export function columnType(column: ColumnType, driver: Driver): string {
    const type =
        column.json == null
            ? outputType(column.type, driver)
            : jsonType(column.json);
    return orNull(type, column.nullable);
}

/** A parameter as a caller passes it: `number | bigint | string`. */
export function paramType(param: ParamType): string {
    return orNull(inputType(param.type), param.nullable);
}
