// The mapper's options as `parseOptions` reads them, and the `.env` file that
// may name the database
import { describe, expect, it } from 'hypotes';
import { parseDotenv, parseOptions } from '../source/config.ts';

describe('parseOptions', () => {
    it('takes no options for the defaults', () => {
        expect(parseOptions(undefined)).toEqual({
            options: {
                schema: undefined,
                typer: 'static',
                databaseUrlEnv: 'DATABASE_URL',
                driver: 'pg',
                modules: ['tssql'],
                maxVariants: 64,
                sqlErrors: 'directives'
            },
            diagnostics: []
        });
    });

    it('refuses a schema that names no files', () => {
        expect(parseOptions({ schema: [] }).diagnostics).toEqual([
            { path: ['schema'], messageText: "'schema' must name at least one file.", code: 1100 }
        ]);
    });
});

describe('the typer option', () => {
    it('takes PGlite checking or typing every statement, and nothing unknown', () => {
        expect(parseOptions({ typer: 'checked' }).options.typer).toBe('checked');
        expect(parseOptions({ typer: 'pglite' }).options.typer).toBe('pglite');
        expect(parseOptions({ typer: 'postgres' }).diagnostics).toEqual([
            {
                path: ['typer'],
                messageText: `'typer' must be one of "static", "checked", "pglite".`,
                code: 1100
            }
        ]);
    });
});

describe('parseDotenv', () => {
    it('drops quotes, and comments after a value', () => {
        expect(
            parseDotenv(
                [
                    'A=plain',
                    'B="quoted" # a comment',
                    "export C='single'",
                    'D=unquoted # a comment',
                    'E="has # inside"',
                    '# F=commented out'
                ].join('\n')
            )
        ).toEqual({ A: 'plain', B: 'quoted', C: 'single', D: 'unquoted', E: 'has # inside' });
    });
});
