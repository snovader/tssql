// What the Postgres typer needs from a database: the types Postgres gives a
// statement that it prepares without running it, and plain queries for the
// catalog
import type { StatementError } from '../typer.ts';

export interface DescribedColumn {
    name: string;
    /** The type's OID */
    type: number;
    /** The table the column comes from, 0 for an expression */
    table: number;
    /** The column's number in that table */
    attnum: number;
}

export interface Described {
    ok: true;
    params: number[];
    columns: DescribedColumn[];
    /**
     * Whether the statement returns rows, which may have no columns, as `select from t`'s do;
     * absent where the describer can't tell
     */
    returnsRows?: boolean;
}

export interface Describer {
    describe(text: string): Promise<Described | StatementError>;
    /** The rows of a query: objects whose shape the query decides */
    query(text: string, values?: unknown[]): Promise<unknown[]>;
    close(): Promise<void>;
}
