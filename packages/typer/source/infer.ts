// The row and parameter types of a statement, inferred from its parse tree and a StaticCatalog,
// the way Postgres' parse analysis would compute them, plus which columns can be NULL.
//
// What it follows: FROM with joins (USING and NATURAL merged columns), aliases, `*` and `t.*`,
// subqueries in FROM and in expressions, LATERAL, set-returning functions in FROM, CTEs (also
// recursive and data-modifying ones), UNION/INTERSECT/EXCEPT, VALUES, aggregates and window
// functions, and INSERT/UPDATE/DELETE with RETURNING. Function and operator calls are resolved
// against pg_proc and pg_operator with Postgres' own overload rules (resolve.ts).
//
// Nullability: a column is nullable unless NOT NULL (or of a NOT NULL domain), and nullable again
// on the null side of an outer join unless a strict test in WHERE or an inner join's ON rules
// those rows out. Expressions follow function strictness: a strict function or operator is NULL
// only for a NULL input, except for a short list that also return NULL for some inputs (`->`,
// array subscripts, regexp_match, ...). Aggregates other than count are NULL over an empty input,
// which a query without GROUP BY can have.
import type { SelectStmt } from 'libpg-query';
import {
    conjuncts,
    get,
    is,
    kindOf,
    listItems,
    locationOf,
    str,
    strs,
    GiveUp,
    SqlError,
    type Body,
    type Node
} from './ast.ts';
import {
    OID,
    type Column,
    type Proc,
    type Relation,
    type StaticCatalog
} from './catalog.ts';
import {
    canCoerce,
    commonType,
    expandArgs,
    resolvePolymorphic,
    selectCandidate,
    ResolveError,
    type Candidate
} from './resolve.ts';

export interface Col {
    name: string;
    type: number;
    nullable: boolean;
}

export type Cardinality = 'one' | 'zero-or-one' | 'many' | 'none';

export interface Inferred {
    columns: Col[];
    params: Array<{ type: number; nullable: boolean }>;
    /** How many rows the statement returns, where keys and the statement's shape decide it. */
    cardinality: Cardinality;
}

interface Entry {
    id: number;
    alias: string;
    cols: Col[];
    /** The outer joins that NULL-extend it (an id each); strict tests clear it. */
    nullBy: Set<number>;
    relation?: Relation;
    /** A function in FROM that returns a scalar: its name alone means that value. */
    scalar?: boolean;
}

interface JoinNode {
    id: number;
    left: FromNode;
    right: FromNode;
    using: string[];
    type: string;
}

type FromNode = { entry: Entry } | { join: JoinNode };

interface Resolved {
    type: number;
    nullable: boolean;
}

/** A name a FROM item makes visible; `ignore` leaves out one join's NULL-extension. */
interface Item {
    name: string;
    entry?: Entry;
    resolve: (ignore?: number) => Resolved;
}

class Scope {
    readonly entries: Entry[] = [];
    readonly roots: FromNode[] = [];
    readonly narrowed = new Set<string>();
    /** GROUP BY with plain columns: every group has a row, so aggregates see one. */
    grouped = false;
    /** ROLLUP, CUBE or GROUPING SETS: grouped columns are NULL in the subtotal rows. */
    groupingSets = false;
    readonly parent: Scope | undefined;
    readonly ctes: Map<string, Col[]>;

    constructor(parent: Scope | undefined, ctes: Map<string, Col[]>) {
        this.parent = parent;
        this.ctes = ctes;
    }

    cte(name: string): Col[] | undefined {
        return this.ctes.get(name) ?? this.parent?.cte(name);
    }
}

interface Expr {
    type: number;
    nullable: boolean;
    /** The column name Postgres would give it, and how firmly (FigureColname's strength). */
    name?: string;
    strength: number;
    /** A bare `$n` whose type is still open. */
    param?: number;
    /** A `$n`, bare or cast: what `$1::int is null` marks as nullable. */
    nullParam?: number;
    /** The column a bare reference names. */
    ref?: { entry: Entry; column: string };
}

interface Selected {
    cols: Col[];
    cardinality: Cardinality;
    params?: Array<number | undefined>;
}

interface SelectOptions {
    resolveUnknowns: boolean;
    hints?: number[];
}

const strictButMayReturnNull = new Set([
    'array_length',
    'array_lower',
    'array_upper',
    'array_ndims',
    'array_position',
    'array_dims',
    'regexp_match',
    'regexp_substr',
    'regexp_instr',
    'jsonb_object_field',
    'jsonb_object_field_text',
    'jsonb_array_element',
    'jsonb_array_element_text',
    'jsonb_extract_path',
    'jsonb_extract_path_text',
    'jsonb_extract_path_op',
    'jsonb_extract_path_text_op',
    'json_object_field',
    'json_object_field_text',
    'json_array_element',
    'json_array_element_text',
    'json_extract_path',
    'json_extract_path_text',
    'json_extract_path_op',
    'json_extract_path_text_op',
    'jsonb_path_query_first',
    'jsonb_path_query_first_tz',
    'to_regclass',
    'to_regtype',
    'to_regproc',
    'to_regnamespace',
    'current_setting',
    'nullif',
    'jsonb_set_lax'
]);
const nonStrictButNotNull = new Set([
    'concat',
    'concat_ws',
    'format',
    'num_nulls',
    'num_nonnulls',
    'json_build_object',
    'jsonb_build_object',
    'json_build_array',
    'jsonb_build_array',
    'now',
    'statement_timestamp',
    'clock_timestamp',
    'transaction_timestamp',
    'random',
    'gen_random_uuid',
    'uuidv4',
    'uuidv7',
    'pg_backend_pid',
    'version',
    'current_database',
    'txid_current',
    'json_object',
    'jsonb_object'
]);
/** Set-returning functions whose rows can be NULL though their input is not. */
const srfMayYieldNull = new Set([
    'unnest',
    'jsonb_array_elements_text',
    'json_array_elements_text',
    'regexp_split_to_table',
    'jsonb_to_recordset',
    'json_to_recordset'
]);
const aggregateMayBeNull = new Set([
    'stddev',
    'stddev_samp',
    'var_samp',
    'variance',
    'covar_samp',
    'corr'
]);
const collectingAggregates = new Set([
    'array_agg',
    'json_agg',
    'jsonb_agg',
    'json_object_agg',
    'jsonb_object_agg'
]);
const windowNotNull = new Set([
    'row_number',
    'rank',
    'dense_rank',
    'percent_rank',
    'cume_dist',
    'ntile'
]);
const windowNullable = new Set(['lag', 'lead', 'nth_value']);
const strictOps = new Set([
    'AEXPR_OP',
    'AEXPR_LIKE',
    'AEXPR_ILIKE',
    'AEXPR_SIMILAR',
    'AEXPR_IN',
    'AEXPR_BETWEEN',
    'AEXPR_NOT_BETWEEN',
    'AEXPR_OP_ANY'
]);

const systemColumns: Record<string, number> = {
    ctid: OID.tid,
    xmin: OID.xid,
    xmax: OID.xid,
    cmin: OID.cid,
    cmax: OID.cid,
    tableoid: OID.oid
};

const svf: Record<string, [string, number]> = {
    SVFOP_CURRENT_DATE: ['current_date', OID.date],
    SVFOP_CURRENT_TIME: ['current_time', OID.timetz],
    SVFOP_CURRENT_TIME_N: ['current_time', OID.timetz],
    SVFOP_CURRENT_TIMESTAMP: ['current_timestamp', OID.timestamptz],
    SVFOP_CURRENT_TIMESTAMP_N: ['current_timestamp', OID.timestamptz],
    SVFOP_LOCALTIME: ['localtime', OID.time],
    SVFOP_LOCALTIME_N: ['localtime', OID.time],
    SVFOP_LOCALTIMESTAMP: ['localtimestamp', OID.timestamp],
    SVFOP_LOCALTIMESTAMP_N: ['localtimestamp', OID.timestamp],
    SVFOP_CURRENT_ROLE: ['current_role', OID.name],
    SVFOP_CURRENT_USER: ['current_user', OID.name],
    SVFOP_USER: ['user', OID.name],
    SVFOP_SESSION_USER: ['session_user', OID.name],
    SVFOP_CURRENT_CATALOG: ['current_catalog', OID.name],
    SVFOP_CURRENT_SCHEMA: ['current_schema', OID.name]
};

export class Inferrer {
    readonly #cat: StaticCatalog;
    readonly #params: Array<{
        type?: number;
        nullable: boolean;
        location?: number;
    }> = [];
    #nextEntry = 1;
    #reads: Set<Relation> | undefined;

    constructor(cat: StaticCatalog) {
        this.#cat = cat;
    }

    /** A whole statement: a SELECT, VALUES, or INSERT/UPDATE/DELETE. */
    statement(stmt: Node | undefined): Inferred {
        let out: Selected;
        if (is(stmt, 'SelectStmt')) {
            out = this.#select(stmt.SelectStmt, undefined, {
                resolveUnknowns: true
            });
        } else if (
            is(stmt, 'InsertStmt') ||
            is(stmt, 'UpdateStmt') ||
            is(stmt, 'DeleteStmt')
        ) {
            out = this.#modify(stmt, undefined);
        } else {
            throw new GiveUp(
                `statement ${kindOf(stmt) ?? '?'} is not typed statically`
            );
        }
        // Postgres describes a domain-typed column as the domain's base type.
        const columns = out.cols.map(c => ({
            ...c,
            type: this.#cat.baseType(c.type)
        }));
        const params = this.#params.map((p, i) => {
            if (p.type === undefined) {
                throw new SqlError(
                    `could not determine data type of parameter $${i + 1}`,
                    p.location
                );
            }
            return { type: p.type, nullable: p.nullable };
        });
        return { columns, params, cardinality: out.cardinality };
    }

    /** A view's or materialized view's query: its columns, which may be NULL, and what it reads. */
    query(stmt: Node | undefined): { cols: Col[]; reads: Set<Relation> } {
        const reads = new Set<Relation>();
        this.#reads = reads;
        const select = get(stmt, 'SelectStmt');
        if (select === undefined) {
            throw new GiveUp(`a view over ${kindOf(stmt)}`);
        }
        const out = this.#select(select, undefined, { resolveUnknowns: true });
        return { cols: out.cols, reads };
    }

    /** An expression over one table's row: a generated column's, say. */
    rowExpression(rel: Relation, expr: Node): Col {
        const scope = new Scope(undefined, new Map());
        const entry = this.#entry(
            scope,
            rel.name,
            rel.columns.map(c => this.#columnOf(c)),
            rel
        );
        scope.roots.push({ entry });
        const e = this.#expr(expr, scope);
        return { name: '', type: e.type, nullable: e.nullable };
    }

    // ------------------------------------------------------------------ SELECT

    #select(
        s: SelectStmt,
        outer: Scope | undefined,
        opts: SelectOptions
    ): Selected {
        const scope = new Scope(outer, new Map());
        if (s.withClause) {
            this.#with(s.withClause, scope);
        }
        if (s.op !== undefined && s.op !== 'SETOP_NONE') {
            return this.#setOperation(s, scope, opts);
        }
        if (s.valuesLists) {
            return this.#values(s, scope, opts);
        }
        if (s.intoClause) {
            throw new GiveUp('SELECT INTO');
        }
        for (const item of s.fromClause ?? []) {
            scope.roots.push(this.#from(item, scope, false));
        }

        // Strict tests in WHERE rule out the NULL rows of outer joins.
        this.#narrow(s.whereClause, scope);

        const groups = s.groupClause ?? [];
        scope.groupingSets = groups.some(g => is(g, 'GroupingSet'));
        scope.grouped = groups.length > 0 && !scope.groupingSets;

        const cols: Col[] = [];
        const exprs: Expr[] = [];
        for (const t of s.targetList ?? []) {
            const res = get(t, 'ResTarget') ?? {};
            const star = starOf(res.val);
            if (star) {
                for (const item of this.#expand(star, scope, res.val)) {
                    const r = item.resolve();
                    cols.push({
                        name: item.name,
                        type: r.type,
                        nullable: r.nullable
                    });
                    exprs.push({ ...r, name: item.name, strength: 2 });
                }
                continue;
            }
            const hint = opts.hints?.[cols.length];
            const e = this.#expr(res.val, scope);
            if (hint !== undefined && e.param !== undefined) {
                this.#coerce(e, hint, true);
            }
            // An output column that is still an untyped `$n` becomes text, as a string literal does.
            if (opts.resolveUnknowns && e.param !== undefined) {
                this.#coerce(e, OID.text);
            }
            const type =
                e.param === undefined ? e.type : this.#paramType(e.param);
            const name =
                res.name ??
                (e.strength > 0 ? (e.name ?? '?column?') : '?column?');
            cols.push({
                name,
                type,
                nullable:
                    e.nullable || (scope.groupingSets && e.ref !== undefined)
            });
            exprs.push(e);
        }

        if (s.whereClause) {
            this.#boolean(s.whereClause, scope, 'WHERE');
        }
        const outputNames = new Set(cols.map(c => c.name));
        for (const g of groups) {
            if (is(g, 'GroupingSet') || isOutputRef(g, outputNames)) {
                continue;
            }
            this.#expr(g, scope);
        }
        if (s.havingClause) {
            this.#boolean(s.havingClause, scope, 'HAVING');
        }
        for (const sort of s.sortClause ?? []) {
            const e = get(sort, 'SortBy')?.node;
            if (isOutputRef(e, outputNames)) {
                continue;
            }
            this.#expr(e, scope);
        }
        for (const d of s.distinctClause ?? []) {
            if (Object.keys(d).length > 0) {
                this.#expr(d, scope);
            }
        }
        this.#limit(s, scope);

        const out = opts.resolveUnknowns
            ? cols.map(c => resolveUnknown(c))
            : cols;
        return {
            cols: out,
            cardinality: this.#cardinality(s, scope, exprs),
            params: exprs.map(e => e.param)
        };
    }

    #setOperation(s: SelectStmt, scope: Scope, opts: SelectOptions): Selected {
        const op = (s.op ?? 'SETOP_UNION').replace('SETOP_', '');
        const l = this.#select(s.larg ?? {}, scope, { resolveUnknowns: false });
        const r = this.#select(s.rarg ?? {}, scope, { resolveUnknowns: false });
        if (l.cols.length !== r.cols.length) {
            throw new SqlError(
                `each ${op} query must have the same number of columns`
            );
        }
        const cols = l.cols.map((c, i) => {
            const rc = r.cols[i] ?? c;
            const type = this.#common([c.type, rc.type], op);
            const nullable =
                op === 'UNION'
                    ? c.nullable || rc.nullable
                    : op === 'INTERSECT'
                      ? c.nullable && rc.nullable
                      : c.nullable;
            // A bare `$n` output in either branch takes the column's common type.
            for (const p of [l.params?.[i], r.params?.[i]]) {
                if (p !== undefined) {
                    this.#coerce(
                        {
                            type: OID.unknown,
                            nullable: false,
                            strength: 0,
                            param: p
                        },
                        type
                    );
                }
            }
            return { name: c.name, type, nullable };
        });
        this.#limit(s, scope);
        return {
            cols: opts.resolveUnknowns
                ? cols.map(c => resolveUnknown(c))
                : cols,
            cardinality: isOne(s.limitCount) ? 'zero-or-one' : 'many',
            params: cols.map(() => undefined)
        };
    }

    #values(s: SelectStmt, scope: Scope, opts: SelectOptions): Selected {
        const rows = (s.valuesLists ?? []).map(row =>
            listItems(row).map(item => this.#expr(item, scope))
        );
        const width = rows[0]?.length ?? 0;
        const cols: Col[] = [];
        for (let i = 0; i < width; i++) {
            const exprs = rows.map(r => r[i]).filter(e => e !== undefined);
            const hint = opts.hints?.[i];
            const type =
                hint !== undefined && exprs.every(e => e.type === OID.unknown)
                    ? hint
                    : this.#common(
                          exprs.map(e => e.type),
                          'VALUES'
                      );
            for (const e of exprs) {
                this.#coerce(e, type);
            }
            cols.push({
                name: `column${i + 1}`,
                type,
                nullable: exprs.some(e => e.nullable)
            });
        }
        this.#limit(s, scope);
        return {
            cols: opts.resolveUnknowns
                ? cols.map(c => resolveUnknown(c))
                : cols,
            cardinality: rows.length === 1 ? 'one' : 'many'
        };
    }

    #limit(s: SelectStmt, scope: Scope): void {
        if (s.limitCount) {
            this.#coerce(this.#expr(s.limitCount, scope), OID.int8, true);
        }
        if (s.limitOffset) {
            this.#coerce(this.#expr(s.limitOffset, scope), OID.int8, true);
        }
    }

    #with(w: Body<'WithClause'>, scope: Scope): void {
        for (const c of w.ctes ?? []) {
            const cte = get(c, 'CommonTableExpr') ?? {};
            const name = cte.ctename ?? '';
            const aliases = strs(cte.aliascolnames);
            const q = cte.ctequery;
            let cols: Col[];
            const select = get(q, 'SelectStmt');
            if (
                select !== undefined &&
                w.recursive === true &&
                select.op === 'SETOP_UNION'
            ) {
                // The non-recursive term fixes the types; NULLs can come from either term.
                const anchor = this.#select(select.larg ?? {}, scope, {
                    resolveUnknowns: true
                }).cols;
                cols = rename(anchor, aliases);
                for (let round = 0; round < 3; round++) {
                    scope.ctes.set(name, cols);
                    const rec = this.#select(select.rarg ?? {}, scope, {
                        resolveUnknowns: true
                    }).cols;
                    const changed = widenNullability(cols, rec);
                    if (!changed) {
                        break;
                    }
                }
            } else if (select !== undefined) {
                cols = rename(
                    this.#select(select, scope, { resolveUnknowns: true }).cols,
                    aliases
                );
            } else if (
                is(q, 'InsertStmt') ||
                is(q, 'UpdateStmt') ||
                is(q, 'DeleteStmt')
            ) {
                cols = rename(this.#modify(q, scope).cols, aliases);
            } else {
                throw new GiveUp(`CTE over ${kindOf(q)}`);
            }
            scope.ctes.set(name, cols);
        }
    }

    // ------------------------------------------------------------------ FROM

    #from(item: Node, scope: Scope, underNullable: boolean): FromNode {
        if ('RangeVar' in item) {
            return { entry: this.#rangeVar(item.RangeVar, scope) };
        }
        if ('RangeSubselect' in item) {
            const b = item.RangeSubselect;
            const sub = get(b.subquery, 'SelectStmt') ?? {};
            // A LATERAL subquery sees the FROM items before it; any subquery sees outer queries.
            const parent = b.lateral === true ? scope : scope.parent;
            const out = this.#select(
                sub,
                parent ?? new Scope(undefined, scope.ctes),
                {
                    resolveUnknowns: true
                }
            );
            const cols = rename(out.cols, strs(b.alias?.colnames));
            return {
                entry: this.#entry(
                    scope,
                    b.alias?.aliasname ?? 'unnamed_subquery',
                    cols
                )
            };
        }
        if ('RangeFunction' in item) {
            return { entry: this.#rangeFunction(item.RangeFunction, scope) };
        }
        if ('JoinExpr' in item) {
            return this.#join(item.JoinExpr, item, scope, underNullable);
        }
        throw new GiveUp(`FROM item ${kindOf(item)}`);
    }

    #join(
        b: Body<'JoinExpr'>,
        item: Node,
        scope: Scope,
        underNullable: boolean
    ): FromNode {
        if (b.alias) {
            throw new GiveUp('an alias on a join');
        }
        const type = b.jointype ?? 'JOIN_INNER';
        const id = this.#nextEntry++;
        if (b.larg === undefined || b.rarg === undefined) {
            throw new GiveUp('a join without two sides');
        }
        const left = this.#from(
            b.larg,
            scope,
            underNullable || type === 'JOIN_RIGHT' || type === 'JOIN_FULL'
        );
        const right = this.#from(
            b.rarg,
            scope,
            underNullable || type === 'JOIN_LEFT' || type === 'JOIN_FULL'
        );
        if (type === 'JOIN_LEFT' || type === 'JOIN_FULL') {
            for (const e of entriesOf(right)) {
                e.nullBy.add(id);
            }
        }
        if (type === 'JOIN_RIGHT' || type === 'JOIN_FULL') {
            for (const e of entriesOf(left)) {
                e.nullBy.add(id);
            }
        }
        let using = strs(b.usingClause);
        if (b.isNatural === true) {
            const l = new Set(visible(left).map(i => i.name));
            using = [
                ...new Set(
                    visible(right)
                        .map(i => i.name)
                        .filter(n => l.has(n))
                )
            ];
        }
        for (const u of using) {
            if (!visible(left).some(i => i.name === u)) {
                throw new SqlError(
                    `column "${u}" specified in USING clause does not exist in left table`,
                    locationOf(item)
                );
            }
            if (!visible(right).some(i => i.name === u)) {
                throw new SqlError(
                    `column "${u}" specified in USING clause does not exist in right table`,
                    locationOf(item)
                );
            }
        }
        const join: FromNode = { join: { id, left, right, using, type } };
        if (b.quals) {
            // ON sees both sides; its strict tests filter an inner join's rows.
            const on = new Scope(scope.parent, scope.ctes);
            on.entries.push(...scope.entries);
            on.roots.push(...scope.roots, join);
            if (type === 'JOIN_INNER' && !underNullable) {
                this.#narrow(b.quals, on);
            }
            for (const n of on.narrowed) {
                scope.narrowed.add(n);
            }
            this.#boolean(b.quals, on, 'JOIN/ON');
        }
        return join;
    }

    #entry(
        scope: Scope,
        alias: string,
        cols: Col[],
        relation?: Relation
    ): Entry {
        const entry: Entry = {
            id: this.#nextEntry++,
            alias,
            cols,
            nullBy: new Set(),
            ...(relation && { relation })
        };
        scope.entries.push(entry);
        return entry;
    }

    #rangeVar(rv: Body<'RangeVar'>, scope: Scope): Entry {
        const relname = rv.relname ?? '';
        const alias = rv.alias?.aliasname ?? relname;
        const colnames = strs(rv.alias?.colnames);
        if (rv.schemaname === undefined) {
            const cte = scope.cte(relname);
            if (cte) {
                return this.#entry(scope, alias, rename(cte, colnames));
            }
        }
        const rel = this.#cat.relation(relname, rv.schemaname);
        if (rel === undefined || rel.kind === 'composite') {
            const shown =
                rv.schemaname === undefined
                    ? relname
                    : `${rv.schemaname}.${relname}`;
            throw new SqlError(
                `relation "${shown}" does not exist`,
                rv.location
            );
        }
        this.#reads?.add(rel);
        return this.#entry(
            scope,
            alias,
            rename(
                rel.columns.map(c => this.#columnOf(c)),
                colnames
            ),
            rel
        );
    }

    #columnOf(c: Column): Col {
        return {
            name: c.name,
            type: c.type,
            nullable: !(c.notNull || this.#domainNotNull(c.type))
        };
    }

    /** ctid, xmin, xmax, cmin, cmax and tableoid: every table has them, `*` leaves them out. */
    #systemColumn(
        name: string,
        entry: Entry | undefined,
        scope: Scope
    ): Item | undefined {
        const type = systemColumns[name];
        if (type === undefined) {
            return undefined;
        }
        const owners = entry
            ? [entry]
            : scope.entries.filter(
                  e =>
                      e.relation !== undefined &&
                      e.relation.kind !== 'view' &&
                      !['old', 'new', 'excluded'].includes(e.alias)
              );
        if (owners.length > 1) {
            throw new SqlError(`column reference "${name}" is ambiguous`);
        }
        const owner = owners[0];
        if (owner?.relation === undefined || owner.relation.kind === 'view') {
            return undefined;
        }
        return {
            name,
            resolve: (ignore?: number) => ({
                type,
                nullable: [...owner.nullBy].some(j => j !== ignore)
            })
        };
    }

    /** `t` for a FROM item `t`: the row as a composite value. */
    #wholeRow(entry: Entry): Item {
        const only = entry.cols[0];
        if (entry.scalar === true && only !== undefined) {
            return {
                name: entry.alias,
                resolve: (ignore?: number) => ({
                    type: only.type,
                    nullable:
                        only.nullable ||
                        [...entry.nullBy].some(j => j !== ignore)
                })
            };
        }
        const rel = entry.relation;
        const type = rel
            ? this.#cat.lookupType([rel.schema, rel.name])
            : undefined;
        return {
            name: entry.alias,
            resolve: (ignore?: number) => ({
                type: type ?? OID.record,
                nullable: [...entry.nullBy].some(j => j !== ignore)
            })
        };
    }

    #domainNotNull(oid: number): boolean {
        let t = this.#cat.type(oid);
        while (t?.kind === 'd') {
            if (t.notNull === true) {
                return true;
            }
            t = this.#cat.type(t.base);
        }
        return false;
    }

    #rangeFunction(rf: Body<'RangeFunction'>, scope: Scope): Entry {
        const functions = rf.functions ?? [];
        if (rf.is_rowsfrom === true || functions.length !== 1) {
            throw new GiveUp('ROWS FROM');
        }
        const [call, coldefs] = listItems(functions[0]);
        const alias = rf.alias?.aliasname;
        const colnames = strs(rf.alias?.colnames);
        // Functions in FROM see the items before them.
        const { expr, proc } = this.#funcCall(
            get(call, 'FuncCall') ?? {},
            scope,
            true
        );
        let cols: Col[];
        let scalar = false;
        const defs = get(coldefs, 'List')?.items ?? rf.coldeflist;
        if (defs !== undefined && defs.length > 0) {
            cols = defs.map(d => {
                const def = get(d, 'ColumnDef') ?? {};
                return {
                    name: def.colname ?? '',
                    type: this.#typeName(def.typeName),
                    nullable: true
                };
            });
        } else if (proc?.out) {
            cols = proc.out.map(o => ({
                name: o.name,
                type: o.type,
                nullable: true
            }));
        } else if (this.#cat.type(expr.type)?.kind === 'c') {
            cols = (this.#cat.type(expr.type)?.columns ?? []).map(c =>
                this.#columnOf(c)
            );
        } else {
            const name = proc?.name ?? expr.name ?? '?column?';
            const nullable = proc
                ? srfMayYieldNull.has(proc.name) ||
                  (!proc.retset && expr.nullable)
                : true;
            scalar = true;
            cols = [
                {
                    name: proc?.outName ?? alias ?? name,
                    type: expr.type,
                    nullable
                }
            ];
        }
        cols = rename(cols, colnames);
        if (rf.ordinality === true) {
            cols.push({ name: 'ordinality', type: OID.int8, nullable: false });
        }
        const entry = this.#entry(
            scope,
            alias ?? proc?.name ?? 'function',
            cols
        );
        if (scalar && rf.ordinality !== true) {
            entry.scalar = true;
        }
        return entry;
    }

    /** Strict tests ANDed into a WHERE or an inner join's ON: the columns they test are not NULL. */
    #narrow(where: Node | undefined, scope: Scope): void {
        for (const c of conjuncts(where)) {
            const operands: Array<Node | undefined> = [];
            const nullTest = get(c, 'NullTest');
            const aExpr = get(c, 'A_Expr');
            if (nullTest?.nulltesttype === 'IS_NOT_NULL') {
                operands.push(nullTest.arg);
            } else if (aExpr !== undefined && strictOps.has(aExpr.kind ?? '')) {
                operands.push(aExpr.lexpr);
                if (!is(aExpr.rexpr, 'List')) {
                    operands.push(aExpr.rexpr);
                }
            }
            for (const o of operands) {
                const ref = get(unwrapCast(o), 'ColumnRef');
                if (ref === undefined) {
                    continue;
                }
                const found = this.#lookup(ref, scope, false);
                if (found?.entry) {
                    scope.narrowed.add(`${found.entry.id}.${found.name}`);
                    found.entry.nullBy.clear();
                }
            }
        }
    }

    // ------------------------------------------------------------------ names

    #expand(
        star: { qualifier?: string[] },
        scope: Scope,
        at: Node | undefined
    ): Item[] {
        if (star.qualifier) {
            const entry = this.#findEntry(star.qualifier, scope);
            if (entry === undefined) {
                throw new SqlError(
                    `missing FROM-clause entry for table "${star.qualifier.at(-1)}"`,
                    locationOf(at)
                );
            }
            return entry.cols.map(c => this.#entryItem(entry, c, scope));
        }
        if (scope.roots.length === 0) {
            throw new SqlError(
                'SELECT * with no tables specified is not valid',
                locationOf(at)
            );
        }
        return scope.roots.flatMap(r => this.#visibleItems(r, scope));
    }

    #entryItem(entry: Entry, c: Col, scope: Scope): Item {
        return {
            name: c.name,
            entry,
            resolve: (ignore?: number) => ({
                type: c.type,
                nullable:
                    !scope.narrowed.has(`${entry.id}.${c.name}`) &&
                    (c.nullable || [...entry.nullBy].some(j => j !== ignore))
            })
        };
    }

    /** What a FROM item makes visible to unqualified names, in `*` order: USING columns first, once. */
    #visibleItems(n: FromNode, scope: Scope): Item[] {
        if ('entry' in n) {
            return n.entry.cols.map(c => this.#entryItem(n.entry, c, scope));
        }
        const { id, left, right, using, type } = n.join;
        const l = this.#visibleItems(left, scope);
        const r = this.#visibleItems(right, scope);
        const merged: Item[] = using.map(u => {
            const li = l.find(i => i.name === u);
            const ri = r.find(i => i.name === u);
            return {
                name: u,
                // INNER and LEFT JOIN USING give the left side's value, RIGHT the right's, FULL
                // coalesce(l, r).
                resolve: (ignore?: number): Resolved => {
                    const full = type === 'JOIN_FULL';
                    const a = li?.resolve(full ? id : ignore) ?? {
                        type: OID.unknown,
                        nullable: true
                    };
                    const b = ri?.resolve(full ? id : ignore) ?? {
                        type: OID.unknown,
                        nullable: true
                    };
                    const t = this.#common([a.type, b.type], 'JOIN/USING');
                    const nullable =
                        type === 'JOIN_INNER'
                            ? a.nullable && b.nullable
                            : type === 'JOIN_LEFT'
                              ? a.nullable
                              : type === 'JOIN_RIGHT'
                                ? b.nullable
                                : a.nullable || b.nullable;
                    return { type: t, nullable };
                }
            };
        });
        return [
            ...merged,
            ...l.filter(i => !using.includes(i.name)),
            ...r.filter(i => !using.includes(i.name))
        ];
    }

    #findEntry(names: string[], scope: Scope | undefined): Entry | undefined {
        for (let s = scope; s; s = s.parent) {
            const found = s.entries.filter(e =>
                names.length === 1
                    ? e.alias === names[0]
                    : e.relation?.name === names[1] &&
                      e.relation?.schema === names[0] &&
                      e.alias === names[1]
            );
            if (found.length > 1) {
                throw new SqlError(
                    `table reference "${names.at(-1)}" is ambiguous`
                );
            }
            if (found[0] !== undefined) {
                return found[0];
            }
        }
        return undefined;
    }

    /** A column reference: the item it names, searching outward through enclosing queries. */
    #lookup(
        ref: Body<'ColumnRef'>,
        scope: Scope,
        required = true
    ): Item | undefined {
        const fields = ref.fields ?? [];
        const names = fields.map(f => (is(f, 'String') ? str(f) : '*'));
        const column = names.at(-1) ?? '';
        if (names.length === 1) {
            for (let s: Scope | undefined = scope; s; s = s.parent) {
                const owner = s;
                const items = owner.roots
                    .flatMap(r => this.#visibleItems(r, owner))
                    .filter(i => i.name === column);
                if (items.length > 1) {
                    throw new SqlError(
                        `column reference "${column}" is ambiguous`,
                        ref.location
                    );
                }
                if (items[0] !== undefined) {
                    return items[0];
                }
            }
            if (!required) {
                return undefined;
            }
            const system = this.#systemColumn(column, undefined, scope);
            if (system) {
                return system;
            }
            const whole = this.#findEntry([column], scope);
            if (whole) {
                return this.#wholeRow(whole);
            }
            throw new SqlError(
                `column "${column}" does not exist`,
                ref.location
            );
        }
        const entry = this.#findEntry(names.slice(0, -1), scope);
        if (entry === undefined) {
            if (!required) {
                return undefined;
            }
            throw new SqlError(
                `missing FROM-clause entry for table "${names.at(-2)}"`,
                ref.location
            );
        }
        const cols = entry.cols.filter(c => c.name === column);
        if (cols.length > 1) {
            throw new SqlError(
                `column reference "${column}" is ambiguous`,
                ref.location
            );
        }
        const col = cols[0];
        if (col === undefined) {
            const system = this.#systemColumn(column, entry, scope);
            if (system) {
                return system;
            }
            if (!required) {
                return undefined;
            }
            throw new SqlError(
                `column ${names.slice(-2).join('.')} does not exist`,
                ref.location
            );
        }
        let owner: Scope | undefined = scope;
        while (owner && !owner.entries.includes(entry)) {
            owner = owner.parent;
        }
        return this.#entryItem(entry, col, owner ?? scope);
    }

    // ------------------------------------------------------------------ expressions

    #boolean(n: Node, scope: Scope, context: string): void {
        const e = this.#expr(n, scope);
        this.#coerce(e, OID.bool);
        if (
            e.type !== OID.bool &&
            e.type !== OID.unknown &&
            this.#cat.baseType(e.type) !== OID.bool
        ) {
            throw new SqlError(
                `argument of ${context} must be type boolean, not type ${this.#display(e.type)}`,
                locationOf(n)
            );
        }
    }

    #expr(n: Node | undefined, scope: Scope): Expr {
        if (n === undefined) {
            throw new GiveUp('a missing expression');
        }
        if ('A_Const' in n) {
            return constant(n.A_Const);
        }
        if ('ColumnRef' in n) {
            if (starOf(n)) {
                throw new GiveUp('a * outside a target list');
            }
            const item = this.#lookup(n.ColumnRef, scope);
            if (item === undefined) {
                throw new GiveUp('an unresolved column');
            }
            const r = item.resolve();
            return {
                ...r,
                name: item.name,
                strength: 2,
                ...(item.entry && {
                    ref: { entry: item.entry, column: item.name }
                })
            };
        }
        if ('ParamRef' in n) {
            return this.#param(n.ParamRef);
        }
        if ('TypeCast' in n) {
            return this.#typeCast(n.TypeCast, scope);
        }
        if ('CollateClause' in n) {
            return this.#expr(n.CollateClause.arg, scope);
        }
        if ('A_Expr' in n) {
            return this.#aExpr(n.A_Expr, scope, n);
        }
        if ('BoolExpr' in n) {
            const args = (n.BoolExpr.args ?? []).map(a => {
                const e = this.#expr(a, scope);
                this.#coerce(e, OID.bool);
                return e;
            });
            return {
                type: OID.bool,
                nullable: args.some(a => a.nullable),
                strength: 0
            };
        }
        if ('NullTest' in n) {
            const e = this.#expr(n.NullTest.arg, scope);
            this.#markNullable(e);
            return { type: OID.bool, nullable: false, strength: 0 };
        }
        if ('BooleanTest' in n) {
            const e = this.#expr(n.BooleanTest.arg, scope);
            this.#coerce(e, OID.bool);
            return { type: OID.bool, nullable: false, strength: 0 };
        }
        if ('FuncCall' in n) {
            return this.#funcCall(n.FuncCall, scope, false).expr;
        }
        if ('CoalesceExpr' in n) {
            const args = (n.CoalesceExpr.args ?? []).map(a =>
                this.#expr(a, scope)
            );
            const type = this.#common(
                args.map(a => a.type),
                'COALESCE'
            );
            for (const a of args) {
                this.#coerce(a, type);
            }
            for (const a of args.slice(0, -1)) {
                this.#markNullable(a);
            }
            return {
                type,
                nullable: args.every(a => a.nullable),
                name: 'coalesce',
                strength: 2
            };
        }
        if ('MinMaxExpr' in n) {
            const greatest = n.MinMaxExpr.op === 'IS_GREATEST';
            const args = (n.MinMaxExpr.args ?? []).map(a =>
                this.#expr(a, scope)
            );
            const type = this.#common(
                args.map(a => a.type),
                greatest ? 'GREATEST' : 'LEAST'
            );
            for (const a of args) {
                this.#coerce(a, type);
            }
            return {
                type,
                nullable: args.every(a => a.nullable),
                name: greatest ? 'greatest' : 'least',
                strength: 2
            };
        }
        if ('CaseExpr' in n) {
            return this.#case(n.CaseExpr, scope);
        }
        if ('A_ArrayExpr' in n) {
            const elems = (n.A_ArrayExpr.elements ?? []).map(e =>
                this.#expr(e, scope)
            );
            if (elems.length === 0) {
                throw new SqlError(
                    'cannot determine type of empty array',
                    n.A_ArrayExpr.location
                );
            }
            const elem = this.#common(
                elems.map(e =>
                    this.#cat.isArray(e.type)
                        ? this.#cat.elementOf(e.type)
                        : e.type
                ),
                'ARRAY'
            );
            for (const e of elems) {
                if (!this.#cat.isArray(e.type)) {
                    this.#coerce(e, elem);
                }
            }
            return {
                type: this.#cat.arrayOf(elem),
                nullable: false,
                name: 'array',
                strength: 2
            };
        }
        if ('RowExpr' in n) {
            for (const a of n.RowExpr.args ?? []) {
                this.#expr(a, scope);
            }
            return {
                type: OID.record,
                nullable: false,
                name: 'row',
                strength: 2
            };
        }
        if ('SubLink' in n) {
            return this.#subLink(n.SubLink, scope);
        }
        if ('SQLValueFunction' in n) {
            const [name, type] = svf[n.SQLValueFunction.op ?? ''] ?? [
                '?column?',
                OID.text
            ];
            return { type, nullable: false, name, strength: 2 };
        }
        if ('A_Indirection' in n) {
            return this.#indirection(n.A_Indirection, scope, n);
        }
        if ('GroupingFunc' in n) {
            return {
                type: OID.int4,
                nullable: false,
                name: 'grouping',
                strength: 2
            };
        }
        if ('NamedArgExpr' in n) {
            return this.#expr(n.NamedArgExpr.arg, scope);
        }
        if ('SetToDefault' in n) {
            return { type: OID.unknown, nullable: true, strength: 0 };
        }
        throw new GiveUp(`expression ${kindOf(n)}`);
    }

    #param(b: Body<'ParamRef'>): Expr {
        const i = b.number ?? 0;
        while (this.#params.length < i) {
            this.#params.push({ nullable: false });
        }
        const p = this.#params[i - 1];
        if (p === undefined) {
            throw new GiveUp('parameter $0');
        }
        p.location ??= b.location;
        return {
            type: p.type ?? OID.unknown,
            nullable: p.nullable,
            strength: 0,
            param: i,
            nullParam: i
        };
    }

    #paramType(i: number): number {
        return this.#params[i - 1]?.type ?? OID.unknown;
    }

    #typeCast(b: Body<'TypeCast'>, scope: Scope): Expr {
        const target = this.#typeName(b.typeName);
        const array = get(b.arg, 'A_ArrayExpr');
        if (array !== undefined && (array.elements ?? []).length === 0) {
            return {
                type: target,
                nullable: false,
                name: 'array',
                strength: 2
            };
        }
        const arg = this.#expr(b.arg, scope);
        this.#coerce(arg, target);
        const typeLast = str(b.typeName?.names?.at(-1));
        const np =
            arg.nullParam === undefined ? {} : { nullParam: arg.nullParam };
        if (arg.strength > 1) {
            return {
                type: target,
                nullable: arg.nullable,
                name: arg.name ?? typeLast,
                strength: arg.strength,
                ...np
            };
        }
        return {
            type: target,
            nullable: arg.nullable,
            name: typeLast,
            strength: 1,
            ...np
        };
    }

    #case(b: Body<'CaseExpr'>, scope: Scope): Expr {
        const subject = b.arg ? this.#expr(b.arg, scope) : undefined;
        const results: Expr[] = [];
        for (const w of b.args ?? []) {
            const when = get(w, 'CaseWhen') ?? {};
            if (subject) {
                this.#operator(
                    ['='],
                    subject,
                    this.#expr(when.expr, scope),
                    when.expr
                );
            } else if (when.expr) {
                this.#boolean(when.expr, scope, 'CASE/WHEN');
            }
            results.push(this.#expr(when.result, scope));
        }
        const otherwise = b.defresult
            ? this.#expr(b.defresult, scope)
            : undefined;
        const all = otherwise ? [...results, otherwise] : results;
        const type = this.#common(
            all.map(r => r.type),
            'CASE'
        );
        for (const r of all) {
            this.#coerce(r, type);
        }
        const named =
            otherwise && otherwise.strength > 1
                ? {
                      name: otherwise.name ?? 'case',
                      strength: otherwise.strength
                  }
                : { name: 'case', strength: 1 };
        return {
            type,
            nullable: !otherwise || all.some(r => r.nullable),
            ...named
        };
    }

    #indirection(b: Body<'A_Indirection'>, scope: Scope, n: Node): Expr {
        const arg = this.#expr(b.arg, scope);
        let { type, name, strength, nullable } = arg;
        for (const ind of b.indirection ?? []) {
            const indices = get(ind, 'A_Indices');
            if (indices !== undefined) {
                if (!this.#cat.isArray(type)) {
                    throw new SqlError(
                        `cannot subscript type ${this.#display(type)} because it does not support subscripting`,
                        locationOf(n)
                    );
                }
                for (const k of [indices.uidx, indices.lidx]) {
                    if (k) {
                        this.#coerce(this.#expr(k, scope), OID.int4);
                    }
                }
                if (indices.is_slice !== true) {
                    type = this.#cat.elementOf(type);
                }
                nullable = true;
            } else if (is(ind, 'String')) {
                const t = this.#cat.type(this.#cat.baseType(type));
                const col = t?.columns?.find(c => c.name === str(ind));
                if (col === undefined) {
                    throw new GiveUp('a field of a composite value');
                }
                type = col.type;
                name = str(ind);
                strength = 2;
                nullable = true;
            } else {
                throw new GiveUp("a composite value's *");
            }
        }
        return {
            type,
            nullable,
            ...(name !== undefined && { name }),
            strength
        };
    }

    #aExpr(b: Body<'A_Expr'>, scope: Scope, at: Node): Expr {
        const name = strs(b.name);
        switch (b.kind) {
            case 'AEXPR_OP':
            case 'AEXPR_LIKE':
            case 'AEXPR_ILIKE':
            case 'AEXPR_SIMILAR': {
                const l = b.lexpr ? this.#expr(b.lexpr, scope) : undefined;
                const r = this.#expr(b.rexpr, scope);
                return this.#operator(name, l, r, at);
            }
            case 'AEXPR_OP_ANY':
            case 'AEXPR_OP_ALL': {
                const l = this.#expr(b.lexpr, scope);
                const r = this.#expr(b.rexpr, scope);
                const elem =
                    r.type === OID.unknown
                        ? OID.unknown
                        : this.#cat.isArray(r.type)
                          ? this.#cat.elementOf(r.type)
                          : undefined;
                if (elem === undefined) {
                    throw new SqlError(
                        'op ANY/ALL (array) requires array on right side',
                        locationOf(at)
                    );
                }
                const res = this.#operatorTypes(name, l.type, elem, at);
                this.#coerce(l, res.args[0] ?? OID.unknown);
                if (r.param !== undefined) {
                    this.#coerce(
                        r,
                        this.#cat.arrayOf(res.args[1] ?? OID.unknown)
                    );
                }
                return {
                    type: OID.bool,
                    nullable: l.nullable || r.nullable,
                    strength: 0
                };
            }
            case 'AEXPR_DISTINCT':
            case 'AEXPR_NOT_DISTINCT': {
                const l = this.#expr(b.lexpr, scope);
                const r = this.#expr(b.rexpr, scope);
                this.#operator(['='], l, r, at);
                this.#markNullable(l);
                this.#markNullable(r);
                return { type: OID.bool, nullable: false, strength: 0 };
            }
            case 'AEXPR_NULLIF': {
                const l = this.#expr(b.lexpr, scope);
                const r = this.#expr(b.rexpr, scope);
                this.#operator(['='], l, r, at);
                const type =
                    l.param === undefined ? l.type : this.#paramType(l.param);
                return {
                    type: type === OID.unknown ? r.type : type,
                    nullable: true,
                    name: 'nullif',
                    strength: 2
                };
            }
            case 'AEXPR_IN': {
                const l = this.#expr(b.lexpr, scope);
                const items = listItems(b.rexpr).map(i => this.#expr(i, scope));
                for (const item of items) {
                    this.#operator(name, l, item, at);
                }
                return {
                    type: OID.bool,
                    nullable: l.nullable || items.some(i => i.nullable),
                    strength: 0
                };
            }
            case 'AEXPR_BETWEEN':
            case 'AEXPR_NOT_BETWEEN':
            case 'AEXPR_BETWEEN_SYM':
            case 'AEXPR_NOT_BETWEEN_SYM': {
                const l = this.#expr(b.lexpr, scope);
                const [lo, hi] = listItems(b.rexpr).map(i =>
                    this.#expr(i, scope)
                );
                if (lo === undefined || hi === undefined) {
                    throw new GiveUp('BETWEEN without bounds');
                }
                this.#operator(['>='], l, lo, at);
                this.#operator(['<='], l, hi, at);
                return {
                    type: OID.bool,
                    nullable: l.nullable || lo.nullable || hi.nullable,
                    strength: 0
                };
            }
            default:
                throw new GiveUp(`operator form ${b.kind}`);
        }
    }

    /** An operator call: overload resolution over pg_operator, then the chosen operator's types. */
    #operator(
        name: string[],
        l: Expr | undefined,
        r: Expr,
        at: Node | undefined
    ): Expr {
        const res = this.#operatorTypes(name, l?.type, r.type, at);
        if (l) {
            this.#coerce(l, res.args[0] ?? OID.unknown);
        }
        this.#coerce(r, res.args.at(-1) ?? OID.unknown);
        const nullable =
            (l?.nullable ?? false) ||
            r.nullable ||
            strictButMayReturnNull.has(res.code);
        return { type: res.ret, nullable, strength: 0 };
    }

    #operatorTypes(
        names: string[],
        left: number | undefined,
        right: number,
        at: Node | undefined
    ): { args: number[]; ret: number; code: string } {
        const name = names.at(-1) ?? '';
        const ops = (this.#cat.operators.get(name) ?? []).filter(o =>
            left === undefined ? o.kind === 'l' : o.kind === 'b'
        );
        const inputs = left === undefined ? [right] : [left, right];
        const candidates = ops.map(o => ({
            args: left === undefined ? [o.right] : [o.left, o.right],
            ret: o.result,
            source: o
        }));
        try {
            const chosen = selectCandidate(
                this.#cat,
                candidates,
                inputs,
                left !== undefined
            );
            const { args, ret } = resolvePolymorphic(
                this.#cat,
                chosen.args,
                chosen.ret,
                inputs
            );
            return { args, ret, code: chosen.source.code };
        } catch (e) {
            if (!(e instanceof ResolveError)) {
                throw e;
            }
            if (this.#cat.extensions.size > 0) {
                throw new GiveUp(`operator ${name} (an extension's, maybe)`);
            }
            const shown = inputs.map(t => this.#display(t));
            const sig = `${left === undefined ? '' : `${shown[0]} `}${name} ${shown.at(-1)}`;
            if (e.message === 'ambiguous') {
                throw new SqlError(
                    `operator is not unique: ${sig}`,
                    locationOf(at)
                );
            }
            if (e.message === 'none') {
                throw new SqlError(
                    `operator does not exist: ${sig}`,
                    locationOf(at)
                );
            }
            throw new SqlError(e.message, locationOf(at));
        }
    }

    #funcCall(
        b: Body<'FuncCall'>,
        scope: Scope,
        inFrom: boolean
    ): { expr: Expr; proc?: Proc } {
        const names = strs(b.funcname);
        const fname = names.at(-1) ?? '';
        const args = (b.args ?? []).map(a => this.#expr(a, scope));
        if (b.agg_filter) {
            this.#boolean(b.agg_filter, scope, 'FILTER');
        }
        for (const o of b.agg_order ?? []) {
            this.#expr(get(o, 'SortBy')?.node, scope);
        }
        if (b.over) {
            for (const p of b.over.partitionClause ?? []) {
                this.#expr(p, scope);
            }
            for (const o of b.over.orderClause ?? []) {
                this.#expr(get(o, 'SortBy')?.node, scope);
            }
        }
        if (b.func_variadic === true) {
            throw new GiveUp('VARIADIC in a call');
        }
        const inputs = args.map(a => a.type);
        const procs = this.#cat.procs(names);
        const candidates: Array<Candidate<Proc>> = [];
        const within = b.agg_within_group === true;
        for (const p of procs) {
            const ordered = p.kind === 'o' || p.kind === 'h';
            if (
                within
                    ? !ordered
                    : ordered || (b.over ? p.kind === 'f' : p.kind === 'w')
            ) {
                continue;
            }
            if (b.agg_star === true && p.kind !== 'a') {
                continue;
            }
            const expanded = expandArgs(
                p.args,
                p.ndefaults,
                p.variadic,
                args.length
            );
            if (expanded) {
                candidates.push({ args: expanded, ret: p.ret, source: p });
            }
        }
        let chosen: Candidate<Proc>;
        try {
            chosen = selectCandidate(this.#cat, candidates, inputs);
        } catch (e) {
            if (!(e instanceof ResolveError)) {
                throw e;
            }
            if (procs.length === 0 && this.#cat.extensions.size > 0) {
                throw new GiveUp(`function ${fname} (an extension's, maybe)`);
            }
            const shownArgs =
                b.agg_star === true
                    ? '*'
                    : inputs.map(t => this.#display(t)).join(', ');
            const sig = `${names.join('.')}(${shownArgs})`;
            if (e.message === 'ambiguous') {
                throw new SqlError(`function ${sig} is not unique`, b.location);
            }
            throw new SqlError(`function ${sig} does not exist`, b.location);
        }
        const proc = chosen.source;
        let resolved: { args: number[]; ret: number };
        try {
            resolved = resolvePolymorphic(
                this.#cat,
                chosen.args,
                chosen.ret,
                inputs
            );
        } catch (e) {
            if (e instanceof ResolveError) {
                throw new SqlError(e.message, b.location);
            }
            throw e;
        }
        for (const [i, a] of args.entries()) {
            const t = resolved.args[i] ?? OID.any;
            if (t !== OID.any) {
                this.#coerce(a, t);
            }
        }
        const nullable = this.#callNullable(proc, b, args, scope);
        if (proc.out && !inFrom) {
            return {
                expr: { type: OID.record, nullable, name: fname, strength: 2 },
                proc
            };
        }
        return {
            expr: { type: resolved.ret, nullable, name: fname, strength: 2 },
            proc
        };
    }

    #callNullable(
        proc: Proc,
        b: Body<'FuncCall'>,
        args: Expr[],
        scope: Scope
    ): boolean {
        const fname = proc.name;
        const anyNullable = args.some(a => a.nullable);
        if (proc.kind === 'a' || proc.kind === 'o' || proc.kind === 'h') {
            // Over a non-empty group (GROUP BY, or a window frame holding the current row) an
            // aggregate of non-NULL values is not NULL, but for a few statistics that need two rows.
            const nonEmpty = scope.grouped || b.over !== undefined;
            if (fname === 'count' || fname === 'regr_count') {
                return false;
            }
            if (
                b.agg_filter !== undefined ||
                proc.kind !== 'a' ||
                aggregateMayBeNull.has(fname) ||
                fname.startsWith('regr_')
            ) {
                return true;
            }
            if (collectingAggregates.has(fname)) {
                return !nonEmpty;
            }
            return !nonEmpty || anyNullable;
        }
        if (proc.schema !== 'pg_catalog') {
            // A function of the schema's own: what its body returns is not followed, so it may be
            // NULL.
            return true;
        }
        if (proc.kind === 'w') {
            return windowNotNull.has(fname)
                ? false
                : windowNullable.has(fname) || anyNullable;
        }
        if (proc.retset && srfMayYieldNull.has(fname)) {
            // unnest(tags) in a select list: an array's elements may be NULL.
            return true;
        }
        if (proc.strict) {
            const second = args[1];
            return (
                anyNullable ||
                strictButMayReturnNull.has(fname) ||
                (fname === 'substring' &&
                    second !== undefined &&
                    this.#cat.type(second.type)?.category === 'S')
            );
        }
        return !nonStrictButNotNull.has(fname);
    }

    #subLink(b: Body<'SubLink'>, scope: Scope): Expr {
        const sub = get(b.subselect, 'SelectStmt') ?? {};
        const out = this.#select(sub, scope, { resolveUnknowns: true });
        switch (b.subLinkType) {
            case 'EXISTS_SUBLINK':
                return {
                    type: OID.bool,
                    nullable: false,
                    name: 'exists',
                    strength: 2
                };
            case 'EXPR_SUBLINK': {
                const c = out.cols[0];
                if (out.cols.length !== 1 || c === undefined) {
                    throw new SqlError(
                        'subquery must return only one column',
                        b.location
                    );
                }
                const named =
                    sub.op !== undefined && sub.op !== 'SETOP_NONE'
                        ? { strength: 0 }
                        : {
                              name: c.name,
                              strength: c.name === '?column?' ? 0 : 2
                          };
                return { type: c.type, nullable: true, ...named };
            }
            case 'ARRAY_SUBLINK': {
                const c = out.cols[0] ?? { type: OID.unknown };
                return {
                    type: this.#cat.isArray(c.type)
                        ? c.type
                        : this.#cat.arrayOf(c.type),
                    nullable: false,
                    name: 'array',
                    strength: 2
                };
            }
            case 'ANY_SUBLINK':
            case 'ALL_SUBLINK': {
                const l = this.#expr(b.testexpr, scope);
                const c = out.cols[0] ?? { type: OID.unknown, nullable: true };
                this.#operator(
                    b.operName ? strs(b.operName) : ['='],
                    l,
                    { type: c.type, nullable: c.nullable, strength: 0 },
                    b.testexpr
                );
                return {
                    type: OID.bool,
                    nullable: l.nullable || c.nullable,
                    strength: 0
                };
            }
            default:
                throw new GiveUp(`subquery ${b.subLinkType}`);
        }
    }

    // ------------------------------------------------------------------ INSERT, UPDATE, DELETE

    #modify(
        stmt:
            | { InsertStmt: Body<'InsertStmt'> }
            | { UpdateStmt: Body<'UpdateStmt'> }
            | { DeleteStmt: Body<'DeleteStmt'> },
        outer: Scope | undefined
    ): Selected {
        const b: Body<'InsertStmt'> & Body<'UpdateStmt'> & Body<'DeleteStmt'> =
            'InsertStmt' in stmt
                ? stmt.InsertStmt
                : 'UpdateStmt' in stmt
                  ? stmt.UpdateStmt
                  : stmt.DeleteStmt;
        const insert = 'InsertStmt' in stmt;
        const scope = new Scope(outer, new Map());
        if (b.withClause) {
            this.#with(b.withClause, scope);
        }
        const rv = b.relation ?? {};
        const rel = this.#cat.relation(rv.relname ?? '', rv.schemaname);
        if (rel === undefined || rel.kind !== 'table') {
            if (rel?.kind === 'view') {
                throw new GiveUp('writing through a view');
            }
            throw new SqlError(
                `relation "${rv.relname}" does not exist`,
                rv.location
            );
        }
        const column = (name: string | undefined, at?: number): Column => {
            const c = rel.columns.find(x => x.name === name);
            if (c === undefined) {
                throw new SqlError(
                    `column "${name}" of relation "${rel.name}" does not exist`,
                    at
                );
            }
            return c;
        };
        const assign = (c: Column, e: Expr, at: Node | undefined): void => {
            if (c.generated !== undefined && !is(at, 'SetToDefault')) {
                throw new SqlError(
                    `cannot insert a non-DEFAULT value into column "${c.name}"`,
                    locationOf(at)
                );
            }
            const p =
                e.param === undefined ? undefined : this.#params[e.param - 1];
            if (
                p !== undefined &&
                !(c.notNull || this.#domainNotNull(c.type))
            ) {
                p.nullable = true;
            }
            this.#coerce(e, c.type, true, c.name);
        };

        let cardinality: Cardinality = 'many';
        if (insert) {
            cardinality = this.#insertSource(b, rel, scope, column, assign);
        }

        const target = this.#entry(
            scope,
            rv.alias?.aliasname ?? rel.name,
            rel.columns.map(c => this.#columnOf(c)),
            rel
        );
        scope.roots.push({ entry: target });
        for (const item of b.fromClause ?? b.usingClause ?? []) {
            scope.roots.push(this.#from(item, scope, false));
        }

        if ('UpdateStmt' in stmt) {
            this.#updateTargets(b.targetList ?? [], scope, column, assign);
        }
        if (b.whereClause) {
            this.#narrow(b.whereClause, scope);
            this.#boolean(b.whereClause, scope, 'WHERE');
        }
        if (!insert) {
            cardinality = this.#keyPinned(rel, target, b.whereClause, scope)
                ? 'zero-or-one'
                : 'many';
        }

        if (b.onConflictClause) {
            const oc = b.onConflictClause;
            const conflict = new Scope(scope.parent, scope.ctes);
            conflict.entries.push(target);
            conflict.roots.push({ entry: target });
            const excluded = this.#entry(
                conflict,
                'excluded',
                rel.columns.map(c => this.#columnOf(c)),
                rel
            );
            conflict.roots.push({ entry: excluded });
            for (const t of oc.targetList ?? []) {
                const res = get(t, 'ResTarget') ?? {};
                const c = column(res.name, res.location);
                if (is(res.val, 'SetToDefault')) {
                    continue;
                }
                assign(c, this.#expr(res.val, conflict), res.val);
            }
            if (oc.whereClause) {
                this.#boolean(oc.whereClause, conflict, 'WHERE');
            }
        }

        const returning = b.returningClause?.exprs ?? [];
        if (returning.length === 0) {
            return { cols: [], cardinality: 'none' };
        }
        // RETURNING old.* / new.* (Postgres 18).
        const oldEntry = this.#entry(
            scope,
            'old',
            rel.columns.map(c => this.#columnOf(c)),
            rel
        );
        const newEntry = this.#entry(
            scope,
            'new',
            rel.columns.map(c => this.#columnOf(c)),
            rel
        );
        if (insert) {
            oldEntry.nullBy.add(0);
        }
        if ('DeleteStmt' in stmt) {
            newEntry.nullBy.add(0);
        }
        const cols: Col[] = [];
        for (const t of returning) {
            const res = get(t, 'ResTarget') ?? {};
            const star = starOf(res.val);
            if (star) {
                for (const item of this.#expand(star, scope, res.val)) {
                    cols.push({ name: item.name, ...item.resolve() });
                }
                continue;
            }
            const e = this.#expr(res.val, scope);
            cols.push({
                name:
                    res.name ??
                    (e.strength > 0 ? (e.name ?? '?column?') : '?column?'),
                type: e.type,
                nullable: e.nullable
            });
        }
        return { cols: cols.map(c => resolveUnknown(c)), cardinality };
    }

    /** INSERT's VALUES or SELECT, checked against its target columns. */
    #insertSource(
        b: Body<'InsertStmt'>,
        rel: Relation,
        scope: Scope,
        column: (name: string | undefined, at?: number) => Column,
        assign: (c: Column, e: Expr, at: Node | undefined) => void
    ): Cardinality {
        const targets: Column[] = b.cols
            ? b.cols.map(c => {
                  const res = get(c, 'ResTarget') ?? {};
                  return column(res.name, res.location);
              })
            : rel.columns;
        const select = get(b.selectStmt, 'SelectStmt');
        if (select === undefined) {
            return 'one';
        }
        if (select.valuesLists && !select.withClause) {
            const rows = select.valuesLists;
            for (const row of rows) {
                const items = listItems(row);
                if (items.length > targets.length) {
                    throw new SqlError(
                        'INSERT has more expressions than target columns',
                        locationOf(items[targets.length])
                    );
                }
                for (const [i, item] of items.entries()) {
                    const target = targets[i];
                    if (is(item, 'SetToDefault') || target === undefined) {
                        continue;
                    }
                    assign(target, this.#expr(item, scope), item);
                }
            }
            if (rows.length !== 1) {
                return 'many';
            }
            return b.onConflictClause?.action === 'ONCONFLICT_NOTHING'
                ? 'zero-or-one'
                : 'one';
        }
        const out = this.#select(select, scope, {
            resolveUnknowns: true,
            hints: targets.map(t => t.type)
        });
        for (const [i, c] of out.cols.entries()) {
            const t = targets[i];
            if (t === undefined) {
                throw new SqlError(
                    'INSERT has more expressions than target columns'
                );
            }
            if (!canCoerce(this.#cat, c.type, t.type, true)) {
                throw new SqlError(
                    `column "${t.name}" is of type ${this.#display(t.type)} but expression is of type ${this.#display(c.type)}`
                );
            }
        }
        return 'many';
    }

    #updateTargets(
        targetList: Node[],
        scope: Scope,
        column: (name: string | undefined, at?: number) => Column,
        assign: (c: Column, e: Expr, at: Node | undefined) => void
    ): void {
        for (const t of targetList) {
            const res = get(t, 'ResTarget') ?? {};
            if ((res.indirection ?? []).length > 0) {
                throw new GiveUp('an UPDATE of part of a column');
            }
            const c = column(res.name, res.location);
            const multi = get(res.val, 'MultiAssignRef');
            if (multi === undefined) {
                if (is(res.val, 'SetToDefault')) {
                    continue;
                }
                assign(c, this.#expr(res.val, scope), res.val);
            } else {
                const row = get(multi.source, 'RowExpr');
                if (row === undefined) {
                    throw new GiveUp('UPDATE SET (...) = (subquery)');
                }
                const src = row.args?.[(multi.colno ?? 1) - 1];
                if (is(src, 'SetToDefault')) {
                    continue;
                }
                assign(c, this.#expr(src, scope), src);
            }
        }
    }

    // ------------------------------------------------------------------ cardinality

    /**
     * One row at most: a key of the driving table is pinned by `col = value` tests, and every join
     * follows a key.
     */
    #cardinality(s: SelectStmt, scope: Scope, exprs: Expr[]): Cardinality {
        const groups = s.groupClause ?? [];
        const aggregate =
            groups.length === 0 &&
            exprs.some(
                e => e.name !== undefined && this.#isAggregateName(e.name)
            ) &&
            !(s.targetList ?? []).some(t =>
                is(get(t, 'ResTarget')?.val, 'ColumnRef')
            );
        if (aggregate && !s.havingClause) {
            return 'one';
        }
        if ((s.fromClause ?? []).length === 0) {
            return 'one';
        }
        const limitOne = isOne(s.limitCount);
        if (scope.entries.length === 0) {
            return limitOne ? 'zero-or-one' : 'many';
        }
        // Entries known to give at most one row, starting from those whose key WHERE pins to
        // constants.
        const eqs = equalities(s.whereClause);
        for (const join of joinQuals(s.fromClause ?? [])) {
            eqs.push(...equalities(join));
        }
        const single = new Set<Entry>();
        const resolve = (ref: Body<'ColumnRef'>): Entry | undefined =>
            this.#lookup(ref, scope, false)?.entry;
        let grew = true;
        while (grew) {
            grew = false;
            for (const e of scope.entries) {
                if (single.has(e) || e.relation === undefined) {
                    continue;
                }
                const pinned = pinnedColumns(eqs, e, resolve, single);
                if (
                    e.relation.keys.some(k =>
                        k.columns.every(c => pinned.has(c))
                    )
                ) {
                    single.add(e);
                    grew = true;
                }
            }
        }
        if (scope.entries.every(e => single.has(e))) {
            return 'zero-or-one';
        }
        return limitOne ? 'zero-or-one' : 'many';
    }

    #keyPinned(
        rel: Relation,
        target: Entry,
        where: Node | undefined,
        scope: Scope
    ): boolean {
        const pinned = new Set<string>();
        for (const pair of equalities(where)) {
            for (const [a, other] of [pair, [pair[1], pair[0]]] as const) {
                const ref = get(a, 'ColumnRef');
                if (
                    ref !== undefined &&
                    !is(other, 'ColumnRef') &&
                    this.#lookup(ref, scope, false)?.entry === target
                ) {
                    pinned.add(str(ref.fields?.at(-1)));
                }
            }
        }
        return rel.keys.some(k => k.columns.every(c => pinned.has(c)));
    }

    #isAggregateName(name: string): boolean {
        return this.#cat.procs([name]).some(p => p.kind === 'a');
    }

    // ------------------------------------------------------------------ types

    #common(types: number[], context: string): number {
        try {
            return commonType(this.#cat, types, context);
        } catch (e) {
            if (e instanceof ResolveError) {
                throw new SqlError(e.message);
            }
            throw e;
        }
    }

    /** Gives an open `$n` the type its context needs; checks an assignment's coercion. */
    #coerce(
        e: Expr,
        target: number,
        assignment = false,
        column?: string
    ): void {
        if (e.param !== undefined) {
            const p = this.#params[e.param - 1];
            if (p !== undefined && p.type === undefined) {
                if (target !== OID.unknown && target !== OID.any) {
                    p.type = target;
                }
                return;
            }
        }
        if (
            e.type === OID.unknown ||
            target === OID.unknown ||
            target === OID.any
        ) {
            return;
        }
        if (
            assignment &&
            column !== undefined &&
            !canCoerce(this.#cat, e.type, target, true)
        ) {
            throw new SqlError(
                `column "${column}" is of type ${this.#display(target)} but expression is of type ${this.#display(e.type)}`
            );
        }
    }

    #markNullable(e: Expr): void {
        const p =
            e.nullParam === undefined
                ? undefined
                : this.#params[e.nullParam - 1];
        if (p !== undefined) {
            p.nullable = true;
        }
    }

    #typeName(tn: Body<'TypeName'> | undefined): number {
        return resolveTypeName(this.#cat, tn);
    }

    /** A type as Postgres' messages write it. */
    #display(oid: number): string {
        return displayType(this.#cat, oid);
    }
}

function constant(b: Body<'A_Const'>): Expr {
    if (b.isnull === true) {
        return { type: OID.unknown, nullable: true, strength: 0 };
    }
    if (b.ival !== undefined) {
        return { type: OID.int4, nullable: false, strength: 0 };
    }
    if (b.fval !== undefined) {
        const text = b.fval.fval ?? '';
        const integral =
            /^-?\d+$/u.test(text) &&
            BigInt(text) <= 9_223_372_036_854_775_807n &&
            BigInt(text) >= -9_223_372_036_854_775_808n;
        return {
            type: integral ? OID.int8 : OID.numeric,
            nullable: false,
            strength: 0
        };
    }
    if (b.boolval !== undefined) {
        return { type: OID.bool, nullable: false, strength: 0 };
    }
    if (b.bsval !== undefined) {
        return { type: OID.bit, nullable: false, strength: 0 };
    }
    return { type: OID.unknown, nullable: false, strength: 0 };
}

const display: Record<string, string> = {
    int4: 'integer',
    int8: 'bigint',
    int2: 'smallint',
    float8: 'double precision',
    float4: 'real',
    bool: 'boolean',
    varchar: 'character varying',
    bpchar: 'character',
    timestamptz: 'timestamp with time zone',
    timestamp: 'timestamp without time zone',
    timetz: 'time with time zone',
    time: 'time without time zone'
};

export function displayType(cat: StaticCatalog, oid: number): string {
    const t = cat.type(oid);
    if (t === undefined) {
        return 'unknown';
    }
    if (t.category === 'A' && t.elem !== 0) {
        return `${displayType(cat, t.elem)}[]`;
    }
    return display[t.name] ?? t.name;
}

const serials: Record<string, number> = {
    serial: OID.int4,
    serial4: OID.int4,
    bigserial: OID.int8,
    serial8: OID.int8,
    smallserial: OID.int2,
    serial2: OID.int2
};

/** A TypeName node as a type OID: `int` is pg_catalog.int4, `serial` int4, `text[]` the array. */
export function resolveTypeName(
    cat: StaticCatalog,
    tn: Body<'TypeName'> | undefined
): number {
    if (tn === undefined) {
        throw new GiveUp('a missing type name');
    }
    const names = strs(tn.names);
    if (tn.pct_type === true) {
        throw new GiveUp('%TYPE');
    }
    const last = names.at(-1) ?? '';
    const serial = names.length === 1 ? serials[last] : undefined;
    let oid = serial ?? cat.lookupType(names);
    if (oid === undefined) {
        // A type nothing in the schema defines: an extension's (citext, vector, ...). Keep it
        // opaque.
        cat.warnings.push({
            message: `type "${names.join('.')}" is not defined in the schema files; treating it as opaque`
        });
        oid = cat.addType({
            name: last,
            schema: names.length > 1 ? (names.at(-2) ?? 'public') : 'public',
            kind: 'b',
            category: 'U',
            elem: 0,
            base: 0,
            opaque: true
        }).oid;
    }
    if ((tn.arrayBounds ?? []).length > 0) {
        oid = cat.arrayOf(oid);
    }
    return oid;
}

/** An unknown-typed output (a string literal) becomes text, as in Postgres 10 and later. */
function resolveUnknown(c: Col): Col {
    return c.type === OID.unknown ? { ...c, type: OID.text } : c;
}

function starOf(n: Node | undefined): { qualifier?: string[] } | undefined {
    const ref = get(n, 'ColumnRef');
    const fields = ref?.fields ?? [];
    if (!is(fields.at(-1), 'A_Star')) {
        return undefined;
    }
    return fields.length > 1 ? { qualifier: strs(fields.slice(0, -1)) } : {};
}

function rename(cols: Col[], names: string[]): Col[] {
    return cols.map((c, i) => {
        const name = names[i];
        return name === undefined || name === '' ? c : { ...c, name };
    });
}

/** Makes a column nullable where the other list's is; whether anything changed. */
function widenNullability(cols: Col[], other: Col[]): boolean {
    let changed = false;
    for (const [i, col] of cols.entries()) {
        if (!col.nullable && (other[i]?.nullable ?? false)) {
            col.nullable = true;
            changed = true;
        }
    }
    return changed;
}

function entriesOf(n: FromNode): Entry[] {
    return 'entry' in n
        ? [n.entry]
        : [...entriesOf(n.join.left), ...entriesOf(n.join.right)];
}

function visible(n: FromNode): Array<{ name: string }> {
    if ('entry' in n) {
        return n.entry.cols;
    }
    const { left, right, using } = n.join;
    return [
        ...using.map(name => ({ name })),
        ...visible(left).filter(i => !using.includes(i.name)),
        ...visible(right).filter(i => !using.includes(i.name))
    ];
}

function isOne(n: Node | undefined): boolean {
    return get(n, 'A_Const')?.ival?.ival === 1;
}

/** ORDER BY and GROUP BY may name an output column or give its position. */
function isOutputRef(n: Node | undefined, outputs: Set<string>): boolean {
    const c = get(n, 'A_Const');
    if (c?.ival !== undefined) {
        return true;
    }
    const fields = get(n, 'ColumnRef')?.fields ?? [];
    return (
        fields.length === 1 &&
        is(fields[0], 'String') &&
        outputs.has(str(fields[0]))
    );
}

/** `a = b` pairs ANDed into a condition. */
function equalities(
    where: Node | undefined
): Array<[Node | undefined, Node | undefined]> {
    const out: Array<[Node | undefined, Node | undefined]> = [];
    for (const c of conjuncts(where)) {
        const a = get(c, 'A_Expr');
        if (a?.kind === 'AEXPR_OP' && strs(a.name).at(-1) === '=' && a.lexpr) {
            out.push([unwrapCast(a.lexpr), unwrapCast(a.rexpr)]);
        }
    }
    return out;
}

/** The columns of an entry that equalities tie to constants or to entries already single. */
function pinnedColumns(
    eqs: Array<[Node | undefined, Node | undefined]>,
    e: Entry,
    resolve: (ref: Body<'ColumnRef'>) => Entry | undefined,
    single: Set<Entry>
): Set<string> {
    const pinned = new Set<string>();
    for (const [l, r] of eqs) {
        for (const [a, other] of [
            [l, r],
            [r, l]
        ] as const) {
            const ref = get(a, 'ColumnRef');
            if (ref === undefined || resolve(ref) !== e) {
                continue;
            }
            const otherRef = get(other, 'ColumnRef');
            const o = otherRef === undefined ? undefined : resolve(otherRef);
            if (otherRef !== undefined && o === undefined) {
                continue;
            }
            if (o === undefined || single.has(o)) {
                pinned.add(str(ref.fields?.at(-1)));
            }
        }
    }
    return pinned;
}

function unwrapCast(n: Node | undefined): Node | undefined {
    let out = n;
    while (is(out, 'TypeCast')) {
        out = out.TypeCast.arg;
    }
    return out;
}

/** The ON conditions of inner and left joins in a FROM list. */
function joinQuals(from: Node[]): Node[] {
    const out: Node[] = [];
    const walk = (n: Node | undefined): void => {
        const j = get(n, 'JoinExpr');
        if (j === undefined) {
            return;
        }
        // A left join to a table on its key keeps one row per left row: no more than one.
        if (
            (j.jointype === 'JOIN_INNER' || j.jointype === 'JOIN_LEFT') &&
            j.quals
        ) {
            out.push(j.quals);
        }
        walk(j.larg);
        walk(j.rarg);
    };
    for (const f of from) {
        walk(f);
    }
    return out;
}
