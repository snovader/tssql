// JSON shapes: what a json or jsonb value that a statement builds holds, as plain data, and what
// Postgres writes into JSON for a value of each type. The rules are json_categorize_type's and
// datum_to_json's, in src/backend/utils/adt/json.c (jsonb.c follows the same categories): numbers
// stay numbers, but for NaN and the infinities, which become strings; dates and timestamps are
// ISO 8601 strings; arrays and composites nest; json and jsonb are embedded as they are; and
// everything else is the string of its output function. A shape describes the JSON as a client
// parses it with JSON.parse, as every driver does: an int8 or numeric beyond 2^53 is a number
// that has lost precision, and of duplicate keys the last wins, as it does in jsonb.
import { OID, type StaticCatalog } from './catalog.ts';

/** A JSON value, as JSON.parse gives it. SQL NULL is not one: a JSON null is `{ kind: 'null' }`. */
export type JsonShape =
    /** Any JSON value: what a json column holds, say. */
    | { kind: 'unknown' }
    | { kind: 'null' }
    | { kind: 'boolean' }
    | { kind: 'number' }
    /** A string, or one of the given strings: an enum's labels. */
    | { kind: 'string'; values?: string[] }
    /** An array of any length. */
    | { kind: 'array'; element: JsonShape }
    /** An array of exactly these elements. */
    | { kind: 'tuple'; elements: JsonShape[] }
    /** An object with exactly these keys. */
    | { kind: 'object'; fields: Array<{ name: string; value: JsonShape }> }
    /** An object whose keys come from the data. */
    | { kind: 'record'; value: JsonShape }
    | { kind: 'union'; members: JsonShape[] };

export const unknownJson: JsonShape = { kind: 'unknown' };

export const nullJson: JsonShape = { kind: 'null' };

/** What a float or numeric becomes: a number, or for NaN and the infinities a string. */
const numberJson: JsonShape = {
    kind: 'union',
    members: [
        { kind: 'number' },
        { kind: 'string', values: ['NaN', 'Infinity', '-Infinity'] }
    ]
};

/** The JSON of a value that may be NULL: a JSON null where it is. */
export function orJsonNull(shape: JsonShape, nullable: boolean): JsonShape {
    return nullable ? unionJson([shape, nullJson]) : shape;
}

/** An object with the given keys in order; where a key comes twice, the last value wins. */
export function objectJson(
    fields: Array<{ name: string; value: JsonShape }>
): JsonShape {
    const byName = new Map<string, JsonShape>();
    for (const f of fields) {
        byName.delete(f.name);
        byName.set(f.name, f.value);
    }
    return {
        kind: 'object',
        fields: [...byName].map(([name, value]) => ({ name, value }))
    };
}

/** One of several shapes, flattened, with what the others already hold left out. */
export function unionJson(shapes: JsonShape[]): JsonShape {
    const members: JsonShape[] = [];
    const seen = new Set<string>();
    const add = (s: JsonShape): void => {
        if (s.kind === 'union') {
            for (const m of s.members) {
                add(m);
            }
            return;
        }
        const key = JSON.stringify(s);
        if (!seen.has(key)) {
            seen.add(key);
            members.push(s);
        }
    };
    for (const s of shapes) {
        add(s);
    }
    if (members.some(m => m.kind === 'unknown')) {
        return unknownJson;
    }
    const plainString = members.some(
        m => m.kind === 'string' && m.values == null
    );
    const hasArray = members.some(m => m.kind === 'array');
    const hasRecord = members.some(m => m.kind === 'record');
    const kept = members.filter(
        m =>
            // Any string holds the labelled ones, any array the empty one, and any record the
            // empty object.
            !(m.kind === 'string' && m.values != null && plainString) &&
            !(m.kind === 'tuple' && m.elements.length === 0 && hasArray) &&
            !(m.kind === 'object' && m.fields.length === 0 && hasRecord)
    );
    const only = kept[0];
    return kept.length === 1 && only != null
        ? only
        : { kind: 'union', members: kept };
}

/** The shape of a JSON literal's value, or undefined for text that is no JSON. */
export function literalJson(text: string): JsonShape | undefined {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return undefined;
    }
    return valueJson(value);
}

function valueJson(value: unknown): JsonShape {
    if (value === null) {
        return nullJson;
    }
    if (Array.isArray(value)) {
        return { kind: 'tuple', elements: value.map(v => valueJson(v)) };
    }
    switch (typeof value) {
        case 'boolean':
            return { kind: 'boolean' };
        case 'number':
            return { kind: 'number' };
        case 'string':
            return { kind: 'string' };
        default:
            return objectJson(
                Object.entries(value as object).map(([name, v]) => ({
                    name,
                    value: valueJson(v)
                }))
            );
    }
}

/** Whether a type is json or jsonb, through domains. */
export function isJsonType(cat: StaticCatalog, oid: number): boolean {
    const base = cat.baseType(oid);
    return base === OID.json || base === OID.jsonb;
}

/**
 * What Postgres writes into JSON for a non-NULL value of the type, knowing only its type. The
 * fields of a composite may each be NULL, since no constraint binds a composite value; an array's
 * dimensions are not part of its type, so its elements may be anything.
 */
export function typeJson(
    cat: StaticCatalog,
    oid: number,
    depth = 0
): JsonShape {
    const base = cat.baseType(oid);
    const t = cat.type(base);
    if (t == null || depth > 8) {
        return unknownJson;
    }
    switch (base) {
        case OID.bool:
            return { kind: 'boolean' };
        case OID.int2:
        case OID.int4:
        case OID.int8:
            return { kind: 'number' };
        case OID.float4:
        case OID.float8:
        case OID.numeric:
            return numberJson;
        case OID.date:
        case OID.timestamp:
        case OID.timestamptz:
            return { kind: 'string' };
        case OID.json:
        case OID.jsonb:
            return unknownJson;
        default:
            break;
    }
    if (t.category === 'A' && t.elem !== 0) {
        return { kind: 'array', element: unknownJson };
    }
    if (t.kind === 'c') {
        if (t.columns == null) {
            return unknownJson;
        }
        return objectJson(
            t.columns.map(c => ({
                name: c.name,
                value: orJsonNull(typeJson(cat, c.type, depth + 1), true)
            }))
        );
    }
    if (t.kind === 'p') {
        // record, anyelement: the type of the value itself is not known here.
        return unknownJson;
    }
    if (
        !cat.isBuiltinType(base) &&
        (t.opaque === true || cat.casts.get(base)?.has(OID.json) === true)
    ) {
        // A type of the schema's own or an extension's that has a cast to json: Postgres writes
        // what the cast's function returns.
        return unknownJson;
    }
    if (t.kind === 'e') {
        return { kind: 'string', values: [...t.labels] };
    }
    return { kind: 'string' };
}
