// A statement typed by a Postgres that describes it: PGlite with the schema files in it, or a
// database behind any client. A describer gives what Postgres says of a statement that it
// prepares without running it, which is OIDs, and runs the catalog's queries. Everything else is
// decided here, once for every describer, so that a statement gets the same answer from each: the
// types come from DatabaseCatalog, what can be NULL from nullability.ts, and how many rows from
// whether there are any, which is all that Postgres says.
import { loadModule, parseSync } from 'libpg-query';
import { get, type Body } from './ast.ts';
import { DatabaseCatalog, type Query } from './database-catalog.ts';
import { describedNullability, type ColumnOrigin } from './nullability.ts';
import { StatementCache } from './statement-cache.ts';
import type { Failed, StatementTyper, Typing } from './typer.ts';

/** A column of a described row: its name, its type's OID, and where it comes from. */
export interface DescribedColumn extends ColumnOrigin {
    name: string;
    /** The type's OID. */
    type: number;
}

/** What Postgres says of a statement that it prepares without running it. */
export interface Description {
    kind: 'described';
    columns: DescribedColumn[];
    /** The parameters' types, as OIDs. */
    params: number[];
    /**
     * Whether the statement returns rows, which may have no columns, as `select from t`'s do.
     * Absent where the client doesn't say, as postgres.js doesn't: the statement then tells.
     */
    returnsRows?: boolean;
}

/** A Postgres that describes statements, and answers queries of its catalog. */
export interface Describer {
    /**
     * Rejects only for what is not about the statement, such as a lost connection: the error
     * that Postgres reports for the statement is an answer.
     */
    describe(sql: string): Promise<Description | Failed>;
    /** The rows of a query, as objects whose shape the query decides. */
    query: Query;
}

/**
 * A described statement's types, uncached. Rejects where the describer does, or where the
 * catalog can't be read.
 */
export async function typeDescribed(
    sql: string,
    db: Describer,
    catalog: DatabaseCatalog
): Promise<Typing> {
    const described = await db.describe(sql);
    if (described.kind === 'error') {
        return described;
    }

    await catalog.loadTypes([
        ...described.params,
        ...described.columns.map(c => c.type)
    ]);
    const nulls = await describedNullability(sql, described, catalog);
    const returnsRows =
        described.returnsRows ??
        (described.columns.length > 0 || (await returnsRowsUndescribed(sql)));

    return {
        kind: 'typed',
        columns: described.columns.map((c, i) => ({
            name: c.name,
            type: catalog.sqlType(c.type),
            nullable: nulls.columns[i] ?? true
        })),
        params: described.params.map((oid, i) => ({
            type: catalog.sqlType(oid),
            nullable: nulls.params[i] ?? false
        })),
        // Postgres says only whether there are rows, not how many
        cardinality: returnsRows ? 'many' : 'none'
    };
}

/**
 * Whether a statement that was described with no columns returns rows all the same, where the
 * describer didn't say. A SELECT does: one with an empty select list, or of a table without
 * columns. A write's RETURNING has a column or Postgres refuses it, and SELECT INTO makes a
 * table. EXECUTE and FETCH give the rows of a statement prepared or a cursor declared before,
 * which the syntax doesn't show: `execute p` of `prepare p as select from t` returns rows without
 * columns, of `prepare p as delete from t` none. Each is taken to return rows, as a statement
 * that the parser doesn't take is: `many` is what's said where it isn't known. MOVE returns none,
 * and EXPLAIN and SHOW have a column. The corpus and describer.test.ts check this against what
 * PGlite says.
 */
async function returnsRowsUndescribed(sql: string): Promise<boolean> {
    if (sql.trim() === '') {
        // An empty statement, which the parser refuses and Postgres takes
        return false;
    }
    let stmt;
    try {
        await loadModule();
        stmt = parseSync(sql).stmts?.[0]?.stmt;
    } catch {
        return true;
    }
    const select = get(stmt, 'SelectStmt');
    if (select != null) {
        return leftmost(select).intoClause == null;
    }
    const fetch = get(stmt, 'FetchStmt');
    return get(stmt, 'ExecuteStmt') != null || (fetch != null && !fetch.ismove);
}

/**
 * The first SELECT of a set operation, or the statement itself. libpg-query puts a SELECT INTO's
 * INTO there, which Postgres allows on no other SELECT of UNION, INTERSECT or EXCEPT.
 */
function leftmost(select: Body<'SelectStmt'>): Body<'SelectStmt'> {
    let first = select;
    while (first.larg != null) {
        first = first.larg;
    }
    return first;
}

/**
 * The typer over a describer: Postgres' types for each statement, with the nullability that
 * nullability.ts reads from the statement and the catalog, and the cardinality `many`, or `none`.
 * Answers are kept by the statement's text.
 */
export class DescribedTyper implements StatementTyper {
    readonly #db: Describer;
    readonly #catalog: DatabaseCatalog;
    readonly #cache = new StatementCache();

    constructor(db: Describer) {
        this.#db = db;
        this.#catalog = new DatabaseCatalog((text, values) =>
            db.query(text, values)
        );
    }

    /** Each call gets its own copy of the answer. Rejects where the describer does. */
    type(sql: string): Promise<Typing> {
        return this.#cache.get(sql, () =>
            typeDescribed(sql, this.#db, this.#catalog)
        );
    }
}
