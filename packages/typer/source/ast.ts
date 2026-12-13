// Helpers over libpg-query's parse tree, where every node is `{ Kind: body }`, and the two ways
// inference stops: an error Postgres would report, or a give-up on something it does not model.
import type { Node } from 'libpg-query';

export type { Node } from 'libpg-query';

/** Every node kind: `SelectStmt`, `A_Const`, ... */
export type Kind = Node extends infer N
    ? N extends unknown
        ? keyof N
        : never
    : never;

/** The body of a node of kind `K`. */
export type Body<K extends Kind> = Extract<Node, Record<K, unknown>>[K];

/** The node, narrowed, if it is of kind `k`. */
export function is<K extends Kind>(
    n: Node | undefined,
    k: K
): n is Extract<Node, Record<K, unknown>> {
    return n != null && k in n;
}

/** The body of a node of kind `k`, or undefined for any other node. */
export function get<K extends Kind>(
    n: Node | undefined,
    k: K
): Body<K> | undefined {
    return is(n, k) ? (n as Record<K, Body<K>>)[k] : undefined;
}

/** The node's kind. */
export function kindOf(n: Node | undefined): Kind | undefined {
    if (n == null) {
        return undefined;
    }
    return Object.keys(n)[0] as Kind;
}

/** The text of a `String` node. */
export function str(n: Node | undefined): string {
    return get(n, 'String')?.sval ?? '';
}

/** The texts of a list of `String` nodes. */
export function strs(list: Node[] | undefined): string[] {
    return (list ?? []).map(str);
}

/** The value of a string literal, as `'day'` or `$$day$$`; undefined for another node. */
export function stringLiteral(n: Node | undefined): string | undefined {
    const literal = get(n, 'A_Const')?.sval;
    // The parser leaves out an empty string's value.
    return literal == null ? undefined : (literal.sval ?? '');
}

/** Where a node starts in the statement, as a byte offset, when the parser recorded one. */
export function locationOf(n: Node | undefined): number | undefined {
    if (n == null) {
        return undefined;
    }
    const body = Object.values(n)[0] as { location?: unknown } | undefined;
    const at = body?.location;
    return typeof at === 'number' && at >= 0 ? at : undefined;
}

/**
 * Where an expression starts, as Postgres' exprLocation gives it: the leftmost of a node's own
 * location and its first operand's, for casts, operators and subscripts.
 */
export function exprLocation(n: Node | undefined): number | undefined {
    const own = locationOf(n);
    const first =
        get(n, 'TypeCast')?.arg ??
        get(n, 'A_Expr')?.lexpr ??
        get(n, 'A_Indirection')?.arg ??
        get(n, 'CollateClause')?.arg;
    const inner = first == null ? undefined : exprLocation(first);
    if (own == null || inner == null) {
        return own ?? inner;
    }
    return Math.min(own, inner);
}

/** The conjuncts of an AND tree. */
export function conjuncts(n: Node | undefined): Node[] {
    if (n == null) {
        return [];
    }
    const bool = get(n, 'BoolExpr');
    if (bool?.boolop === 'AND_EXPR') {
        return (bool.args ?? []).flatMap(conjuncts);
    }
    return [n];
}

/** A List node's items, or a bare array of nodes. */
export function listItems(n: Node | Node[] | undefined): Node[] {
    if (n == null) {
        return [];
    }
    if (Array.isArray(n)) {
        return n;
    }
    return get(n, 'List')?.items ?? [n];
}

/** Every node in a tree, depth first, with its kind. */
export function visit(n: unknown, fn: (kind: Kind, node: Node) => void): void {
    if (Array.isArray(n)) {
        for (const child of n) {
            visit(child, fn);
        }
        return;
    }
    if (n == null || typeof n !== 'object') {
        return;
    }
    const keys = Object.keys(n);
    const first = keys[0];
    const isNode = keys.length === 1 && first != null && /^[A-Z]/.test(first);
    if (isNode) {
        fn(first as Kind, n as Node);
    }
    const body: object = isNode ? (Object.values(n)[0] as object) : n;
    for (const value of Object.values(body)) {
        if (value != null && typeof value === 'object') {
            visit(value, fn);
        }
    }
}

/** An error Postgres itself would report for the statement. */
export class SqlError extends Error {
    /** Byte offset in the statement. */
    readonly location: number | undefined;

    constructor(message: string, location?: number) {
        super(message);
        this.location = location;
    }
}

/** Something the static typer does not model: its answer would be a guess. */
export class GiveUp extends Error {}
