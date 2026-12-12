// A .tssql file as TypeScript sees it: the file itself, with type arguments after each sql tag:
// the row, the parameters, and how many rows there are.
//
//   sql`select id, name from users where id = ${id}`
//   sql<{ id: number; name: string }, [number], "zero-or-one">`select id, name from users where id = ${id}`
//
// Every character of the file maps back verbatim, so hover, completion, rename and go-to-definition
// work in its TypeScript as in any .ts file, and TypeScript checks each `${value}` against the type
// the database gave its parameter. A statement's errors go through `report` (report.ts), each at its
// place in the file and with its kind: a statement that can't be typed at all (no database, too
// many variants) is a failure, which no run of TypeScript should drop.
//
// One SQL mistake makes one error. A statement with an error gets `any` for its row and its
// cardinality (`UNTYPED`), so that the code that uses it adds no errors of its own. When nothing
// can type the project's statements, such as when Postgres refuses the schema files, the reason
// is reported once per file, on its first statement.
import {
    Code,
    SpanMapKind,
    type SpanMapSegment,
    type TransformResult
} from './protocol.ts';
import { report, type Found, type SqlErrors } from './report.ts';
import { scan, type Template, type ValueSlot } from './scan.ts';
import type {
    Cardinality,
    StatementError,
    StatementTypes,
    Typer
} from './typer.ts';
import {
    choicesOf,
    describePicks,
    toFile,
    utf16Offset,
    variants,
    type Variant
} from './variants.ts';

/** Why nothing can type a project's statements, with the code to report it under */
export interface Unavailable {
    unavailable: string;
    code: number;
}

export interface TransformOptions {
    modules: string[];
    maxVariants: number;
    /** What types statements, or why nothing can */
    typer: Typer | Unavailable;
    /** How the statements' errors reach TypeScript */
    sqlErrors: SqlErrors;
}

export function identity(source: string): TransformResult {
    return {
        text: source,
        extension: '.ts',
        mappings: [[0, source.length, 0, source.length, SpanMapKind.Verbatim]]
    };
}

/**
 * The type arguments of a statement whose error the file reports: `any` for its row and how many
 * rows it returns, and values of any type. TypeScript does the same for a module it can't find:
 * its imports are `any`, and the one error is at the import. With `unknown`, each use of the row
 * would be an error too (`'row' is of type 'unknown'`), in every file that uses it, burying the
 * mistake. What `any` costs: where TypeScript drops the SQL error, under `--noCheck` or in a file
 * with `// @ts-nocheck`, nothing else shows it either.
 */
const UNTYPED = '<any, unknown[], any>';

export async function transform(
    source: string,
    options: TransformOptions
): Promise<TransformResult> {
    const scanned = scan(source, options.modules);
    if (!scanned || scanned.roots.length === 0) {
        return identity(source);
    }

    const diagnostics: Found[] = [];
    const insertions: Array<{ at: number; text: string }> = [];
    const assigned = new Set<Template>();
    const roots = new Set(scanned.roots);
    // Row types with notes, declared after the file's last line: see `rowType`
    const noted = new Map<string, string>();
    const alias = (body: string): string => {
        let name = noted.get(body);
        if (name == null) {
            let n = noted.size;
            do {
                name = `__tssql_row_${n++}`;
            } while (source.includes(name));
            noted.set(body, name);
        }
        // Mapped over its own keys, the type reads as its columns wherever TypeScript prints
        // it, not as the alias, and each column keeps its documentation
        return `{ [K in keyof ${name}]: ${name}[K] }`;
    };

    const tagRange = (t: Template): { start: number; length: number } => ({
        start: t.node.start,
        length: t.tagEnd - t.node.start
    });

    const untyped = (t: Template): void => {
        if (!t.typed) {
            insertions.push({ at: t.tagEnd, text: UNTYPED });
        }
    };

    // The reason that nothing types a statement holds for all of them: it is said once, on the
    // file's first statement
    const first = scanned.roots.reduce((a, b) =>
        b.node.start < a.node.start ? b : a
    );
    for (const root of scanned.roots) {
        if ('unavailable' in options.typer) {
            if (root === first) {
                diagnostics.push({
                    messageText: options.typer.unavailable,
                    ...tagRange(root),
                    code: options.typer.code,
                    kind: 'failure'
                });
            }
            untyped(root);
            continue;
        }
        const count = 2 ** choicesOf(root).length;
        if (count > options.maxVariants) {
            diagnostics.push({
                messageText: `This statement has ${count} combinations of optional fragments, more than maxVariants (${options.maxVariants}) allows tssql to check.`,
                ...tagRange(root),
                code: Code.TooManyVariants,
                kind: 'failure'
            });
            untyped(root);
            continue;
        }

        const rows: string[] = [];
        let cardinality: Cardinality | undefined;
        const params = new Map<ValueSlot, string>();
        const failures: Array<{ failure: StatementError; variant: Variant }> =
            [];
        let total = 0;
        for (const variant of variants(root, source)) {
            total++;
            const result = await options.typer.statement(variant.text);
            if (!result.ok) {
                failures.push({ failure: result, variant });
                continue;
            }
            const row = rowType(result, root, diagnostics, alias);
            if (!rows.includes(row)) {
                rows.push(row);
            }
            cardinality = widest(cardinality, result.cardinality);
            variant.values.forEach((slot, i) => {
                if (!params.has(slot)) {
                    params.set(slot, result.params.at(i) ?? 'unknown');
                }
            });
        }
        if (failures.length > 0) {
            diagnostics.push(...placeFailures(failures, total, root, source));
            untyped(root);
            continue;
        }

        const row = rows.join(' | ');
        // A statement has at least one variant, which typed
        const howMany = JSON.stringify(cardinality ?? 'many');
        const assign = (t: Template, isRoot: boolean): void => {
            // A fragment used by several statements takes its types from the first; a statement used
            // as a subquery types itself.
            if (assigned.has(t) || (!isRoot && roots.has(t))) {
                return;
            }
            assigned.add(t);
            const slots = t.slots.map(s =>
                s.kind === 'value'
                    ? (params.get(s) ?? 'unknown')
                    : `ReturnType<typeof ${t.local}.fragment>`
            );
            if (!t.typed) {
                insertions.push({
                    at: t.tagEnd,
                    text:
                        t.tag === 'fragment'
                            ? `<[${slots.join(', ')}]>`
                            : isRoot
                              ? `<${row}, [${slots.join(', ')}], ${howMany}>`
                              : `<never, [${slots.join(', ')}]>`
                });
            }
            for (const s of t.slots) {
                if (s.kind === 'fragment') {
                    assign(s.template, false);
                }
                if (s.kind === 'choice') {
                    s.arms.forEach(a => assign(a, false));
                }
            }
        };
        assign(root, true);
    }

    return report(
        splice(source, insertions, noted),
        diagnostics,
        options.sqlErrors
    );
}

/**
 * How many rows a statement returns whose variants return `a` or `b` rows: the fewest and the
 * most of either. Exactly one and none, say, make none or one.
 */
function widest(a: Cardinality | undefined, b: Cardinality): Cardinality {
    if (a == null || a === b) {
        return b;
    }
    return a === 'many' || b === 'many' ? 'many' : 'zero-or-one';
}

/**
 * The file with the type arguments spliced in, each stretch of it between them mapped verbatim,
 * and the row types that have notes declared after its last line.
 */
function splice(
    source: string,
    insertions: Array<{ at: number; text: string }>,
    noted: Map<string, string>
): { text: string; mappings: SpanMapSegment[] } {
    insertions.sort((a, b) => a.at - b.at);
    let text = '';
    let from = 0;
    const mappings: SpanMapSegment[] = [];
    for (const insertion of insertions) {
        mappings.push([
            text.length,
            insertion.at - from,
            from,
            insertion.at - from,
            SpanMapKind.Verbatim
        ]);
        text += source.slice(from, insertion.at) + insertion.text;
        from = insertion.at;
    }
    mappings.push([
        text.length,
        source.length - from,
        from,
        source.length - from,
        SpanMapKind.Verbatim
    ]);
    text += source.slice(from);
    for (const [body, name] of noted) {
        text += `\ntype ${name} = ${body};`;
    }
    return { text, mappings };
}

const ident = (name: string): string =>
    /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);

/**
 * A JSDoc comment on one line, which nothing in the text can end early or turn into a tag: an
 * `@` after a space would start one (`../node_modules/@acme/db/schema.sql` in a note), and
 * doesn't after a word joiner, which shows as nothing
 */
const doc = (text: string): string =>
    `/** ${text.replaceAll('*/', '*\\/').replaceAll(/\s+/g, ' ').replaceAll('@', '\u2060@')} */`;

/** `{ id: number; name: string }`, or `never` for a statement that returns no rows. */
function rowType(
    result: StatementTypes,
    root: Template,
    diagnostics: Found[],
    alias: (body: string) => string
): string {
    if (result.columns.length === 0) {
        return 'never';
    }
    const byName = new Map<string, string>();
    for (const c of result.columns) {
        if (
            byName.has(c.name) &&
            !diagnostics.some(
                d =>
                    d.start === root.node.start &&
                    d.messageText.includes(`'${c.name}'`)
            )
        ) {
            diagnostics.push({
                messageText: `The column '${c.name}' appears more than once; a row object keeps only the last one. Give the others an alias.`,
                start: root.node.start,
                length: root.tagEnd - root.node.start,
                code: Code.Database,
                kind: 'semantic'
            });
        }
        // Delete first, so the last one also takes the last place, as in the row object. A note
        // is the column's documentation, which hovering it shows, and which declarations that
        // print the row type leave out. It starts a line: after `{` or `;` on the same line, it
        // would be their trailing comment, not the column's. So a row type with a note is
        // declared after the file's last line, where its line breaks move nothing: in the
        // statement, they would put the template below the line that a `// @ts-expect-error`
        // above the statement covers.
        byName.delete(c.name);
        byName.set(
            c.name,
            `${c.note == null ? '' : `\n${doc(c.note)}\n`}${ident(c.name)}: ${c.type}`
        );
    }
    const body = `{ ${[...byName.values()].join('; ')} }`;
    return result.columns.some(c => c.note != null) ? alias(body) : body;
}

/** One diagnostic per distinct error; one that only some variants hit says which. */
const NAME = /[\w$."]+/y;

/** The length of the name at an offset of the file, matched in place, without a copy of the rest */
function nameLength(source: string, start: number): number {
    NAME.lastIndex = start;
    return NAME.exec(source)?.[0].length ?? 0;
}

function placeFailures(
    failures: Array<{ failure: StatementError; variant: Variant }>,
    total: number,
    root: Template,
    source: string
): Found[] {
    const groups = new Map<
        string,
        {
            diagnostic: Found;
            hint?: string;
            variant: Variant;
            count: number;
        }
    >();
    for (const { failure, variant } of failures) {
        let start = root.node.start;
        let length = root.tagEnd - root.node.start;
        // "$2" in a message is the second value of this variant; name it as it is written.
        const valueOf = (n: number): ValueSlot | undefined =>
            n >= 1 ? variant.values.at(n - 1) : undefined;
        const written = (slot: ValueSlot): string => {
            const s = source
                .slice(slot.node.start, slot.node.end)
                .replaceAll(/\s+/g, ' ');
            return `\${${s.length > 40 ? s.slice(0, 39) + '…' : s}}`;
        };
        const message = failure.message.replaceAll(/\$(\d+)/g, (m, n) => {
            const slot = valueOf(Number(n));
            return slot ? written(slot) : m;
        });
        const placed = failure.position
            ? toFile(variant, utf16Offset(variant.text, failure.position - 1))
            : undefined;
        const value =
            placed?.value ??
            (() => {
                const n = /\$(\d+)/.exec(failure.message)?.[1];
                return n ? valueOf(Number(n)) : undefined;
            })();
        if (value) {
            start = value.node.start;
            length = value.node.end - value.node.start;
        } else if (placed) {
            start = placed.start;
            length = Math.max(1, nameLength(source, start));
        }
        const key = `${start}:${length}:${message}`;
        const group = groups.get(key);
        if (group) {
            group.count++;
        } else {
            groups.set(key, {
                diagnostic: {
                    messageText: message,
                    start,
                    length,
                    code: Code.Database,
                    kind: failure.kind
                },
                ...(failure.hint && { hint: failure.hint }),
                variant,
                count: 1
            });
        }
    }
    return [...groups.values()].map(({ diagnostic, hint, variant, count }) => {
        const where =
            count === total ? '' : ` (${describePicks(variant, source)})`;
        diagnostic.messageText += `${where}${hint ? `. ${hint}` : ''}`;
        return diagnostic;
    });
}
