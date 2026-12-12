// isSyntaxError: an error of Postgres is a syntax error where its parser raised it, whatever its
// SQLSTATE, and by SQLSTATE where the server leaves out which file raised it. The corpus holds
// the rule against PGlite; these are the fields as a server sends them.
import { describe, expect, it } from 'hypotes';
import { isSyntaxError } from '../source/syntax-error.ts';

describe('isSyntaxError', () => {
    it("takes the parser's errors for syntax errors, whatever their code", () => {
        expect(isSyntaxError({ code: '42601', file: 'scan.l' })).toBe(true);
        expect(isSyntaxError({ code: '42601', file: 'gram.y' })).toBe(true);
        expect(isSyntaxError({ code: '42601', file: 'parser.c' })).toBe(true);
        expect(isSyntaxError({ code: '42P20', file: 'gram.y' })).toBe(true);
        expect(isSyntaxError({ code: '22025', file: 'scan.l' })).toBe(true);
    });

    it("takes the analyzer's syntax_error for a semantic error", () => {
        expect(isSyntaxError({ code: '42601', file: 'analyze.c' })).toBe(false);
        expect(isSyntaxError({ code: '42601', file: 'postgres.c' })).toBe(false);
        expect(isSyntaxError({ code: '42703', file: 'parse_relation.c' })).toBe(false);
    });

    it('goes by SQLSTATE where the file is left out', () => {
        expect(isSyntaxError({ code: '42601' })).toBe(true);
        expect(isSyntaxError({ code: '42703' })).toBe(false);
        expect(isSyntaxError({})).toBe(false);
    });
});
