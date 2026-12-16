// A statement with optional fragments is several statements: one per path through its choices.
// A path takes one arm of each choice that it meets, and meets only the choices in the arms that
// it takes, so a choice inside an arm that isn't taken makes no variant of its own. A choice that a
// path meets twice, through a fragment that it uses twice, takes the same arm both times, as at run
// time, where a `const` fragment is built once. Two choices written alike are still two choices.
// Each variant is the SQL text the runtime would build for it, with `$n` for each value, and a map
// from that text back to the file, which places the database's errors.
//
// The paths are found by walking the statement, which branches only at a choice that the path meets
// for the first time, and stops at the path after `limit`. So a statement with too many paths is
// refused after `limit + 1` walks, before any variant is rendered or typed. Those walks render no
// text, and go through a fragment that the statement uses many times once: its choices take the
// same arms at each use, so it meets nothing new again. The same walk renders each variant, as
// `transform` types it, through every use of each fragment.
import type { ChoiceSlot, Template, ValueSlot } from './scan.ts';

/** A run of the statement's text and where it came from in the file. */
export interface Segment {
    at: number;
    length: number;
    orig: number;
    value?: ValueSlot;
}

/** The arm that a path takes at each choice it meets, in the order that it meets them */
export type Path = Map<ChoiceSlot, 0 | 1>;

export interface Variant {
    /** The choices that the variant meets, and no other */
    picks: Path;
    text: string;
    segments: Segment[];
    /** The value behind each `$n`, `$1` first. */
    values: ValueSlot[];
}

/** What a walk does at each piece of a statement that its path goes through */
interface Visit {
    /** Whether to go through a template, which a walk that only meets choices needs to once */
    enter(t: Template): boolean;
    quasi(range: { start: number; end: number }): void;
    value(slot: ValueSlot): void;
    /** The arm that the path takes at a choice */
    arm(choice: ChoiceSlot): 0 | 1;
}

/** Goes through a template along one path, in the order of its text */
function walk(t: Template, visit: Visit): void {
    if (!visit.enter(t)) {
        return;
    }
    t.quasis.forEach((q, i) => {
        visit.quasi(q);
        const slot = t.slots.at(i);
        if (slot?.kind === 'value') {
            visit.value(slot);
        } else if (slot?.kind === 'fragment') {
            walk(slot.template, visit);
        } else if (slot) {
            walk(slot.arms[visit.arm(slot)], visit);
        }
    });
}

const nothing = (): void => {};

/**
 * The path that takes the arms of `prefix`, and the first arm of each choice that it meets after
 * them. `prefix` holds the first choices that the path meets, in the order that it meets them.
 */
function follow(root: Template, prefix: Path): Path {
    const path: Path = new Map(prefix);
    const entered = new Set<Template>();
    walk(root, {
        enter(t) {
            const first = !entered.has(t);
            entered.add(t);
            return first;
        },
        quasi: nothing,
        value: nothing,
        arm(choice) {
            const arm = path.get(choice);
            if (arm != null) {
                return arm;
            }
            path.set(choice, 0);
            return 0;
        }
    });
    return path;
}

/**
 * Where the path after `path` starts, depth first: the last choice that took its first arm takes
 * the second, after the same arms as before it. Nothing after the path that took the second arm of
 * every choice it met.
 */
function nextPrefix(path: Path): Path | undefined {
    const met = [...path];
    let last = met.length - 1;
    while (last >= 0 && met[last][1] === 1) {
        last--;
    }
    if (last < 0) {
        return undefined;
    }
    return new Map([...met.slice(0, last), [met[last][0], 1]]);
}

/**
 * Every path through a statement's choices, or `undefined` where it has more than `limit`. They
 * come in the order of `byFirstCombination`.
 */
export function paths(root: Template, limit: number): Path[] | undefined {
    const found: Path[] = [];
    for (let prefix: Path | undefined = new Map(); prefix;) {
        const path = follow(root, prefix);
        found.push(path);
        if (found.length > limit) {
            return undefined;
        }
        prefix = nextPrefix(path);
    }
    return byFirstCombination(root, found);
}

/** Every choice that the statement may make, once each, outermost first. */
export function choicesOf(root: Template): ChoiceSlot[] {
    const out: ChoiceSlot[] = [];
    const seen = new Set<Template>();
    const visit = (t: Template): void => {
        if (seen.has(t)) {
            return;
        }
        seen.add(t);
        for (const slot of t.slots) {
            if (slot.kind === 'fragment') {
                visit(slot.template);
            }
            if (slot.kind === 'choice') {
                if (!out.includes(slot)) {
                    out.push(slot);
                }
                slot.arms.forEach(visit);
            }
        }
    };
    visit(root);
    return out;
}

/**
 * The paths, sorted in place, in the order in which the mapper's earlier enumeration first reached
 * each. It counted through every combination of every choice, with the first of `choicesOf` for its
 * lowest bit and the second arm for 1, so a path first came up in the combination that takes the
 * first arm of each choice that the path doesn't meet. `transform` writes the union of the rows in
 * the order of the variants, and names the first variant that has an error, so this order keeps
 * what it wrote for a statement that it typed before.
 */
function byFirstCombination(root: Template, found: Path[]): Path[] {
    const choices = choicesOf(root);
    const combinations = new Map<Path, bigint>();
    for (const path of found) {
        let combination = 0n;
        for (const [i, choice] of choices.entries()) {
            if (path.get(choice) === 1) {
                combination |= 1n << BigInt(i);
            }
        }
        combinations.set(path, combination);
    }

    const of = (path: Path): bigint => combinations.get(path) ?? 0n;
    // A difference too large for a number is still one of its sign
    return found.sort((a, b) => Number(of(a) - of(b)));
}

/** The variant along a path, which takes the first arm of each choice that the path doesn't name */
export function render(root: Template, source: string, path: Path): Variant {
    let text = '';
    const segments: Segment[] = [];
    const values: ValueSlot[] = [];
    const picks: Path = new Map();
    const push = (chunk: string, orig: number, value?: ValueSlot): void => {
        if (!chunk) {
            return;
        }
        segments.push({
            at: text.length,
            length: chunk.length,
            orig,
            ...(value && { value })
        });
        text += chunk;
    };

    walk(root, {
        enter: () => true,
        quasi(q) {
            unescapeTemplate(source.slice(q.start, q.end), q.start, push);
        },
        value(slot) {
            values.push(slot);
            push(`$${values.length}`, slot.node.start, slot);
        },
        arm(choice) {
            const arm = path.get(choice) ?? 0;
            picks.set(choice, arm);
            return arm;
        }
    });
    return { picks, text, segments, values };
}

/**
 * The text of a template as the runtime reads it (tssql's `text()`): raw, except that "\`" and
 * "\$" stand for "`" and "$". `push` receives each run with its offset in the file.
 */
export function unescapeTemplate(
    raw: string,
    start: number,
    push: (chunk: string, orig: number) => void
): void {
    let last = 0;
    for (const m of raw.matchAll(/\\([`$])/g)) {
        push(raw.slice(last, m.index), start + last);
        push(m[1], start + m.index + 1);
        last = m.index + 2;
    }
    push(raw.slice(last), start + last);
}

/** The file offset of an offset into a variant's text. */
export function toFile(
    variant: Variant,
    at: number
): { start: number; value?: ValueSlot } {
    const s =
        variant.segments.find(g => at >= g.at && at < g.at + g.length) ??
        variant.segments.at(-1);
    if (!s) {
        return { start: 0 };
    }
    if (s.value) {
        return { start: s.value.node.start, value: s.value };
    }
    return { start: s.orig + Math.min(at - s.at, s.length) };
}

/**
 * "when `opts.search` is false", for a message about one variant of several. It names the choices
 * that the variant meets, in the order of its text.
 */
export function describePicks(variant: Variant, source: string): string {
    const parts = [...variant.picks].map(([choice, arm]) => {
        const test = source
            .slice(choice.test.start, choice.test.end)
            .replaceAll(/\s+/g, ' ');
        return `\`${test.length > 40 ? test.slice(0, 39) + '…' : test}\` is ${arm === 0 ? 'truthy' : 'falsy'}`;
    });
    return parts.length > 0 ? `when ${parts.join(' and ')}` : '';
}

/**
 * The UTF-16 offset of the character at index `characters` of a text:
 * Postgres places errors in characters, and a character outside the Basic
 * Multilingual Plane is two UTF-16 units
 */
export function utf16Offset(text: string, characters: number): number {
    let offset = 0;
    for (let i = 0; i < characters && offset < text.length; i++) {
        offset += (text.codePointAt(offset) ?? 0) > 0xff_ff ? 2 : 1;
    }
    return offset;
}
