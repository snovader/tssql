// A .tssql file as TypeScript sees it: the file itself, with type arguments after each sql tag:
// the row, the parameters, how many rows there are, and, where the row's types depend on the
// driver, the drivers that decode it so.
//
//   sql`select id, name from users where id = ${id}`
//   sql<{ id: number; name: string }, [number], "zero-or-one">`select id, name from users where id = ${id}`
//
// Each `SqlType<'name'>` gets the type as a second type argument, from the statement
// `select cast(null as name)`, so that a name is resolved, and its errors reported, as in any
// statement: `SqlType<'post_status', "draft" | "published">`.
//
// Every character of the file maps back verbatim, so hover, completion, rename and go-to-definition
// work in its TypeScript as in any .ts file, and TypeScript checks each `${value}` against the type
// the database gave its parameter. A statement's errors go through `report` (report.ts), each at its
// place in the file and with its kind: a statement that can't be typed at all (no database, too
// many variants) is a failure, which no run of TypeScript should drop.
//
// One SQL mistake makes one error. A statement with an error gets `any` for its row and its
// cardinality (`UNTYPED`), and a `SqlType` with one is `any`, so that the code that uses them adds
// no errors of its own. When nothing can type the project's statements, such as when Postgres
// refuses the schema files, the reason is reported once per file, on the first statement or
// `SqlType` in it.

import { drivers } from './drivers.ts';
import {
    Code,
    SpanMapKind,
    type SpanMapSegment,
    type TransformResult
} from './protocol.ts';
import { report, type Found, type SqlErrors } from './report.ts';
import {
    scan,
    type Template,
    type TypeReference,
    type ValueSlot
} from './scan.ts';
import type {
    Cardinality,
    Driver,
    StatementError,
    StatementTypes,
    Typer
} from './typer.ts';
import {
    describePicks,
    paths,
    render,
    toFile,
    utf16Offset,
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

/** The type of a `SqlType` whose error the file reports: `any`, for the same reason */
const UNTYPED_SQL_TYPE = 'any';

/** Where a `SqlType`'s argument is, which an error that isn't in the name covers */
const argumentRange = (
    reference: TypeReference
): { start: number; length: number } => ({
    start: reference.argument.start,
    length: reference.argument.end - reference.argument.start
});

export async function transform(
    source: string,
    options: TransformOptions
): Promise<TransformResult> {
    const scanned = scan(source, options.modules);
    if (
        !scanned ||
        (scanned.roots.length === 0 && scanned.types.length === 0)
    ) {
        return identity(source);
    }

    const diagnostics: Found[] = [];
    const insertions: Array<{ at: number; text: string }> = [];

    const tagRange = (t: Template): { start: number; length: number } => ({
        start: t.node.start,
        length: t.tagEnd - t.node.start
    });

    const untyped = (t: Template): void => {
        if (!t.typed) {
            insertions.push({ at: t.tagEnd, text: UNTYPED });
        }
    };

    const fill = (reference: TypeReference, type: string): void => {
        insertions.push({ at: reference.argument.end, text: `, ${type}` });
    };

    const { typer } = options;
    if ('unavailable' in typer) {
        // The reason that nothing types the file holds for every statement and `SqlType` in
        // it: it is said once, on the first of them
        const places = [
            ...scanned.types.map(argumentRange),
            ...scanned.roots.map(tagRange)
        ];
        const first = places.reduce((a, b) => (b.start < a.start ? b : a));
        diagnostics.push({
            messageText: typer.unavailable,
            ...first,
            code: typer.code,
            kind: 'failure'
        });

        scanned.types.forEach(reference => fill(reference, UNTYPED_SQL_TYPE));
        scanned.roots.forEach(untyped);
        return report(
            splice(source, insertions, new Map()),
            diagnostics,
            options.sqlErrors
        );
    }

    for (const reference of scanned.types) {
        const typed = await sqlType(reference, typer, source);
        if ('type' in typed) {
            fill(reference, typed.type);
        } else {
            diagnostics.push(typed);
            fill(reference, UNTYPED_SQL_TYPE);
        }
    }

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

    // The types that the variants of the file's typed statements give each value, once each
    const valueTypes = new Map<ValueSlot, string[]>();
    const typed: TypedStatement[] = [];
    for (const root of scanned.roots) {
        // Counted before any is typed, and only up to one more than the limit
        const found = paths(root, options.maxVariants);
        if (found == null) {
            diagnostics.push({
                messageText: `This statement has more than ${options.maxVariants} combinations of optional fragments, the most that maxVariants allows tssql to check.`,
                ...tagRange(root),
                code: Code.TooManyVariants,
                kind: 'failure'
            });
            untyped(root);
            continue;
        }

        const rows: string[] = [];
        let cardinality: Cardinality | undefined;
        let decodedBy: Driver[] | undefined;
        const params = new Map<ValueSlot, string[]>();
        const failures: Array<{ failure: StatementError; variant: Variant }> =
            [];
        for (const path of found) {
            // Rendered as it is typed: only the variants that fail are kept
            const variant = render(root, source, path);
            const result = await typer.statement(variant.text);
            if (!result.ok) {
                failures.push({ failure: result, variant });
                continue;
            }
            const row = rowType(result, root, diagnostics, alias);
            if (!rows.includes(row)) {
                rows.push(row);
            }
            cardinality = widest(cardinality, result.cardinality);
            decodedBy = (decodedBy ?? drivers).filter(d =>
                result.drivers.includes(d)
            );
            variant.values.forEach((slot, i) =>
                addType(params, slot, result.params.at(i) ?? 'unknown')
            );
        }
        if (failures.length > 0) {
            diagnostics.push(
                ...placeFailures(failures, found.length, root, source)
            );
            untyped(root);
            continue;
        }

        for (const [slot, types] of params) {
            for (const type of types) {
                addType(valueTypes, slot, type);
            }
        }
        // A statement has at least one variant, which typed
        typed.push({
            root,
            row: rows.join(' | '),
            rest: `${JSON.stringify(cardinality ?? 'many')}${typedForArgument(decodedBy ?? drivers)}`
        });
    }

    // Each value is typed once every statement that has it is, since each of them may need
    // another type of it
    const assign = (t: Template, statement?: TypedStatement): void => {
        // A statement used as a subquery types itself
        if (assigned.has(t) || (!statement && roots.has(t))) {
            return;
        }
        assigned.add(t);
        const slots = t.slots.map(s =>
            s.kind === 'value'
                ? valueType(valueTypes.get(s))
                : `ReturnType<typeof ${t.local}.fragment>`
        );
        if (!t.typed) {
            insertions.push({
                at: t.tagEnd,
                text:
                    t.tag === 'fragment'
                        ? `<[${slots.join(', ')}]>`
                        : statement
                          ? `<${statement.row}, [${slots.join(', ')}], ${statement.rest}>`
                          : `<never, [${slots.join(', ')}]>`
            });
        }
        for (const s of t.slots) {
            if (s.kind === 'fragment') {
                assign(s.template);
            }
            if (s.kind === 'choice') {
                s.arms.forEach(a => assign(a));
            }
        }
    };
    for (const statement of typed) {
        assign(statement.root, statement);
    }

    return report(
        splice(source, insertions, noted),
        diagnostics,
        options.sqlErrors
    );
}

/** A statement whose variants all typed, with its type arguments but those of its values */
interface TypedStatement {
    root: Template;
    row: string;
    /** How many rows, and the drivers that decode the row so, as the arguments after the values */
    rest: string;
}

function addType(
    types: Map<ValueSlot, string[]>,
    slot: ValueSlot,
    type: string
): void {
    const known = types.get(slot);
    if (!known) {
        types.set(slot, [type]);
    } else if (!known.includes(type)) {
        known.push(type);
    }
}

/**
 * The type of a value that several variants have, or several statements, through a fragment
 * that they share: one that each of them accepts. Where none does, as where one variant casts the
 * value to an int and another to a text, the intersection is `never`, and TypeScript reports the
 * value. A value that no typed variant has is a value of any type.
 */
function valueType(types: string[] | undefined): string {
    if (!types) {
        return 'unknown';
    }
    return types.length === 1 ? types[0] : types.map(t => `(${t})`).join(' & ');
}

/**
 * The drivers that decode every variant's row to its types, as a fourth type argument: none where
 * every driver does, which an adapter of any driver then runs
 */
function typedForArgument(decodedBy: Driver[]): string {
    return decodedBy.length === drivers.length
        ? ''
        : `, ${decodedBy.map(d => JSON.stringify(d)).join(' | ')}`;
}

/** What `select cast(null as name)` wraps the name in */
const castPrefix = 'select cast(null as ';

/**
 * The type of a `SqlType<'name'>`, as the driver decodes a value of the SQL type: the type of the
 * one column of `select cast(null as name)`, without its NULL. Every typer renders a column that
 * may be NULL as its type and ` | null`, and a NULL cast always may be. Or the error, at the
 * name where the typer says where it is.
 */
async function sqlType(
    reference: TypeReference,
    typer: Typer,
    source: string
): Promise<{ type: string } | Found> {
    const whole = argumentRange(reference);
    if (reference.name == null || reference.name.trim() === '') {
        return {
            messageText: `SqlType takes the name of a type of the schema, as a string: SqlType<'post_status'>.`,
            ...whole,
            code: Code.SqlTypeName,
            kind: 'semantic'
        };
    }

    const notOneType: Found = {
        messageText: `'${reference.name}' is not the name of one type.`,
        ...whole,
        code: Code.SqlTypeName,
        kind: 'semantic'
    };
    if (!staysInCast(reference.name)) {
        return notOneType;
    }

    const text = `${castPrefix}${reference.name})`;
    const result = await typer.statement(text);
    if (result.ok && result.columns.length === 1) {
        const type = result.columns[0].type;
        return { type: type.endsWith(' | null') ? type.slice(0, -7) : type };
    }
    if (result.ok) {
        return notOneType;
    }

    // Where the error is in the name, and the literal holds the name as it is
    const offset =
        result.position == null
            ? -1
            : utf16Offset(text, result.position - 1) - castPrefix.length;
    const placed =
        reference.nameStart != null &&
        offset >= 0 &&
        offset < reference.name.length
            ? {
                  start: reference.nameStart + offset,
                  length: Math.max(
                      1,
                      nameLength(source, reference.nameStart + offset)
                  )
              }
            : whole;
    return {
        messageText: `${result.message}${result.hint ? `. ${result.hint}` : ''}`,
        ...placed,
        code: Code.Database,
        kind: result.kind
    };
}

/** A character that an identifier of Postgres goes on with, after which `$` starts no string */
const IDENTIFIER_CHARACTER = /[\w$\u0080-\uFFFF]/;

/**
 * Whether a name stays inside the parentheses of `cast(null as name)`, so that the statement
 * types the name and nothing else: `int4) from users where (true` would end the cast, and go on
 * as the rest of a statement. Outside a quoted identifier, the name's parentheses pair up, as in
 * `numeric(10, 2)`, and nothing starts a string or a comment, which could hide one, or ends the
 * statement. No type's name needs those.
 */
function staysInCast(name: string): boolean {
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < name.length; i++) {
        const c = name.charAt(i);
        if (c === '"') {
            // A doubled quote inside a quoted identifier ends it and starts it again
            quoted = !quoted;
        } else if (quoted) {
            continue;
        } else if (c === '(') {
            depth++;
        } else if (c === ')') {
            if (--depth < 0) {
                return false;
            }
        } else if (
            c === "'" ||
            c === ';' ||
            name.startsWith('--', i) ||
            name.startsWith('/*', i) ||
            (c === '$' && !IDENTIFIER_CHARACTER.test(name.charAt(i - 1)))
        ) {
            return false;
        }
    }
    return depth === 0 && !quoted;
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
