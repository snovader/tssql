// How many rows a query returns, as the content mapper writes it into the
// query's type, and the checks with which the adapters hold the rows to it. A
// type argument doesn't reach the run time, so the caller picks the adapter's
// function, `one`, `oneOrNull`, `run` or `none`, and the type lets it pick
// only one that fits. The check then catches a type that was wrong, such as
// one written by hand, or a schema that the database doesn't have.

/**
 * How many rows a statement returns: exactly one, none or one, any number,
 * or none at all, as for an UPDATE without RETURNING. The static typer of
 * `@tssql/typer` works it out from keys and the statement's shape; where
 * Postgres typed the statement, it's `many`, or `none`.
 */
export type Cardinality = 'one' | 'zero-or-one' | 'many' | 'none';

/** A query returned more rows, or fewer, than its type says it can */
export class CardinalityError extends Error {
    /** The statement, with `$1`, `$2`, ... for its values */
    readonly text: string;
    /** How many rows it returned */
    readonly rows: number;

    constructor(expected: string, text: string, rows: number) {
        super(
            `tssql: expected ${expected}, got ${rows} ${rows === 1 ? 'row' : 'rows'}, from: ${text}`
        );
        this.name = 'CardinalityError';
        this.text = text;
        this.rows = rows;
    }
}

/** The only row, or a `CardinalityError` */
export function exactlyOne<Row>(rows: Row[], text: string): Row {
    if (rows.length !== 1) {
        throw new CardinalityError('exactly one row', text, rows.length);
    }
    return rows[0];
}

/** The only row, null for none, or a `CardinalityError` */
export function atMostOne<Row>(rows: Row[], text: string): Row | null {
    if (rows.length > 1) {
        throw new CardinalityError('at most one row', text, rows.length);
    }
    return rows.length === 0 ? null : rows[0];
}

/** Nothing, or a `CardinalityError` for rows */
export function noRows(rows: unknown[], text: string): void {
    if (rows.length > 0) {
        throw new CardinalityError('no rows', text, rows.length);
    }
}
