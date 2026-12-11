/**
 * Whether an untyped string literal is valid input for the type it converts to: Postgres converts
 * such a literal while it parses the statement, so a bad one fails there, before anything runs.
 * Only types whose input syntax is simple to follow are checked; for the rest anything passes.
 */

import { OID, type StaticCatalog } from './catalog.ts';

const integer =
    /^\s*[+-]?(?:\d(?:_?\d)*|0[xX](?:_?[\da-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+)\s*$/u;
const decimal =
    /^\s*[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d+)?\s*$/u;
const special = /^\s*(?:[+-]?(?:infinity|inf)|nan)\s*$/iu;
/** string_to_uuid: 32 hex digits, a hyphen allowed after any group of four, in braces or not. */
const uuid =
    /^(?:[\da-f]{4}(?:-?[\da-f]{4}){7}|\{[\da-f]{4}(?:-?[\da-f]{4}){7}\})$/iu;

const integerRanges: Record<number, [bigint, bigint]> = {
    [OID.int2]: [-32_768n, 32_767n],
    [OID.int4]: [-2_147_483_648n, 2_147_483_647n],
    [OID.int8]: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n]
};

/** The error Postgres reports for `value` as input to `target`, if it reports one. */
export function literalError(
    cat: StaticCatalog,
    value: string,
    target: number,
    display: (oid: number) => string
): string | undefined {
    const base = cat.baseType(target);
    const t = cat.type(base);
    if (t === undefined) {
        return undefined;
    }
    if (t.kind === 'e') {
        return t.labels.includes(value)
            ? undefined
            : `invalid input value for enum ${display(base)}: "${value}"`;
    }
    if (
        cat.isArray(base) &&
        base !== OID.int2vector &&
        base !== OID.oidvector
    ) {
        const items = arrayItems(value);
        if (items === 'malformed') {
            return `malformed array literal: "${value}"`;
        }
        for (const item of items ?? []) {
            const error = literalError(cat, item, t.elem, display);
            if (error !== undefined) {
                return error;
            }
        }
        return undefined;
    }
    const syntax = `invalid input syntax for type ${display(base)}: "${value}"`;
    const range = integerRanges[base];
    if (range !== undefined) {
        if (!integer.test(value)) {
            return syntax;
        }
        const digits = value.trim().replaceAll('_', '');
        if (/^[+-]?\d+$/u.test(digits)) {
            const n = BigInt(digits);
            if (n < range[0] || n > range[1]) {
                return `value "${value}" is out of range for type ${display(base)}`;
            }
        }
        return undefined;
    }
    if (base === OID.numeric) {
        // numeric takes 0x, 0o and 0b integers too (Postgres 16).
        return decimal.test(value) || integer.test(value) || special.test(value)
            ? undefined
            : syntax;
    }
    if (base === OID.float4 || base === OID.float8) {
        return decimal.test(value) || special.test(value) ? undefined : syntax;
    }
    if (base === OID.uuid) {
        return uuid.test(value) ? undefined : syntax;
    }
    if (base === OID.json || base === OID.jsonb) {
        try {
            JSON.parse(value);
            return undefined;
        } catch {
            return 'invalid input syntax for type json';
        }
    }
    if (base === OID.bool) {
        return isBoolean(value) ? undefined : syntax;
    }
    return undefined;
}

/** parse_bool: a prefix of true, false, yes or no, on, off, 1 or 0. */
function isBoolean(value: string): boolean {
    const v = value.trim().toLowerCase();
    if (v === '') {
        return false;
    }
    if (v === '1' || v === '0') {
        return true;
    }
    if (v.startsWith('o')) {
        return v.length >= 2 && ('on'.startsWith(v) || 'off'.startsWith(v));
    }
    return ['true', 'false', 'yes', 'no'].some(w => w.startsWith(v));
}

/**
 * An array literal's elements, leaving out NULLs; 'malformed' where Postgres would say so, and
 * undefined where this does not follow the literal (nested arrays, dimension decorations).
 */
function arrayItems(value: string): string[] | 'malformed' | undefined {
    const v = value.trim();
    if (v.startsWith('[')) {
        return undefined;
    }
    if (!v.startsWith('{') || !v.endsWith('}')) {
        return 'malformed';
    }
    const inner = v.slice(1, -1);
    if (inner.includes('{') || inner.includes('}')) {
        return undefined;
    }
    if (inner.trim() === '') {
        return [];
    }
    const items: string[] = [];
    let current = '';
    let quoted = false;
    let wasQuoted = false;
    for (let i = 0; i < inner.length; i++) {
        const c = inner[i] ?? '';
        if (c === '\\') {
            current += inner[i + 1] ?? '';
            i++;
        } else if (c === '"') {
            quoted = !quoted;
            wasQuoted = true;
        } else if (c === ',' && !quoted) {
            push();
        } else {
            current += c;
        }
    }
    if (quoted) {
        return 'malformed';
    }
    push();
    return items;

    function push(): void {
        const item = wasQuoted ? current : current.trim();
        if (wasQuoted || item.toUpperCase() !== 'NULL') {
            items.push(item);
        }
        current = '';
        wasQuoted = false;
    }
}
