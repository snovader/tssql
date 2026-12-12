// Finds the sql`` templates in a .tssql file and what each `${}` in them is. The mapper only sees
// syntax (TypeScript never answers it), so a fragment counts as one only where the source shows
// it: an inline sql`` or sql.fragment``, a `const` declared with one that is the closest
// declaration of the name in scope, or a `cond ? a : b` between two of those. Every other `${}` is
// a value, sent as a parameter. The tag is the imported `sql` only where nothing shadows it.
//
// It also finds each `SqlType<'name'>`, the type of the schema that the mapper fills in: a
// reference to `SqlType` imported from the tag's module, under whatever local name, where no type
// declared in the file has that name, or as `t.SqlType` of the module's namespace.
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

/** A `SqlType<'name'>` with no second type argument, which the mapper fills in */
export interface TypeReference {
    node: Node;
    /** The first type argument, after which the type goes */
    argument: Node;
    /** The name of the type, or `undefined` where the argument isn't a string literal */
    name: string | undefined;
    /** Where the name starts in the file, where the literal holds it as it is, without escapes */
    nameStart: number | undefined;
}

export interface Scan {
    /** Templates that are statements of their own, which the database describes. */
    roots: Template[];
    /** `SqlType<'name'>` references, in source order */
    types: TypeReference[];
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

/** A name a scope declares. */
interface Binding {
    /** The `sql` tag, imported from one of the configured modules. */
    tag?: boolean;
    /** `const name = ...`, whose initializer may be a fragment. */
    declarator?: Node;
}

interface Scope {
    parent: Scope | undefined;
    names: Map<string, Binding>;
    /** Where `var` goes: a function, a static block, a namespace or the module. */
    hoists: boolean;
}

const newScope = (parent: Scope | undefined, hoists: boolean): Scope => ({
    parent,
    names: new Map(),
    hoists
});

function resolve(scope: Scope | undefined, name: string): Binding | undefined {
    for (let s = scope; s; s = s.parent) {
        const binding = s.names.get(name);
        if (binding) {
            return binding;
        }
    }
    return undefined;
}

function declare(scope: Scope, name: string, binding: Binding = {}): void {
    // Declared twice in one scope (overloads, merged namespaces, `var` again): nothing to follow.
    scope.names.set(name, scope.names.has(name) ? {} : binding);
}

/** Declares every name a binding pattern introduces. */
function declarePattern(
    pattern: Node | null | undefined,
    scope: Scope,
    binding: Binding = {}
): void {
    switch (pattern?.type) {
        case 'Identifier':
            declare(scope, pattern.name, binding);
            break;
        case 'ObjectPattern':
            for (const p of pattern.properties as Node[]) {
                declarePattern(
                    p.type === 'RestElement' ? p.argument : p.value,
                    scope
                );
            }
            break;
        case 'ArrayPattern':
            for (const e of pattern.elements as Array<Node | null>) {
                declarePattern(e, scope);
            }
            break;
        case 'AssignmentPattern':
            declarePattern(pattern.left, scope);
            break;
        case 'RestElement':
            declarePattern(pattern.argument, scope);
            break;
        case 'TSParameterProperty':
            declarePattern(pattern.parameter, scope);
            break;
        default:
    }
}

/** What `bind` finds in a file */
interface Bound {
    /** The scope that each tagged template is in, in source order */
    scopes: Map<Node, Scope>;
    /** Every type reference, in source order */
    typeReferences: Node[];
    /** The names that a type alias, interface, class, enum or type parameter declares anywhere */
    typeNames: Set<string>;
}

/**
 * Binds the file's value names to their scopes, and finds the scope each tagged template is in.
 * Types don't shadow values, so type-level declarations are left out of the scopes, and only
 * collected by name.
 */
function bind(
    program: Node,
    isTag: (statement: Node, specifier: Node) => boolean
): Bound {
    const scopes = new Map<Node, Scope>();
    const typeReferences: Node[] = [];
    const typeNames = new Set<string>();
    const hoisting = (scope: Scope): Scope => {
        let s = scope;
        while (!s.hoists && s.parent) {
            s = s.parent;
        }
        return s;
    };
    const children = (node: Node, scope: Scope, skip?: string): void => {
        for (const key in node) {
            if (key !== skip && key !== 'parent') {
                visit(node[key], scope);
            }
        }
    };
    const fn = (node: Node, scope: Scope): void => {
        for (const p of node.params as Node[]) {
            declarePattern(p, scope);
        }
        visit(node.params, scope);
        visit(node.body, scope);
    };
    function visit(node: unknown, scope: Scope): void {
        if (Array.isArray(node)) {
            for (const child of node) {
                visit(child, scope);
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
        const n = node as Node;
        switch (n.type) {
            case 'TaggedTemplateExpression':
                scopes.set(n, scope);
                break;
            case 'TSTypeReference':
                typeReferences.push(n);
                break;
            case 'TSTypeAliasDeclaration':
            case 'TSInterfaceDeclaration':
                typeNames.add(n.id.name);
                break;
            case 'TSTypeParameter':
                typeNames.add(n.name.name);
                break;
            case 'ImportDeclaration':
                for (const s of n.specifiers as Node[]) {
                    declare(scope, s.local.name, { tag: isTag(n, s) });
                }
                return;
            case 'VariableDeclaration': {
                const target = n.kind === 'var' ? hoisting(scope) : scope;
                for (const d of n.declarations as Node[]) {
                    declarePattern(
                        d.id,
                        target,
                        n.kind === 'const' ? { declarator: d } : {}
                    );
                    visit(d.init, scope);
                }
                return;
            }
            case 'FunctionDeclaration':
            case 'TSDeclareFunction':
                if (n.id) {
                    declare(scope, n.id.name);
                }
                fn(n, newScope(scope, true));
                return;
            case 'FunctionExpression': {
                const inner = newScope(scope, true);
                if (n.id) {
                    declare(inner, n.id.name);
                }
                fn(n, inner);
                return;
            }
            case 'ArrowFunctionExpression':
                fn(n, newScope(scope, true));
                return;
            case 'ClassDeclaration':
            case 'ClassExpression': {
                if (n.id && n.type === 'ClassDeclaration') {
                    declare(scope, n.id.name);
                    typeNames.add(n.id.name);
                }
                const inner = newScope(scope, false);
                if (n.id) {
                    declare(inner, n.id.name);
                }
                children(n, inner, 'id');
                return;
            }
            case 'CatchClause': {
                const inner = newScope(scope, false);
                declarePattern(n.param, inner);
                visit(n.body, inner);
                return;
            }
            case 'TSModuleDeclaration':
                if (n.id?.type === 'Identifier') {
                    declare(scope, n.id.name);
                }
                visit(n.body, newScope(scope, true));
                return;
            case 'TSEnumDeclaration':
                declare(scope, n.id.name);
                typeNames.add(n.id.name);
                return;
            case 'TSImportEqualsDeclaration':
                declare(scope, n.id.name);
                return;
            case 'StaticBlock':
                children(n, newScope(scope, true));
                return;
            case 'BlockStatement':
            case 'ForStatement':
            case 'ForInStatement':
            case 'ForOfStatement':
            case 'SwitchStatement':
                children(n, newScope(scope, false));
                return;
            default:
        }
        children(n, scope);
    }
    visit(program, newScope(undefined, true));
    return { scopes, typeReferences, typeNames };
}

/** How a file names `SqlType` of the tag's modules */
interface SqlTypeNames {
    /** Its local names, imported as a type or as a value */
    names: Set<string>;
    /** The namespaces that hold it, as `t` of `import * as t`, where it is `t.SqlType` */
    namespaces: Set<string>;
}

function sqlTypeNames(program: Node, modules: string[]): SqlTypeNames {
    const names = new Set<string>();
    const namespaces = new Set<string>();
    for (const statement of program.body as Node[]) {
        if (
            statement.type !== 'ImportDeclaration' ||
            !modules.includes(statement.source.value)
        ) {
            continue;
        }
        for (const s of statement.specifiers as Node[]) {
            if (s.type === 'ImportNamespaceSpecifier') {
                namespaces.add(s.local.name);
            } else if (
                s.type === 'ImportSpecifier' &&
                (s.imported.name ?? s.imported.value) === 'SqlType'
            ) {
                names.add(s.local.name);
            }
        }
    }
    return { names, namespaces };
}

/**
 * Whether a type reference names `SqlType`: by a local name that no type declared in the file
 * has, or as a member of a namespace of the tag's module
 */
function namesSqlType(
    name: Node,
    { names, namespaces }: SqlTypeNames,
    typeNames: Set<string>
): boolean {
    if (name.type === 'Identifier') {
        return names.has(name.name) && !typeNames.has(name.name);
    }
    return (
        name.type === 'TSQualifiedName' &&
        name.left.type === 'Identifier' &&
        namespaces.has(name.left.name) &&
        name.right.name === 'SqlType'
    );
}

/** The references to `SqlType` that the mapper fills in: those with one type argument */
function sqlTypes(
    program: Node,
    modules: string[],
    { typeReferences, typeNames }: Bound
): TypeReference[] {
    const named = sqlTypeNames(program, modules);
    if (named.names.size === 0 && named.namespaces.size === 0) {
        return [];
    }

    const types: TypeReference[] = [];
    for (const node of typeReferences) {
        const params = (node.typeArguments?.params ?? []) as Node[];
        if (
            params.length !== 1 ||
            !namesSqlType(node.typeName as Node, named, typeNames)
        ) {
            continue;
        }
        const argument = params[0];
        const literal =
            argument.type === 'TSLiteralType' &&
            typeof argument.literal.value === 'string'
                ? (argument.literal as Node)
                : undefined;
        const value = literal?.value as string | undefined;
        const raw = literal?.raw as string | undefined;
        types.push({
            node,
            argument,
            name: value,
            nameStart:
                literal && raw?.slice(1, -1) === value
                    ? literal.start + 1
                    : undefined
        });
    }
    return types;
}

/**
 * The templates of a file, or `undefined` when the parser throws.
 *
 * A syntax error doesn't make it throw: oxc-parser (0.162.0) then returns an empty program, so
 * the scan has no roots, as for a file that doesn't import the tag. The file goes to TypeScript
 * as it is, which reports the syntax error, and its queries have no types until it parses.
 */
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

    // The tag: `import { sql } from "tssql"`, under whatever local name, where no closer
    // declaration of that name shadows it.
    let imported = false;
    const bound = bind(program, (statement, s) => {
        const tag =
            statement.importKind !== 'type' &&
            modules.includes(statement.source.value) &&
            s.type === 'ImportSpecifier' &&
            s.importKind !== 'type' &&
            (s.imported.name ?? s.imported.value) === 'sql';
        imported ||= tag;
        return tag;
    });
    const { scopes } = bound;
    const types = sqlTypes(program, modules, bound);
    if (!imported) {
        return { roots: [], types };
    }

    const isTag = (node: Node, name: string): boolean =>
        resolve(scopes.get(node), name)?.tag === true;
    const tagOf = (
        node: Node | undefined
    ): { tag: Template['tag']; local: string } | undefined => {
        if (node?.type !== 'TaggedTemplateExpression') {
            return undefined;
        }
        const tag = node.tag as Node;
        if (tag.type === 'Identifier' && isTag(node, tag.name)) {
            return { tag: 'query', local: tag.name };
        }
        if (
            tag.type === 'MemberExpression' &&
            !tag.computed &&
            tag.object.type === 'Identifier' &&
            isTag(node, tag.object.name) &&
            tag.property.name === 'fragment'
        ) {
            return { tag: 'fragment', local: tag.object.name };
        }
        return undefined;
    };

    const templates = new Map<Node, Template>();
    const building = new Set<Node>();
    const inline = new Set<Node>();

    // `scope` is the scope of the template the expression is interpolated in.
    const fragmentOf = (
        expression: Node | undefined,
        scope: Scope | undefined
    ): Template | undefined => {
        const e = unwrap(expression);
        if (!e) {
            return undefined;
        }
        if (tagOf(e)) {
            inline.add(e);
            return template(e);
        }
        if (e.type === 'Identifier') {
            // The closest declaration of the name decides: a parameter or a closer variable that
            // shadows a fragment makes a value.
            const init = unwrap(resolve(scope, e.name)?.declarator?.init);
            return init && tagOf(init) ? template(init) : undefined;
        }
        return undefined;
    };

    /** What a `${}` is: a fragment, a choice between two fragments, or a value */
    function slotOf(expression: Node, scope: Scope | undefined): Slot {
        const fragment = fragmentOf(expression, scope);
        if (fragment) {
            return {
                kind: 'fragment',
                node: expression,
                template: fragment
            };
        }
        const e = unwrap(expression)!;
        if (e.type === 'ConditionalExpression') {
            const consequent = fragmentOf(e.consequent, scope);
            const alternate = consequent && fragmentOf(e.alternate, scope);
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
    }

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
        const scope = scopes.get(node);
        const quasi = node.quasi as Node;
        const last = quasi.quasis.length - 1;
        const slots = (quasi.expressions as Node[]).map(expression =>
            slotOf(expression, scope)
        );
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

    // Every template first, so that each one claims its inline pieces wherever it is declared. An
    // inline sql`` is part of the template it is interpolated in, even when that is a fragment:
    // the statements that use the fragment describe it, so a correlated subquery sees the tables
    // around it. Every other query is a statement of its own.
    const built: Template[] = [];
    for (const node of scopes.keys()) {
        const t = tagOf(node) && template(node);
        if (t) {
            built.push(t);
        }
    }
    return {
        roots: built.filter(t => t.tag === 'query' && !inline.has(t.node)),
        types
    };
}
