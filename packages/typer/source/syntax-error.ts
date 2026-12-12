// Which of Postgres' errors are syntax errors: those its raw parser raises, which is the lexer
// (scan.l), the grammar (gram.y) and the filter between them (parser.c). libpg-query is that
// parser, so a statement it refuses is one whose Postgres error comes from those files, and the
// static typer and Postgres classify an error alike.
//
// SQLSTATE alone doesn't draw this line. Postgres raises syntax_error (42601) from the analyzer
// too, as "INSERT has more target columns than expressions", and the parser raises other codes,
// as windowing_error (42P20) for a frame that starts after it ends. Over the typer's corpus, on
// PGlite 0.6.3, the error's file matched what libpg-query refuses for every statement; SQLSTATE
// put 31 of the analyzer's errors with the parser's and 7 of the parser's apart from them.

/** The fields of a Postgres ErrorResponse that say where it came from */
export interface PostgresErrorFields {
    /** SQLSTATE */
    code?: string;
    /** The source file of Postgres that raised the error */
    file?: string;
}

const parserFiles = new Set(['scan.l', 'gram.y', 'parser.c']);

/**
 * Whether Postgres' parser raised the error. The protocol doesn't promise the file field, so
 * where a server leaves it out, SQLSTATE syntax_error stands in for it.
 */
export function isSyntaxError(error: PostgresErrorFields): boolean {
    return error.file == null
        ? error.code === '42601'
        : parserFiles.has(error.file);
}
