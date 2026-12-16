// One TypeScript project's view of tssql: its options and what types its statements, which is its
// schema files or the database DATABASE_URL names. Schema files are read by the static typer, with
// PGlite behind it for the statements it calls invalid or can't type; the "typer" option has PGlite
// check every statement as well ("checked"), or gives every statement to PGlite instead
// ("pglite"). The typers are loaded with `import()` for the first statement, so that starting the
// mapper, answering `initialize` and opening a project with a schema stay instant. A project on
// DATABASE_URL connects when it opens, since its configIdentity is a fingerprint of the
// database's tables.
//
// Schema files that the static typer can't follow to the end (a DO block that may run DDL) or
// refuses are typed as with "pglite", and the columns that may be NULL say why when hovered: the
// protocol's diagnostics are all errors, and nothing is wrong with the project's types. Schema
// files that Postgres refuses too make the project Unavailable, with the place of Postgres' error.
//
// A project on schema files reads them once, when it opens: their text makes its configIdentity,
// and every typer types from that text, however long after the opening it starts. TypeScript
// opens the project again when a watched file changes, and only then do the types change. The
// project keeps its copy of the files' text until it is closed, the cost of PGlite starting
// lazily on the same schema as the static typer.
//
// Opening a project never throws: what goes wrong makes it Unavailable, which each file reports
// once, and an exception here would leave TypeScript with no project for the file.
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { Describer } from '@tssql/typer';
import { parseDotenv, parseOptions, type Options } from './config.ts';
import type { OpenDescriber } from './postgres/postgres-describer.ts';
import {
    Code,
    type OpenProjectParams,
    type OpenProjectResult,
    type OptionDiagnosticResult,
    type TransformResult
} from './protocol.ts';
import { debug } from './rpc.ts';
import type { SchemaText } from './schema/schema-typer.ts';
import { transform, type Unavailable } from './transform.ts';
import type { Typer } from './typer.ts';

/** Bumped when the mapper's output changes, so incremental builds type the files again. */
const VERSION = 5;

const fingerprintSql = `
  select md5(coalesce(string_agg(x, ',' order by x), '')) as fingerprint from (
    select c.oid::text || ':' || c.relname || ':' || a.attname || ':' || a.atttypid::text || ':' || a.attnotnull::text as x
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where a.attnum > 0 and not a.attisdropped and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
    union all
    select t.oid::text || ':' || e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid
  ) s`;

interface Source {
    typer: () => Promise<Typer>;
    close: () => Promise<void>;
}

/** The Postgres typer over a describer, loaded when first needed */
async function postgresTyper(
    db: Describer,
    driver: Options['driver']
): Promise<Typer> {
    const { PostgresTyper } = await import('./postgres/postgres-typer.ts');
    return new PostgresTyper(db, driver);
}

export class Project {
    readonly options: Options;
    readonly #source: Source | Unavailable;

    private constructor(options: Options, source: Source | Unavailable) {
        this.options = options;
        this.#source = source;
    }

    static async open(
        params: OpenProjectParams
    ): Promise<{ project: Project; result: OpenProjectResult }> {
        const root = params.configFileName
            ? dirname(params.configFileName)
            : process.cwd();
        const { options, diagnostics } = parseOptions(params.options);

        const opened = options.schema
            ? openSchemaFiles(root, options.schema, options, diagnostics)
            : await openDatabase(root, options);

        const configIdentity = createHash('sha1')
            .update(JSON.stringify([VERSION, options, ...opened.identity]))
            .digest('hex');
        return {
            project: new Project(options, opened.source),
            result: {
                configIdentity,
                ...(opened.watchedFiles && {
                    watchedFiles: opened.watchedFiles
                }),
                optionDiagnostics: diagnostics
            }
        };
    }

    async transform(content: string): Promise<TransformResult> {
        let typer: Typer | Unavailable;
        if ('unavailable' in this.#source) {
            typer = this.#source;
        } else {
            try {
                typer = await this.#source.typer();
            } catch (e) {
                typer = {
                    unavailable: (e as Error).message,
                    code: Code.Unavailable
                };
            }
        }
        return transform(content, {
            modules: this.options.modules,
            maxVariants: this.options.maxVariants,
            typer,
            sqlErrors: this.options.sqlErrors
        });
    }

    async close(): Promise<void> {
        if (!('unavailable' in this.#source)) {
            await this.#source
                .close()
                .catch(e => debug(`close: ${(e as Error).message}`));
        }
    }
}

/**
 * The typer, with a note on each column it takes to be nullable: why the project is typed with
 * less precise nullability than the static typer's, where the user hovers a `| null`
 */
function noted(typer: Typer, note: string): Typer {
    return {
        async statement(text) {
            const result = await typer.statement(text);
            return result.ok
                ? {
                      ...result,
                      columns: result.columns.map(c =>
                          c.type.endsWith(' | null') ? { ...c, note } : c
                      )
                  }
                : result;
        }
    };
}

/**
 * A connection string for configIdentity, which lands in tsbuildinfo: the
 * password doesn't change what the database says about a statement
 */
function withoutPassword(url: string): string {
    try {
        const parsed = new URL(url);
        parsed.password = '';
        return parsed.href;
    } catch {
        return 'an invalid connection string';
    }
}

/** What a project opened on, and what its configIdentity is made of */
interface Opened {
    source: Source | Unavailable;
    /** What the answers depend on, besides the options and the mapper's version */
    identity: unknown[];
    watchedFiles?: string[];
}

const unavailable = (message: string): Unavailable => ({
    unavailable: message,
    code: Code.Unavailable
});

/**
 * A project on schema files. The files are read here, for the identity and for every typer, each
 * named by its path from the project's folder. The typers that parse them load with the first
 * statement: an up-to-date check opens the project too.
 */
function openSchemaFiles(
    root: string,
    patterns: string[],
    options: Options,
    diagnostics: OptionDiagnosticResult[]
): Opened {
    const files = schemaFiles(root, patterns, diagnostics);
    if (files.length === 0) {
        return {
            source: unavailable(
                'tssql found no schema files: see "schema" in the tssql entry of contentMappers in tsconfig.json.'
            ),
            identity: ['no schema files']
        };
    }

    const texts: SchemaText[] = [];
    for (const file of files) {
        try {
            texts.push({
                file: relative(root, file),
                sql: readFileSync(file, 'utf8')
            });
        } catch (error) {
            // Deleted or made unreadable since the glob matched it
            const message = `${relative(root, file)}: ${(error as Error).message}`;
            return {
                source: unavailable(message),
                identity: [files, message],
                watchedFiles: files
            };
        }
    }

    return {
        source: schemaSource(texts, options),
        identity: [files, texts.map(t => t.sql)],
        watchedFiles: files
    };
}

/**
 * What types the statements of a project on schema files, loaded for the first statement, from
 * the files' text as the project read it. Once the project is closed, nothing starts at all.
 */
function schemaSource(files: SchemaText[], options: Options): Source {
    let closed = false;
    const opened: Array<{ close(): Promise<void> }> = [];
    const open = async <T extends { close(): Promise<void> }>(
        start: () => Promise<T>
    ): Promise<T> => {
        if (closed) {
            throw new Error('tssql closed this project.');
        }
        const started = await start();
        opened.push(started);
        return started;
    };

    const pglite = async (): Promise<Typer> => {
        const [{ PgliteDescriber }, { SchemaError }] = await Promise.all([
            import('@tssql/typer/pglite'),
            import('@tssql/typer')
        ]);
        let db: Describer;
        try {
            db = await open(() => PgliteDescriber.open(files));
        } catch (e) {
            // What each file's statements are told, once: the error names its place
            throw e instanceof SchemaError
                ? new Error(
                      `Postgres refuses the schema files, so tssql types none of the statements: ${e.message}`,
                      { cause: e }
                  )
                : e;
        }
        return postgresTyper(db, options.driver);
    };

    const load = async (): Promise<Typer> => {
        if (options.typer === 'pglite') {
            return pglite();
        }
        const [{ SchemaTyper, Unfollowed }, { SchemaError }] =
            await Promise.all([
                import('./schema/schema-typer.ts'),
                import('@tssql/typer')
            ]);
        try {
            return await open(() =>
                SchemaTyper.open(
                    files,
                    options.driver,
                    options.typer === 'checked' ? 'all' : 'failures'
                )
            );
        } catch (e) {
            let why: string;
            if (e instanceof Unfollowed) {
                // The static typer would give up on every statement: the Postgres typer
                // types them all, as it does with "typer": "pglite"
                why = `the static typer can't follow the schema files: ${e.message}`;
            } else if (e instanceof SchemaError) {
                // Like a statement's error, a schema file's is Postgres' to confirm: it
                // reports the error in its own words, or types the statements itself
                // where it takes the files after all
                why = `the static typer refused the schema files, which Postgres takes: ${e.message}`;
            } else {
                throw e;
            }
            debug(`schema: typed by Postgres (PGlite): ${why}`);
            return noted(
                await pglite(),
                `tssql: typed by Postgres (PGlite), which may take a column to be nullable that isn't, since ${why}.`
            );
        }
    };

    let loading: Promise<Typer> | undefined;
    return {
        typer: () => (loading ??= load()),
        close: async () => {
            closed = true;
            // What is starting finishes first, so that it is there to close
            await loading?.catch(() => undefined);
            await Promise.all(opened.map(o => o.close()));
        }
    };
}

/**
 * A project on the database that an environment variable or .env names. It connects here, since
 * its identity is a fingerprint of the database's tables.
 */
async function openDatabase(root: string, options: Options): Promise<Opened> {
    const envFile = join(root, '.env');
    const watchedFiles = existsSync(envFile) ? [envFile] : [];
    let url = process.env[options.databaseUrlEnv];
    if (!url && watchedFiles.length > 0) {
        try {
            url = parseDotenv(readFileSync(envFile, 'utf8'))[
                options.databaseUrlEnv
            ];
        } catch (error) {
            // A .env that can't be read, such as a folder of that name
            const message = `.env: ${(error as Error).message}`;
            return {
                source: unavailable(message),
                identity: ['unreadable', message],
                watchedFiles
            };
        }
    }
    if (!url) {
        return {
            source: {
                unavailable: `tssql has nothing to type the statements against: set "schema" in the tssql entry of contentMappers in tsconfig.json, or ${options.databaseUrlEnv} in the environment or in .env.`,
                code: Code.NoDatabase
            },
            identity: ['none'],
            watchedFiles
        };
    }

    let db: OpenDescriber | undefined;
    try {
        const { openPostgres } =
            await import('./postgres/postgres-describer.ts');
        db = await openPostgres(url);
        const [row] = (await db.query(fingerprintSql, [])) as Array<{
            fingerprint: string;
        }>;
        const typer = await postgresTyper(db, options.driver);
        const connection = db;
        return {
            source: {
                typer: () => Promise.resolve(typer),
                close: () => connection.close()
            },
            identity: [withoutPassword(url), row?.fingerprint],
            watchedFiles
        };
    } catch (e) {
        // The connection that opened, where what failed came after it
        await db?.close().catch(() => {});
        const message = (e as Error).message;
        return {
            source: unavailable(message),
            identity: [withoutPassword(url), 'unreachable', message],
            watchedFiles
        };
    }
}

/** The files (not folders) the patterns match, each pattern's in name order. */
function schemaFiles(
    root: string,
    patterns: string[],
    diagnostics: OptionDiagnosticResult[]
): string[] {
    const files: string[] = [];
    patterns.forEach((pattern, i) => {
        const matched = globSync(pattern, { cwd: root })
            .sort()
            .map(f => resolve(root, f))
            .filter(f => statSync(f, { throwIfNoEntry: false })?.isFile());
        if (matched.length === 0) {
            diagnostics.push({
                path: patterns.length === 1 ? ['schema'] : ['schema', i],
                messageText: `No file matches '${pattern}'.`,
                code: Code.InvalidOption
            });
        }
        for (const f of matched) {
            if (!files.includes(f)) {
                files.push(f);
            }
        }
    });
    return files;
}
