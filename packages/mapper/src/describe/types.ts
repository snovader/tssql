// What the mapper needs from a database: the types Postgres gives a statement it prepares without
// running it, and plain queries for the catalog.

export type DescribedColumn = {
  name: string;
  /** The type's OID. */
  type: number;
  /** The table the column comes from, 0 for an expression. */
  table: number;
  /** The column's number in that table. */
  attnum: number;
};

export type Described = { ok: true; params: number[]; columns: DescribedColumn[] };

export type DescribeFailure = {
  ok: false;
  message: string;
  /** Where the database places the error: 1-based, in characters of the statement. */
  position?: number;
  hint?: string;
};

export interface Describer {
  describe(text: string): Promise<Described | DescribeFailure>;
  query(text: string, values?: unknown[]): Promise<Record<string, any>[]>;
  close(): Promise<void>;
}
