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
    // A record converts to a composite type (can_coerce_type); whether its fields fit is for the
    // conversion to check.
    if (from === OID.record && cat.type(cat.baseType(to))?.kind === 'c') {
        return true;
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
    // Arrays convert element-wise, but for int2vector and oidvector (find_coercion_pathway).
    if (
        cat.isArray(fromBase) &&
        cat.isArray(toBase) &&
        toBase !== OID.int2vector &&
        toBase !== OID.oidvector
    ) {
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

/**
 * Whether an explicit CAST can convert: any pg_cast entry, I/O conversion to or from a string
 * type, arrays element by element. Row and composite casts are left open.
 */
export function canCast(cat: StaticCatalog, from: number, to: number): boolean {
    if (canCoerce(cat, from, to, true)) {
        return true;
    }
    const f = cat.baseType(from);
    const t = cat.baseType(to);
    if (cat.casts.get(f)?.get(t) !== undefined) {
        return true;
    }
    const ft = cat.type(f);
    const tt = cat.type(t);
    if (ft === undefined || tt === undefined) {
        return true;
    }
    if (ft.category === 'S' || tt.category === 'S') {
        return true;
    }
    if (ft.kind === 'c' || tt.kind === 'c' || f === OID.record) {
        return true;
    }
    if (cat.isArray(f) && cat.isArray(t)) {
        return canCast(cat, cat.elementOf(f), cat.elementOf(t));
    }
    return false;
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

/** select_common_type's failure: which input did not fit, and whether its category differed. */
export class CommonTypeError extends ResolveError {
    readonly from: number;
    readonly to: number;
    readonly index: number;
    readonly matched: boolean;

    constructor(from: number, to: number, index: number, matched: boolean) {
        super(matched ? 'types cannot be matched' : 'could not convert type');
        this.from = from;
        this.to = to;
        this.index = index;
        this.matched = matched;
    }
}

/** select_common_type: the type UNION, CASE, COALESCE, ARRAY[] and VALUES columns resolve to. */
export function commonType(cat: StaticCatalog, types: number[]): number {
    const first = types[0];
    // All the same type, domains included, keeps that type; otherwise domains count as their base.
    if (
        first !== undefined &&
        first !== OID.unknown &&
        types.every(t => t === first)
    ) {
        return first;
    }
    const known = types
        .map((t, index) => ({ base: cat.baseType(t), index }))
        .filter((_, index) => types[index] !== OID.unknown);
    const head = known[0];
    if (head === undefined) {
        return OID.text;
    }
    let candidate = head.base;
    let category = cat.type(candidate)?.category;
    for (const { base: next, index } of known.slice(1)) {
        if (next === candidate) {
            continue;
        }
        const nextCategory = cat.type(next)?.category;
        if (nextCategory !== category) {
            throw new CommonTypeError(candidate, next, index, true);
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
    for (const { base: t, index } of known) {
        if (!canCoerce(cat, t, candidate)) {
            throw new CommonTypeError(t, candidate, index, false);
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
        if (n < args.length) {
            // A VARIADIC parameter takes at least one argument.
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
    if (binaryOperator) {
        // binary_oper_exact: a domain is looked through to its base type.
        const based = probe.map(t => cat.baseType(t));
        const viaBase = candidates.filter(c =>
            c.args.every((a, i) => a === based[i])
        );
        if (
            based.some((t, i) => t !== probe[i]) &&
            viaBase.length === 1 &&
            viaBase[0] !== undefined
        ) {
            return viaBase[0];
        }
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

/** What a call's polymorphic arguments bind each family to. */
interface Binding {
    element?: number;
    range?: number;
    multirange?: number;
    compatible?: number;
    compatibleRange?: number;
    compatibleMultirange?: number;
}

/**
 * enforce_generic_type_consistency: the anyelement family must agree on one element type, which
 * arrays give through their element and ranges through their subtype; the anycompatible family
 * must have a common type, which a compatible range fixes to its subtype. Throws ResolveError
 * where they cannot agree.
 */
function bind(cat: StaticCatalog, args: number[], inputs: number[]): Binding {
    const elements: number[] = [];
    const compatible: number[] = [];
    const b: Binding = {};
    const same = (have: number | undefined, t: number): number => {
        if (have !== undefined && have !== t) {
            throw new ResolveError('inconsistent polymorphic arguments');
        }
        return t;
    };
    for (const [i, a] of args.entries()) {
        const input = inputs[i] ?? OID.unknown;
        if (input === OID.unknown || !polymorphic.has(a)) {
            continue;
        }
        // anyelement and anycompatible take a domain as it is; arrays and ranges count as their
        // base type.
        const t = cat.baseType(input);
        switch (a) {
            case OID.anyelement:
            case OID.anynonarray:
            case OID.anyenum:
                elements.push(input);
                break;
            case OID.anyarray:
                elements.push(cat.elementOf(t));
                break;
            case OID.anyrange:
                b.range = same(b.range, t);
                elements.push(cat.rangeSubtype(t));
                break;
            case OID.anymultirange: {
                b.multirange = same(b.multirange, t);
                const range = cat.rangePartner(t);
                if (range !== undefined) {
                    b.range = same(b.range, range);
                }
                elements.push(cat.rangeSubtype(t));
                break;
            }
            case OID.anycompatible:
            case OID.anycompatiblenonarray:
                compatible.push(input);
                break;
            case OID.anycompatiblearray:
                compatible.push(cat.elementOf(t));
                break;
            case OID.anycompatiblerange:
                b.compatibleRange = same(b.compatibleRange, t);
                break;
            case OID.anycompatiblemultirange: {
                b.compatibleMultirange = same(b.compatibleMultirange, t);
                const range = cat.rangePartner(t);
                if (range !== undefined) {
                    b.compatibleRange = same(b.compatibleRange, range);
                }
                break;
            }
            default:
                break;
        }
    }
    for (const e of elements) {
        if (e === 0) {
            throw new ResolveError('inconsistent polymorphic arguments');
        }
        b.element = same(b.element, e);
    }
    if (b.range !== undefined) {
        b.multirange ??= cat.rangePartner(b.range);
    }
    if (b.compatibleRange !== undefined) {
        b.compatibleMultirange ??= cat.rangePartner(b.compatibleRange);
        // A compatible range fixes the common type to its subtype.
        const subtype = cat.rangeSubtype(b.compatibleRange);
        for (const t of compatible) {
            if (!canCoerce(cat, t, subtype)) {
                throw new ResolveError('inconsistent polymorphic arguments');
            }
        }
        b.compatible = subtype;
    } else if (compatible.length > 0) {
        b.compatible = commonType(cat, compatible);
    }
    return b;
}

function polymorphicConsistent(
    cat: StaticCatalog,
    args: number[],
    inputs: number[]
): boolean {
    try {
        bind(cat, args, inputs);
        return true;
    } catch (e) {
        if (e instanceof ResolveError) {
            return false;
        }
        throw e;
    }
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
    const b = bind(cat, args, inputs);
    const unknown = (): never => {
        throw new ResolveError(
            'could not determine polymorphic type because input has type unknown'
        );
    };
    const element = (): number => b.element ?? unknown();
    const compatible = (): number => b.compatible ?? OID.text;
    const concrete = (a: number): number => {
        switch (a) {
            case OID.anyelement:
            case OID.anynonarray:
            case OID.anyenum:
                return element();
            case OID.anyarray:
                return cat.arrayOf(element());
            case OID.anyrange:
                return b.range ?? rangeOf(cat, b.element) ?? unknown();
            case OID.anymultirange:
                return (
                    b.multirange ??
                    cat.rangePartner(rangeOf(cat, b.element) ?? 0) ??
                    unknown()
                );
            case OID.anycompatible:
            case OID.anycompatiblenonarray:
                return compatible();
            case OID.anycompatiblearray:
                return cat.arrayOf(compatible());
            case OID.anycompatiblerange:
                return b.compatibleRange ?? unknown();
            case OID.anycompatiblemultirange:
                return b.compatibleMultirange ?? unknown();
            default:
                return a;
        }
    };
    return { args: args.map(concrete), ret: concrete(ret) };
}

function rangeOf(
    cat: StaticCatalog,
    element: number | undefined
): number | undefined {
    return element === undefined ? undefined : cat.rangeOver(element);
}
