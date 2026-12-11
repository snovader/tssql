// Finds the sql`` templates in a .tssql file and what each `${}` in them is. The mapper only sees
// syntax (TypeScript never answers it), so a fragment counts as one only where the source shows
// it: an inline sql`` or sql.fragment``, a `const` declared with one in the same file, or a
// `cond ? a : b` between two of those. Every other `${}` is a value, sent as a parameter.
/* oxlint-disable typescript/no-explicit-any, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- the walk reads oxc's ESTree nodes by their keys, through the loose `Node` */
import { parseSync } from 'oxc-parser';

export interface Node {
    type: string;
    start: number;
    end: number;
    [key: string]: any;
}

export interface Template {
    node: Node;
    /** `sql` makes a statement; `sql.fragment` makes a piece of one. */
    tag: 'query' | 'fragment';
    /** The tag's local name, which the type arguments refer to. */
    local: string;
    /** Where the type arguments go: right after the tag. */
    tagEnd: number;
    /** Written with type arguments already, which the mapper leaves alone. */
    typed: boolean;
    /** The raw text between interpolations, as ranges of the file. */
    quasis: Array<{ start: number; end: number }>;
    slots: Slot[];
}

export interface ValueSlot {
    kind: 'value';
    node: Node;
}
export interface FragmentSlot {
    kind: 'fragment';
    node: Node;
    template: Template;
}
export interface ChoiceSlot {
    kind: 'choice';
    node: Node;
    test: Node;
    arms: [Template, Template];
}
export type Slot = ValueSlot | FragmentSlot | ChoiceSlot;

export interface Scan {
    /** Templates that are statements of their own, which the database describes. */
    roots: Template[];
}

function unwrap(node: Node | null | undefined): Node | undefined {
    let n = node ?? undefined;
    while (
        n &&
        (n.type === 'ParenthesizedExpression' ||
            n.type === 'TSNonNullExpression')
    ) {
        n = n.expression;
    }
    return n;
}

export function walk(
    node: unknown,
    visit: (node: Node) => boolean | void
): void {
    if (Array.isArray(node)) {
        for (const child of node) {
            walk(child, visit);
        }
        return;
    }
    if (
        !node ||
        typeof node !== 'object' ||
        typeof (node as Node).type !== 'string'
    ) {
        return;
    }
    if (visit(node as Node) === false) {
        return;
    }
    for (const key in node) {
        if (key === 'parent' || key === 'loc' || key === 'range') {
            continue;
        }
        const child = (node as Record<string, unknown>)[key];
        if (child && typeof child === 'object') {
            walk(child, visit);
        }
    }
}

/** `undefined` when the file cannot be parsed at all; TypeScript then reports the syntax error. */
export function scan(source: string, modules: string[]): Scan | undefined {
    let program: Node;
    try {
        program = parseSync('file.ts', source, {
            lang: 'ts',
            sourceType: 'module'
        }).program;
    } catch {
        return undefined;
    }

    // The tag: `import { sql } from "tssql"`, under whatever local name.
    const locals = new Set<string>();
    for (const statement of program.body as Node[]) {
        if (
            statement.type !== 'ImportDeclaration' ||
            statement.importKind === 'type' ||
            !modules.includes(statement.source.value)
        ) {
            continue;
        }
        for (const s of statement.specifiers as Node[]) {
            const imported =
                s.type === 'ImportSpecifier'
                    ? (s.imported.name ?? s.imported.value)
                    : undefined;
            if (imported === 'sql' && s.importKind !== 'type') {
                locals.add(s.local.name);
            }
        }
    }
    if (locals.size === 0) {
        return { roots: [] };
    }

    const tagOf = (
        node: Node | undefined
    ): { tag: Template['tag']; local: string } | undefined => {
        if (node?.type !== 'TaggedTemplateExpression') {
            return undefined;
        }
        const tag = node.tag as Node;
        if (tag.type === 'Identifier' && locals.has(tag.name)) {
            return { tag: 'query', local: tag.name };
        }
        if (
            tag.type === 'MemberExpression' &&
            !tag.computed &&
            tag.object.type === 'Identifier' &&
            locals.has(tag.object.name) &&
            tag.property.name === 'fragment'
        ) {
            return { tag: 'fragment', local: tag.object.name };
        }
        return undefined;
    };

    // `const name = sql...` anywhere in the file; a name declared twice resolves to nothing.
    const consts = new Map<string, Node | null>();
    walk(program, n => {
        if (n.type !== 'VariableDeclaration' || n.kind !== 'const') {
            return;
        }
        for (const d of n.declarations as Node[]) {
            const init = unwrap(d.init);
            if (d.id.type !== 'Identifier' || !tagOf(init)) {
                continue;
            }
            consts.set(d.id.name, consts.has(d.id.name) ? null : init!);
        }
    });

    const templates = new Map<Node, Template>();
    const building = new Set<Node>();
    const inline = new Set<Node>();

    const fragmentOf = (expression: Node | undefined): Template | undefined => {
        const e = unwrap(expression);
        if (!e) {
            return undefined;
        }
        if (tagOf(e)) {
            inline.add(e);
            return template(e);
        }
        if (e.type === 'Identifier') {
            const declared = consts.get(e.name);
            return declared ? template(declared) : undefined;
        }
        return undefined;
    };

    function template(node: Node): Template | undefined {
        const known = templates.get(node);
        if (known) {
            return known;
        }
        // A fragment that contains itself is a value, and an error the database will report.
        if (building.has(node)) {
            return undefined;
        }
        building.add(node);
        const { tag, local } = tagOf(node)!;
        const quasi = node.quasi as Node;
        const last = quasi.quasis.length - 1;
        const slots = (quasi.expressions as Node[]).map((expression): Slot => {
            const fragment = fragmentOf(expression);
            if (fragment) {
                return {
                    kind: 'fragment',
                    node: expression,
                    template: fragment
                };
            }
            const e = unwrap(expression)!;
            if (e.type === 'ConditionalExpression') {
                const consequent = fragmentOf(e.consequent);
                const alternate = consequent && fragmentOf(e.alternate);
                if (consequent && alternate) {
                    return {
                        kind: 'choice',
                        node: e,
                        test: e.test,
                        arms: [consequent, alternate]
                    };
                }
            }
            return { kind: 'value', node: expression };
        });
        const t: Template = {
            node,
            tag,
            local,
            tagEnd: (node.tag as Node).end,
            typed: Boolean(node.typeArguments ?? node.typeParameters),
            // A quasi's range takes in its delimiters: "`" or "}" before, "${" or "`" after.
            quasis: (quasi.quasis as Node[]).map((q, i) => ({
                start: q.start + 1,
                end: q.end - (i === last ? 1 : 2)
            })),
            slots
        };
        building.delete(node);
        templates.set(node, t);
        return t;
    }

    // Pre-order, so a statement claims its inline fragments before the walk reaches them.
    const roots: Template[] = [];
    walk(program, n => {
        if (tagOf(n)?.tag !== 'query' || inline.has(n)) {
            return;
        }
        const t = template(n);
        if (t) {
            roots.push(t);
        }
    });
    return { roots };
}
