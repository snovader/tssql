// Which columns of a row can be NULL, and which parameters may be. Postgres' describe gives types
// only, so this reads the statement (libpg-query, Postgres' own parser) next to the catalog:
//
// - A table's column is nullable unless it is NOT NULL, or comes from the null side of an outer
//   join, unless a strict test in WHERE (`p.title = $1`, `p.id is not null`) rules that side's
//   NULL rows out.
// - An expression is non-null where it plainly is: a literal, count(*), exists(), coalesce() with
//   a non-null argument, an operator over non-null operands.
// - A parameter may be NULL where the statement handles one: an INSERT or UPDATE of a nullable
//   column (MERGE's included), coalesce($1, ...), `$1 is null`, `is [not] distinct from $1`.
//
// It errs toward nullable: what it cannot follow (a set operation, a CTE, a subquery in FROM) is nullable.
/* oxlint-disable typescript/no-explicit-any, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- Postgres' parse tree is read through `node()` as untyped JSON: a node is `{ Kind: body }` with hundreds of kinds */
import { parse } from 'libpg-query';
import type { DescribedColumn } from '../describe/types.ts';
import type { Catalog, TableInfo } from './catalog.ts';

type Ast = Record<string, any>;

export interface Nullability {
    columns: boolean[];
    params: boolean[];
}

/** A node is `{ Kind: body }`; this is `[Kind, body]`, or [] for anything else. */
function node(n: unknown): [string, Ast] | [] {
    if (!n || typeof n !== 'object' || Array.isArray(n)) {
        return [];
    }
    const keys = Object.keys(n);
    return keys.length === 1 && /^[A-Z]/.test(keys[0])
        ? [keys[0], (n as Ast)[keys[0]]]
        : [];
}

function visit(n: unknown, fn: (kind: string, body: Ast) => void): void {
    if (Array.isArray(n)) {
        n.forEach(c => visit(c, fn));
        return;
    }
    if (!n || typeof n !== 'object') {
        return;
    }
    const [kind, body] = node(n);
    if (kind) {
        fn(kind, body!);
    }
    for (const value of Object.values(kind ? body! : n)) {
        if (value && typeof value === 'object') {
            visit(value, fn);
        }
    }
}

interface Rel {
    name: string;
    table?: TableInfo;
    nullable: boolean;
    opaque: boolean;
}

interface Ref {
    qualifier?: string;
    column: string;
}

function columnRef(n: unknown): Ref | 'star' | undefined {
    let [kind, body] = node(n);
    while (kind === 'TypeCast') {
        [kind, body] = node(body!.arg);
    }
    if (kind !== 'ColumnRef') {
        return undefined;
    }
    const fields = body!.fields as Ast[];
    if (fields.some(f => node(f)[0] === 'A_Star')) {
        return 'star';
    }
    const names = fields.map(f => node(f)[1]?.sval as string);
    return {
        column: names.at(-1)!,
        ...(names.length >= 2 && { qualifier: names.at(-2) })
    };
}

function paramOf(n: unknown): number | undefined {
    let [kind, body] = node(n);
    while (kind === 'TypeCast') {
        [kind, body] = node(body!.arg);
    }
    return kind === 'ParamRef' ? (body!.number as number) : undefined;
}

export async function nullability(
    text: string,
    columns: DescribedColumn[],
    paramCount: number,
    catalog: Catalog
): Promise<Nullability> {
    await catalog.tables(columns.map(c => c.table));
    const base = columns.map(
        c =>
            !(
                c.table &&
                catalog.table(c.table)?.columns.find(a => a.attnum === c.attnum)
                    ?.notNull
            )
    );
    const out: Nullability = {
        columns: base,
        params: Array.from({ length: paramCount }, () => false)
    };

    let stmt: Ast | undefined;
    try {
        stmt = (await parse(text)).stmts?.[0]?.stmt;
    } catch {
        return out;
    }
    const [kind, body] = node(stmt);
    if (!kind || !body) {
        return out;
    }

    const ctes = new Set<string>(
        ((body.withClause?.ctes ?? []) as Ast[]).map(c => node(c)[1]?.ctename)
    );
    const rels: Rel[] = [];
    const relation = async (rv: Ast, nullable: boolean): Promise<void> => {
        const name = rv.alias?.aliasname ?? rv.relname;
        if (!rv.schemaname && ctes.has(rv.relname)) {
            rels.push({ name, nullable, opaque: true });
            return;
        }
        const table = await catalog.tableNamed(rv.relname, rv.schemaname);
        rels.push({ name, nullable, opaque: !table, ...(table && { table }) });
    };
    const from = async (item: unknown, nullable: boolean): Promise<void> => {
        const [k, b] = node(item);
        if (k === 'RangeVar') {
            await relation(b!, nullable);
            return;
        }
        if (k === 'JoinExpr') {
            const type = b!.jointype as string;
            await from(
                b!.larg,
                nullable || type === 'JOIN_RIGHT' || type === 'JOIN_FULL'
            );
            await from(
                b!.rarg,
                nullable || type === 'JOIN_LEFT' || type === 'JOIN_FULL'
            );
            return;
        }
        // A subquery, a function, VALUES: what comes out of it is not followed.
        const alias = b?.alias?.aliasname;
        if (alias) {
            rels.push({ name: alias, nullable, opaque: true });
        }
    };

    let targets: Ast[] = [];
    let where: unknown;
    const setOperation =
        kind === 'SelectStmt' && body.op && body.op !== 'SETOP_NONE';
    if (kind === 'SelectStmt') {
        for (const item of body.fromClause ?? []) {
            await from(item, false);
        }
        targets = body.targetList ?? [];
        where = body.whereClause;
    } else if (
        kind === 'InsertStmt' ||
        kind === 'UpdateStmt' ||
        kind === 'DeleteStmt'
    ) {
        await relation(body.relation, false);
        for (const item of body.fromClause ?? body.usingClause ?? []) {
            await from(item, false);
        }
        targets = body.returningClause?.exprs ?? body.returningList ?? [];
        where = body.whereClause;
    }

    // A strict test ANDed into WHERE is false for the NULL rows of an outer join's null side.
    const strict: Ref[] = [];
    const conjuncts = (n: unknown): unknown[] => {
        const [k, b] = node(n);
        return k === 'BoolExpr' && b!.boolop === 'AND_EXPR'
            ? (b!.args as unknown[]).flatMap(conjuncts)
            : n
              ? [n]
              : [];
    };
    for (const c of conjuncts(where)) {
        const [k, b] = node(c);
        const operands =
            k === 'NullTest' && b!.nulltesttype === 'IS_NOT_NULL'
                ? [b!.arg]
                : k === 'A_Expr' &&
                    [
                        'AEXPR_OP',
                        'AEXPR_LIKE',
                        'AEXPR_ILIKE',
                        'AEXPR_IN',
                        'AEXPR_BETWEEN'
                    ].includes(b!.kind)
                  ? [b!.lexpr, b!.rexpr]
                  : [];
        for (const o of operands) {
            const ref = columnRef(o);
            if (ref !== undefined && ref !== 'star') {
                strict.push(ref);
            }
        }
    }
    const relOf = (ref: Ref): Rel | undefined => {
        if (ref.qualifier) {
            return rels.find(r => r.name === ref.qualifier);
        }
        const owners = rels.filter(
            r => r.opaque || r.table?.columns.some(c => c.name === ref.column)
        );
        return owners.length === 1 ? owners[0] : undefined;
    };
    for (const ref of strict) {
        const rel = relOf(ref);
        if (rel) {
            rel.nullable = false;
        }
    }
    const narrowed = (ref: Ref): boolean =>
        strict.some(
            s =>
                s.column === ref.column &&
                (s.qualifier === ref.qualifier ||
                    !s.qualifier ||
                    !ref.qualifier)
        );

    const refNullable = (ref: Ref): boolean => {
        if (narrowed(ref)) {
            return false;
        }
        const rel = relOf(ref);
        if (!rel || rel.nullable || rel.opaque || !rel.table) {
            return true;
        }
        return !rel.table.columns.find(c => c.name === ref.column)?.notNull;
    };

    const nonNull = (n: unknown): boolean => {
        const [k, b] = node(n);
        switch (k) {
            case 'A_Const':
                return !b!.isnull;
            case 'TypeCast':
                return nonNull(b!.arg);
            case 'ParamRef':
                return !out.params[(b!.number as number) - 1];
            case 'ColumnRef': {
                const ref = columnRef(n);
                return ref !== undefined && ref !== 'star' && !refNullable(ref);
            }
            case 'FuncCall': {
                const name = node((b!.funcname as Ast[]).at(-1))[1]?.sval;
                return [
                    'count',
                    'row_number',
                    'rank',
                    'dense_rank',
                    'percent_rank',
                    'cume_dist',
                    'now',
                    'gen_random_uuid',
                    'random'
                ].includes(name);
            }
            case 'CoalesceExpr':
                return (b!.args as unknown[]).some(nonNull);
            case 'SubLink':
                return (
                    b!.subLinkType === 'EXISTS_SUBLINK' ||
                    b!.subLinkType === 'ARRAY_SUBLINK'
                );
            case 'BoolExpr':
                return (b!.args as unknown[]).every(nonNull);
            case 'NullTest':
            case 'BooleanTest':
                return true;
            case 'A_Expr':
                if (
                    b!.kind === 'AEXPR_DISTINCT' ||
                    b!.kind === 'AEXPR_NOT_DISTINCT'
                ) {
                    return true;
                }
                return (
                    b!.kind === 'AEXPR_OP' &&
                    [b!.lexpr, b!.rexpr].filter(Boolean).every(nonNull)
                );
            case 'CaseExpr':
                return (
                    b!.defresult !== undefined &&
                    nonNull(b!.defresult) &&
                    (b!.args as Ast[]).every(w => nonNull(node(w)[1]?.result))
                );
            case 'SQLValueFunction':
            case 'A_ArrayExpr':
            case 'RowExpr':
                return true;
            default:
                return false;
        }
    };

    // Parameters first: a nullable one makes what it feeds nullable.
    const target =
        kind === 'InsertStmt' || kind === 'UpdateStmt'
            ? rels[0]?.table
            : kind === 'MergeStmt'
              ? await catalog.tableNamed(
                    body.relation.relname,
                    body.relation.schemaname
                )
              : undefined;
    const nullableColumn = (name: string | undefined): boolean =>
        target !== undefined &&
        name !== undefined &&
        target.columns.some(c => c.name === name && !c.notNull);
    const mark = (n: unknown): void => {
        const p = paramOf(n);
        if (p !== undefined && p <= paramCount) {
            out.params[p - 1] = true;
        }
    };
    if (kind === 'InsertStmt') {
        const names = body.cols
            ? (body.cols as Ast[]).map(c => node(c)[1]?.name as string)
            : (target?.columns.map(c => c.name) ?? []);
        for (const row of node(body.selectStmt)[1]?.valuesLists ?? []) {
            (node(row)[1]?.items as unknown[] | undefined)?.forEach(
                (item, i) => {
                    if (nullableColumn(names[i])) {
                        mark(item);
                    }
                }
            );
        }
    }
    // MERGE's INSERT and UPDATE actions, for their parameters; its RETURNING isn't followed
    const merges = (
        kind === 'MergeStmt' ? (body.mergeWhenClauses ?? []) : []
    ) as Ast[];
    for (const action of merges.map(w => node(w)[1])) {
        if (action?.commandType !== 'CMD_INSERT') {
            continue;
        }
        const list = (action.targetList ?? []) as Ast[];
        const names =
            list.length > 0
                ? list.map(t => node(t)[1]?.name as string)
                : (target?.columns.map(c => c.name) ?? []);
        ((action.values ?? []) as unknown[]).forEach((item, i) => {
            if (nullableColumn(names[i])) {
                mark(item);
            }
        });
    }
    for (const list of [
        kind === 'UpdateStmt' ? body.targetList : undefined,
        body.onConflictClause?.targetList,
        ...merges
            .map(w => node(w)[1])
            .filter(a => a?.commandType === 'CMD_UPDATE')
            .map(a => a?.targetList)
    ]) {
        for (const t of (list ?? []) as Ast[]) {
            const r = node(t)[1];
            if (r && nullableColumn(r.name)) {
                mark(r.val);
            }
        }
    }
    visit(stmt, (k, b) => {
        if (k === 'CoalesceExpr') {
            (b.args as unknown[]).slice(0, -1).forEach(mark);
        }
        if (k === 'NullTest') {
            mark(b.arg);
        }
        if (
            k === 'A_Expr' &&
            (b.kind === 'AEXPR_DISTINCT' || b.kind === 'AEXPR_NOT_DISTINCT')
        ) {
            [b.lexpr, b.rexpr].forEach(mark);
        }
    });

    if (setOperation) {
        return out;
    }
    // Targets line up with the row's columns unless a `*` expands into several.
    const aligned =
        targets.length === columns.length &&
        targets.every(t => columnRef(node(t)[1]?.val) !== 'star');
    columns.forEach((c, i) => {
        const val = aligned ? node(targets[i])[1]?.val : undefined;
        const ref = columnRef(val);
        if (c.table) {
            if (ref !== undefined && ref !== 'star') {
                out.columns[i] =
                    !narrowed(ref) && (base[i] || refNullable(ref));
                return;
            }
            // From `t.*` or `*`: nullable if any relation over that table may be NULL.
            const owners = rels.filter(r => r.table?.oid === c.table);
            out.columns[i] =
                base[i] ||
                owners.length === 0 ||
                owners.some(r => r.nullable) ||
                rels.some(r => r.opaque);
            return;
        }
        out.columns[i] = val === undefined ? true : !nonNull(val);
    });
    return out;
}
