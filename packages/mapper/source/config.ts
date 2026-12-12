import { Code, type OptionDiagnosticResult } from './protocol.ts';
// The content mapper's options: the `options` object of its `contentMappers`
// entry in tsconfig.json
import type { SqlErrors } from './report.ts';

export type Driver = 'pg' | 'postgres' | 'pglite';
export const drivers: Driver[] = ['pg', 'postgres', 'pglite'];
export const sqlErrors: SqlErrors[] = ['diagnostics', 'directives'];
/** What types the statements of a project with schema files */
export type SchemaTyping = 'static' | 'checked' | 'pglite';
export const schemaTypings: SchemaTyping[] = ['static', 'checked', 'pglite'];

export interface Options {
    /** Schema files (globs, relative to tsconfig.json) that the statements are typed against, in name order */
    schema: string[] | undefined;
    /**
     * What types the statements against the schema files: the static typer, with PGlite started
     * only for what it calls invalid or can't type; the static typer with PGlite checking every
     * statement (`checked`); or PGlite for every statement
     */
    typer: SchemaTyping;
    /** The environment variable that holds the connection string, when `schema` isn't set */
    databaseUrlEnv: string;
    /** Which client decodes the rows, which decides their types: an int8 is a string in pg */
    driver: Driver;
    /** The modules whose `sql` export is the tag */
    modules: string[];
    /** How many combinations of optional fragments one statement may have */
    maxVariants: number;
    /** How a statement's errors reach TypeScript: see `report.ts` */
    sqlErrors: SqlErrors;
}

const known = [
    'schema',
    'typer',
    'databaseUrlEnv',
    'driver',
    'modules',
    'maxVariants',
    'sqlErrors'
];

const isOneOf = <T extends string>(values: T[], value: unknown): value is T =>
    values.includes(value as T);

const quoted = (values: string[]): string =>
    values.map(v => `"${v}"`).join(', ');

export function parseOptions(raw: Record<string, unknown> | undefined): {
    options: Options;
    diagnostics: OptionDiagnosticResult[];
} {
    const diagnostics: OptionDiagnosticResult[] = [];
    const bad = (path: Array<string | number>, messageText: string): void => {
        diagnostics.push({ path, messageText, code: Code.InvalidOption });
    };
    const input = raw ?? {};
    for (const key of Object.keys(input)) {
        if (!known.includes(key)) {
            bad(
                [key],
                `Unknown tssql option '${key}'. Known options: ${known.join(', ')}.`
            );
        }
    }

    const strings = (key: string): string[] | undefined => {
        const value = input[key];
        if (value === undefined) {
            return undefined;
        }
        if (typeof value === 'string') {
            return [value];
        }
        if (Array.isArray(value) && value.every(v => typeof v === 'string')) {
            return value;
        }
        bad([key], `'${key}' must be a string or an array of strings.`);
        return undefined;
    };

    const schema = strings('schema');
    if (schema?.length === 0) {
        bad(['schema'], "'schema' must name at least one file.");
    }
    const modules = strings('modules') ?? ['tssql'];

    let databaseUrlEnv = 'DATABASE_URL';
    if (input.databaseUrlEnv !== undefined) {
        if (typeof input.databaseUrlEnv === 'string' && input.databaseUrlEnv) {
            databaseUrlEnv = input.databaseUrlEnv;
        } else {
            bad(
                ['databaseUrlEnv'],
                "'databaseUrlEnv' must be the name of an environment variable."
            );
        }
    }

    let driver: Driver = 'pg';
    if (input.driver !== undefined) {
        if (isOneOf(drivers, input.driver)) {
            driver = input.driver;
        } else {
            bad(['driver'], `'driver' must be one of ${quoted(drivers)}.`);
        }
    }

    let maxVariants = 64;
    if (input.maxVariants !== undefined) {
        if (
            typeof input.maxVariants === 'number' &&
            Number.isInteger(input.maxVariants) &&
            input.maxVariants >= 1
        ) {
            maxVariants = input.maxVariants;
        } else {
            bad(['maxVariants'], "'maxVariants' must be a positive integer.");
        }
    }

    let typer: SchemaTyping = 'static';
    if (input.typer !== undefined) {
        if (isOneOf(schemaTypings, input.typer)) {
            typer = input.typer;
        } else {
            bad(['typer'], `'typer' must be one of ${quoted(schemaTypings)}.`);
        }
    }

    let errors: SqlErrors = 'diagnostics';
    if (input.sqlErrors !== undefined) {
        if (isOneOf(sqlErrors, input.sqlErrors)) {
            errors = input.sqlErrors;
        } else {
            bad(
                ['sqlErrors'],
                `'sqlErrors' must be one of ${quoted(sqlErrors)}.`
            );
        }
    }

    return {
        options: {
            schema,
            typer,
            databaseUrlEnv,
            driver,
            modules,
            maxVariants,
            sqlErrors: errors
        },
        diagnostics
    };
}

/** KEY=value lines of a .env file, without quotes around a value or a comment after it */
export function parseDotenv(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
        if (!m) {
            continue;
        }
        const raw = m[2] ?? '';
        // A quoted value ends at its closing quote, and a comment may follow
        // it; an unquoted one ends at the first ` #`
        const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(raw);
        out[m[1] ?? ''] = quoted
            ? (quoted[2] ?? '')
            : raw.replace(/\s+#.*$/, '');
    }
    return out;
}
