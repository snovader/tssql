// The row and parameter types of a statement, inferred from its parse tree and a StaticCatalog,
// the way Postgres' parse analysis would compute them, plus which columns can be NULL.
//
// What it follows: FROM with joins (USING and NATURAL merged columns), aliases, `*` and `t.*`,
// subqueries in FROM and in expressions, LATERAL, set-returning functions in FROM, CTEs (also
// recursive and data-modifying ones), UNION/INTERSECT/EXCEPT, VALUES, aggregates and window
// functions, and INSERT/UPDATE/DELETE with RETURNING. Function and operator calls are resolved
// against pg_proc and pg_operator with Postgres' own overload rules (resolve.ts).
//
// Nullability: a column is nullable unless NOT NULL itself, whatever its domain says, and
// nullable again on the null side of an outer join unless a strict test in WHERE or an inner
// join's ON rules those rows out. Expressions follow function strictness: a strict function or
// operator is NULL only for a NULL input, except for a short list that also return NULL for some
// inputs (`->`, array subscripts, regexp_match, ...), which strictness.ts shares with
// nullability.ts.
// Aggregates other than count are NULL over an empty input, which a query without GROUP BY can
// have.
//
// JSON: what a json or jsonb value built in the statement holds (json_build_object, to_json,
// json_agg, ...) rides on each expression as its `json` shape, made by json.ts's rules for how
// Postgres writes each type into JSON. Where a shape can't be told, there is none, and the value
// is any JSON.
import type { SelectStmt } from 'libpg-query';
import {
    conjuncts,
    exprLocation,
    get,
    is,
    kindOf,
    listItems,
    locationOf,
    str,
    stringLiteral,
    strs,
    visit,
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
    type StaticCatalog,
    type WriteEvent
} from './catalog.ts';
import {
    isJsonType,
    literalJson,
    nullJson,
    objectJson,
    orJsonNull,
    typeJson,
    unionJson,
    unknownJson,
    type JsonShape
} from './json.ts';
import { literalError } from './literal.ts';
import { mayBeNamed } from './names.ts';
import {
    canCast,
    canCoerce,
    commonType,
    expandArgs,
    resolvePolymorphic,
    selectCandidate,
    CommonTypeError,
    ResolveError,
    type Candidate
} from './resolve.ts';
import {
    castsThatKeepValues,
    nonStrictButNotNull,
    rangeBounds,
    srfMayYieldNull,
    strictCallMayReturnNull,
    strictMayReturnNull,
    strictTests,
    windowNotNull
} from './strictness.ts';
import { beforeRowTrigger, ruleOn } from './triggers.ts';

export interface Col {
    name: string;
    type: number;
    nullable: boolean;
    /** The JSON its values become, where more is known of it than its type says (Expr.json). */
    json?: JsonShape;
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
    /** A function in FROM: its row's fields may be named by the function, not by the alias. */
    fromFunction?: boolean;
}

interface JoinNode {
    id: number;
    left: FromNode;
    right: FromNode;
    using: string[];
    type: string;
    quals?: Node;
}

type FromNode = { entry: Entry } | { join: JoinNode };

interface Resolved {
    type: number;
    nullable: boolean;
    /** The fields of a record whose type has no catalog entry: a function's row in FROM. */
    fields?: Field[];
    /** The JSON its value becomes, where more is known of it than its type says. */
    json?: JsonShape;
}

interface Field {
    name: string;
    type: number;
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
    /** A join's left sides while its right side is read: LATERAL items and functions see them. */
    readonly lateral: FromNode[] = [];
    readonly narrowed = new Set<string>();
    /** The names this level's FROM items go by, to refuse one given twice. */
    readonly refnames: Array<{
        name: string;
        aliased: boolean;
        relation?: Relation;
    }> = [];
    /** GROUP BY with plain columns: every group has a row, so aggregates see one. */
    grouped = false;
    /** ROLLUP, CUBE or GROUPING SETS: grouped columns are NULL in the subtotal rows. */
    groupingSets = false;
    /** An aggregate call belongs to this query level: it is grouped, if only into one group. */
    aggregates = false;
    /** Where the latest aggregate call of this level is written, to find one nested in another. */
    lastAggregate: number | undefined;
    aggregateCalls = 0;
    /** The clause being read, where aggregate and window calls are refused: WHERE, say. */
    noAggregates: string | undefined;
    /** The clause being read, where window calls alone are refused: HAVING. */
    noWindows: string | undefined;
    /** Window calls read so far at this level, and where the latest is, to find one nested. */
    windowCalls = 0;
    lastWindow: number | undefined;
    /** A set-returning function in this level's expressions: each input row may give many. */
    setReturning = false;
    /** How many set-returning calls the select list holds, and the columns they are in. */
    setReturningCalls = 0;
    readonly setReturningColumns = new Set<number>();
    /** The select-list column being read. */
    column: number | undefined;
    /** The WINDOW clause's definitions, by name. */
    windows = new Map<string, Body<'WindowDef'>>();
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
    /** The fields of a record with no catalog type. */
    fields?: Field[];
    /** Where it is written. */
    location?: number;
    /** A row constructor's fields, which a composite type can take one by one. */
    row?: Expr[];
    /** An array none of whose elements is NULL: an ARRAY[...] of non-NULL values. */
    elementsNotNull?: boolean;
    /** An untyped string literal, which a conversion checks. */
    literal?: { value: string; location?: number };
    /**
     * The JSON that to_json makes of its value when it is not NULL, where more is known of it than
     * its type says: what a json value built in the statement holds, a row's fields with their
     * nullability, a one-dimensional array's elements. It holds for the expression's own type.
     */
    json?: JsonShape;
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

const lockStrength: Record<string, string | undefined> = {
    LCS_FORUPDATE: 'FOR UPDATE',
    LCS_FORNOKEYUPDATE: 'FOR NO KEY UPDATE',
    LCS_FORSHARE: 'FOR SHARE',
    LCS_FORKEYSHARE: 'FOR KEY SHARE'
};

/** The clauses that refuse aggregate and window calls, as Postgres' messages name them. */
const noAggregatesIn: Record<string, string | undefined> = {
    WHERE: 'WHERE',
    'JOIN/ON': 'JOIN conditions',
    FILTER: 'FILTER'
};

/** The columns of a data-modifying CTE with no RETURNING, which no query may read. */
const withoutReturning = new WeakSet<Col[]>();

/** JSON_ARRAYAGG's and JSON_OBJECTAGG's ORDER BY, FILTER and OVER. */
interface JsonAgg {
    agg_filter?: Node;
    over?: unknown;
}

/** The SQL/JSON expressions: their type without RETURNING, when they are NULL, their name. */
const jsonExprs: Record<
    string,
    | {
          type: number;
          ops?: Record<string, number>;
          nullable: 'always' | 'input' | 'never';
          name?: string;
          names?: Record<string, string>;
      }
    | undefined
> = {
    JsonObjectConstructor: {
        type: OID.json,
        nullable: 'never',
        name: 'json_object'
    },
    JsonArrayConstructor: {
        type: OID.json,
        nullable: 'never',
        name: 'json_array'
    },
    JsonObjectAgg: {
        type: OID.json,
        nullable: 'never',
        name: 'json_objectagg'
    },
    JsonArrayAgg: { type: OID.json, nullable: 'never', name: 'json_arrayagg' },
    JsonFuncExpr: {
        type: OID.text,
        ops: { JSON_QUERY_OP: OID.jsonb, JSON_EXISTS_OP: OID.bool },
        nullable: 'always',
        names: {
            JSON_VALUE_OP: 'json_value',
            JSON_QUERY_OP: 'json_query',
            JSON_EXISTS_OP: 'json_exists'
        }
    },
    JsonIsPredicate: { type: OID.bool, nullable: 'input' },
    JsonParseExpr: { type: OID.json, nullable: 'input', name: 'json' },
    JsonScalarExpr: { type: OID.json, nullable: 'input', name: 'json_scalar' },
    JsonSerializeExpr: {
        type: OID.text,
        nullable: 'input',
        name: 'json_serialize'
    }
};

/** Columns of set-returning functions that are never NULL. */
const srfNotNullColumns: Record<string, string[] | undefined> = {
    jsonb_each: ['key', 'value'],
    json_each: ['key', 'value'],
    jsonb_each_text: ['key'],
    json_each_text: ['key']
};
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
const windowNullable = new Set(['lag', 'lead', 'nth_value']);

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

    readonly #nullableParams: Set<number>;

    /**
     * `nullableParams` are the parameters (1-based) a first reading found may be NULL: read again
     * with them, every expression over such a parameter is nullable from the start.
     */
    constructor(cat: StaticCatalog, nullableParams?: Set<number>) {
        this.#cat = cat;
        this.#nullableParams = nullableParams ?? new Set();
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
            if (p.type == null) {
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
        if (select == null) {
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
        const locking =
            lockStrength[
                get(s.lockingClause?.[0], 'LockingClause')?.strength ?? ''
            ];
        if (locking != null && s.op != null && s.op !== 'SETOP_NONE') {
            throw new SqlError(
                `${locking} is not allowed with UNION/INTERSECT/EXCEPT`
            );
        }
        if (s.withClause) {
            this.#with(s.withClause, scope);
        }
        if (s.op != null && s.op !== 'SETOP_NONE') {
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
        for (const w of s.windowClause ?? []) {
            const def = get(w, 'WindowDef');
            if (def?.name != null) {
                if (scope.windows.has(def.name)) {
                    throw new SqlError(
                        `window "${def.name}" is already defined`,
                        def.location
                    );
                }
                this.#window(def, scope);
                scope.windows.set(def.name, def);
            }
        }

        const cols: Col[] = [];
        const exprs: Expr[] = [];
        for (const t of s.targetList ?? []) {
            const res = get(t, 'ResTarget') ?? {};
            const star = starOf(res.val);
            if (star) {
                for (const item of this.#expand(star, scope, res.val)) {
                    const r = item.resolve();
                    // In ROLLUP's, CUBE's or GROUPING SETS' subtotal rows, grouped columns are NULL.
                    if (scope.groupingSets) {
                        r.nullable = true;
                    }
                    cols.push({
                        name: item.name,
                        type: r.type,
                        nullable: r.nullable,
                        ...(r.json && { json: r.json })
                    });
                    exprs.push({ ...r, name: item.name, strength: 2 });
                }
                continue;
            }
            const fieldStar = this.#fieldStar(res.val, scope);
            if (fieldStar != null) {
                for (const f of fieldStar) {
                    cols.push({ name: f.name, type: f.type, nullable: true });
                    exprs.push({
                        type: f.type,
                        nullable: true,
                        name: f.name,
                        strength: 2
                    });
                }
                continue;
            }
            const hint = opts.hints?.[cols.length];
            scope.column = cols.length;
            const e = this.#expr(res.val, scope);
            scope.column = undefined;
            if (hint != null && e.param != null) {
                this.#coerce(e, hint, true);
            }
            // An output column that is still an untyped `$n` becomes text, as a string literal does.
            if (opts.resolveUnknowns && e.param != null) {
                this.#coerce(e, OID.text);
            }
            const type = e.param == null ? e.type : this.#paramType(e.param);
            const name =
                res.name ??
                (e.strength > 0 ? (e.name ?? '?column?') : '?column?');
            cols.push({
                name,
                type,
                nullable:
                    e.nullable ||
                    (scope.groupingSets && this.#readsColumns(res.val)),
                ...(e.json && { json: e.json })
            });
            exprs.push(e);
        }
        if (scope.setReturningCalls > 1) {
            // Set-returning functions side by side run in step, and the shorter ones are padded
            // with NULLs.
            for (const i of scope.setReturningColumns) {
                const col = cols[i];
                if (col != null) {
                    col.nullable = true;
                }
            }
        }

        if (s.whereClause) {
            this.#boolean(s.whereClause, scope, 'WHERE');
        }
        const outputNames = new Set(cols.map(c => c.name));
        const starred = (s.targetList ?? []).some(
            t => starOf(get(t, 'ResTarget')?.val) != null
        );
        /** `GROUP BY 2`, `ORDER BY 2`: the select-list entry meant, which must exist. */
        const byPosition = (
            n: Node | undefined,
            clause: string
        ): Node | undefined => {
            const c = get(n, 'A_Const');
            if (c?.ival == null) {
                return undefined;
            }
            const position = c.ival.ival ?? 0;
            if (position < 1 || position > cols.length) {
                throw new SqlError(
                    `${clause} position ${position} is not in select list`,
                    c.location
                );
            }
            return starred
                ? undefined
                : get(s.targetList?.[position - 1], 'ResTarget')?.val;
        };
        for (const g of groups) {
            const target = byPosition(g, 'GROUP BY');
            if (target != null) {
                // Read again as a grouping expression, which takes no aggregate.
                this.#refusing(scope, 'GROUP BY', () =>
                    this.#expr(target, scope)
                );
            }
            if (is(g, 'GroupingSet') || isOutputRef(g, outputNames)) {
                continue;
            }
            this.#refusing(scope, 'GROUP BY', () => this.#expr(g, scope));
        }
        if (s.havingClause) {
            this.#boolean(s.havingClause, scope, 'HAVING');
        }
        // SELECT DISTINCT sorts by output columns only.
        const plainDistinct =
            s.distinctClause != null &&
            s.distinctClause.every(d => Object.keys(d).length === 0);
        for (const sort of s.sortClause ?? []) {
            const e = get(sort, 'SortBy')?.node;
            byPosition(e, 'ORDER BY');
            if (isOutputRef(e, outputNames)) {
                continue;
            }
            this.#expr(e, scope);
            if (
                plainDistinct &&
                !(s.targetList ?? []).some(t =>
                    this.#sameExpr(get(t, 'ResTarget')?.val, e, scope)
                )
            ) {
                throw new SqlError(
                    'for SELECT DISTINCT, ORDER BY expressions must appear in select list',
                    exprLocation(e)
                );
            }
        }
        this.#lockedRels(s, scope);
        if (locking != null) {
            const refusals: Array<[boolean, string]> = [
                [s.distinctClause != null, 'DISTINCT clause'],
                [groups.length > 0, 'GROUP BY clause'],
                [s.havingClause != null, 'HAVING clause'],
                [scope.aggregates, 'aggregate functions'],
                [scope.windowCalls > 0, 'window functions'],
                [
                    scope.setReturningCalls > 0,
                    'set-returning functions in the target list'
                ]
            ];
            const refusedBy = refusals.find(([holds]) => holds)?.[1];
            if (refusedBy != null) {
                throw new SqlError(
                    `${locking} is not allowed with ${refusedBy}`
                );
            }
        }
        for (const d of s.distinctClause ?? []) {
            if (Object.keys(d).length > 0) {
                this.#expr(d, scope);
            }
        }
        this.#limit(s, scope);
        this.#checkGrouping(s, scope);

        const out = opts.resolveUnknowns
            ? cols.map(c => resolveUnknown(c))
            : cols;
        return {
            cols: out,
            cardinality: this.#cardinality(s, scope),
            params: exprs.map(e => e.param)
        };
    }

    #setOperation(s: SelectStmt, scope: Scope, opts: SelectOptions): Selected {
        const op = (s.op ?? 'SETOP_UNION').replace('SETOP_', '');
        const l = this.#select(s.larg ?? {}, scope, { resolveUnknowns: false });
        const r = this.#select(s.rarg ?? {}, scope, { resolveUnknowns: false });
        if (l.cols.length !== r.cols.length) {
            throw new SqlError(
                `each ${op} query must have the same number of columns`,
                targetLocation(s.rarg ?? {}, 0)
            );
        }
        const cols = l.cols.map((c, i) => {
            const rc = r.cols[i] ?? c;
            const type = this.#common([c.type, rc.type], op, [
                targetLocation(s.larg ?? {}, i),
                targetLocation(s.rarg ?? {}, i)
            ]);
            // An untyped literal of either branch converts to the column's type.
            for (const [branch, col] of [
                [s.larg, c],
                [s.rarg, rc]
            ] as const) {
                const literal = get(targetNode(branch ?? {}, i), 'A_Const');
                if (col.type === OID.unknown && literal?.sval != null) {
                    const error = literalError(
                        this.#cat,
                        literal.sval.sval ?? '',
                        type,
                        t => this.#display(t)
                    );
                    if (error != null) {
                        throw new SqlError(error, literal.location);
                    }
                }
            }
            const nullable =
                op === 'UNION'
                    ? c.nullable || rc.nullable
                    : op === 'INTERSECT'
                      ? c.nullable && rc.nullable
                      : c.nullable;
            // json built in both branches is either branch's.
            const json =
                c.json != null &&
                rc.json != null &&
                isJsonType(this.#cat, c.type) &&
                isJsonType(this.#cat, rc.type)
                    ? unionJson([c.json, rc.json])
                    : undefined;
            // A bare `$n` output in either branch takes the column's common type.
            for (const p of [l.params?.[i], r.params?.[i]]) {
                if (p != null) {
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
            const col: Col = { name: c.name, type, nullable };
            if (json != null) {
                col.json = json;
            }
            return col;
        });
        this.#limit(s, scope);
        return {
            cols: opts.resolveUnknowns
                ? cols.map(c => resolveUnknown(c))
                : cols,
            cardinality: limitsToOne(s) ? 'zero-or-one' : 'many',
            params: cols.map(() => undefined)
        };
    }

    #values(s: SelectStmt, scope: Scope, opts: SelectOptions): Selected {
        const rows = (s.valuesLists ?? []).map(row =>
            listItems(row).map(item => this.#expr(item, scope))
        );
        const width = rows[0]?.length ?? 0;
        const uneven = rows.findIndex(row => row.length !== width);
        if (uneven !== -1) {
            throw new SqlError(
                'VALUES lists must all be the same length',
                exprLocation(listItems(s.valuesLists?.[uneven])[0])
            );
        }
        const cols: Col[] = [];
        for (let i = 0; i < width; i++) {
            const exprs = rows.map(r => r[i]).filter(e => e != null);
            const hint = opts.hints?.[i];
            const type =
                hint != null && exprs.every(e => e.type === OID.unknown)
                    ? hint
                    : this.#commonOf(exprs, 'VALUES');
            for (const e of exprs) {
                this.#coerce(e, type);
            }
            const json = this.#commonJson(exprs, type);
            cols.push({
                name: `column${i + 1}`,
                type,
                nullable: exprs.some(e => e.nullable),
                ...(json && { json })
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

    /**
     * In a grouped query (GROUP BY, HAVING or an aggregate), every column the output, HAVING and
     * ORDER BY read outside an aggregate must be grouped, or belong to a table whose primary key
     * is (check_ungrouped_columns). Subqueries, stars, grouping sets and columns merged by USING
     * are left to Postgres.
     */
    #checkGrouping(s: SelectStmt, scope: Scope): void {
        const groups = s.groupClause ?? [];
        if (
            scope.groupingSets ||
            groups.some(g => is(g, 'GroupingSet')) ||
            (groups.length === 0 && !scope.aggregates && !s.havingClause)
        ) {
            return;
        }
        const targets = (s.targetList ?? []).map(
            t => get(t, 'ResTarget') ?? {}
        );
        const grouped = new Set<string>();
        const groupedColumns = new Set<string>();
        const columnKey = (n: Node | undefined): string | undefined => {
            const ref = get(n, 'ColumnRef');
            if (ref == null || starOf(n)) {
                return undefined;
            }
            const found = this.#lookup(ref, scope, false);
            return found?.entry && scope.entries.includes(found.entry)
                ? `${found.entry.id}.${found.name}`
                : undefined;
        };
        for (const g of groups) {
            const exprs: Node[] = [g];
            const ordinal = get(g, 'A_Const')?.ival;
            const byOrdinal = targets[(ordinal?.ival ?? 0) - 1]?.val;
            if (ordinal != null && byOrdinal != null) {
                exprs.push(byOrdinal);
            }
            const ref = get(g, 'ColumnRef')?.fields ?? [];
            if (ref.length === 1 && is(ref[0], 'String')) {
                // An input column first, an output name otherwise: either way, both count.
                for (const t of targets) {
                    if (t.name === str(ref[0]) && t.val != null) {
                        exprs.push(t.val);
                    }
                }
            }
            for (const e of exprs) {
                grouped.add(shape(e));
                const key = columnKey(e);
                if (key != null) {
                    groupedColumns.add(key);
                }
            }
            // A column merged by USING is its left input's (its right input's, for a RIGHT JOIN);
            // a FULL JOIN's is a COALESCE of both, which groups neither.
            if (ref.length === 1 && is(ref[0], 'String')) {
                const name = str(ref[0]);
                const found = this.#lookup(
                    get(g, 'ColumnRef') ?? {},
                    scope,
                    false
                );
                if (found != null && found.entry == null) {
                    for (const root of scope.roots) {
                        mergedInput(root, name, groupedColumns);
                    }
                }
            }
        }
        const dependent = (entry: Entry): boolean => {
            // Only a primary key that is not deferrable, as check_functional_grouping has it.
            const primary = entry.relation?.keys.find(k => k.primary);
            return (
                entry.relation?.kind === 'table' &&
                primary != null &&
                !primary.deferrable &&
                primary.columns.every(c =>
                    groupedColumns.has(`${entry.id}.${c}`)
                )
            );
        };
        const check = (n: unknown): void => {
            if (Array.isArray(n)) {
                for (const item of n) {
                    check(item);
                }
                return;
            }
            if (n == null || typeof n !== 'object') {
                return;
            }
            const node = n as Node;
            if (grouped.has(shape(node))) {
                return;
            }
            if (is(node, 'SubLink') || is(node, 'GroupingFunc')) {
                return;
            }
            const jsonAgg = (
                (get(node, 'JsonArrayAgg') ?? get(node, 'JsonObjectAgg')) as
                    | { constructor?: JsonAgg }
                    | undefined
            )?.constructor;
            if (jsonAgg != null && jsonAgg.over == null) {
                return;
            }
            const call = get(node, 'FuncCall');
            // An aggregate's arguments are not read outside it, but a window aggregate's are.
            if (
                call != null &&
                call.over == null &&
                this.#isAggregateCall(call)
            ) {
                return;
            }
            const ref = get(node, 'ColumnRef');
            if (ref != null) {
                if (starOf(node)) {
                    return;
                }
                const found = this.#lookup(ref, scope, false);
                const entry = found?.entry;
                if (
                    found == null ||
                    entry == null ||
                    !scope.entries.includes(entry) ||
                    groupedColumns.has(`${entry.id}.${found.name}`) ||
                    dependent(entry)
                ) {
                    return;
                }
                throw new SqlError(
                    `column "${entry.alias}.${found.name}" must appear in the GROUP BY clause or be used in an aggregate function`,
                    ref.location
                );
            }
            // A node's body, then the body's fields.
            for (const value of Object.values(node)) {
                if (value != null && typeof value === 'object') {
                    check(value);
                }
            }
        };
        const outputNames = new Set(
            targets.map(t => t.name).filter(n => n != null)
        );
        for (const t of targets) {
            check(t.val);
        }
        check(s.havingClause);
        for (const sort of s.sortClause ?? []) {
            const e = get(sort, 'SortBy')?.node;
            if (!isOutputRef(e, outputNames)) {
                check(e);
            }
        }
    }

    /** A call of an aggregate, not of an ordinary function of the same name. */
    /** An aggregate call whose arguments read columns, all of them an outer query's. */
    #outerAggregate(b: Body<'FuncCall'>, scope: Scope): boolean {
        let own = false;
        let outer = false;
        visit([b.args, b.agg_order], (kind, node) => {
            const ref =
                kind === 'ColumnRef' ? get(node, 'ColumnRef') : undefined;
            if (ref == null) {
                return;
            }
            const entry = this.#entryOf(ref, scope);
            if (entry != null && !scope.entries.includes(entry)) {
                outer = true;
            } else {
                own = true;
            }
        });
        return outer && !own;
    }

    /** Two expressions Postgres would find equal: columns by what they name, others by shape. */
    #sameExpr(a: Node | undefined, b: Node | undefined, scope: Scope): boolean {
        const ra = get(a, 'ColumnRef');
        const rb = get(b, 'ColumnRef');
        if (ra != null && rb != null) {
            if (starOf(a) != null) {
                return true;
            }
            const ia = this.#lookup(ra, scope, false);
            const ib = this.#lookup(rb, scope, false);
            return (
                ia != null &&
                ib != null &&
                ia.name === ib.name &&
                ia.entry === ib.entry
            );
        }
        if (starOf(a) != null) {
            return true;
        }
        return a != null && b != null && shape(a) === shape(b);
    }

    /** FOR UPDATE OF names FROM items of this level. */
    #lockedRels(s: SelectStmt, scope: Scope): void {
        for (const l of s.lockingClause ?? []) {
            const lock = get(l, 'LockingClause');
            for (const r of lock?.lockedRels ?? []) {
                const rv = get(r, 'RangeVar');
                const name = rv?.relname ?? '';
                if (!scope.entries.some(e => e.alias === name)) {
                    throw new SqlError(
                        `relation "${name}" in ${lockStrength[lock?.strength ?? ''] ?? 'FOR UPDATE'} clause not found in FROM clause`,
                        rv?.location
                    );
                }
            }
        }
    }

    /** An expression that reads a column outside aggregate calls: NULL in subtotal rows. */
    #readsColumns(n: unknown): boolean {
        if (Array.isArray(n)) {
            return n.some(item => this.#readsColumns(item));
        }
        if (n == null || typeof n !== 'object') {
            return false;
        }
        const node = n as Node;
        if (is(node, 'ColumnRef') || is(node, 'SubLink')) {
            return true;
        }
        if (is(node, 'GroupingFunc')) {
            return false;
        }
        const call = get(node, 'FuncCall');
        if (call != null && call.over == null && this.#isAggregateCall(call)) {
            return false;
        }
        return Object.values(node).some(v => this.#readsColumns(v));
    }

    #isAggregateCall(call: Body<'FuncCall'>): boolean {
        if (call.agg_star || call.agg_within_group) {
            return true;
        }
        const procs = this.#cat.procs(strs(call.funcname));
        const n = call.args?.length ?? 0;
        return (
            procs.some(
                p => p.kind === 'a' || p.kind === 'o' || p.kind === 'h'
            ) &&
            !procs.some(
                p =>
                    (p.kind === 'f' || p.kind === 'w') &&
                    expandArgs(p.args, p.ndefaults, p.variadic, n) != null
            )
        );
    }

    #limit(s: SelectStmt, scope: Scope): void {
        for (const [n, clause] of [
            [s.limitCount, 'LIMIT'],
            [s.limitOffset, 'OFFSET']
        ] as const) {
            if (n == null) {
                continue;
            }
            const e = this.#refusing(scope, clause, () => this.#expr(n, scope));
            this.#variableFree(n, scope, clause);
            if (
                e.param == null &&
                e.type !== OID.unknown &&
                !canCoerce(this.#cat, e.type, OID.int8, true)
            ) {
                throw new SqlError(
                    `argument of ${clause} must be type bigint, not type ${this.#display(e.type)}`,
                    e.location
                );
            }
            this.#coerce(e, OID.int8, true);
        }
    }

    #with(w: Body<'WithClause'>, scope: Scope): void {
        for (const c of w.ctes ?? []) {
            const cte = get(c, 'CommonTableExpr') ?? {};
            const name = cte.ctename ?? '';
            const aliases = strs(cte.aliascolnames);
            const q = cte.ctequery;
            if (scope.ctes.has(name)) {
                throw new SqlError(
                    `WITH query name "${name}" specified more than once`,
                    cte.location
                );
            }
            if (cte.search_clause != null || cte.cycle_clause != null) {
                throw new GiveUp('a recursive query with SEARCH or CYCLE');
            }
            let cols: Col[];
            const select = get(q, 'SelectStmt');
            if (select != null && w.recursive && select.op === 'SETOP_UNION') {
                // The non-recursive term fixes the types; NULLs can come from either term.
                const anchor = this.#select(select.larg ?? {}, scope, {
                    resolveUnknowns: true
                }).cols;
                // The recursive term's json may hold what the anchor's doesn't: leave it to the
                // columns' types.
                cols = rename(
                    anchor.map(c => ({
                        name: c.name,
                        type: c.type,
                        nullable: c.nullable
                    })),
                    aliases
                );
                for (let round = 0; round < 3; round++) {
                    scope.ctes.set(name, cols);
                    const rec = this.#select(select.rarg ?? {}, scope, {
                        resolveUnknowns: true
                    }).cols;
                    if (round === 0) {
                        this.#recursiveTypes(name, select, cols, rec);
                    }
                    const changed = widenNullability(cols, rec);
                    if (!changed) {
                        break;
                    }
                }
            } else if (select != null) {
                cols = rename(
                    this.#select(select, scope, { resolveUnknowns: true }).cols,
                    aliases
                );
            } else if (
                is(q, 'InsertStmt') ||
                is(q, 'UpdateStmt') ||
                is(q, 'DeleteStmt')
            ) {
                const modified = this.#modify(q, scope);
                cols = rename(modified.cols, aliases);
                if (modified.cardinality === 'none') {
                    withoutReturning.add(cols);
                }
            } else {
                throw new GiveUp(`CTE over ${kindOf(q)}`);
            }
            if (aliases.length > cols.length) {
                throw new SqlError(
                    `WITH query "${name}" has ${cols.length} columns available but ${aliases.length} columns specified`,
                    cte.location
                );
            }
            scope.ctes.set(name, cols);
        }
    }

    /** The recursive term must not widen the non-recursive term's types. */
    #recursiveTypes(
        name: string,
        select: SelectStmt,
        anchor: Col[],
        rec: Col[]
    ): void {
        if (anchor.length !== rec.length) {
            throw new SqlError(
                'each UNION query must have the same number of columns'
            );
        }
        for (const [i, a] of anchor.entries()) {
            const r = rec[i];
            if (r == null) {
                continue;
            }
            const overall = this.#common([a.type, r.type], 'UNION', [
                targetLocation(select.larg ?? {}, i),
                targetLocation(select.rarg ?? {}, i)
            ]);
            if (overall !== a.type) {
                throw new SqlError(
                    `recursive query "${name}" column ${i + 1} has type ${this.#display(a.type)} in non-recursive term but type ${this.#display(overall)} overall`,
                    targetLocation(select.larg ?? {}, i)
                );
            }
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
            const parent = b.lateral ? scope : scope.parent;
            const out = this.#select(
                sub,
                parent ?? new Scope(undefined, scope.ctes),
                {
                    resolveUnknowns: true
                }
            );
            const name = b.alias?.aliasname ?? 'unnamed_subquery';
            const cols = this.#aliasColumns(
                out.cols,
                strs(b.alias?.colnames),
                name
            );
            if (b.alias != null) {
                this.#claim(scope, name, true);
            }
            return { entry: this.#entry(scope, name, cols) };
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
        if (b.larg == null || b.rarg == null) {
            throw new GiveUp('a join without two sides');
        }
        const left = this.#from(
            b.larg,
            scope,
            underNullable || type === 'JOIN_RIGHT' || type === 'JOIN_FULL'
        );
        scope.lateral.push(left);
        const right = this.#from(
            b.rarg,
            scope,
            underNullable || type === 'JOIN_LEFT' || type === 'JOIN_FULL'
        );
        scope.lateral.pop();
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
        if (b.isNatural) {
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
        const join: FromNode = {
            join: {
                id,
                left,
                right,
                using,
                type,
                ...(b.quals && { quals: b.quals })
            }
        };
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
        if (rv.schemaname == null) {
            const cte = scope.cte(relname);
            if (cte) {
                if (withoutReturning.has(cte)) {
                    throw new SqlError(
                        `WITH query "${relname}" does not have a RETURNING clause`,
                        rv.location
                    );
                }
                this.#claim(scope, alias, rv.alias != null);
                return this.#entry(
                    scope,
                    alias,
                    this.#aliasColumns(cte, colnames, alias)
                );
            }
        }
        const rel = this.#cat.relation(relname, rv.schemaname);
        if (
            rel == null &&
            (rv.schemaname === 'pg_catalog' ||
                rv.schemaname === 'information_schema' ||
                (rv.schemaname == null && relname.startsWith('pg_')))
        ) {
            // The system catalogs and views are not in the static catalog.
            throw new GiveUp(`system catalog "${relname}"`);
        }
        if (rel == null || rel.kind === 'composite') {
            const shown =
                rv.schemaname == null ? relname : `${rv.schemaname}.${relname}`;
            throw new SqlError(
                `relation "${shown}" does not exist`,
                rv.location
            );
        }
        if (rel.untyped != null) {
            throw new GiveUp(rel.untyped);
        }
        this.#claim(scope, alias, rv.alias != null, rel);
        this.#reads?.add(rel);
        return this.#entry(
            scope,
            alias,
            this.#aliasColumns(
                rel.columns.map(c => this.#columnOf(c)),
                colnames,
                alias
            ),
            rel
        );
    }

    /** Two FROM items of one level may not share a name, but for two tables named alike. */
    #claim(
        scope: Scope,
        name: string,
        aliased: boolean,
        relation?: Relation
    ): void {
        const clash = scope.refnames.find(
            r =>
                r.name === name &&
                !(
                    !aliased &&
                    !r.aliased &&
                    relation != null &&
                    r.relation != null &&
                    r.relation !== relation
                )
        );
        if (clash != null) {
            throw new SqlError(`table name "${name}" specified more than once`);
        }
        scope.refnames.push({
            name,
            aliased,
            ...(relation && { relation })
        });
    }

    /** An alias's column names over a FROM item's columns, which must be as many at least. */
    #aliasColumns(cols: Col[], names: string[], alias: string): Col[] {
        if (names.length > cols.length) {
            throw new SqlError(
                `table "${alias}" has ${cols.length} columns available but ${names.length} columns specified`
            );
        }
        return rename(cols, names);
    }

    /**
     * A relation's column, NULL unless it is NOT NULL itself. A NOT NULL domain promises nothing
     * of a column's values, as CREATE DOMAIN's notes say: a NULL of the domain's type gets in
     * without a check, from an outer join's null side or an empty scalar sub-SELECT.
     */
    #columnOf(c: Column): Col {
        return {
            name: c.name,
            type: c.type,
            nullable: !c.notNull
        };
    }

    /** ctid, xmin, xmax, cmin, cmax and tableoid: every table has them, `*` leaves them out. */
    #systemColumn(
        name: string,
        entry: Entry | undefined,
        scope: Scope
    ): Item | undefined {
        const type = systemColumns[name];
        if (type == null) {
            return undefined;
        }
        const owners = entry
            ? [entry]
            : scope.entries.filter(
                  e =>
                      e.relation != null &&
                      e.relation.kind !== 'view' &&
                      !['old', 'new', 'excluded'].includes(e.alias)
              );
        if (owners.length > 1) {
            throw new SqlError(`column reference "${name}" is ambiguous`);
        }
        const owner = owners[0];
        if (owner?.relation == null || owner.relation.kind === 'view') {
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
        if (entry.scalar && only != null) {
            return {
                name: entry.alias,
                resolve: (ignore?: number) => ({
                    type: only.type,
                    nullable:
                        only.nullable ||
                        [...entry.nullBy].some(j => j !== ignore),
                    ...(only.json && { json: only.json })
                })
            };
        }
        const rel = entry.relation;
        const type = rel
            ? this.#cat.lookupType([rel.schema, rel.name])
            : undefined;
        const fields =
            type == null
                ? entry.cols.map(c => ({ name: c.name, type: c.type }))
                : undefined;
        const json = this.#rowJson(entry);
        return {
            name: entry.alias,
            resolve: (ignore?: number) => ({
                type: type ?? OID.record,
                nullable: [...entry.nullBy].some(j => j !== ignore),
                ...(fields && { fields }),
                ...(json && { json })
            })
        };
    }

    /**
     * The object to_json makes of a FROM item's row, its fields with the nullability of its
     * columns. A table's or view's row keeps the relation's own column names under an alias that
     * renames them; a subquery's, a CTE's and VALUES' take the alias's. A function's row is left to
     * its type, since a function with OUT parameters names its fields itself.
     */
    #rowJson(entry: Entry): JsonShape | undefined {
        if (entry.fromFunction) {
            return undefined;
        }
        const names = entry.relation?.columns.map(c => c.name);
        return objectJson(
            entry.cols.map((c, i) => ({
                name: names?.[i] ?? c.name,
                value: orJsonNull(this.#colJson(c), c.nullable)
            }))
        );
    }

    /** The JSON a column's non-NULL values become. */
    #colJson(c: Col): JsonShape {
        return c.json ?? typeJson(this.#cat, c.type);
    }

    #domainNotNull(oid: number): boolean {
        let t = this.#cat.type(oid);
        while (t?.kind === 'd') {
            if (t.notNull) {
                return true;
            }
            t = this.#cat.type(t.base);
        }
        return false;
    }

    #rangeFunction(rf: Body<'RangeFunction'>, scope: Scope): Entry {
        const alias = rf.alias?.aliasname;
        const colnames = strs(rf.alias?.colnames);
        const value = get(listItems(rf.functions?.[0])[0], 'SQLValueFunction');
        if (value != null && rf.functions?.length === 1 && !rf.ordinality) {
            // FROM current_date, FROM user, ...: one row of the value.
            const [name, type] = svf[value.op ?? ''] ?? ['?column?', OID.text];
            const refname = alias ?? name;
            const cols = this.#aliasColumns(
                [{ name: refname, type, nullable: false }],
                colnames,
                refname
            );
            this.#claim(scope, refname, alias != null);
            const entry = this.#entry(scope, refname, cols);
            entry.scalar = true;
            return entry;
        }
        let functions = (rf.functions ?? []).map(f => {
            const [call, coldefs] = listItems(f);
            const fc = get(call, 'FuncCall');
            if (fc == null) {
                throw new GiveUp(`FROM function ${kindOf(call)}`);
            }
            return {
                call: fc,
                defs: get(coldefs, 'List')?.items
            };
        });
        if (!rf.is_rowsfrom && rf.coldeflist != null) {
            const first = functions[0];
            if (first != null) {
                first.defs = rf.coldeflist;
            }
        }
        // unnest(a, b, ...) in FROM is ROWS FROM (unnest(a), unnest(b), ...).
        const only = functions[0]?.call;
        if (
            functions.length === 1 &&
            only != null &&
            strs(only.funcname)
                .join('.')
                .replace(/^pg_catalog\./, '') === 'unnest' &&
            (only.args?.length ?? 0) > 1 &&
            !only.func_variadic
        ) {
            functions = (only.args ?? []).map(a => ({
                call: { ...only, args: [a] },
                defs: undefined
            }));
        }
        const several = functions.length > 1;
        let scalar = false;
        let cols: Col[] = [];
        let firstName: string | undefined;
        for (const f of functions) {
            // Functions in FROM see the items before them.
            const { expr, proc } = this.#funcCall(f.call, scope, true);
            firstName ??= proc?.name ?? expr.name;
            const record = expr.type === OID.record && proc?.out == null;
            const defs = f.defs ?? [];
            if (defs.length > 0 && !record) {
                throw new SqlError(
                    'a column definition list is only allowed for functions returning "record"',
                    locationOf(defs[0])
                );
            }
            if (defs.length === 0 && record) {
                throw new SqlError(
                    'a column definition list is required for functions returning "record"',
                    f.call.location
                );
            }
            if (defs.length > 0) {
                cols.push(
                    ...defs.map(d => {
                        const def = get(d, 'ColumnDef') ?? {};
                        return {
                            name: def.colname ?? '',
                            type: this.#typeName(def.typeName),
                            nullable: true
                        };
                    })
                );
            } else if (proc?.out) {
                const notNull =
                    proc.schema === 'pg_catalog'
                        ? (srfNotNullColumns[proc.name] ?? [])
                        : [];
                cols.push(
                    ...proc.out.map(o => ({
                        name: o.name,
                        type: o.type,
                        nullable: !notNull.includes(o.name)
                    }))
                );
            } else if (this.#cat.type(expr.type)?.kind === 'c') {
                // A table's row type: its NOT NULL constraints do not bind what a function returns.
                cols.push(
                    ...(this.#cat.type(expr.type)?.columns ?? []).map(c => {
                        const col = this.#columnOf(c);
                        col.nullable = true;
                        return col;
                    })
                );
            } else {
                const name = proc?.name ?? expr.name ?? '?column?';
                // A function of the schema's own may return NULL rows, as its body is not followed.
                const nullable = proc
                    ? proc.schema !== 'pg_catalog' ||
                      srfMayYieldNull.has(proc.name) ||
                      (!proc.retset && expr.nullable)
                    : true;
                scalar = !several;
                cols.push({
                    name: proc?.outName ?? (several ? name : (alias ?? name)),
                    type: expr.type,
                    nullable
                });
            }
        }
        if (several) {
            // The shorter functions run out first: their columns are NULL from there on.
            cols = cols.map(c => ({ ...c, nullable: true }));
        }
        if (rf.ordinality) {
            cols.push({ name: 'ordinality', type: OID.int8, nullable: false });
        }
        if (colnames.length > cols.length) {
            throw new SqlError(
                `table "${alias ?? firstName ?? ''}" has ${cols.length} columns available but ${colnames.length} columns specified`
            );
        }
        cols = rename(cols, colnames);
        this.#claim(scope, alias ?? firstName ?? 'function', alias != null);
        const entry = this.#entry(
            scope,
            alias ?? firstName ?? 'function',
            cols
        );
        entry.fromFunction = true;
        if (scalar && !rf.ordinality) {
            entry.scalar = true;
        }
        return entry;
    }

    /** Strict tests ANDed into a WHERE or an inner join's ON: the columns they test are not NULL. */
    #narrow(where: Node | undefined, scope: Scope): void {
        for (const found of this.#strictlyTested(where, scope)) {
            scope.narrowed.add(`${found.entry.id}.${found.name}`);
            found.entry.nullBy.clear();
        }
    }

    /**
     * The columns of this level's FROM items that the strict tests ANDed into a condition rule NULL
     * out of: where the condition holds, they are not NULL, and their rows are no outer join's NULL
     * rows.
     */
    #strictlyTested(
        where: Node | undefined,
        scope: Scope
    ): Array<{ entry: Entry; name: string }> {
        const out: Array<{ entry: Entry; name: string }> = [];
        for (const c of conjuncts(where)) {
            const operands: Array<Node | undefined> = [];
            const nullTest = get(c, 'NullTest');
            const aExpr = get(c, 'A_Expr');
            if (nullTest?.nulltesttype === 'IS_NOT_NULL') {
                operands.push(nullTest.arg);
            } else if (aExpr != null && strictTests.has(aExpr.kind ?? '')) {
                operands.push(aExpr.lexpr);
                if (!is(aExpr.rexpr, 'List')) {
                    operands.push(aExpr.rexpr);
                }
            }
            for (const o of operands) {
                const ref = get(unwrapCast(o), 'ColumnRef');
                if (ref == null) {
                    continue;
                }
                const found = this.#lookup(ref, scope, false);
                // Only this query level's own rows are filtered: a correlated test on an outer
                // column says nothing about the outer query's rows.
                if (found?.entry && scope.entries.includes(found.entry)) {
                    out.push({ entry: found.entry, name: found.name });
                }
            }
        }
        return out;
    }

    // ------------------------------------------------------------------ names

    #expand(
        star: { qualifier?: string[] },
        scope: Scope,
        at: Node | undefined
    ): Item[] {
        if (star.qualifier) {
            const entry = this.#findEntry(star.qualifier, scope);
            if (entry == null) {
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
                    (c.nullable || [...entry.nullBy].some(j => j !== ignore)),
                ...(c.json && { json: c.json })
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
                    const nullable = usingNullable(
                        type,
                        a.nullable,
                        b.nullable
                    );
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
            if (found[0] != null) {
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
                const items = [...owner.roots, ...owner.lateral]
                    .flatMap(r => this.#visibleItems(r, owner))
                    .filter(i => i.name === column);
                if (items.length > 1) {
                    throw new SqlError(
                        `column reference "${column}" is ambiguous`,
                        ref.location
                    );
                }
                if (items[0] != null) {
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
        if (entry == null) {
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
        if (col == null) {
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

    /** AND, OR, NOT and IS TRUE take booleans, or untyped literals and parameters. */
    #mustBeBoolean(e: Expr, n: Node | undefined, context: string): void {
        if (
            e.param == null &&
            e.type !== OID.unknown &&
            this.#cat.baseType(e.type) !== OID.bool &&
            !canCoerce(this.#cat, e.type, OID.bool)
        ) {
            throw new SqlError(
                `argument of ${context} must be type boolean, not type ${this.#display(e.type)}`,
                exprLocation(n)
            );
        }
    }

    #boolean(n: Node, scope: Scope, context: string): void {
        const before = scope.noAggregates;
        const windowsBefore = scope.noWindows;
        scope.noAggregates = noAggregatesIn[context] ?? before;
        if (context === 'HAVING') {
            scope.noWindows = 'HAVING';
        }
        let e: Expr;
        try {
            e = this.#expr(n, scope);
        } finally {
            scope.noAggregates = before;
            scope.noWindows = windowsBefore;
        }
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
        const e = this.#exprAt(n, scope);
        e.location ??= exprLocation(n);
        return e;
    }

    #exprAt(n: Node | undefined, scope: Scope): Expr {
        if (n == null) {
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
            if (item == null) {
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
            const op = { AND_EXPR: 'AND', OR_EXPR: 'OR', NOT_EXPR: 'NOT' }[
                n.BoolExpr.boolop ?? 'AND_EXPR'
            ];
            const args = (n.BoolExpr.args ?? []).map(a => {
                const e = this.#expr(a, scope);
                this.#mustBeBoolean(e, a, op ?? 'AND');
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
            this.#mustBeBoolean(
                e,
                n.BooleanTest.arg,
                (n.BooleanTest.booltesttype ?? 'IS_TRUE').replaceAll('_', ' ')
            );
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
            const type = this.#commonOf(args, 'COALESCE');
            for (const a of args) {
                this.#coerce(a, type);
            }
            for (const a of args.slice(0, -1)) {
                this.#markNullable(a);
            }
            const json = this.#commonJson(args, type);
            return {
                type,
                nullable: args.every(a => a.nullable),
                name: 'coalesce',
                strength: 2,
                ...(json && { json })
            };
        }
        if ('MinMaxExpr' in n) {
            const greatest = n.MinMaxExpr.op === 'IS_GREATEST';
            const args = (n.MinMaxExpr.args ?? []).map(a =>
                this.#expr(a, scope)
            );
            const type = this.#commonOf(args, greatest ? 'GREATEST' : 'LEAST');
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
            return this.#arrayExpr(n.A_ArrayExpr, scope);
        }
        if ('RowExpr' in n) {
            const row = (n.RowExpr.args ?? []).map(a => this.#expr(a, scope));
            // An anonymous record's fields are f1, f2, ... in JSON.
            const json = objectJson(
                row.map((r, i) => ({
                    name: `f${i + 1}`,
                    value: this.#valueJson(r)
                }))
            );
            return {
                type: OID.record,
                nullable: false,
                name: 'row',
                strength: 2,
                row,
                json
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
        const json = this.#json(n, scope);
        if (json != null) {
            return json;
        }
        throw new GiveUp(`expression ${kindOf(n)}`);
    }

    #param(b: Body<'ParamRef'>): Expr {
        const i = b.number ?? 0;
        while (this.#params.length < i) {
            this.#params.push({
                nullable: this.#nullableParams.has(this.#params.length + 1)
            });
        }
        const p = this.#params[i - 1];
        if (p == null) {
            throw new SqlError(`there is no parameter $${i}`, b.location);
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

    /** The SQL/JSON constructors, queries and predicates; undefined for anything else. */
    #json(n: Node, scope: Scope): Expr | undefined {
        const kind = kindOf(n) ?? '';
        const shape = jsonExprs[kind];
        if (shape == null) {
            return undefined;
        }
        const body = Object.values(n)[0] as {
            op?: string;
            output?: { typeName?: Body<'TypeName'> };
            constructor?: JsonAgg;
        };
        const inputs: Expr[] = [];
        // Every expression inside, but for the RETURNING clause and the formats.
        const walk = (v: unknown): void => {
            if (Array.isArray(v)) {
                for (const item of v) {
                    walk(item);
                }
                return;
            }
            if (v == null || typeof v !== 'object') {
                return;
            }
            const keys = Object.keys(v);
            const k = keys[0] ?? '';
            if (
                keys.length === 1 &&
                /^[A-Z]/.test(k) &&
                k !== 'JsonKeyValue' &&
                k !== 'JsonValueExpr'
            ) {
                if (k === 'SortBy') {
                    inputs.push(
                        this.#expr(get(v as Node, 'SortBy')?.node, scope)
                    );
                } else if (k === 'SelectStmt') {
                    throw new GiveUp('JSON_ARRAY(query)');
                } else {
                    inputs.push(this.#expr(v as Node, scope));
                }
                return;
            }
            for (const [key, value] of Object.entries(v)) {
                if (
                    key !== 'output' &&
                    key !== 'format' &&
                    key !== 'agg_filter'
                ) {
                    walk(value);
                }
            }
        };
        walk(body);
        const agg = body.constructor;
        if (agg?.agg_filter) {
            this.#boolean(agg.agg_filter, scope, 'FILTER');
        }
        const aggregate = kind === 'JsonObjectAgg' || kind === 'JsonArrayAgg';
        if (aggregate && agg?.over == null) {
            scope.aggregates = true;
        }
        const op = body.op ?? '';
        const returning = body.output?.typeName;
        const type =
            returning == null
                ? (shape.ops?.[op] ?? shape.type)
                : this.#typeName(returning);
        const nullable =
            shape.nullable === 'always' ||
            (shape.nullable === 'input' && inputs.some(i => i.nullable)) ||
            (aggregate &&
                (agg?.agg_filter != null ||
                    (agg?.over == null
                        ? !scope.grouped
                        : frameMayBeEmpty(
                              this.#frameOptions(agg.over, scope)
                          ))));
        const name = shape.names?.[op] ?? shape.name;
        return name == null
            ? { type, nullable, strength: 0 }
            : { type, nullable, name, strength: 2 };
    }

    /**
     * ARRAY[...]: the elements' common type, or with a cast to an array type around it, that type's
     * element type for every element (transformArrayExpr).
     */
    #arrayExpr(b: Body<'A_ArrayExpr'>, scope: Scope, target?: number): Expr {
        const elemTarget =
            target == null ? undefined : this.#cat.elementOf(target);
        const elems = (b.elements ?? []).map(e => {
            const inner = get(e, 'A_ArrayExpr');
            return inner != null && target != null
                ? this.#arrayExpr(inner, scope, target)
                : this.#expr(e, scope);
        });
        if (elems.length === 0) {
            if (target != null) {
                return {
                    type: target,
                    nullable: false,
                    name: 'array',
                    strength: 2,
                    elementsNotNull: true,
                    json: { kind: 'tuple', elements: [] }
                };
            }
            throw new SqlError(
                'cannot determine type of empty array',
                b.location
            );
        }
        const elem =
            elemTarget ??
            this.#common(
                elems.map(e =>
                    this.#cat.isArray(e.type)
                        ? this.#cat.elementOf(e.type)
                        : e.type
                ),
                'ARRAY',
                (b.elements ?? []).map(e => exprLocation(e))
            );
        for (const e of elems) {
            if (!this.#cat.isArray(e.type)) {
                this.#coerce(e, elem, elemTarget != null);
            }
        }
        // With no array among its elements, the array has one dimension.
        const flat = elems.every(e => !this.#cat.isArray(e.type));
        return {
            type: target ?? this.#cat.arrayOf(elem),
            nullable: false,
            name: 'array',
            strength: 2,
            elementsNotNull: elems.every(e =>
                this.#cat.isArray(e.type) ? e.elementsNotNull : !e.nullable
            ),
            ...(flat && {
                json: {
                    kind: 'array',
                    element: unionJson(elems.map(e => this.#valueJson(e, elem)))
                }
            })
        };
    }

    #typeCast(b: Body<'TypeCast'>, scope: Scope): Expr {
        const target = this.#typeName(b.typeName);
        const array = get(b.arg, 'A_ArrayExpr');
        if (array != null && this.#cat.isArray(target)) {
            return this.#arrayExpr(array, scope, target);
        }
        const arg = this.#expr(b.arg, scope);
        try {
            this.#coerce(arg, target);
        } catch (e) {
            if (
                e instanceof SqlError &&
                e.message.startsWith('cannot cast type record')
            ) {
                // Postgres points at the cast.
                throw new SqlError(e.message, b.location);
            }
            throw e;
        }
        if (
            arg.param == null &&
            arg.type !== OID.unknown &&
            !canCast(this.#cat, arg.type, target)
        ) {
            throw new SqlError(
                `cannot cast type ${this.#display(arg.type)} to ${this.#display(target)}`,
                b.location
            );
        }
        const typeLast = str(b.typeName?.names?.at(-1));
        const np = arg.nullParam == null ? {} : { nullParam: arg.nullParam };
        // jsonb's casts to numbers and booleans turn a JSON null into SQL NULL.
        const fromJsonNull =
            this.#cat.baseType(arg.type) === OID.jsonb &&
            this.#cat.type(this.#cat.baseType(target))?.category !== 'S' &&
            this.#cat.baseType(target) !== OID.jsonb &&
            this.#cat.baseType(target) !== OID.json;
        // An infinite timestamp has no time of day: its cast to time is NULL.
        const from = this.#cat.baseType(arg.type);
        const to = this.#cat.baseType(target);
        const timeOfInfinity =
            (from === OID.timestamp || from === OID.timestamptz) &&
            (to === OID.time || to === OID.timetz);
        if (fromJsonNull || timeOfInfinity) {
            arg.nullable = true;
        }
        // '[]'::jsonb, or json built in the statement and cast to jsonb, keeps its shape.
        const json =
            arg.json != null ||
            (arg.literal != null && isJsonType(this.#cat, target))
                ? this.#jsonOf(arg, target)
                : undefined;
        const kept = { ...np, ...(json && { json }) };
        if (arg.strength > 1) {
            return {
                type: target,
                nullable: arg.nullable,
                name: arg.name ?? typeLast,
                strength: arg.strength,
                ...kept
            };
        }
        return {
            type: target,
            nullable: arg.nullable,
            name: typeLast,
            strength: 1,
            ...kept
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
        // Postgres resolves the common type with the ELSE result first.
        const all = otherwise ? [otherwise, ...results] : results;
        const type = this.#commonOf(all, 'CASE');
        for (const r of all) {
            this.#coerce(r, type);
        }
        const json = this.#commonJson(all, type);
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
            ...named,
            ...(json && { json })
        };
    }

    #indirection(b: Body<'A_Indirection'>, scope: Scope, n: Node): Expr {
        const arg = this.#expr(b.arg, scope);
        let { type, name, strength, nullable, fields } = arg;
        const inds = b.indirection ?? [];
        for (let i = 0; i < inds.length; i++) {
            const ind = inds[i];
            if (is(ind, 'A_Indices')) {
                // Consecutive subscripts are one subscripting: a slice if any of them is.
                const group: Array<Body<'A_Indices'>> = [];
                for (; i < inds.length; i++) {
                    const g = get(inds[i], 'A_Indices');
                    if (g == null) {
                        break;
                    }
                    group.push(g);
                }
                i--;
                ({ type } = this.#subscript(type, group, scope, n));
                fields = undefined;
                nullable = true;
            } else if (is(ind, 'String')) {
                const field = str(ind);
                const own =
                    fields ??
                    this.#cat
                        .type(this.#cat.baseType(type))
                        ?.columns?.map(c => ({ name: c.name, type: c.type }));
                const col = own?.find(c => c.name === field);
                if (col != null) {
                    type = col.type;
                    fields = undefined;
                } else if (i === 0 && type !== OID.record) {
                    // (x).f is f(x) where x has no field f (ParseFuncOrColumn).
                    let call;
                    try {
                        call = this.#funcCall(
                            {
                                funcname: [{ String: { sval: field } }],
                                args: b.arg ? [b.arg] : [],
                                location: locationOf(n)
                            },
                            scope,
                            false
                        ).expr;
                    } catch (e) {
                        if (own != null && e instanceof SqlError) {
                            throw new SqlError(
                                `column "${field}" not found in data type ${this.#display(type)}`,
                                exprLocation(b.arg)
                            );
                        }
                        throw e;
                    }
                    ({ type, fields } = call);
                } else {
                    throw new GiveUp('a field of a composite value');
                }
                name = field;
                strength = 2;
                nullable = true;
            } else {
                throw new GiveUp("a composite value's *");
            }
        }
        return {
            type,
            nullable,
            ...(name != null && { name }),
            strength,
            ...(fields && { fields })
        };
    }

    /** The fields `(x).*` expands to in a target list; undefined for anything else. */
    #fieldStar(n: Node | undefined, scope: Scope): Field[] | undefined {
        const ind = get(n, 'A_Indirection');
        const list = ind?.indirection ?? [];
        if (ind == null || !is(list.at(-1), 'A_Star')) {
            return undefined;
        }
        const rest = list.slice(0, -1);
        const value =
            rest.length === 0
                ? this.#expr(ind.arg, scope)
                : this.#expr(
                      { A_Indirection: { ...ind, indirection: rest } },
                      scope
                  );
        const fields =
            value.fields ??
            this.#cat
                .type(this.#cat.baseType(value.type))
                ?.columns?.map(c => ({ name: c.name, type: c.type }));
        if (fields == null) {
            throw new GiveUp("a composite value's *");
        }
        return fields;
    }

    /** Subscripts on an array (an element, or a slice) or on jsonb. */
    #subscript(
        type: number,
        group: Array<Body<'A_Indices'>>,
        scope: Scope,
        at: Node
    ): { type: number } {
        const slice = group.some(g => g.is_slice);
        const base = this.#cat.baseType(type);
        const indices = group.flatMap(g => [g.lidx, g.uidx]);
        if (this.#cat.isArray(base)) {
            for (const k of indices) {
                if (k) {
                    this.#coerce(this.#expr(k, scope), OID.int4);
                }
            }
            return { type: slice ? base : this.#cat.elementOf(base) };
        }
        if (base === OID.jsonb) {
            if (slice) {
                throw new SqlError(
                    'jsonb subscript does not support slices',
                    locationOf(at)
                );
            }
            for (const k of indices) {
                if (k) {
                    const e = this.#expr(k, scope);
                    this.#coerce(e, e.type === OID.int4 ? OID.int4 : OID.text);
                }
            }
            return { type: OID.jsonb };
        }
        throw new SqlError(
            `cannot subscript type ${this.#display(type)} because it does not support subscripting`,
            exprLocation(at)
        );
    }

    #aExpr(b: Body<'A_Expr'>, scope: Scope, at: Node): Expr {
        const name = strs(b.name);
        switch (b.kind) {
            case 'AEXPR_OP':
            case 'AEXPR_LIKE':
            case 'AEXPR_ILIKE':
            case 'AEXPR_SIMILAR': {
                const rows = this.#rowCompare(
                    name,
                    b.lexpr,
                    b.rexpr,
                    scope,
                    at
                );
                if (rows != null) {
                    return rows;
                }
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
                if (elem == null) {
                    throw new SqlError(
                        'op ANY/ALL (array) requires array on right side',
                        locationOf(at)
                    );
                }
                const res = this.#operatorTypes(name, l.type, elem, at);
                this.#coerce(l, res.args[0] ?? OID.unknown);
                if (r.param != null || r.type === OID.unknown) {
                    this.#coerce(
                        r,
                        this.#cat.arrayOf(res.args[1] ?? OID.unknown)
                    );
                }
                // NULL when no element matches and one of them is NULL.
                const elementsNotNull =
                    r.elementsNotNull === true ||
                    (r.literal != null && !/null/i.test(r.literal.value));
                return {
                    type: OID.bool,
                    nullable: l.nullable || r.nullable || !elementsNotNull,
                    strength: 0
                };
            }
            case 'AEXPR_DISTINCT':
            case 'AEXPR_NOT_DISTINCT': {
                if (this.#rowCompare(['='], b.lexpr, b.rexpr, scope, at)) {
                    return { type: OID.bool, nullable: false, strength: 0 };
                }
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
                // NULLIF's type is its first argument's, as the = operator takes it.
                const op = this.#operatorTypes(['='], l.type, r.type, at);
                this.#operator(['='], l, r, at);
                const taken = op.args[0] ?? l.type;
                const type = l.param == null ? taken : this.#paramType(l.param);
                return {
                    type: type === OID.unknown ? r.type : type,
                    nullable: true,
                    name: 'nullif',
                    strength: 2
                };
            }
            case 'AEXPR_IN': {
                if (is(b.lexpr, 'RowExpr')) {
                    const tests = listItems(b.rexpr).map(i =>
                        this.#rowCompare(name, b.lexpr, i, scope, at)
                    );
                    if (tests.every(t => t != null)) {
                        return {
                            type: OID.bool,
                            nullable: tests.some(t => t.nullable),
                            strength: 0
                        };
                    }
                }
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
                if (lo == null || hi == null) {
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

    /**
     * A comparison of two row constructors, `(a, b) < (1, 2)`: element by element
     * (make_row_comparison_op). Undefined when either side is not a row constructor.
     */
    #rowCompare(
        name: string[],
        left: Node | undefined,
        right: Node | undefined,
        scope: Scope,
        at: Node | undefined
    ): Expr | undefined {
        const l = get(left, 'RowExpr');
        const r = get(right, 'RowExpr');
        if (l == null || r == null) {
            return undefined;
        }
        const ls = (l.args ?? []).map(a => this.#expr(a, scope));
        const rs = (r.args ?? []).map(a => this.#expr(a, scope));
        return this.#pairwise(name, ls, rs, at);
    }

    #pairwise(
        name: string[],
        ls: Expr[],
        rs: Expr[],
        at: Node | undefined
    ): Expr {
        if (ls.length !== rs.length) {
            throw new SqlError(
                'unequal number of entries in row expressions',
                locationOf(at)
            );
        }
        let nullable = false;
        for (const [i, le] of ls.entries()) {
            const re = rs[i];
            if (re == null) {
                continue;
            }
            const res = this.#operator(name, le, re, at);
            if (res.type !== OID.bool) {
                throw new SqlError(
                    `row comparison operator must yield type boolean, not type ${this.#display(res.type)}`,
                    locationOf(at)
                );
            }
            nullable ||= res.nullable;
        }
        return { type: OID.bool, nullable, strength: 0 };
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
            res.user === true ||
            strictMayReturnNull(res.code);
        return { type: res.ret, nullable, strength: 0 };
    }

    #operatorTypes(
        names: string[],
        left: number | undefined,
        right: number,
        at: Node | undefined
    ): { args: number[]; ret: number; code: string; user?: boolean } {
        const name = names.at(-1) ?? '';
        if (this.#cat.isSkipped(name)) {
            throw new GiveUp(
                `operator ${name}: the schema files define it in a form that is not followed`
            );
        }
        const ops = (this.#cat.operators.get(name) ?? []).filter(o =>
            left == null ? o.kind === 'l' : o.kind === 'b'
        );
        const inputs = left == null ? [right] : [left, right];
        const candidates = ops.map(o => ({
            args: left == null ? [o.right] : [o.left, o.right],
            ret: o.result,
            source: o
        }));
        try {
            const chosen = selectCandidate(
                this.#cat,
                candidates,
                inputs,
                left != null
            );
            const { args, ret } = resolvePolymorphic(
                this.#cat,
                chosen.args,
                chosen.ret,
                inputs
            );
            return {
                args,
                ret,
                code: chosen.source.code,
                ...(chosen.source.user && { user: true })
            };
        } catch (e) {
            if (!(e instanceof ResolveError)) {
                throw e;
            }
            if (this.#cat.extensions.size > 0) {
                throw new GiveUp(`operator ${name} (an extension's, maybe)`);
            }
            const shown = inputs.map(t => this.#display(t));
            const sig = `${left == null ? '' : `${shown[0]} `}${name} ${shown.at(-1)}`;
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
        const callsBefore = scope.aggregateCalls;
        const windowsBefore = scope.windowCalls;
        // An aggregate sees only the rows its FILTER lets through.
        const direct = this.#filtered(b.agg_filter, scope, () =>
            (b.args ?? []).map(a => this.#expr(a, scope))
        );
        const ordered = (b.agg_order ?? []).map(o =>
            this.#expr(get(o, 'SortBy')?.node, scope)
        );
        if (b.agg_filter) {
            this.#boolean(b.agg_filter, scope, 'FILTER');
        }
        if (b.over) {
            if (scope.windowCalls > windowsBefore) {
                throw new SqlError(
                    'window function calls cannot be nested',
                    scope.lastWindow
                );
            }
            if (b.agg_distinct) {
                throw new SqlError(
                    'DISTINCT is not implemented for window functions',
                    b.location
                );
            }
            this.#frameOptions(b.over, scope);
            if (b.over.name == null) {
                this.#window(b.over, scope);
            }
        }
        const within = b.agg_within_group === true;
        // An ordered-set aggregate takes its direct arguments, then its WITHIN GROUP ones.
        const args = within ? [...direct, ...ordered] : direct;
        const inputs = args.map(a => a.type);
        const named = (b.args ?? []).map(a => get(a, 'NamedArgExpr')?.name);
        if (this.#cat.isSkipped(fname)) {
            throw new GiveUp(
                `function ${fname}: the schema files define it in a form that is not followed`
            );
        }
        const procs = this.#cat.procs(names);
        const candidates: Array<Candidate<Proc>> = [];
        for (const p of procs) {
            const isOrdered = p.kind === 'o' || p.kind === 'h';
            if (
                within
                    ? !isOrdered
                    : isOrdered || (b.over ? p.kind === 'f' : p.kind === 'w')
            ) {
                continue;
            }
            if (b.agg_star && p.kind !== 'a') {
                continue;
            }
            const expanded = callArgs(
                p,
                args.length,
                named,
                b.func_variadic === true
            );
            if (expanded) {
                candidates.push({ args: expanded, ret: p.ret, source: p });
            }
        }
        const coercion = this.#coercionCall(b, names, direct, candidates);
        if (coercion != null) {
            return { expr: coercion };
        }
        // A VARIADIC function spread to the same arguments as a plain one gives way to it
        // (FuncnameGetCandidates).
        const plain = candidates.filter(
            c =>
                c.args.length === c.source.args.length &&
                c.args.every((a, i) => a === c.source.args[i])
        );
        for (let i = candidates.length - 1; i >= 0; i--) {
            const c = candidates[i];
            if (
                c != null &&
                c.source.variadic !== 0 &&
                !plain.includes(c) &&
                plain.some(
                    o =>
                        o.args.length === c.args.length &&
                        o.args.every((a, k) => a === c.args[k])
                )
            ) {
                candidates.splice(i, 1);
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
            const shownArgs = b.agg_star
                ? '*'
                : inputs
                      .map((t, i) => {
                          const n = named[i];
                          const shown = this.#display(t);
                          return n == null ? shown : `${n} => ${shown}`;
                      })
                      .join(', ');
            const sig = `${names.join('.')}(${shownArgs})`;
            if (e.message === 'ambiguous') {
                throw new SqlError(`function ${sig} is not unique`, b.location);
            }
            if (
                b.over == null &&
                !within &&
                procs.length > 0 &&
                procs.every(p => p.kind === 'w')
            ) {
                throw new SqlError(
                    `window function ${fname} requires an OVER clause`,
                    b.location
                );
            }
            throw new SqlError(`function ${sig} does not exist`, b.location);
        }
        const proc = chosen.source;
        // An aggregate over an outer query's columns only belongs to that query.
        const aggregateKind =
            (proc.kind === 'a' || proc.kind === 'o' || proc.kind === 'h') &&
            !this.#outerAggregate(b, scope);
        if (scope.noAggregates != null && (b.over != null || aggregateKind)) {
            throw new SqlError(
                `${b.over == null ? 'aggregate' : 'window'} functions are not allowed in ${scope.noAggregates}`,
                b.location
            );
        }
        if (b.over != null) {
            if (scope.noWindows != null) {
                throw new SqlError(
                    `window functions are not allowed in ${scope.noWindows}`,
                    b.location
                );
            }
            if (b.agg_filter != null && proc.kind === 'w') {
                throw new SqlError(
                    'FILTER is not implemented for non-aggregate window functions',
                    b.location
                );
            }
            scope.windowCalls++;
            scope.lastWindow = b.location;
        }
        if (proc.retset && !inFrom) {
            scope.setReturning = true;
            if (scope.column != null) {
                scope.setReturningCalls++;
                scope.setReturningColumns.add(scope.column);
            }
        }
        if (aggregateKind && b.over == null) {
            if (scope.aggregateCalls > callsBefore) {
                throw new SqlError(
                    'aggregate function calls cannot be nested',
                    scope.lastAggregate
                );
            }
            scope.aggregates = true;
            scope.aggregateCalls++;
            scope.lastAggregate = b.location;
        }
        if (within && b.over != null) {
            throw new SqlError(
                `OVER is not supported for ordered-set aggregate ${fname}`,
                b.location
            );
        }
        if (proc.kind === 'h') {
            this.#hypothetical(direct, ordered, names, b);
        }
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
        const json =
            proc.schema === 'pg_catalog'
                ? this.#builtJson(fname, b, args, resolved.args)
                : undefined;
        if (proc.out && !inFrom) {
            return {
                expr: {
                    type: OID.record,
                    nullable,
                    name: fname,
                    strength: 2,
                    fields: proc.out
                },
                proc
            };
        }
        return {
            expr: {
                type: resolved.ret,
                nullable,
                name: fname,
                strength: 2,
                ...(json && { json })
            },
            proc
        };
    }

    /**
     * The JSON that one of Postgres' JSON functions builds, or the one-dimensional array that
     * array_agg does, where the call tells it; undefined where it doesn't. `types` are the types
     * the arguments are converted to.
     */
    #builtJson(
        name: string,
        b: Body<'FuncCall'>,
        args: Expr[],
        types: number[]
    ): JsonShape | undefined {
        if (b.func_variadic) {
            // VARIADIC with an array, whose elements the call doesn't show.
            return undefined;
        }
        const first = args[0];
        if (first == null) {
            return name === 'json_build_object' || name === 'jsonb_build_object'
                ? objectJson([])
                : name === 'json_build_array' || name === 'jsonb_build_array'
                  ? { kind: 'tuple', elements: [] }
                  : undefined;
        }
        const collected = (): JsonShape => this.#valueJson(first, types[0]);
        switch (name) {
            case 'json_build_object':
            case 'jsonb_build_object':
                return this.#builtObject(b, args);
            case 'json_build_array':
            case 'jsonb_build_array':
                return {
                    kind: 'tuple',
                    elements: args.map(a => this.#valueJson(a))
                };
            case 'to_json':
            case 'to_jsonb':
            case 'row_to_json':
                return this.#jsonOf(first, types[0]);
            case 'array_agg':
                // array_agg of arrays makes an array of one dimension more.
                return this.#cat.isArray(first.type)
                    ? undefined
                    : { kind: 'array', element: collected() };
            case 'json_agg':
            case 'jsonb_agg':
                return { kind: 'array', element: collected() };
            case 'json_agg_strict':
            case 'jsonb_agg_strict':
                return {
                    kind: 'array',
                    element: this.#jsonOf(first, types[0])
                };
            default:
                break;
        }
        const value = args[1];
        if (value == null) {
            return undefined;
        }
        switch (name) {
            case 'json_object_agg':
            case 'jsonb_object_agg':
            case 'json_object_agg_unique':
            case 'jsonb_object_agg_unique':
                return { kind: 'record', value: this.#valueJson(value) };
            case 'json_object_agg_strict':
            case 'jsonb_object_agg_strict':
            case 'json_object_agg_unique_strict':
            case 'jsonb_object_agg_unique_strict':
                return { kind: 'record', value: this.#jsonOf(value) };
            default:
                return undefined;
        }
    }

    /**
     * json_build_object's object, where every key is a string or integer literal; undefined where
     * a key is anything else, or the arguments don't pair up, which Postgres refuses when it runs.
     */
    #builtObject(b: Body<'FuncCall'>, args: Expr[]): JsonShape | undefined {
        if (args.length % 2 !== 0) {
            return undefined;
        }
        const fields: Array<{ name: string; value: JsonShape }> = [];
        for (let i = 0; i < args.length; i += 2) {
            const key = get(b.args?.[i], 'A_Const');
            const value = args[i + 1];
            let name: string | undefined;
            if (key?.sval != null) {
                name = key.sval.sval ?? '';
            } else if (key?.ival != null) {
                name = String(key.ival.ival ?? 0);
            }
            if (name == null || value == null) {
                return undefined;
            }
            fields.push({ name, value: this.#valueJson(value) });
        }
        return objectJson(fields);
    }

    /**
     * Reads an aggregate's arguments as the rows its FILTER lets through see them: the columns
     * that the FILTER's strict tests rule NULL out of are not NULL there, and their rows are no
     * outer join's NULL rows.
     */
    #filtered<T>(filter: Node | undefined, scope: Scope, read: () => T): T {
        let tested: Array<{ entry: Entry; name: string }> = [];
        try {
            tested = filter == null ? [] : this.#strictlyTested(filter, scope);
        } catch (e) {
            // Postgres reads the arguments before the FILTER: an error in it comes after theirs.
            if (!(e instanceof SqlError)) {
                throw e;
            }
        }
        if (tested.length === 0) {
            return read();
        }
        const narrowed = [...scope.narrowed];
        const nullBy = tested.map(t => [t.entry, [...t.entry.nullBy]] as const);
        for (const t of tested) {
            scope.narrowed.add(`${t.entry.id}.${t.name}`);
            t.entry.nullBy.clear();
        }
        try {
            return read();
        } finally {
            scope.narrowed.clear();
            for (const n of narrowed) {
                scope.narrowed.add(n);
            }
            for (const [entry, joins] of nullBy) {
                entry.nullBy.clear();
                for (const j of joins) {
                    entry.nullBy.add(j);
                }
            }
        }
    }

    /**
     * The JSON a non-NULL value of the expression becomes, converted to the type `as`: a
     * polymorphic or pseudo-type argument takes the value as it is.
     */
    #jsonOf(e: Expr, as = e.type): JsonShape {
        const cat = this.#cat;
        const target = cat.type(as)?.kind === 'p' ? e.type : as;
        if (e.param != null) {
            const t = this.#paramType(e.param);
            return t === OID.unknown ? unknownJson : typeJson(cat, t);
        }
        if (e.type === OID.unknown) {
            if (e.literal == null) {
                // NULL: it has no value to become JSON but null.
                return nullJson;
            }
            if (isJsonType(cat, target)) {
                return literalJson(e.literal.value) ?? unknownJson;
            }
            // An untyped literal is text where nothing converts it.
            return typeJson(cat, target === OID.unknown ? OID.text : target);
        }
        const same =
            cat.baseType(target) === cat.baseType(e.type) ||
            (isJsonType(cat, target) && isJsonType(cat, e.type));
        return same ? (e.json ?? typeJson(cat, e.type)) : typeJson(cat, target);
    }

    /** The JSON an expression's value becomes: a JSON null where it is NULL. */
    #valueJson(e: Expr, as?: number): JsonShape {
        return orJsonNull(this.#jsonOf(e, as), e.nullable);
    }

    /**
     * The JSON of a value that is one of the expressions', each converted to `type`: undefined
     * where none of them says more than the type does. A NULL among them adds nothing.
     */
    #commonJson(exprs: Expr[], type: number): JsonShape | undefined {
        const told = exprs.some(
            e =>
                e.json != null ||
                (e.literal != null && isJsonType(this.#cat, type))
        );
        if (!told) {
            return undefined;
        }
        const values = exprs.filter(
            e =>
                !(
                    e.type === OID.unknown &&
                    e.literal == null &&
                    e.param == null
                )
        );
        return unionJson(values.map(e => this.#jsonOf(e, type)));
    }

    /**
     * func_get_detail's type-coercion request: with no exact match, `name(x)` where name is a type
     * and x converts to it by I/O (or is a literal) is the cast `x::name`.
     */
    #coercionCall(
        b: Body<'FuncCall'>,
        names: string[],
        direct: Expr[],
        candidates: Array<Candidate<Proc>>
    ): Expr | undefined {
        const arg = direct[0];
        if (
            arg == null ||
            direct.length !== 1 ||
            b.agg_star ||
            b.agg_within_group ||
            b.agg_order != null ||
            b.agg_filter != null ||
            b.over != null ||
            b.func_variadic ||
            is(b.args?.[0], 'NamedArgExpr') ||
            candidates.some(c => c.args[0] === arg.type)
        ) {
            return undefined;
        }
        const target = this.#cat.lookupType(names);
        if (target == null) {
            return undefined;
        }
        const from = this.#cat.baseType(arg.type);
        const to = this.#cat.baseType(target);
        const ft = this.#cat.type(from);
        const tt = this.#cat.type(to);
        const literal = arg.type === OID.unknown && arg.param == null;
        const io =
            from !== to &&
            ft != null &&
            tt != null &&
            this.#cat.casts.get(from)?.get(to) == null &&
            ((tt.category === 'S' && ft.kind !== 'c' && from !== OID.record) ||
                ft.category === 'S');
        if (!literal && !io) {
            return undefined;
        }
        this.#coerce(arg, target);
        return {
            type: target,
            nullable: arg.nullable,
            name: names.at(-1) ?? '?column?',
            strength: 2
        };
    }

    /**
     * A hypothetical-set aggregate (rank(...) WITHIN GROUP (ORDER BY ...)): as many direct
     * arguments as ordered ones, each pair resolved to a common type.
     */
    #hypothetical(
        direct: Expr[],
        ordered: Expr[],
        names: string[],
        b: Body<'FuncCall'>
    ): void {
        if (direct.length !== ordered.length) {
            const shown = [...direct, ...ordered].map(a =>
                this.#display(a.type)
            );
            throw new SqlError(
                `function ${names.join('.')}(${shown.join(', ')}) does not exist`,
                b.location
            );
        }
        for (const [i, d] of direct.entries()) {
            const o = ordered[i];
            if (o == null) {
                continue;
            }
            const type = this.#commonOf([d, o], 'WITHIN GROUP');
            this.#coerce(d, type);
            this.#coerce(o, type);
        }
    }

    /** Reads something in a clause that refuses aggregate and window calls. */
    #refusing<T>(scope: Scope, clause: string, read: () => T): T {
        const before = scope.noAggregates;
        scope.noAggregates = clause;
        try {
            return read();
        } finally {
            scope.noAggregates = before;
        }
    }

    /** LIMIT, OFFSET and frame offsets may not read columns. */
    #variableFree(n: Node, scope: Scope, clause: string): void {
        // A subquery's columns are its own: it is passed over, and what follows it is read.
        for (const node of walkNodes(n, x => 'SubLink' in x)) {
            const ref = get(node as Node, 'ColumnRef');
            if (ref != null && this.#entryOf(ref, scope) != null) {
                throw new SqlError(
                    `argument of ${clause} must not contain variables`,
                    ref.location
                );
            }
        }
    }

    /**
     * A window definition, in OVER (...) or in the WINDOW clause: what it may take over from the
     * window it names, its PARTITION BY and ORDER BY expressions, and its frame.
     */
    #window(def: Body<'WindowDef'>, scope: Scope): void {
        let order = def.orderClause ?? [];
        if (def.refname != null) {
            const ref = scope.windows.get(def.refname);
            if (ref == null) {
                throw new SqlError(
                    `window "${def.refname}" does not exist`,
                    def.location
                );
            }
            const partition = def.partitionClause?.[0];
            if (partition != null) {
                throw new SqlError(
                    `cannot override PARTITION BY clause of window "${def.refname}"`,
                    def.location
                );
            }
            const refOrder = ref.orderClause ?? [];
            if (order.length > 0 && refOrder.length > 0) {
                throw new SqlError(
                    `cannot override ORDER BY clause of window "${def.refname}"`,
                    def.location
                );
            }
            if (((ref.frameOptions ?? 0) & FRAME.nondefault) !== 0) {
                throw new SqlError(
                    `cannot copy window "${def.refname}" because it has a frame clause`,
                    def.location
                );
            }
            if (order.length === 0) {
                order = refOrder;
            }
        }
        for (const p of def.partitionClause ?? []) {
            this.#expr(p, scope);
        }
        const sortKeys = (def.orderClause ?? []).map(o =>
            this.#expr(get(o, 'SortBy')?.node, scope)
        );
        const options = def.frameOptions ?? 0;
        const offsets = [def.startOffset, def.endOffset].filter(o => o != null);
        let mode = 'ROWS';
        if ((options & FRAME.range) !== 0) {
            mode = 'RANGE';
        } else if ((options & FRAME.groups) !== 0) {
            mode = 'GROUPS';
        }
        if (mode === 'GROUPS' && order.length === 0) {
            throw new SqlError(
                'GROUPS mode requires an ORDER BY clause',
                def.location
            );
        }
        if (offsets.length === 0) {
            return;
        }
        if (mode !== 'RANGE') {
            for (const offset of offsets) {
                const e = this.#expr(offset, scope);
                this.#variableFree(offset, scope, mode);
                if (
                    e.param == null &&
                    e.type !== OID.unknown &&
                    !canCoerce(this.#cat, e.type, OID.int8, true)
                ) {
                    throw new SqlError(
                        `argument of ${mode} must be type bigint, not type ${this.#display(e.type)}`,
                        exprLocation(offset)
                    );
                }
                this.#coerce(e, OID.int8, true);
            }
            return;
        }
        let sortKey: Expr | undefined;
        if (order.length === 1) {
            sortKey =
                order === def.orderClause
                    ? sortKeys[0]
                    : this.#expr(get(order[0], 'SortBy')?.node, scope);
        }
        if (sortKey == null) {
            throw new SqlError(
                'RANGE with offset PRECEDING/FOLLOWING requires exactly one ORDER BY column',
                def.location
            );
        }
        // The offset types the sort column's in_range support functions take.
        const sortType = this.#cat.baseType(sortKey.type);
        const offsetTypes = inRangeOffsets[sortType];
        for (const offset of offsets) {
            if (offsetTypes == null) {
                throw new SqlError(
                    `RANGE with offset PRECEDING/FOLLOWING is not supported for column type ${this.#display(sortType)}`,
                    exprLocation(offset)
                );
            }
            const e = this.#expr(offset, scope);
            this.#variableFree(offset, scope, mode);
            const given = this.#cat.baseType(e.type);
            const wanted = e.type === OID.unknown ? sortType : given;
            const fitting = offsetTypes.includes(wanted)
                ? [wanted]
                : offsetTypes.filter(t => canCoerce(this.#cat, e.type, t));
            const [target] = fitting;
            if (fitting.length !== 1 || target == null) {
                throw new SqlError(
                    `RANGE with offset PRECEDING/FOLLOWING is not supported for column type ${this.#display(sortType)} and offset type ${this.#display(e.type)}`,
                    exprLocation(offset)
                );
            }
            this.#coerce(e, target);
        }
    }

    /** A call's window frame, following a named window: frameOptions' bits. */
    #frameOptions(over: Body<'WindowDef'>, scope: Scope): number {
        const own = over.frameOptions ?? 0;
        const name = over.name ?? over.refname;
        if (name == null) {
            return own;
        }
        const def = scope.windows.get(name);
        if (def == null) {
            throw new SqlError(
                `window "${name}" does not exist`,
                over.location
            );
        }
        if (over.name != null || (own & FRAME.nondefault) === 0) {
            return def.frameOptions ?? 0;
        }
        return own;
    }

    #callNullable(
        proc: Proc,
        b: Body<'FuncCall'>,
        args: Expr[],
        scope: Scope
    ): boolean {
        const fname = proc.name;
        const anyNullable = args.some(a => a.nullable);
        if (proc.schema !== 'pg_catalog' && proc.kind === 'a') {
            // An aggregate of the schema's own: what its functions return is not followed.
            return true;
        }
        // lower() and upper() of an empty or unbounded range are NULL.
        if (
            rangeBounds.has(fname) &&
            args.some(a => {
                const kind = this.#cat.type(this.#cat.baseType(a.type))?.kind;
                return kind === 'r' || kind === 'm';
            })
        ) {
            return true;
        }

        if (proc.kind === 'a' || proc.kind === 'o' || proc.kind === 'h') {
            // Over a non-empty group (GROUP BY, or a window frame holding the current row) an
            // aggregate of non-NULL values is not NULL, but for a few statistics that need two rows.
            const nonEmpty =
                b.over == null
                    ? scope.grouped
                    : !frameMayBeEmpty(this.#frameOptions(b.over, scope));
            if (fname === 'count' || fname === 'regr_count') {
                return false;
            }
            if (proc.kind === 'h') {
                // rank() and the like over no rows still rank the hypothetical row.
                return false;
            }
            if (proc.kind === 'o') {
                // Ordered-set aggregates skip NULL inputs: NULL over no non-NULL input.
                const orderedArgs = args.slice(proc.ndirect);
                return (
                    b.agg_filter != null ||
                    !nonEmpty ||
                    orderedArgs.some(a => a.nullable)
                );
            }
            if (
                b.agg_filter != null ||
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
            if (
                (fname === 'first_value' || fname === 'last_value') &&
                b.over != null &&
                frameMayBeEmpty(this.#frameOptions(b.over, scope))
            ) {
                return true;
            }
            return windowNotNull.has(fname)
                ? false
                : windowNullable.has(fname) || anyNullable;
        }
        if (proc.retset && srfMayYieldNull.has(fname)) {
            // unnest(tags) in a select list: an array's elements may be NULL.
            return true;
        }
        if (proc.strict) {
            const second = proc.args[1];
            return (
                anyNullable ||
                (strictCallMayReturnNull(fname, proc.args, i =>
                    stringLiteral(b.args?.[i])
                ) &&
                    !(
                        castsThatKeepValues.has(fname) &&
                        !args.some(
                            a => a.type === OID.jsonb || a.type === OID.json
                        )
                    )) ||
                // substring(text from pattern) is NULL when the pattern does not match.
                (fname === 'substring' &&
                    second != null &&
                    this.#cat.type(second)?.category === 'S')
            );
        }
        // A VARIADIC call passes its array as it is, and concat() of a NULL one is NULL.
        if (b.func_variadic === true && (args.at(-1)?.nullable ?? true)) {
            return true;
        }
        // concat_ws() and format() are NULL when the separator or the format is.
        if (fname === 'concat_ws' || fname === 'format') {
            return args[0]?.nullable ?? true;
        }
        // A range or multirange type's constructors take NULL bounds as unbounded.
        const ret = this.#cat.type(proc.ret);
        if ((ret?.kind === 'r' || ret?.kind === 'm') && ret.name === fname) {
            return false;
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
                if (out.cols.length !== 1 || c == null) {
                    throw new SqlError(
                        'subquery must return only one column',
                        b.location
                    );
                }
                const named =
                    sub.op != null && sub.op !== 'SETOP_NONE'
                        ? { strength: 0 }
                        : {
                              name: c.name,
                              strength: c.name === '?column?' ? 0 : 2
                          };
                // NULL when the subquery gives no row: unless it always gives one.
                return {
                    type: c.type,
                    nullable: c.nullable || out.cardinality !== 'one',
                    ...named,
                    ...(c.json && { json: c.json })
                };
            }
            case 'ARRAY_SUBLINK': {
                const c = out.cols[0] ?? {
                    name: '',
                    type: OID.unknown,
                    nullable: true
                };
                if (this.#cat.isArray(c.type)) {
                    return {
                        type: c.type,
                        nullable: false,
                        name: 'array',
                        strength: 2
                    };
                }
                // An array of the rows' values, in one dimension.
                return {
                    type: this.#cat.arrayOf(c.type),
                    nullable: false,
                    name: 'array',
                    strength: 2,
                    json: {
                        kind: 'array',
                        element: orJsonNull(this.#colJson(c), c.nullable)
                    }
                };
            }
            case 'ANY_SUBLINK':
            case 'ALL_SUBLINK': {
                const row = get(b.testexpr, 'RowExpr');
                if (row != null) {
                    const ls = (row.args ?? []).map(a => this.#expr(a, scope));
                    if (ls.length !== out.cols.length) {
                        throw new SqlError(
                            ls.length < out.cols.length
                                ? 'subquery has too many columns'
                                : 'subquery has too few columns',
                            b.location
                        );
                    }
                    const res = this.#pairwise(
                        b.operName ? strs(b.operName) : ['='],
                        ls,
                        out.cols.map(c => ({
                            type: c.type,
                            nullable: c.nullable,
                            strength: 0
                        })),
                        b.testexpr
                    );
                    return res;
                }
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
        if (rel == null || rel.kind !== 'table') {
            if (rel?.kind === 'view') {
                throw new GiveUp('writing through a view');
            }
            throw new SqlError(
                `relation "${rv.relname}" does not exist`,
                rv.location
            );
        }
        const write: WriteEvent = insert
            ? 'insert'
            : 'UpdateStmt' in stmt
              ? 'update'
              : 'delete';
        const returning = b.returningClause?.exprs ?? [];
        this.#rewritten(rel, write, b, outer != null);
        const column = (name: string | undefined, at?: number): Column => {
            const c = rel.columns.find(x => x.name === name);
            if (c == null) {
                throw new SqlError(
                    `column "${name}" of relation "${rel.name}" does not exist`,
                    at
                );
            }
            return c;
        };
        const assign = (c: Column, e: Expr, at: Node | undefined): void => {
            if (c.generated != null && !is(at, 'SetToDefault')) {
                throw insert
                    ? new SqlError(
                          `cannot insert a non-DEFAULT value into column "${c.name}"`,
                          locationOf(at)
                      )
                    : new SqlError(
                          `column "${c.name}" can only be updated to DEFAULT`
                      );
            }
            // A parameter takes the column's type, and Postgres refuses a NULL for a NOT NULL
            // domain as it converts the parameter's value, whatever the column's values hold.
            const p = e.param == null ? undefined : this.#params[e.param - 1];
            if (p != null && !(c.notNull || this.#domainNotNull(c.type))) {
                p.nullable = true;
            }
            if (
                this.#subscripted.has(c) &&
                e.type !== OID.unknown &&
                e.param == null &&
                !canCoerce(this.#cat, e.type, c.type, true)
            ) {
                throw new SqlError(
                    `subscripted assignment to "${c.name}" requires type ${this.#display(c.type)} but expression is of type ${this.#display(e.type)}`,
                    this.#subscripted.get(c)
                );
            }
            this.#coerce(e, c.type, true, c.name);
        };

        let cardinality: Cardinality = 'many';
        if (insert) {
            cardinality = this.#insertSource(b, rel, scope, column, assign);
            // A BEFORE ROW trigger may skip the row: on INSERT, or on the UPDATE of a conflict.
            const events: WriteEvent[] =
                b.onConflictClause?.action === 'ONCONFLICT_UPDATE'
                    ? ['insert', 'update']
                    : ['insert'];
            if (
                cardinality === 'one' &&
                beforeRowTrigger(rel, events, 'partitions') != null
            ) {
                cardinality = 'zero-or-one';
            }
        }

        this.#claim(
            scope,
            rv.alias?.aliasname ?? rel.name,
            rv.alias != null,
            rel
        );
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
            this.#refusing(scope, 'UPDATE', () => {
                this.#updateTargets(b.targetList ?? [], scope, column, assign);
            });
        }
        if (b.whereClause) {
            this.#narrow(b.whereClause, scope);
            // WHERE tests the old row; RETURNING shows the new value of what SET assigns, and of
            // a generated column, which Postgres computes again.
            for (const t of b.targetList ?? []) {
                const name = get(t, 'ResTarget')?.name;
                if (name != null) {
                    scope.narrowed.delete(`${target.id}.${name}`);
                }
            }
            if ((b.targetList ?? []).length > 0) {
                for (const c of rel.columns) {
                    if (c.generated != null) {
                        scope.narrowed.delete(`${target.id}.${c.name}`);
                    }
                }
            }
            // A BEFORE ROW trigger may change any column of the new row, but to break NOT NULL.
            const reach = rv.inh === true ? 'children' : 'none';
            if (
                write === 'update' &&
                beforeRowTrigger(rel, ['update'], reach) != null
            ) {
                for (const c of rel.columns) {
                    scope.narrowed.delete(`${target.id}.${c.name}`);
                }
            }
            this.#boolean(b.whereClause, scope, 'WHERE');
        }
        if (!insert) {
            cardinality = this.#keyPinned(rel, target, b.whereClause, scope)
                ? 'zero-or-one'
                : 'many';
        }

        if (b.onConflictClause) {
            const oc = b.onConflictClause;
            const named = oc.infer?.conname;
            if (named != null && named !== '') {
                this.#conflictConstraint(rel, named);
            }
            if (oc.action === 'ONCONFLICT_UPDATE' && oc.infer == null) {
                throw new SqlError(
                    'ON CONFLICT DO UPDATE requires inference specification or constraint name',
                    oc.location
                );
            }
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
        scope.noAggregates = 'RETURNING';
        for (const t of returning) {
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
                }
                continue;
            }
            const e = this.#expr(res.val, scope);
            cols.push({
                name:
                    res.name ??
                    (e.strength > 0 ? (e.name ?? '?column?') : '?column?'),
                type: e.type,
                nullable: e.nullable,
                ...(e.json && { json: e.json })
            });
        }
        return { cols: cols.map(c => resolveUnknown(c)), cardinality };
    }

    /**
     * Gives up on a write that a rule rewrites: one with RETURNING that a DO INSTEAD rule replaces,
     * and those Postgres refuses on a table with rules, an ON CONFLICT or a write in WITH. What
     * the rule does instead isn't followed.
     */
    #rewritten(
        rel: Relation,
        write: WriteEvent,
        b: Body<'InsertStmt'> & Body<'UpdateStmt'> & Body<'DeleteStmt'>,
        nested: boolean
    ): void {
        const conflict = b.onConflictClause != null;
        const rule = ruleOn(rel, conflict ? ['insert', 'update'] : [write]);
        const returns = (b.returningClause?.exprs ?? []).length > 0;
        if (rule != null && (nested || conflict || (rule.instead && returns))) {
            throw new GiveUp(
                `rule "${rule.name}" of ${rel.name} rewrites the ${write.toUpperCase()}`
            );
        }
    }

    /** INSERT's VALUES or SELECT, checked against its target columns. */
    #insertSource(
        b: Body<'InsertStmt'>,
        rel: Relation,
        scope: Scope,
        column: (name: string | undefined, at?: number) => Column,
        assign: (c: Column, e: Expr, at: Node | undefined) => void
    ): Cardinality {
        const named = new Set<string>();
        const targets: Column[] = b.cols
            ? b.cols.map(c => {
                  const res = get(c, 'ResTarget') ?? {};
                  const target = column(res.name, res.location);
                  if (
                      named.has(target.name) &&
                      (res.indirection ?? []).length === 0
                  ) {
                      throw new SqlError(
                          `column "${target.name}" specified more than once`,
                          res.location
                      );
                  }
                  named.add(target.name);
                  return target;
              })
            : rel.columns;
        // ON CONFLICT DO NOTHING, or DO UPDATE ... WHERE, can leave a row out of RETURNING.
        const oc = b.onConflictClause;
        const oneRow =
            oc != null &&
            (oc.action === 'ONCONFLICT_NOTHING' || oc.whereClause != null)
                ? 'zero-or-one'
                : 'one';
        const select = get(b.selectStmt, 'SelectStmt');
        if (select == null) {
            return oneRow;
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
                if (b.cols != null && items.length < targets.length) {
                    throw new SqlError(
                        'INSERT has more target columns than expressions',
                        locationOf(b.cols[items.length])
                    );
                }
                for (const [i, item] of items.entries()) {
                    const target = targets[i];
                    if (is(item, 'SetToDefault') || target == null) {
                        continue;
                    }
                    this.#identityAlways(target, b);
                    assign(target, this.#expr(item, scope), item);
                }
            }
            return rows.length === 1 ? oneRow : 'many';
        }
        // The SELECT's untyped literals stay unknown, for the target columns to type them; a set
        // operation's still resolve to text first.
        const out = this.#select(select, scope, {
            resolveUnknowns: false,
            hints: targets.map(t => t.type)
        });
        for (const [i, c] of out.cols.entries()) {
            const t = targets[i];
            if (t == null) {
                throw new SqlError(
                    'INSERT has more expressions than target columns'
                );
            }
            this.#identityAlways(t, b);
            const isComposite =
                this.#cat.type(this.#cat.baseType(t.type))?.kind === 'c';
            if (c.type === OID.record && isComposite) {
                // A ROW(...) is no row constructor once it is a subquery's output.
                throw new SqlError(
                    `cannot cast type record to ${this.#display(t.type)}`,
                    targetLocation(select, i)
                );
            }
            if (!canCoerce(this.#cat, c.type, t.type, true)) {
                throw new SqlError(
                    `column "${t.name}" is of type ${this.#display(t.type)} but expression is of type ${this.#display(c.type)}`,
                    targetLocation(select, i)
                );
            }
            const literal = get(targetNode(select, i), 'A_Const');
            if (c.type === OID.unknown && literal?.sval != null) {
                const error = literalError(
                    this.#cat,
                    literal.sval.sval ?? '',
                    t.type,
                    type => this.#display(type)
                );
                if (error != null) {
                    throw new SqlError(error, literal.location);
                }
            }
        }
        if (b.cols != null && out.cols.length < targets.length) {
            throw new SqlError(
                'INSERT has more target columns than expressions',
                locationOf(b.cols[out.cols.length])
            );
        }
        return 'many';
    }

    /** The rewriter's refusal of a value for a GENERATED ALWAYS identity column. */
    #identityAlways(c: Column, b: Body<'InsertStmt'>): void {
        if (c.identityAlways && b.override !== 'OVERRIDING_SYSTEM_VALUE') {
            throw new SqlError(
                `cannot insert a non-DEFAULT value into column "${c.name}"`
            );
        }
    }

    #updateTargets(
        targetList: Node[],
        scope: Scope,
        column: (name: string | undefined, at?: number) => Column,
        assign: (c: Column, e: Expr, at: Node | undefined) => void
    ): void {
        const assigned = new Set<string>();
        for (const t of targetList) {
            const res = get(t, 'ResTarget') ?? {};
            const whole = column(res.name, res.location);
            if ((res.indirection ?? []).length === 0) {
                if (assigned.has(whole.name)) {
                    throw new SqlError(
                        `multiple assignments to same column "${whole.name}"`
                    );
                }
                assigned.add(whole.name);
            }
            if (
                whole.identityAlways &&
                !is(res.val, 'SetToDefault') &&
                get(res.val, 'MultiAssignRef') == null
            ) {
                throw new SqlError(
                    `column "${whole.name}" can only be updated to DEFAULT`
                );
            }
            const c =
                (res.indirection ?? []).length > 0
                    ? this.#partOf(
                          whole,
                          res.indirection ?? [],
                          scope,
                          res.location
                      )
                    : whole;
            const multi = get(res.val, 'MultiAssignRef');
            if (multi == null) {
                if (is(res.val, 'SetToDefault')) {
                    continue;
                }
                assign(c, this.#expr(res.val, scope), res.val);
            } else {
                const row = get(multi.source, 'RowExpr');
                if (row == null) {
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

    /**
     * The target of `SET col[i] = ...` or `SET col.field = ...`: an element or slice of an array,
     * a jsonb subscript, a composite field. Never generated, and it may be set to NULL.
     */
    /** The columns #partOf made for a subscripted assignment, and where each target is written. */
    readonly #subscripted = new Map<Column, number | undefined>();

    #partOf(
        c: Column,
        indirection: Node[],
        scope: Scope,
        at: number | undefined
    ): Column {
        let type = c.type;
        let name = c.name;
        for (let i = 0; i < indirection.length; i++) {
            const field = get(indirection[i], 'String');
            if (field != null) {
                const col = this.#cat
                    .type(this.#cat.baseType(type))
                    ?.columns?.find(f => f.name === field.sval);
                if (col == null) {
                    throw new GiveUp('an UPDATE of part of a column');
                }
                type = col.type;
                name = `${name}.${col.name}`;
                continue;
            }
            const group: Array<Body<'A_Indices'>> = [];
            for (; i < indirection.length; i++) {
                const g = get(indirection[i], 'A_Indices');
                if (g == null) {
                    break;
                }
                group.push(g);
            }
            i--;
            if (group.length === 0) {
                throw new GiveUp('an UPDATE of part of a column');
            }
            ({ type } = this.#subscript(type, group, scope, {
                ColumnRef: { fields: [{ String: { sval: c.name } }] }
            }));
        }
        const part = { ...c, name, type, notNull: false };
        if (indirection.some(i => is(i, 'A_Indices'))) {
            this.#subscripted.set(part, at);
        }
        return part;
    }

    // ------------------------------------------------------------------ cardinality

    /**
     * One row at most: a key of the driving table is pinned by `col = value` tests, and every join
     * follows a key.
     */
    #cardinality(s: SelectStmt, scope: Scope): Cardinality {
        const groups = s.groupClause ?? [];
        const limitOne = limitsToOne(s);
        if (scope.setReturning) {
            return limitOne || isZero(s.limitCount) ? 'zero-or-one' : 'many';
        }
        // An aggregate call of this level (not a window's) groups the rows into one.
        const aggregate = groups.length === 0 && scope.aggregates;
        const cut = s.limitOffset != null || isZero(s.limitCount);
        if (aggregate && !s.havingClause) {
            return cut ? 'zero-or-one' : 'one';
        }
        if ((s.fromClause ?? []).length === 0) {
            return s.whereClause != null || s.havingClause != null || cut
                ? 'zero-or-one'
                : 'one';
        }
        if (scope.entries.length === 0) {
            return limitOne ? 'zero-or-one' : 'many';
        }
        // Entries known to give at most one row, starting from those whose key WHERE pins to
        // constants. An outer join's ON filters only the side it NULL-extends.
        const pins: Pin[] = equalities(s.whereClause).map(pair => ({ pair }));
        for (const root of scope.roots) {
            joinPins(root, pins);
        }
        const single = new Set<Entry>();
        let grew = true;
        while (grew) {
            grew = false;
            for (const e of scope.entries) {
                if (single.has(e) || e.relation == null) {
                    continue;
                }
                const pinned = this.#pinnedColumns(pins, e, scope, single);
                if (pinsRow(e.relation, pinned)) {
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

    /**
     * ON CONFLICT ON CONSTRAINT names a PRIMARY KEY or UNIQUE constraint of the table. Where a
     * key is unsure of its name, the catalog can't tell whether the statement names it.
     */
    #conflictConstraint(rel: Relation, name: string): void {
        const keys = rel.keys.filter(k => !k.index && mayBeNamed(k, name));
        if (keys.some(k => k.unsure == null)) {
            return;
        }
        if (keys.length > 0) {
            throw new GiveUp(
                `ON CONFLICT ON CONSTRAINT ${name}: the typer can't tell whether that is the name Postgres gave ${rel.name}'s key on (${keys[0]?.columns.join(', ')})`
            );
        }
        throw new SqlError(
            `constraint "${name}" for table "${rel.name}" does not exist`
        );
    }

    #keyPinned(
        rel: Relation,
        target: Entry,
        where: Node | undefined,
        scope: Scope
    ): boolean {
        const pins: Pin[] = equalities(where).map(pair => ({ pair }));
        const pinned = this.#pinnedColumns(pins, target, scope, new Set());
        return pinsRow(rel, pinned);
    }

    /** The columns of an entry that equalities tie to values fixed for the whole query. */
    #pinnedColumns(
        pins: Pin[],
        e: Entry,
        scope: Scope,
        single: Set<Entry>
    ): Set<string> {
        const pinned = new Set<string>();
        for (const { pair, only } of pins) {
            if (only != null && !only.has(e)) {
                continue;
            }
            for (const [a, other] of [pair, [pair[1], pair[0]]] as const) {
                const ref = get(a, 'ColumnRef');
                if (
                    ref != null &&
                    this.#entryOf(ref, scope) === e &&
                    this.#fixed(other, scope, single)
                ) {
                    pinned.add(str(ref.fields?.at(-1)));
                }
            }
        }
        return pinned;
    }

    #entryOf(ref: Body<'ColumnRef'>, scope: Scope): Entry | undefined {
        try {
            return this.#lookup(ref, scope, false)?.entry;
        } catch {
            return undefined;
        }
    }

    /**
     * A value that is the same for every row of this query level: constants, parameters, outer
     * columns and columns of entries that give one row, under functions that are not volatile.
     */
    #fixed(n: Node | undefined, scope: Scope, single: Set<Entry>): boolean {
        if (n == null) {
            return false;
        }
        let fixed = true;
        visit(n, (kind, node) => {
            if (kind === 'SubLink') {
                fixed = false;
            } else if (kind === 'FuncCall') {
                const name = strs(get(node, 'FuncCall')?.funcname).at(-1);
                if (volatileFunctions.has(name ?? '')) {
                    fixed = false;
                }
            } else if (kind === 'ColumnRef') {
                const ref = get(node, 'ColumnRef');
                const entry = ref && this.#entryOf(ref, scope);
                if (
                    entry == null ||
                    (scope.entries.includes(entry) && !single.has(entry))
                ) {
                    fixed = false;
                }
            }
        });
        return fixed;
    }

    // ------------------------------------------------------------------ types

    #common(
        types: number[],
        context: string,
        locations?: Array<number | undefined>
    ): number {
        try {
            return commonType(this.#cat, types);
        } catch (e) {
            if (e instanceof CommonTypeError) {
                const [a, b] = [this.#display(e.from), this.#display(e.to)];
                throw new SqlError(
                    e.matched
                        ? `${context} types ${a} and ${b} cannot be matched`
                        : `${context} could not convert type ${a} to ${b}`,
                    locations?.[e.index]
                );
            }
            if (e instanceof ResolveError) {
                throw new SqlError(e.message);
            }
            throw e;
        }
    }

    /** The common type of expressions, an error pointing at the one that does not fit. */
    #commonOf(exprs: Expr[], context: string): number {
        return this.#common(
            exprs.map(e => e.type),
            context,
            exprs.map(e => e.location)
        );
    }

    /** Gives an open `$n` the type its context needs; checks an assignment's coercion. */
    #coerce(
        e: Expr,
        target: number,
        assignment = false,
        column?: string
    ): void {
        if (e.param != null) {
            const p = this.#params[e.param - 1];
            if (p != null && p.type == null) {
                if (target !== OID.unknown && target !== OID.any) {
                    p.type = target;
                }
                return;
            }
        }
        if (target === OID.unknown || target === OID.any) {
            return;
        }
        if (e.type === OID.unknown) {
            const error =
                e.literal == null
                    ? undefined
                    : literalError(this.#cat, e.literal.value, target, t =>
                          this.#display(t)
                      );
            if (error != null) {
                throw new SqlError(error, e.literal?.location);
            }
            return;
        }
        const columns = this.#cat.type(this.#cat.baseType(target))?.columns;
        if (e.type === OID.record && columns != null) {
            // coerce_record_to_complex: a ROW(...) converts field by field.
            const fields = e.row;
            const fits =
                fields != null &&
                fields.length === columns.length &&
                columns.every((c, i) => {
                    const f = fields[i];
                    if (f == null) {
                        return false;
                    }
                    if (
                        f.type !== OID.unknown &&
                        !canCoerce(this.#cat, f.type, c.type, assignment)
                    ) {
                        return false;
                    }
                    this.#coerce(f, c.type, assignment);
                    return true;
                });
            if (!fits) {
                throw new SqlError(
                    `cannot cast type record to ${this.#display(target)}`,
                    e.location
                );
            }
            return;
        }
        if (
            assignment &&
            column != null &&
            !canCoerce(this.#cat, e.type, target, true)
        ) {
            throw new SqlError(
                `column "${column}" is of type ${this.#display(target)} but expression is of type ${this.#display(e.type)}`,
                e.location
            );
        }
    }

    #markNullable(e: Expr): void {
        const p =
            e.nullParam == null ? undefined : this.#params[e.nullParam - 1];
        if (p != null) {
            p.nullable = true;
        }
    }

    #typeName(tn: Body<'TypeName'> | undefined): number {
        return resolveTypeName(this.#cat, tn, true);
    }

    /** A type as Postgres' messages write it. */
    #display(oid: number): string {
        return displayType(this.#cat, oid);
    }
}

function constant(b: Body<'A_Const'>): Expr {
    if (b.isnull) {
        return { type: OID.unknown, nullable: true, strength: 0 };
    }
    if (b.ival != null) {
        return { type: OID.int4, nullable: false, strength: 0 };
    }
    if (b.fval != null) {
        // make_const: an integer too long for the lexer's int4 is int4 still if it fits once
        // negated (-2147483648), else int8, else numeric.
        const text = (b.fval.fval ?? '').replaceAll('_', '');
        const n = /^-?\d+$/.test(text) ? BigInt(text) : undefined;
        const fits = (lo: bigint, hi: bigint): boolean =>
            n != null && n >= lo && n <= hi;
        return {
            type: fits(-2_147_483_648n, 2_147_483_647n)
                ? OID.int4
                : fits(-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n)
                  ? OID.int8
                  : OID.numeric,
            nullable: false,
            strength: 0
        };
    }
    if (b.boolval != null) {
        return { type: OID.bool, nullable: false, strength: 0 };
    }
    if (b.bsval != null) {
        return { type: OID.bit, nullable: false, strength: 0 };
    }
    return {
        type: OID.unknown,
        nullable: false,
        strength: 0,
        literal: { value: b.sval?.sval ?? '', location: b.location }
    };
}

/**
 * A function's argument types in the order of a call's arguments: defaults dropped, VARIADIC
 * spread (or matched to an array, for a call that says VARIADIC), named arguments placed.
 * Undefined if the function cannot take the call.
 */
function callArgs(
    p: Proc,
    n: number,
    names: Array<string | undefined>,
    variadicCall: boolean
): number[] | undefined {
    if (variadicCall) {
        return p.variadic !== 0 && n === p.args.length ? p.args : undefined;
    }
    if (!names.some(name => name != null)) {
        return expandArgs(p.args, p.ndefaults, p.variadic, n);
    }
    // Named notation: positional arguments first, then names; every parameter left out must
    // have a default, and VARIADIC parameters take no names here.
    if (p.variadic !== 0 || p.argnames == null) {
        return undefined;
    }
    const argnames = p.argnames;
    const used = new Set<number>();
    const out: number[] = [];
    for (const [i, name] of names.entries()) {
        const at = name == null ? i : argnames.indexOf(name);
        const type = p.args[at];
        if (at < 0 || type == null || used.has(at)) {
            return undefined;
        }
        used.add(at);
        out.push(type);
    }
    const firstDefault = p.args.length - p.ndefaults;
    for (let i = 0; i < firstDefault; i++) {
        if (!used.has(i)) {
            return undefined;
        }
    }
    return out;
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
    if (t == null) {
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
    tn: Body<'TypeName'> | undefined,
    inStatement = false
): number {
    if (tn == null) {
        throw new GiveUp('a missing type name');
    }
    const names = strs(tn.names);
    if (tn.pct_type) {
        throw new GiveUp('%TYPE');
    }
    const last = names.at(-1) ?? '';
    const serial = names.length === 1 ? serials[last] : undefined;
    let oid = serial ?? cat.lookupType(names);
    if (oid == null && inStatement) {
        // A statement does not define types: an unknown one is an error, unless an extension
        // the catalog does not follow might define it.
        if (cat.extensions.size > 0) {
            throw new GiveUp(
                `type "${names.join('.')}" is not in the schema files`
            );
        }
        throw new SqlError(
            `type "${names.join('.')}" does not exist`,
            tn.location
        );
    }
    if (oid == null && cat.extensions.size === 0) {
        // No extension could have made it: Postgres refuses the schema file.
        throw new SqlError(
            `type "${names.join('.')}" does not exist`,
            tn.location
        );
    }
    if (oid == null) {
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

/** Where a query's i-th output expression is written: in a set operation, its left branch's. */
function targetLocation(s: SelectStmt, i: number): number | undefined {
    if (s.op != null && s.op !== 'SETOP_NONE') {
        return targetLocation(s.larg ?? {}, i);
    }
    const targets = (s.targetList ?? []).map(t => get(t, 'ResTarget'));
    // Past a *, the columns it expands to are written where the * is.
    const star = targets.find(t => starOf(t?.val) != null);
    if (star != null) {
        return star.location;
    }
    const t = targets[i];
    return exprLocation(t?.val) ?? t?.location;
}

/** A plain query's i-th output expression, where no * comes before it. */
function targetNode(s: SelectStmt, i: number): Node | undefined {
    if (s.op != null && s.op !== 'SETOP_NONE') {
        return undefined;
    }
    const targets = s.targetList ?? [];
    if (targets.some(t => starOf(get(t, 'ResTarget')?.val) != null)) {
        return undefined;
    }
    return get(targets[i], 'ResTarget')?.val;
}

/** Marks the input column a USING join's merged column stands for, through nested joins. */
function mergedInput(node: FromNode, name: string, grouped: Set<string>): void {
    if (!('join' in node)) {
        return;
    }
    const j = node.join;
    if (j.using.includes(name) && j.type !== 'JOIN_FULL') {
        const side = j.type === 'JOIN_RIGHT' ? j.right : j.left;
        const entry = entriesOf(side).find(e =>
            e.cols.some(c => c.name === name)
        );
        if (entry != null) {
            grouped.add(`${entry.id}.${name}`);
        }
    }
    mergedInput(j.left, name, grouped);
    mergedInput(j.right, name, grouped);
}

/** An expression's structure, without locations: what GROUP BY matching compares. */
function shape(n: unknown): string {
    return JSON.stringify(n, (key, value: unknown) =>
        key === 'location' ? undefined : value
    );
}

function isZero(n: Node | undefined): boolean {
    return (
        get(n, 'A_Const')?.ival != null &&
        (get(n, 'A_Const')?.ival?.ival ?? 0) === 0
    );
}

function rename(cols: Col[], names: string[]): Col[] {
    return cols.map((c, i) => {
        const name = names[i];
        return name == null || name === '' ? c : { ...c, name };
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

/**
 * Whether the pinned columns cover a key of the relation, so that it holds at most one row that
 * matches. A deferrable key doesn't count, nor one that may defer (`Key.mayDefer`): a
 * transaction may hold rows that break it.
 */
function pinsRow(rel: Relation, pinned: Set<string>): boolean {
    return rel.keys.some(
        k => !k.deferrable && !k.mayDefer && k.columns.every(c => pinned.has(c))
    );
}

/** LIMIT 1 or FETCH FIRST 1 ROW ONLY: WITH TIES can give more. */
function limitsToOne(s: SelectStmt): boolean {
    return isOne(s.limitCount) && s.limitOption !== 'LIMIT_OPTION_WITH_TIES';
}

function isOne(n: Node | undefined): boolean {
    return get(n, 'A_Const')?.ival?.ival === 1;
}

/** ORDER BY and GROUP BY may name an output column or give its position. */
function isOutputRef(n: Node | undefined, outputs: Set<string>): boolean {
    const c = get(n, 'A_Const');
    if (c?.ival != null) {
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

function unwrapCast(n: Node | undefined): Node | undefined {
    let out = n;
    while (is(out, 'TypeCast')) {
        out = out.TypeCast.arg;
    }
    return out;
}

/** An equality, and the entries it may pin: those an outer join's ON filters. */
interface Pin {
    pair: [Node | undefined, Node | undefined];
    only?: Set<Entry>;
}

/** The equalities of a FROM tree's ON conditions, with the entries each filters. */
function joinPins(n: FromNode, out: Pin[]): void {
    if ('entry' in n) {
        return;
    }
    const { left, right, type, quals } = n.join;
    joinPins(left, out);
    joinPins(right, out);
    if (quals == null || type === 'JOIN_FULL') {
        return;
    }
    const only = new Set(
        type === 'JOIN_LEFT'
            ? entriesOf(right)
            : type === 'JOIN_RIGHT'
              ? entriesOf(left)
              : entriesOf(n)
    );
    for (const pair of equalities(quals)) {
        out.push({ pair, only });
    }
}

/** Functions whose value changes from row to row. */
const volatileFunctions = new Set([
    'random',
    'random_normal',
    'gen_random_uuid',
    'uuidv4',
    'uuidv7',
    'nextval',
    'setval',
    'clock_timestamp',
    'timeofday',
    'txid_current',
    'currval',
    'lastval'
]);

/** frameOptions' bits (parsenodes.h). */
const FRAME = {
    nondefault: 0x1,
    range: 0x2,
    groups: 0x8,
    startOffsetFollowing: 0x2000,
    endOffsetPreceding: 0x1000,
    excludeCurrentRow: 0x8000,
    excludeGroup: 0x10000
};

/**
 * pg_amproc's in_range support functions: for a RANGE frame with an offset, the offset types
 * each ORDER BY column type takes.
 */
const inRangeOffsets: Record<number, number[] | undefined> = {
    [OID.int2]: [OID.int2, OID.int4, OID.int8],
    [OID.int4]: [OID.int4, OID.int2, OID.int8],
    [OID.int8]: [OID.int8],
    [OID.float4]: [OID.float8],
    [OID.float8]: [OID.float8],
    [OID.numeric]: [OID.numeric],
    [OID.date]: [OID.interval],
    [OID.timestamp]: [OID.interval],
    [OID.timestamptz]: [OID.interval],
    [OID.interval]: [OID.interval],
    [OID.time]: [OID.interval],
    [OID.timetz]: [OID.interval]
};

/** Every node of a parse tree, depth first, but for what is under a node that `skip` holds for. */
function* walkNodes(
    n: unknown,
    skip?: (node: Record<string, unknown>) => boolean
): Iterable<Record<string, unknown>> {
    if (Array.isArray(n)) {
        for (const x of n) {
            yield* walkNodes(x, skip);
        }
    } else if (typeof n === 'object' && n != null) {
        const node = n as Record<string, unknown>;
        yield node;
        if (skip?.(node)) {
            return;
        }
        for (const v of Object.values(node)) {
            yield* walkNodes(v, skip);
        }
    }
}

/** A frame that may hold no row: one that can leave out the current row. */
function frameMayBeEmpty(options: number): boolean {
    return (
        (options &
            (FRAME.startOffsetFollowing |
                FRAME.endOffsetPreceding |
                FRAME.excludeCurrentRow |
                FRAME.excludeGroup)) !==
        0
    );
}

/**
 * Whether the column that JOIN ... USING merges can be NULL, from its two sides: an inner or a
 * left join gives the left side's value, a right join the right's, and a full join
 * coalesce(left, right).
 */
function usingNullable(
    type: string | undefined,
    left: boolean,
    right: boolean
): boolean {
    switch (type) {
        case 'JOIN_INNER':
            return left && right;
        case 'JOIN_LEFT':
            return left;
        case 'JOIN_RIGHT':
            return right;
        default:
            return left || right;
    }
}
