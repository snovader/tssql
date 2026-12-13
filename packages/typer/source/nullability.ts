// Which columns of a row can be NULL, and which parameters may be, for a statement that a
// database described. Postgres' describe gives types only, so this reads the statement next to
// the database's catalog. It runs where the static typer (infer.ts) doesn't: for a project typed
// by a database, and for a statement the static typer gives up on. It can't reuse the static
// typer's Inferrer, which gives up on the whole statement, so it follows a smaller set of the
// same rules, from the same knowledge: builtins.json's functions and operators, with the
// exceptions to strictness in strictness.ts.
//
// - A table's column is nullable unless it is NOT NULL, or comes from the null side of an outer
//   join, unless a strict test ANDed into WHERE (`p.title = $1`, `p.id is not null`) rules that
//   side's NULL rows out. A test narrows the column it names, resolved as Postgres resolves the
//   name, and no other of the same name. An UPDATE's RETURNING shows the new row, so WHERE's
//   tests don't narrow what SET assigns, a generated column, nor anything a BEFORE UPDATE
//   trigger may change. `old.*` of an INSERT and `new.*` of a DELETE are rows that aren't there.
//   An alias's column names rename a table's columns.
// - An expression is non-null where Postgres' rules say so: a literal, count(), exists(),
//   coalesce() with a non-null argument, an operator of Postgres' own over non-null operands,
//   unless it is one of the exceptions that is NULL for some of them. A function call is non-null
//   only where strictness.ts lists the function as giving a value for non-null arguments: the
//   catalog's and the system's functions give NULL for an object that isn't there, too many to
//   be sure of listing as exceptions. A few are told apart by the call, as strictness.ts says:
//   extract() of a time of day, or of a timestamp's year, is non-null; of its day, it isn't.
// - A parameter may be NULL where the statement handles one: an INSERT or UPDATE of a nullable
//   column (MERGE's included), coalesce($1, ...), `$1 is null`, `is [not] distinct from $1`.
//
// It errs toward nullable: what it can't follow (a set operation, a CTE, a subquery in FROM, a
// function or operator that the database defines, an overload it can't tell apart, a function
// it doesn't list) is nullable.
import { loadModule, parseSync } from 'libpg-query';
import {
    conjuncts,
    get,
    is,
    kindOf,
    listItems,
    str,
    stringLiteral,
    strs,
    visit,
    type Body,
    type Node
} from './ast.ts';
import { loadBuiltins, OID, type Operator, type Proc } from './catalog.ts';
import type {
    BaseType,
    DatabaseCatalog,
    Table,
    UserDefined
} from './database-catalog.ts';
import {
    castsThatKeepValues,
    nonStrictButNotNull,
    rangeBounds,
    srfMayYieldNull,
    strictCallMayReturnNull,
    strictCallsToldApart,
    strictMayReturnNull,
    strictNotNull,
    strictTests,
    windowNotNull
} from './strictness.ts';

/** Where a column of a described row comes from. */
export interface ColumnOrigin {
    /** The OID of the table the column comes from, 0 for an expression. */
    table: number;
    /** Its number in that table. */
    attnum: number;
}

/** What a database says of a statement it prepares without running it. */
export interface Described {
    columns: ColumnOrigin[];
    /** The parameters' types, as OIDs. */
    params: number[];
}

export interface Nullability {
    columns: boolean[];
    params: boolean[];
}

/**
 * Which of a described statement's columns can be NULL, and which of its parameters may be.
 * Rejects only where the catalog can't be read; a statement it can't follow is all nullable.
 */
export async function describedNullability(
    text: string,
    described: Described,
    catalog: DatabaseCatalog
): Promise<Nullability> {
    await catalog.loadTables(described.columns.map(c => c.table));
    const params = described.params.map(() => false);

    let stmt: Node | undefined;
    try {
        await loadModule();
        stmt = parseSync(text).stmts?.[0]?.stmt;
    } catch {
        stmt = undefined;
    }
    if (stmt == null) {
        return { columns: described.columns.map(() => true), params };
    }

    const userDefined = await catalog.userDefined(calledNames(stmt));
    const analysis = new Analysis(described, catalog, userDefined);
    return analysis.run(stmt);
}

interface Rel {
    name: string;
    table?: Table;
    /** On the null side of an outer join. */
    nullable: boolean;
    /** What comes out of it is not followed: a CTE, a subquery, a function. */
    opaque: boolean;
}

interface Ref {
    qualifier?: string;
    column: string;
}

/** A column that a name resolves to: of a table, or of something opaque. */
interface Resolved {
    rel: Rel;
    column: string;
}

/** The writes whose assignments let a parameter be NULL. */
interface Writes {
    insert?: Body<'InsertStmt'>;
    update?: Body<'UpdateStmt'>;
    merge?: Body<'MergeStmt'>;
}

/** One statement's nullability: what the statement's FROM makes visible, and what WHERE tests. */
class Analysis {
    readonly #described: Described;
    readonly #catalog: DatabaseCatalog;
    readonly #userDefined: Map<string, UserDefined>;
    readonly #rels: Rel[] = [];
    readonly #ctes = new Set<string>();
    /** The columns that strict tests in WHERE rule NULL out of. */
    readonly #narrowed: Resolved[] = [];
    readonly #params: boolean[];
    /** ROLLUP, CUBE or GROUPING SETS: grouped columns are NULL in the subtotal rows. */
    #groupingSets = false;
    /**
     * Set-returning functions side by side in the select list run in step, and the shorter ones
     * are padded with NULLs: more than one makes each nullable.
     */
    #setReturningCalls = 0;
    /**
     * A write's RETURNING reads a row that may not be there, OLD of an INSERT or NEW of a
     * DELETE, as `old.*`, `old.k` or `(old).k`. Each of its columns is NULL then, and a column
     * that the analysis can't line up with its target may be one of them.
     */
    #readsMissingRow = false;

    constructor(
        described: Described,
        catalog: DatabaseCatalog,
        userDefined: Map<string, UserDefined>
    ) {
        this.#described = described;
        this.#catalog = catalog;
        this.#userDefined = userDefined;
        this.#params = described.params.map(() => false);
    }

    async run(stmt: Node): Promise<Nullability> {
        const all = (): Nullability => ({
            columns: this.#described.columns.map(() => true),
            params: this.#params
        });

        const select = get(stmt, 'SelectStmt');
        const insert = get(stmt, 'InsertStmt');
        const update = get(stmt, 'UpdateStmt');
        const del = get(stmt, 'DeleteStmt');
        const modify = insert ?? update ?? del;
        const merge = get(stmt, 'MergeStmt');
        for (const cte of (select ?? modify ?? merge)?.withClause?.ctes ?? []) {
            const name = get(cte, 'CommonTableExpr')?.ctename;
            if (name != null) {
                this.#ctes.add(name);
            }
        }

        let targets: Node[] = [];
        if (select != null) {
            for (const item of select.fromClause ?? []) {
                await this.#from(item, false);
            }
            targets = select.targetList ?? [];
            this.#groupingSets = (select.groupClause ?? []).some(g =>
                is(g, 'GroupingSet')
            );
            this.#setReturningCalls = this.#countSetReturning(targets);
            this.#narrow(select.whereClause);
        } else if (modify?.relation != null) {
            await this.#relation(modify.relation, false);
            for (const item of update?.fromClause ?? del?.usingClause ?? []) {
                await this.#from(item, false);
            }
            targets = modify.returningClause?.exprs ?? [];
            const missing = missingRows(
                modify.returningClause?.options ?? [],
                insert != null,
                del != null
            );
            this.#readsMissingRow = readsRow(targets, missing);
            this.#narrow(update?.whereClause ?? del?.whereClause);
            if (update != null) {
                this.#newRow(update.targetList ?? []);
            }
        }

        // What the parameters and the tables' columns are, for the rules that depend on a type
        const builtins = loadBuiltins().types;
        const types = [
            ...this.#described.params,
            ...this.#rels.flatMap(r => r.table?.columns.map(c => c.type) ?? [])
        ].filter(oid => !builtins.has(oid));
        await this.#catalog.loadTypes(types);

        // Parameters first: a nullable one makes what it feeds nullable.
        await this.#markParams(stmt, { insert, update, merge });

        const setOperation = select?.op != null && select.op !== 'SETOP_NONE';
        // A rule may replace what the write returns.
        const ruled = modify != null && this.#rels[0]?.table?.rules === true;
        if (setOperation || ruled) {
            return all();
        }
        return {
            columns: this.#columns(targets),
            params: this.#params
        };
    }

    // ------------------------------------------------------------------ FROM

    async #relation(rv: Body<'RangeVar'>, nullable: boolean): Promise<void> {
        const relname = rv.relname ?? '';
        const name = rv.alias?.aliasname ?? relname;
        if (rv.schemaname == null && this.#ctes.has(relname)) {
            this.#rels.push({ name, nullable, opaque: true });
            return;
        }
        const found = await this.#catalog.tableNamed(relname, rv.schemaname);
        const table = found && renamed(found, strs(rv.alias?.colnames));
        this.#rels.push({
            name,
            nullable,
            opaque: table == null,
            ...(table && { table })
        });
    }

    async #from(item: Node, nullable: boolean): Promise<void> {
        const rv = get(item, 'RangeVar');
        if (rv != null) {
            await this.#relation(rv, nullable);
            return;
        }
        const join = get(item, 'JoinExpr');
        if (join != null) {
            const type = join.jointype;
            if (join.larg != null) {
                await this.#from(
                    join.larg,
                    nullable || type === 'JOIN_RIGHT' || type === 'JOIN_FULL'
                );
            }
            if (join.rarg != null) {
                await this.#from(
                    join.rarg,
                    nullable || type === 'JOIN_LEFT' || type === 'JOIN_FULL'
                );
            }
            return;
        }
        // A subquery, a function, VALUES: what comes out of it is not followed. One without an
        // alias still makes its columns visible, which makes a bare name of them ambiguous here.
        const alias =
            get(item, 'RangeSubselect')?.alias?.aliasname ??
            get(item, 'RangeFunction')?.alias?.aliasname ??
            get(get(item, 'RangeTableSample')?.relation, 'RangeVar')?.alias
                ?.aliasname ??
            '';
        this.#rels.push({ name: alias, nullable, opaque: true });
    }

    // ------------------------------------------------------------------ names

    /** The column a name refers to, where it is plain which one. */
    #resolve(ref: Ref): Resolved | undefined {
        if (ref.qualifier != null) {
            const named = this.#rels.filter(r => r.name === ref.qualifier);
            const rel = named.length === 1 ? named[0] : undefined;
            return rel && { rel, column: ref.column };
        }
        const owners = this.#rels.filter(
            r => r.opaque || r.table?.columns.some(c => c.name === ref.column)
        );
        // A name that two FROM items have, a USING column among them, is not followed.
        const rel = owners.length === 1 ? owners[0] : undefined;
        return rel && { rel, column: ref.column };
    }

    /** The table column a name resolves to, where it resolves to one. */
    #tableColumn(ref: Ref): Table['columns'][number] | undefined {
        const found = this.#resolve(ref);
        return found?.rel.table?.columns.find(c => c.name === found.column);
    }

    #isNarrowed(ref: Ref): boolean {
        if (this.#groupingSets) {
            return false;
        }
        const found = this.#resolve(ref);
        return (
            found != null &&
            this.#narrowed.some(
                n => n.rel === found.rel && n.column === found.column
            )
        );
    }

    #refNullable(ref: Ref): boolean {
        if (this.#groupingSets) {
            return true;
        }
        if (this.#isNarrowed(ref)) {
            return false;
        }
        const found = this.#resolve(ref);
        if (found == null || found.rel.nullable || found.rel.table == null) {
            return true;
        }
        return !found.rel.table.columns.find(c => c.name === found.column)
            ?.notNull;
    }

    // ------------------------------------------------------------------ WHERE

    /**
     * Strict tests ANDed into WHERE: the column each names is not NULL in the rows that pass, and
     * its rows are no outer join's NULL rows.
     */
    #narrow(where: Node | undefined): void {
        for (const c of conjuncts(where)) {
            for (const operand of this.#strictOperands(c)) {
                const ref = columnRef(operand);
                const found =
                    ref == null || ref === 'star'
                        ? undefined
                        : this.#resolve(ref);
                if (found != null) {
                    this.#narrowed.push(found);
                    found.rel.nullable = false;
                }
            }
        }
    }

    /** The operands of a test that is NULL where one of them is. */
    #strictOperands(c: Node): Array<Node | undefined> {
        const nullTest = get(c, 'NullTest');
        if (nullTest?.nulltesttype === 'IS_NOT_NULL') {
            return [nullTest.arg];
        }
        const expr = get(c, 'A_Expr');
        if (
            expr == null ||
            !strictTests.has(expr.kind ?? '') ||
            !this.#strictOperator(expr)
        ) {
            return [];
        }
        return is(expr.rexpr, 'List') ? [expr.lexpr] : [expr.lexpr, expr.rexpr];
    }

    /** Whether the operators a test calls are NULL for a NULL operand, whoever defines them. */
    #strictOperator(expr: Body<'A_Expr'>): boolean {
        const between =
            expr.kind === 'AEXPR_BETWEEN' || expr.kind === 'AEXPR_NOT_BETWEEN';
        const names = between ? ['>=', '<='] : [operatorName(expr)];
        return names.every(n => this.#userDefined.get(n)?.strict !== false);
    }

    /**
     * An UPDATE's RETURNING shows the new row: WHERE tested the old one. What SET assigns, a
     * generated column, which Postgres computes again, and with a BEFORE UPDATE trigger every
     * column, is not narrowed.
     */
    #newRow(targetList: Node[]): void {
        const target = this.#rels[0];
        if (target == null) {
            return;
        }
        const changed = new Set(targetList.map(t => get(t, 'ResTarget')?.name));
        for (const c of target.table?.columns ?? []) {
            if (c.generated) {
                changed.add(c.name);
            }
        }
        const triggered = target.table?.updateTrigger === true;
        for (let i = this.#narrowed.length - 1; i >= 0; i--) {
            const n = this.#narrowed[i];
            if (
                n != null &&
                n.rel === target &&
                (triggered || changed.has(n.column))
            ) {
                this.#narrowed.splice(i, 1);
            }
        }
    }

    // ------------------------------------------------------------------ columns

    #columns(targets: Node[]): boolean[] {
        const { columns } = this.#described;
        // Targets line up with the row's columns unless a `*` expands into several.
        const aligned =
            targets.length === columns.length &&
            targets.every(t => !isStar(get(t, 'ResTarget')?.val));
        return columns.map((c, i) => {
            const val = aligned ? get(targets[i], 'ResTarget')?.val : undefined;
            const base = !this.#catalog
                .table(c.table)
                ?.columns.find(a => a.attnum === c.attnum)?.notNull;
            if (c.table === 0) {
                return val == null || this.#nullable(val);
            }
            const ref = columnRef(val);
            if (ref != null && ref !== 'star') {
                return (
                    !this.#isNarrowed(ref) && (base || this.#refNullable(ref))
                );
            }
            // From `t.*`, `*` or another expression over a table's column, such as `(old).k`:
            // nullable if any relation over that table may be NULL.
            const owners = this.#rels.filter(r => r.table?.oid === c.table);
            return (
                base ||
                this.#groupingSets ||
                this.#readsMissingRow ||
                owners.length === 0 ||
                owners.some(r => r.nullable) ||
                this.#rels.some(r => r.opaque)
            );
        });
    }

    // ------------------------------------------------------------------ expressions

    /** Calls in the select list that may return sets: of Postgres' own, or of another's. */
    #countSetReturning(targets: Node[]): number {
        let count = 0;
        visit(targets, (kind, n) => {
            if (kind !== 'FuncCall') {
                return;
            }
            const procs = this.#procs(get(n, 'FuncCall') ?? {});
            if (procs.length === 0 || procs.some(p => p.retset)) {
                count++;
            }
        });
        return count;
    }

    #nullable(n: Node | undefined): boolean {
        if (n == null) {
            return true;
        }
        switch (kindOf(n)) {
            case 'A_Const':
                return get(n, 'A_Const')?.isnull === true;
            case 'TypeCast':
                return this.#castNullable(get(n, 'TypeCast') ?? {});
            case 'ParamRef':
                return (
                    this.#params[(get(n, 'ParamRef')?.number ?? 0) - 1] ?? true
                );
            case 'ColumnRef': {
                const ref = columnRef(n);
                return ref == null || ref === 'star' || this.#refNullable(ref);
            }
            case 'FuncCall':
                return this.#callNullable(get(n, 'FuncCall') ?? {});
            case 'CoalesceExpr':
                return (get(n, 'CoalesceExpr')?.args ?? []).every(a =>
                    this.#nullable(a)
                );
            case 'SubLink': {
                const type = get(n, 'SubLink')?.subLinkType;
                return type !== 'EXISTS_SUBLINK' && type !== 'ARRAY_SUBLINK';
            }
            case 'BoolExpr':
                return (get(n, 'BoolExpr')?.args ?? []).some(a =>
                    this.#nullable(a)
                );
            case 'NullTest':
            case 'BooleanTest':
            case 'A_ArrayExpr':
            case 'RowExpr':
                return false;
            case 'SQLValueFunction':
                // current_schema is NULL where no schema of the search path exists.
                return (
                    get(n, 'SQLValueFunction')?.op === 'SVFOP_CURRENT_SCHEMA'
                );
            case 'A_Expr':
                return this.#exprNullable(get(n, 'A_Expr') ?? {});
            case 'CaseExpr': {
                const b = get(n, 'CaseExpr') ?? {};
                return (
                    this.#nullable(b.defresult) ||
                    (b.args ?? []).some(w =>
                        this.#nullable(get(w, 'CaseWhen')?.result)
                    )
                );
            }
            default:
                return true;
        }
    }

    #exprNullable(b: Body<'A_Expr'>): boolean {
        if (b.kind === 'AEXPR_DISTINCT' || b.kind === 'AEXPR_NOT_DISTINCT') {
            return false;
        }
        if (b.kind !== 'AEXPR_OP') {
            return true;
        }
        const operators = this.#operators(b);
        if (
            operators.length === 0 ||
            operators.some(o => this.#operatorMayReturnNull(b, o))
        ) {
            return true;
        }
        // Rows compare field by field: NULL where a field is.
        const operands = [b.lexpr, b.rexpr].flatMap(o =>
            o == null ? [] : (get(o, 'RowExpr')?.args ?? [o])
        );
        return operands.some(o => this.#nullable(o));
    }

    /**
     * Whether an operator that the call may resolve to is one of the exceptions to strictness,
     * and its operands may be of its types: `path + path` is, but not `id + 1`.
     */
    #operatorMayReturnNull(b: Body<'A_Expr'>, o: Operator): boolean {
        return (
            strictMayReturnNull(o.code.replace(/^pg_catalog\./, '')) &&
            (b.lexpr == null || this.#mayBeOperand(b.lexpr, o.left)) &&
            this.#mayBeOperand(b.rexpr, o.right)
        );
    }

    /**
     * Whether an operand may be of an operator's type, as far as the analysis can tell: of the
     * type, or of its category, but for the user-defined category, whose types (jsonb, tsvector)
     * have little in common. A string literal may be of any type.
     */
    #mayBeOperand(n: Node | undefined, type: number): boolean {
        const category = loadBuiltins().types.get(type)?.category;
        if (category == null || category === 'P') {
            return true;
        }
        const literal = get(n, 'A_Const');
        if (literal != null) {
            const own = literalCategory(literal);
            return own == null || own === category;
        }
        return this.#mayBeOf(
            n,
            t => t.oid === type || (category !== 'U' && t.category === category)
        );
    }

    /**
     * Postgres' own operators that an operator call may resolve to: of its name, prefix or infix.
     * Empty where it may be another's, whose function is not followed. An operator of Postgres'
     * own is NULL only for a NULL operand, unless its function is an exception; the few whose
     * functions are not strict (array_append, array_cat) give a value for non-NULL operands too.
     */
    #operators(b: Body<'A_Expr'>): Operator[] {
        const names = strs(b.name);
        const name = names.at(-1) ?? '';
        if (
            (names.length > 1 && names[0] !== 'pg_catalog') ||
            this.#userDefined.has(name)
        ) {
            return [];
        }
        const kind = b.lexpr == null ? 'l' : 'b';
        return (loadBuiltins().operators.get(name) ?? []).filter(
            o => o.kind === kind
        );
    }

    /**
     * A cast keeps its argument's nullability, but for jsonb's casts to numbers and booleans, and
     * a timestamp's to a time of day.
     */
    #castNullable(b: Body<'TypeCast'>): boolean {
        if (this.#nullable(b.arg)) {
            return true;
        }
        // They turn a JSON null into SQL NULL.
        if (this.#mayBeOf(b.arg, isJson) && jsonNullBecomesNull(b.typeName)) {
            return true;
        }
        // An infinite timestamp has no time of day.
        const target = builtinTypeOf(b.typeName);
        return (
            this.#mayBeOf(b.arg, isTimestamp) &&
            (target == null || target === OID.time || target === OID.timetz)
        );
    }

    #callNullable(b: Body<'FuncCall'>): boolean {
        const procs = this.#procs(b);
        if (procs.length === 0) {
            return true;
        }
        const args = b.args ?? [];
        const argsNullable = args.some(a => this.#nullable(a));
        return this.#overloads(procs, args).some(p =>
            this.#procNullable(p, b, args, argsNullable)
        );
    }

    /**
     * The overloads that a call of a function of strictCallsToldApart may resolve to, as Postgres
     * picks them (func_select_candidate): those that take the most of its arguments whose types
     * are known exactly, or all where none does. `extract(day from at)` over a timestamptz
     * column resolves to extract(text, timestamptz), but a date may be cast to a timestamp where
     * no overload takes a date, as time() has none. Other functions keep every overload.
     */
    #overloads(procs: Proc[], args: Node[]): Proc[] {
        if (!strictCallsToldApart.has(procs[0].name)) {
            return procs;
        }
        const types = args.map(a => this.#knownType(a));
        const exact = (p: Proc): number =>
            types.filter((t, i) => t != null && t === p.args[i]).length;

        const most = Math.max(...procs.map(exact));
        return most === 0 ? procs : procs.filter(p => exact(p) === most);
    }

    /**
     * An expression's type where the analysis knows it: a table's column, a cast to a type of
     * Postgres' own, or a parameter. A domain is of its base type, as overloads are chosen.
     */
    #knownType(n: Node): number | undefined {
        const oid = this.#ownType(n);
        if (oid == null) {
            return undefined;
        }
        return (loadBuiltins().types.get(oid) ?? this.#catalog.baseType(oid))
            ?.oid;
    }

    #ownType(n: Node): number | undefined {
        const param = get(n, 'ParamRef');
        if (param != null) {
            return this.#described.params[(param.number ?? 0) - 1];
        }
        const cast = get(n, 'TypeCast');
        if (cast != null) {
            return builtinTypeOf(cast.typeName);
        }
        const column = get(n, 'ColumnRef') == null ? undefined : columnRef(n);
        return column == null || column === 'star'
            ? undefined
            : this.#tableColumn(column)?.type;
    }

    /**
     * Postgres' own functions that a call may resolve to: of its name, taking as many arguments,
     * of the categories of its numeric and boolean literals. Empty where the call may be to
     * another's function, whose body is not followed.
     */
    #procs(b: Body<'FuncCall'>): Proc[] {
        const names = strs(b.funcname);
        const name = names.at(-1) ?? '';
        if (
            (names.length > 1 && names[0] !== 'pg_catalog') ||
            this.#userDefined.has(name)
        ) {
            return [];
        }
        const args = b.args ?? [];
        return (loadBuiltins().procs.get(name) ?? []).filter(
            p => accepts(p, args.length) && args.every((a, i) => fits(p, i, a))
        );
    }

    #procNullable(
        proc: Proc,
        call: Body<'FuncCall'>,
        args: Node[],
        argsNullable: boolean
    ): boolean {
        if (proc.kind === 'a' && proc.name === 'count') {
            return false;
        }
        if (proc.kind === 'w') {
            // ntile() is NULL for a NULL argument; the others not listed may be for any.
            return windowNotNull.has(proc.name)
                ? false
                : proc.name !== 'ntile' || argsNullable;
        }
        if (proc.kind !== 'f' || call.over != null) {
            // Other aggregates are NULL over no rows, or over a window frame with none.
            return true;
        }
        if (
            proc.retset &&
            (srfMayYieldNull.has(proc.name) || this.#setReturningCalls > 1)
        ) {
            return true;
        }
        if (proc.strict) {
            return argsNullable || this.#strictMayReturnNull(proc, args);
        }
        // A VARIADIC call passes its array as it is, and concat() of a NULL one is NULL.
        if (call.func_variadic === true && this.#nullable(args.at(-1))) {
            return true;
        }
        // concat_ws() and format() are NULL when the separator or the format is.
        if (proc.name === 'concat_ws' || proc.name === 'format') {
            return this.#nullable(args[0]);
        }
        // A range or multirange type's constructors take NULL bounds as unbounded.
        const ret = loadBuiltins().types.get(proc.ret);
        if (
            (ret?.kind === 'r' || ret?.kind === 'm') &&
            ret.name === proc.name
        ) {
            return false;
        }
        return !nonStrictButNotNull.has(proc.name);
    }

    /**
     * Whether a strict function may be NULL for arguments that are not: unless strictNotNull lists
     * it, or its overload and literal arguments say it gives a value.
     */
    #strictMayReturnNull(proc: Proc, args: Node[]): boolean {
        if (strictCallsToldApart.has(proc.name)) {
            return strictCallMayReturnNull(proc.name, proc.args, i =>
                stringLiteral(args[i])
            );
        }
        return !strictNotNull.has(proc.name) || this.#mayReturnNull(proc, args);
    }

    /**
     * Whether a strict function that strictNotNull lists may be NULL for arguments that are not,
     * by an overload that may be: lower() and upper() of a range, substring() by a pattern.
     */
    #mayReturnNull(proc: Proc, args: Node[]): boolean {
        if (rangeBounds.has(proc.name)) {
            return args.some(a => this.#mayBeOf(a, isRange));
        }
        // substring(text from pattern) is NULL when the pattern does not match.
        const second = proc.args[1];
        return (
            proc.name === 'substring' &&
            second != null &&
            loadBuiltins().types.get(second)?.category === 'S'
        );
    }

    /**
     * Whether an expression may be of a type that `test` picks out of Postgres' own, as far as
     * the analysis can tell: one of another type, or of no type it knows, may be.
     */
    #mayBeOf(n: Node | undefined, test: (type: BaseType) => boolean): boolean {
        const mayBeOf = (oid: number | undefined): boolean =>
            this.#typeMayBeOf(oid, test);
        switch (kindOf(n)) {
            case 'A_Const':
            case 'NullTest':
            case 'BooleanTest':
            case 'BoolExpr':
                return false;
            case 'ParamRef': {
                const p = get(n, 'ParamRef')?.number ?? 0;
                return mayBeOf(this.#described.params[p - 1]);
            }
            case 'TypeCast':
                return mayBeOf(builtinTypeOf(get(n, 'TypeCast')?.typeName));
            case 'ColumnRef': {
                const ref = columnRef(n);
                const column =
                    ref == null || ref === 'star'
                        ? undefined
                        : this.#tableColumn(ref);
                return mayBeOf(column?.type);
            }
            case 'FuncCall': {
                const procs = this.#procs(get(n, 'FuncCall') ?? {});
                return procs.length === 0 || procs.some(p => mayBeOf(p.ret));
            }
            case 'A_Expr': {
                const b = get(n, 'A_Expr') ?? {};
                const operators =
                    b.kind === 'AEXPR_OP' ? this.#operators(b) : [];
                return (
                    operators.length === 0 ||
                    operators.some(o => mayBeOf(o.result))
                );
            }
            default:
                return true;
        }
    }

    /**
     * Whether values of a type may be of a type that `test` picks out, through domains: a
     * polymorphic type may be any, and a type the analysis doesn't know may be one.
     */
    #typeMayBeOf(
        oid: number | undefined,
        test: (type: BaseType) => boolean
    ): boolean {
        if (oid == null) {
            return true;
        }
        const type =
            loadBuiltins().types.get(oid) ?? this.#catalog.baseType(oid);
        return type == null || type.category === 'P' || test(type);
    }

    // ------------------------------------------------------------------ parameters

    /** Parameters where the statement lets one be NULL. */
    async #markParams(
        stmt: Node,
        { insert, update, merge }: Writes
    ): Promise<void> {
        let target: Table | undefined;
        if (insert != null || update != null) {
            target = this.#rels[0]?.table;
        } else if (merge?.relation != null) {
            target = await this.#catalog.tableNamed(
                merge.relation.relname ?? '',
                merge.relation.schemaname
            );
        }
        const nullableColumn = (name: string | undefined): boolean =>
            target != null &&
            name != null &&
            target.columns.some(c => c.name === name && !c.notNull);
        const markIfNullable = (item: Node, name: string | undefined): void => {
            if (nullableColumn(name)) {
                this.#mark(item);
            }
        };
        const allColumns = target?.columns.map(c => c.name) ?? [];

        if (insert != null) {
            const names =
                insert.cols == null
                    ? allColumns
                    : insert.cols.map(c => get(c, 'ResTarget')?.name);
            const rows = get(insert.selectStmt, 'SelectStmt')?.valuesLists;
            for (const row of rows ?? []) {
                for (const [i, item] of listItems(row).entries()) {
                    markIfNullable(item, names[i]);
                }
            }
        }

        // MERGE's INSERT and UPDATE actions, for their parameters; its RETURNING isn't followed
        const actions = (merge?.mergeWhenClauses ?? []).map(w =>
            get(w, 'MergeWhenClause')
        );
        for (const action of actions) {
            if (action?.commandType !== 'CMD_INSERT') {
                continue;
            }
            const list = action.targetList ?? [];
            const names =
                list.length > 0
                    ? list.map(t => get(t, 'ResTarget')?.name)
                    : allColumns;
            for (const [i, item] of (action.values ?? []).entries()) {
                markIfNullable(item, names[i]);
            }
        }

        const assignments = [
            update?.targetList,
            insert?.onConflictClause?.targetList,
            ...actions
                .filter(a => a?.commandType === 'CMD_UPDATE')
                .map(a => a?.targetList)
        ];
        for (const list of assignments) {
            for (const t of list ?? []) {
                const r = get(t, 'ResTarget');
                if (r?.val != null) {
                    markIfNullable(r.val, r.name);
                }
            }
        }

        visit(stmt, (kind, n) => {
            if (kind === 'CoalesceExpr') {
                for (const a of (get(n, 'CoalesceExpr')?.args ?? []).slice(
                    0,
                    -1
                )) {
                    this.#mark(a);
                }
            } else if (kind === 'NullTest') {
                this.#mark(get(n, 'NullTest')?.arg);
            } else if (kind === 'A_Expr') {
                const b = get(n, 'A_Expr');
                if (
                    b?.kind === 'AEXPR_DISTINCT' ||
                    b?.kind === 'AEXPR_NOT_DISTINCT'
                ) {
                    this.#mark(b.lexpr);
                    this.#mark(b.rexpr);
                }
            }
        });
    }

    #mark(n: Node | undefined): void {
        const p = get(unwrapCasts(n), 'ParamRef')?.number;
        if (p != null && p >= 1 && p <= this.#params.length) {
            this.#params[p - 1] = true;
        }
    }
}

/** Function names and operator names that the statement calls, unqualified. */
function calledNames(stmt: Node): Set<string> {
    const names = new Set<string>();
    visit(stmt, (kind, n) => {
        if (kind === 'FuncCall') {
            names.add(str(get(n, 'FuncCall')?.funcname?.at(-1)));
        } else if (kind === 'A_Expr') {
            const b = get(n, 'A_Expr') ?? {};
            names.add(operatorName(b));
        }
    });
    // A test BETWEEN two bounds calls these.
    names.add('>=');
    names.add('<=');
    return names;
}

function operatorName(b: Body<'A_Expr'>): string {
    return str(b.name?.at(-1));
}

function unwrapCasts(n: Node | undefined): Node | undefined {
    let out = n;
    while (is(out, 'TypeCast')) {
        out = out.TypeCast.arg;
    }
    return out;
}

/** The column a reference names, under any casts; 'star' for `*` or `t.*`. */
function columnRef(n: Node | undefined): Ref | 'star' | undefined {
    const ref = get(unwrapCasts(n), 'ColumnRef');
    if (ref == null) {
        return undefined;
    }
    const fields = ref.fields ?? [];
    if (fields.some(f => is(f, 'A_Star'))) {
        return 'star';
    }
    const names = strs(fields);
    const column = names.at(-1) ?? '';
    const qualifier = names.at(-2);
    return qualifier == null ? { column } : { qualifier, column };
}

/** `*`, `t.*` or `(x).*`, which expand into any number of columns. */
function isStar(n: Node | undefined): boolean {
    return (
        columnRef(n) === 'star' ||
        (get(n, 'A_Indirection')?.indirection ?? []).some(i => is(i, 'A_Star'))
    );
}

/** Whether a column reference in the targets starts with one of the names, as `old.k` does. */
function readsRow(targets: Node[], names: Set<string>): boolean {
    if (names.size === 0) {
        return false;
    }
    let reads = false;
    visit(targets, (kind, n) => {
        const first = get(n, 'ColumnRef')?.fields?.[0];
        if (
            kind === 'ColumnRef' &&
            is(first, 'String') &&
            names.has(str(first))
        ) {
            reads = true;
        }
    });
    return reads;
}

/**
 * The names that a write's RETURNING gives a row that may not be there: OLD of an INSERT, which
 * is there only where ON CONFLICT DO UPDATE updates one, and NEW of a DELETE. `WITH (OLD AS o)`
 * renames them.
 */
function missingRows(
    options: Node[],
    insert: boolean,
    del: boolean
): Set<string> {
    const names = { old: 'old', new: 'new' };
    for (const o of options) {
        const option = get(o, 'ReturningOption');
        if (option?.value == null) {
            continue;
        }
        if (option.option === 'RETURNING_OPTION_OLD') {
            names.old = option.value;
        } else if (option.option === 'RETURNING_OPTION_NEW') {
            names.new = option.value;
        }
    }
    const missing = new Set<string>();
    if (insert) {
        missing.add(names.old);
    }
    if (del) {
        missing.add(names.new);
    }
    return missing;
}

/** A table as an alias's column names rename it: the first columns, in order. */
function renamed(table: Table, colnames: string[]): Table {
    if (colnames.length === 0) {
        return table;
    }
    return {
        ...table,
        columns: table.columns.map((c, i) => {
            const alias = colnames[i];
            return alias == null ? c : { ...c, name: alias };
        })
    };
}

/** Whether a function takes this many arguments. */
function accepts(p: Proc, count: number): boolean {
    const max = p.args.length;
    return (
        (count <= max && count >= max - p.ndefaults) ||
        (p.variadic !== 0 && count >= max - 1)
    );
}

/**
 * Whether a function's argument may be a numeric or boolean literal of the call: no implicit cast
 * takes those out of their category, so Postgres' overload resolution won't pick a function whose
 * argument is of another, unless it is polymorphic.
 */
function fits(p: Proc, i: number, arg: Node): boolean {
    const category = literalCategory(get(arg, 'A_Const'));
    const type = p.args[i];
    if (category == null || type == null) {
        return true;
    }
    const own = loadBuiltins().types.get(type)?.category;
    return own == null || own === category || own === 'P';
}

/** The type category of a numeric or boolean literal. */
function literalCategory(
    literal: Body<'A_Const'> | undefined
): string | undefined {
    if (literal?.ival != null || literal?.fval != null) {
        return 'N';
    }
    if (literal?.boolval != null) {
        return 'B';
    }
    return undefined;
}

const isJson = (type: BaseType): boolean =>
    type.oid === OID.json || type.oid === OID.jsonb;

const isTimestamp = (type: BaseType): boolean =>
    type.oid === OID.timestamp || type.oid === OID.timestamptz;

const isRange = (type: BaseType): boolean =>
    type.kind === 'r' || type.kind === 'm';

/** The builtin type a type name names, where it names one. */
function builtinTypeOf(
    typeName: Body<'TypeName'> | undefined
): number | undefined {
    const names = strs(typeName?.names);
    if (names.length > 1 && names[0] !== 'pg_catalog') {
        return undefined;
    }
    if ((typeName?.arrayBounds ?? []).length > 0) {
        const elem = loadBuiltins().typeNames.get(names.at(-1) ?? '');
        return elem == null ? undefined : loadBuiltins().types.get(elem)?.array;
    }
    return loadBuiltins().typeNames.get(names.at(-1) ?? '');
}

/** Whether a cast of jsonb to the type turns a JSON null into SQL NULL. */
function jsonNullBecomesNull(typeName: Body<'TypeName'> | undefined): boolean {
    const oid = builtinTypeOf(typeName);
    if (oid == null) {
        // A domain, perhaps over a number
        return true;
    }
    const name = loadBuiltins().types.get(oid)?.name ?? '';
    return castsThatKeepValues.has(name);
}
