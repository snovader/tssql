// Postgres' type resolution rules, after "Type Conversion" in its manual and parse_func.c /
// parse_coerce.c: which coercions are implicit, the common type of UNION, CASE and COALESCE
// branches, and how a function or operator call picks one of its overloads. These run over the
// catalog's real pg_cast, pg_proc and pg_operator rows, so they give Postgres' answers wherever
// the simplifications noted below do not matter.
import { OID, type StaticCatalog } from './catalog.ts';

const polymorphic = new Set<number>([
    OID.anyelement,
    OID.anyarray,
    OID.anynonarray,
    OID.anyenum,
    OID.anyrange,
    OID.anymultirange,
    OID.anycompatible,
    OID.anycompatiblearray,
    OID.anycompatiblenonarray,
    OID.anycompatiblerange,
    OID.anycompatiblemultirange
]);
const compatibleFamily = new Set<number>([
    OID.anycompatible,
    OID.anycompatiblearray,
    OID.anycompatiblenonarray,
    OID.anycompatiblerange,
    OID.anycompatiblemultirange
]);

export function isPolymorphic(oid: number): boolean {
    return polymorphic.has(oid);
}

/**
 * Can a value of type `from` become a `to` without a cast written out? (`assignment` for INSERT
 * and UPDATE.)
 */
export function canCoerce(
    cat: StaticCatalog,
    from: number,
    to: number,
    assignment = false
): boolean {
    if (from === to || to === OID.any || from === OID.unknown) {
        return true;
    }
    if (polymorphic.has(to)) {
        return fitsPolymorphic(cat, from, to);
    }
    if (to === OID.record) {
        return (
            cat.type(cat.baseType(from))?.kind === 'c' || from === OID.record
        );
    }
    const fromBase = cat.baseType(from);
    const toBase = cat.baseType(to);
    if (fromBase === toBase) {
        return true;
    }
    const context = cat.casts.get(fromBase)?.get(toBase);
    if (context === 'i' || (assignment && context === 'a')) {
        return true;
    }
    if (cat.isArray(fromBase) && cat.isArray(toBase)) {
        return canCoerce(
            cat,
            cat.elementOf(fromBase),
            cat.elementOf(toBase),
            assignment
        );
    }
    // Assignment converts anything to a string type through its text form.
    return assignment && cat.type(toBase)?.category === 'S';
}

function fitsPolymorphic(
    cat: StaticCatalog,
    from: number,
    to: number
): boolean {
    const t = cat.type(cat.baseType(from));
    if (t === undefined) {
        return false;
    }
    const isArray = t.category === 'A' && t.elem !== 0;
    switch (to) {
        case OID.anyelement:
        case OID.anycompatible:
            return true;
        case OID.anyarray:
        case OID.anycompatiblearray:
            return isArray;
        case OID.anynonarray:
        case OID.anycompatiblenonarray:
            return !isArray;
        case OID.anyenum:
            return t.kind === 'e';
        case OID.anyrange:
        case OID.anycompatiblerange:
            return t.kind === 'r';
        case OID.anymultirange:
        case OID.anycompatiblemultirange:
            return t.kind === 'm';
        default:
            return false;
    }
}

export class ResolveError extends Error {}

/** select_common_type: the type UNION, CASE, COALESCE, ARRAY[] and VALUES columns resolve to. */
export function commonType(
    cat: StaticCatalog,
    types: number[],
    context: string
): number {
    const first = types[0];
    // All the same type, domains included, keeps that type; otherwise domains count as their base.
    if (
        first !== undefined &&
        first !== OID.unknown &&
        types.every(t => t === first)
    ) {
        return first;
    }
    const bases = types
        .filter(t => t !== OID.unknown)
        .map(t => cat.baseType(t));
    let candidate = bases[0];
    if (candidate === undefined) {
        return OID.text;
    }
    let category = cat.type(candidate)?.category;
    for (const next of bases.slice(1)) {
        if (next === candidate) {
            continue;
        }
        const nextCategory = cat.type(next)?.category;
        if (nextCategory !== category) {
            throw new ResolveError(
                `${context} types ${cat.typeName(candidate)} and ${cat.typeName(next)} cannot be matched`
            );
        }
        const preferred = cat.type(candidate)?.preferred ?? false;
        if (
            !preferred &&
            canCoerce(cat, candidate, next) &&
            !canCoerce(cat, next, candidate)
        ) {
            candidate = next;
            category = nextCategory;
        }
    }
    for (const t of bases) {
        if (!canCoerce(cat, t, candidate)) {
            throw new ResolveError(
                `${context} could not convert type ${cat.typeName(t)} to ${cat.typeName(candidate)}`
            );
        }
    }
    return candidate;
}

export interface Candidate<S = unknown> {
    args: number[];
    ret: number;
    source: S;
}

/**
 * The argument lists a function's overload accepts for `n` arguments: defaults dropped, VARIADIC
 * spread.
 */
export function expandArgs(
    args: number[],
    ndefaults: number,
    variadic: number,
    n: number
): number[] | undefined {
    if (variadic !== 0) {
        const fixed = args.slice(0, -1);
        if (n < fixed.length) {
            return undefined;
        }
        // VARIADIC "any" takes anything; otherwise each extra argument is the element type.
        return [
            ...fixed,
            ...Array.from({ length: n - fixed.length }, () => variadic)
        ];
    }
    if (n === args.length) {
        return args;
    }
    if (n < args.length && n >= args.length - ndefaults) {
        return args.slice(0, n);
    }
    return undefined;
}

/**
 * func_select_candidate and its preliminaries: an exact match, then the candidates every input can
 * be coerced to, then the most exact matches, then preferred types, then rules for unknown inputs.
 * Returns the chosen candidate, or throws as Postgres does: no candidate, or more than one.
 */
export function selectCandidate<S>(
    cat: StaticCatalog,
    candidates: Array<Candidate<S>>,
    inputs: number[],
    binaryOperator = false
): Candidate<S> {
    if (candidates.length === 0) {
        throw new ResolveError('none');
    }
    // An exact match; for a binary operator, an unknown side is taken to be the other side's type.
    let probe = inputs;
    const [l, r] = inputs;
    if (binaryOperator && l !== undefined && r !== undefined) {
        if (l === OID.unknown && r !== OID.unknown) {
            probe = [r, r];
        } else if (r === OID.unknown && l !== OID.unknown) {
            probe = [l, l];
        }
    }
    const exact = candidates.filter(c =>
        c.args.every((a, i) => a === probe[i])
    );
    if (exact.length === 1 && exact[0] !== undefined) {
        return exact[0];
    }

    let list = candidates.filter(
        c =>
            c.args.every((a, i) =>
                canCoerce(cat, inputs[i] ?? OID.unknown, a)
            ) && polymorphicConsistent(cat, c.args, inputs)
    );
    if (list.length === 0) {
        throw new ResolveError('none');
    }
    if (list.length === 1 && list[0] !== undefined) {
        return list[0];
    }

    const base = inputs.map(t => (t === OID.unknown ? t : cat.baseType(t)));
    const keepMax = (score: (c: Candidate<S>) => number): void => {
        const scores = list.map(score);
        const best = Math.max(...scores);
        list = list.filter((_, i) => scores[i] === best);
    };
    keepMax(
        c =>
            c.args.filter((a, i) => base[i] !== OID.unknown && a === base[i])
                .length
    );
    if (list.length === 1 && list[0] !== undefined) {
        return list[0];
    }
    keepMax(
        c =>
            c.args.filter((a, i) => {
                const b = base[i] ?? OID.unknown;
                return (
                    b !== OID.unknown &&
                    (a === b || isPreferredIn(cat, cat.type(b)?.category, a))
                );
            }).length
    );
    if (list.length === 1 && list[0] !== undefined) {
        return list[0];
    }

    const unknowns = base.flatMap((t, i) => (t === OID.unknown ? [i] : []));
    if (unknowns.length === 0) {
        throw new ResolveError('ambiguous');
    }
    const slots = unknownSlots(cat, list, unknowns);
    if (slots !== undefined) {
        const kept = list.filter(c =>
            unknowns.every(i => {
                const t = cat.type(c.args[i] ?? OID.unknown);
                const s = slots.get(i);
                return (
                    s !== undefined &&
                    (t?.category ?? 'X') === s.category &&
                    (!s.preferred || (t?.preferred ?? false))
                );
            })
        );
        if (kept.length > 0) {
            list = kept;
        }
        if (list.length === 1 && list[0] !== undefined) {
            return list[0];
        }
    }
    // Last: if every known input has the same type, take the unknowns to be that type too.
    const knownTypes = [...new Set(base.filter(t => t !== OID.unknown))];
    const known = knownTypes[0];
    if (knownTypes.length === 1 && known !== undefined) {
        const assumed = inputs.map(t => (t === OID.unknown ? known : t));
        const kept = list.filter(
            c =>
                unknowns.every(i =>
                    canCoerce(cat, known, c.args[i] ?? OID.unknown)
                ) && polymorphicConsistent(cat, c.args, assumed)
        );
        if (kept.length === 1 && kept[0] !== undefined) {
            return kept[0];
        }
    }
    throw new ResolveError('ambiguous');
}

/**
 * For each unknown input: the string category if any candidate takes one there, else the one
 * category all candidates agree on, and within it the preferred type if any candidate takes it.
 * Undefined when the candidates disagree on a category.
 */
function unknownSlots<S>(
    cat: StaticCatalog,
    list: Array<Candidate<S>>,
    unknowns: number[]
): Map<number, { category: string; preferred: boolean }> | undefined {
    const slots = new Map<number, { category: string; preferred: boolean }>();
    for (const i of unknowns) {
        let category: string | undefined;
        let preferred = false;
        let conflict = false;
        for (const c of list) {
            const t = cat.type(c.args[i] ?? OID.unknown);
            const cc = t?.category ?? 'X';
            const isPref = t?.preferred ?? false;
            if (category === undefined) {
                category = cc;
                preferred = isPref;
            } else if (cc === category) {
                preferred ||= isPref;
            } else if (cc === 'S') {
                category = 'S';
                preferred = isPref;
            } else if (category !== 'S') {
                conflict = true;
            }
        }
        if (category === undefined || (conflict && category !== 'S')) {
            return undefined;
        }
        slots.set(i, { category, preferred });
    }
    return slots;
}

function isPreferredIn(
    cat: StaticCatalog,
    category: string | undefined,
    oid: number
): boolean {
    const t = cat.type(oid);
    return t !== undefined && t.preferred && t.category === category;
}

/**
 * The anyelement family must agree on one type, and the anycompatible family must have a common
 * one.
 */
function polymorphicConsistent(
    cat: StaticCatalog,
    args: number[],
    inputs: number[]
): boolean {
    let element: number | undefined;
    const compatible: number[] = [];
    for (const [i, a] of args.entries()) {
        const input = inputs[i] ?? OID.unknown;
        if (input === OID.unknown || !polymorphic.has(a)) {
            continue;
        }
        const base = cat.baseType(input);
        const elem =
            a === OID.anyarray || a === OID.anycompatiblearray
                ? cat.elementOf(base)
                : a === OID.anyrange || a === OID.anycompatiblerange
                  ? 0
                  : base;
        if (elem === 0) {
            continue;
        }
        if (compatibleFamily.has(a)) {
            compatible.push(elem);
        } else if (element === undefined) {
            element = elem;
        } else if (element !== elem) {
            return false;
        }
    }
    if (compatible.length > 0) {
        try {
            commonType(cat, compatible, 'polymorphic');
        } catch {
            return false;
        }
    }
    return true;
}

/**
 * The concrete argument and result types of a chosen polymorphic candidate. Unknown inputs at
 * polymorphic positions take the family's type; with no known input at all Postgres reports an
 * error, as this does.
 */
export function resolvePolymorphic(
    cat: StaticCatalog,
    args: number[],
    ret: number,
    inputs: number[]
): { args: number[]; ret: number } {
    if (!args.some(a => polymorphic.has(a)) && !polymorphic.has(ret)) {
        return { args, ret };
    }
    let element: number | undefined;
    const compatible: number[] = [];
    for (const [i, a] of args.entries()) {
        const input = inputs[i] ?? OID.unknown;
        if (!polymorphic.has(a) || input === OID.unknown) {
            continue;
        }
        const base = cat.baseType(input);
        const elem =
            a === OID.anyarray || a === OID.anycompatiblearray
                ? cat.elementOf(base)
                : base;
        if (compatibleFamily.has(a)) {
            compatible.push(elem);
        } else {
            element ??= elem;
        }
    }
    const compat =
        compatible.length > 0
            ? commonType(cat, compatible, 'polymorphic')
            : undefined;
    const concrete = (a: number): number => {
        if (!polymorphic.has(a)) {
            return a;
        }
        const e = compatibleFamily.has(a) ? compat : element;
        if (e === undefined) {
            if (a === OID.anycompatible || a === OID.anycompatiblearray) {
                return OID.text;
            }
            throw new ResolveError(
                'could not determine polymorphic type because input has type unknown'
            );
        }
        if (a === OID.anyarray || a === OID.anycompatiblearray) {
            return cat.arrayOf(e);
        }
        return e;
    };
    return { args: args.map(concrete), ret: concrete(ret) };
}
