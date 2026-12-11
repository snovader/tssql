// A statement with optional fragments is several statements: one per combination of choices.
// Each variant is the SQL text the runtime would build for it, with `$n` for each value, and a
// map from that text back to the file, which places the database's errors.
import type { ChoiceSlot, Template, ValueSlot } from './scan.ts';

/** A run of the statement's text and where it came from in the file. */
export interface Segment {
    at: number;
    length: number;
    orig: number;
    value?: ValueSlot;
}

export interface Variant {
    picks: Map<ChoiceSlot, 0 | 1>;
    text: string;
    segments: Segment[];
    /** The value behind each `$n`, `$1` first. */
    values: ValueSlot[];
}

/** Every choice the statement makes, once each, outermost first. */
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

export function* variants(root: Template, source: string): Generator<Variant> {
    const choices = choicesOf(root);
    for (let n = 0; n < 2 ** choices.length; n++) {
        const picks = new Map(
            choices.map((c, i) => [c, ((n >> i) & 1) as 0 | 1])
        );
        yield render(root, source, picks);
    }
}

export function render(
    root: Template,
    source: string,
    picks: Map<ChoiceSlot, 0 | 1>
): Variant {
    let text = '';
    const segments: Segment[] = [];
    const values: ValueSlot[] = [];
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
    const emit = (t: Template): void => {
        t.quasis.forEach((q, i) => {
            unescapeTemplate(source.slice(q.start, q.end), q.start, push);
            const slot = t.slots.at(i);
            if (!slot) {
                return;
            }
            if (slot.kind === 'value') {
                values.push(slot);
                push(`$${values.length}`, slot.node.start, slot);
            } else if (slot.kind === 'fragment') {
                emit(slot.template);
            } else {
                emit(slot.arms[picks.get(slot) ?? 0]);
            }
        });
    };
    emit(root);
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

/** "when `opts.search` is false", for a message about one variant of several. */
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
