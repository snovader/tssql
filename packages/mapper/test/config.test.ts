import { describe, expect, it } from 'hypotes';
import { parseDotenv, parseOptions } from '../source/config.ts';

describe('parseOptions', () => {
    it('takes no options for the defaults', () => {
        expect(parseOptions(undefined)).toEqual({
            options: {
                schema: undefined,
                databaseUrlEnv: 'DATABASE_URL',
                driver: 'pg',
                modules: ['tssql'],
                maxVariants: 64,
                sqlErrors: 'diagnostics'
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
