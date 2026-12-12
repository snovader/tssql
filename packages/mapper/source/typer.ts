// What the mapper needs from whatever types SQL: given one statement's text,
// with `$1`, `$2`, ... for its values, the TypeScript types of its row and of
// its parameters, and how many rows it returns, or the error that makes it
// invalid, and what kind of error it is. The mapper talks to typing through
// this interface alone, so that a typer from another package can stand in for
// the Postgres one. This file imports nothing.

/** One column of a statement's row */
export interface Column {
    name: string;
    /** A TypeScript type, as source text: `string | null` */
    type: string;
    /**
     * Why the type may not be what it seems, shown when the user hovers the column: the
     * protocol's diagnostics are all errors, which would fail a build whose types are right.
     */
    note?: string;
}

/**
 * How many rows a statement returns: exactly one, none or one, any number, or none at all, as
 * for an UPDATE without RETURNING. The names are those of `tssql`'s `Cardinality`, which the
 * mapper writes them into.
 */
export type Cardinality = 'one' | 'zero-or-one' | 'many' | 'none';

/** A statement that types */
export interface StatementTypes {
    ok: true;
    /** The row's columns in order, or none for a statement that returns no rows */
    columns: Column[];
    /** The types of `$1`, `$2`, ..., as source text */
    params: string[];
    /** How many rows it returns; `many` where the typer doesn't know */
    cardinality: Cardinality;
}

/**
 * What kind of error keeps a statement from typing, which decides how it reaches TypeScript:
 *
 * - `syntax`: Postgres' parser refuses the statement.
 * - `semantic`: the parser takes it, and the rest of Postgres doesn't: an unknown column, a
 *   parameter of the wrong type.
 * - `failure`: the typer has no answer about the statement, such as when it can't follow the
 *   schema files and Postgres can't be asked either.
 */
export type ErrorKind = 'syntax' | 'semantic' | 'failure';

/** A statement that doesn't, and why */
export interface StatementError {
    ok: false;
    kind: ErrorKind;
    message: string;
    /** Where the error is: 1-based, in characters of the statement's text */
    position?: number;
    hint?: string;
}

export type StatementResult = StatementTypes | StatementError;

export interface Typer {
    /**
     * Types one statement. The mapper may call it for many statements at once,
     * and for the same text again; caching is the typer's own business. It
     * rejects only when it can't answer at all, such as when a database can't
     * be reached, and not for a statement that is invalid.
     */
    statement(text: string): Promise<StatementResult>;
}
