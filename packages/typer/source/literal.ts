/**
 * Whether an untyped string literal is valid input for the type it converts to: Postgres converts
 * such a literal while it parses the statement, so a bad one fails there, before anything runs.
 * Only what is simple to follow is checked; anything else passes, for Postgres to refuse.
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
        if (special.test(value)) {
            return undefined;
        }
        if (!decimal.test(value)) {
            return syntax;
        }
        const n = Math.abs(Number(value.replaceAll('_', '')));
        // float4in refuses what rounds to infinity: anything from FLT_MAX plus half a step up.
        const limit =
            base === OID.float4 ? 3.402_823_567_797_336_6e38 : Infinity;
        return n === Infinity || n >= limit
            ? `"${value}" is out of range for type ${display(base)}`
            : undefined;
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
    if (base === OID.float4 || base === OID.float8) {
        return undefined;
    }
    if (t.kind === 'r') {
        return rangeError(cat, value, t.subtype ?? 0, display);
    }
    if (t.kind === 'c' && t.columns !== undefined) {
        const fields = recordFields(value);
        return fields === 'malformed' ||
            (fields !== undefined && fields !== t.columns.length)
            ? `malformed record literal: "${value}"`
            : undefined;
    }
    switch (base) {
        case OID.date:
        case OID.time:
        case OID.timetz:
        case OID.timestamp:
        case OID.timestamptz:
            // The input functions name the types their own way.
            return dateTimeError(
                value,
                base,
                `invalid input syntax for type ${
                    (
                        {
                            [OID.time]: 'time',
                            [OID.timetz]: 'time with time zone',
                            [OID.timestamp]: 'timestamp',
                            [OID.timestamptz]: 'timestamp with time zone'
                        } as Record<number, string | undefined>
                    )[base] ?? 'date'
                }: "${value}"`
            );
        case OID.interval:
            return intervalError(value) ? syntax : undefined;
        case OID.inet:
        case OID.cidr:
            return inetError(value) ? syntax : undefined;
        case OID.macaddr:
            return /^[\da-f:.\-\s]*$/iu.test(value) && /[\da-f]/iu.test(value)
                ? undefined
                : syntax;
        case OID.bytea: {
            const hex = /^\\x(.*)$/su.exec(value)?.[1];
            const bad =
                hex === undefined ? undefined : /[^\da-f\s]/iu.exec(hex)?.[0];
            return bad === undefined
                ? undefined
                : `invalid hexadecimal digit: "${bad}"`;
        }
        case OID.bit:
        case OID.varbit: {
            const hex = /^x/iu.test(value);
            const digits = /^[bx]/iu.test(value) ? value.slice(1) : value;
            const bad = (hex ? /[^\da-f]/iu : /[^01]/u).exec(digits)?.[0];
            return bad === undefined
                ? undefined
                : `"${bad}" is not a valid ${hex ? 'hexadecimal' : 'binary'} digit`;
        }
        default:
            return undefined;
    }
}

/**
 * Date and time input. Postgres takes a great many spellings, so only two things are refused:
 * input with no digit that is not one of the special words, and an ISO date or a time of day
 * with a field out of range. Whatever else is wrong with it is left for Postgres to say.
 */
function dateTimeError(
    value: string,
    type: number,
    syntax: string
): string | undefined {
    const v = value.trim().toLowerCase();
    const time = type === OID.time || type === OID.timetz;
    if (!/\d/u.test(v)) {
        const words = time
            ? ['now', 'allballs']
            : [
                  'epoch',
                  'infinity',
                  '-infinity',
                  '+infinity',
                  'now',
                  'today',
                  'tomorrow',
                  'yesterday'
              ];
        return words.includes(v) ? undefined : syntax;
    }
    const range = `date/time field value out of range: "${value}"`;
    const clock = (text: string): boolean => {
        const m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?/u.exec(text);
        if (m === null) {
            return true;
        }
        const [h, min, sec] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
        return (
            min <= 59 &&
            sec <= 60 &&
            (h < 24 || (h === 24 && min === 0 && sec === 0))
        );
    };
    if (time) {
        return clock(v) ? undefined : range;
    }
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t]+(.*))?$/u.exec(v);
    if (m === null) {
        return undefined;
    }
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 31)) {
        return range;
    }
    return type !== OID.date && m[4] !== undefined && !clock(m[4])
        ? range
        : undefined;
}

const intervalUnits = new Set(
    (
        'us usec usecs usecond useconds microsecond microseconds microsecon ' +
        'ms msec msecs msecond mseconds millisecond milliseconds millisecon ' +
        's sec secs second seconds m min mins minute minutes h hr hrs hour hours ' +
        'd day days w week weeks mon mons month months y yr yrs year years ' +
        'decade decades dec decs c cent century centuries mil mils millennium millennia'
    ).split(' ')
);

/** Interval input that Postgres refuses: no digit at all, or one quantity of an unknown unit. */
function intervalError(value: string): boolean {
    const v = value.trim().toLowerCase();
    if (!/\d/u.test(v)) {
        return !['infinity', '-infinity', '+infinity'].includes(v);
    }
    const unit = /^[+-]?\d+(?:\.\d+)?\s+([a-z]+)$/u.exec(v)?.[1];
    return unit !== undefined && !intervalUnits.has(unit);
}

/** inet and cidr input that Postgres refuses: no address at all, or an IPv4 field too large. */
function inetError(value: string): boolean {
    const v = value.trim();
    if (!/[\d:]/u.test(v)) {
        return true;
    }
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:\/(\d+))?$/u.exec(v);
    return (
        m !== null &&
        (m.slice(1, 5).some(octet => Number(octet) > 255) ||
            Number(m[5] ?? 0) > 32)
    );
}

/**
 * A range literal: `empty`, or two bounds in brackets. The bounds are checked as input of the
 * subtype, and against each other where they are plain integers.
 */
function rangeError(
    cat: StaticCatalog,
    value: string,
    subtype: number,
    display: (oid: number) => string
): string | undefined {
    const v = value.trim();
    if (v.toLowerCase() === 'empty') {
        return undefined;
    }
    const malformed = `malformed range literal: "${value}"`;
    const m = /^[[(](.*)[\])]$/su.exec(v);
    const inner = m?.[1];
    if (inner === undefined) {
        return malformed;
    }
    if (/["\\]/u.test(inner)) {
        // Quoted bounds are not followed.
        return undefined;
    }
    const bounds = inner.split(',');
    if (bounds.length !== 2) {
        return malformed;
    }
    for (const bound of bounds) {
        const error =
            bound === ''
                ? undefined
                : literalError(cat, bound, subtype, display);
        if (error !== undefined) {
            return error;
        }
    }
    const [lower, upper] = bounds.map(b => b.trim());
    if (
        lower !== undefined &&
        upper !== undefined &&
        /^[+-]?\d+$/u.test(lower) &&
        /^[+-]?\d+$/u.test(upper) &&
        BigInt(lower) > BigInt(upper)
    ) {
        return 'range lower bound must be less than or equal to range upper bound';
    }
    return undefined;
}

/**
 * How many fields a composite literal has; 'malformed' without its parentheses, and undefined
 * where quoting keeps this from counting.
 */
function recordFields(value: string): number | 'malformed' | undefined {
    const v = value.trim();
    if (!v.startsWith('(') || !v.endsWith(')')) {
        return 'malformed';
    }
    const inner = v.slice(1, -1);
    if (/["\\()]/u.test(inner)) {
        return undefined;
    }
    return inner.split(',').length;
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
