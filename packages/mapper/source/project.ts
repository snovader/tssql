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
// protocol's diagnostics are all errors, and nothing is wrong with the project's types.
//
// Opening a project never throws: what goes wrong makes it Unavailable, which each statement
// reports, and an exception here would leave TypeScript with no project for the file.
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseDotenv, parseOptions, type Options } from './config.ts';
import type { Describer } from './describe/types.ts';
import {
    Code,
    type OpenProjectParams,
    type OpenProjectResult,
    type OptionDiagnosticResult,
    type TransformResult
} from './protocol.ts';
import { debug } from './rpc.ts';
import { transform, type Unavailable } from './transform.ts';
import type { Typer } from './typer.ts';

/** Bumped when the mapper's output changes, so incremental builds type the files again. */
const VERSION = 2;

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
        const identity = (...parts: unknown[]): string =>
            createHash('sha1')
                .update(JSON.stringify([VERSION, options, ...parts]))
                .digest('hex');

        if (options.schema) {
            const files = schemaFiles(root, options.schema, diagnostics);
            const unavailable = (message: string): Unavailable => ({
                unavailable: message,
                code: Code.Unavailable
            });
            if (files.length === 0) {
                return {
                    project: new Project(
                        options,
                        unavailable(
                            'tssql found no schema files: see "schema" in the tssql entry of contentMappers in tsconfig.json.'
                        )
                    ),
                    result: {
                        configIdentity: identity('no schema files'),
                        optionDiagnostics: diagnostics
                    }
                };
            }
            const contents: string[] = [];
            for (const file of files) {
                try {
                    contents.push(readFileSync(file, 'utf8'));
                } catch (error) {
                    // Deleted or made unreadable since the glob matched it
                    const message = `${relative(root, file)}: ${(error as Error).message}`;
                    return {
                        project: new Project(options, unavailable(message)),
                        result: {
                            configIdentity: identity(files, message),
                            watchedFiles: files,
                            optionDiagnostics: diagnostics
                        }
                    };
                }
            }
            // The schema is read on the first statement, not here: an up-to-date check opens the
            // project too. Once the project is closed, nothing starts at all.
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
                const { openPglite } = await import('./describe/pglite.ts');
                return postgresTyper(
                    await open(() => openPglite(files, root)),
                    options.driver
                );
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
                            root,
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
            const source: Source = {
                typer: () => (loading ??= load()),
                close: async () => {
                    closed = true;
                    // What is starting finishes first, so that it is there to close
                    await loading?.catch(() => undefined);
                    await Promise.all(opened.map(o => o.close()));
                }
            };
            return {
                project: new Project(options, source),
                result: {
                    configIdentity: identity(files, contents),
                    watchedFiles: files,
                    optionDiagnostics: diagnostics
                }
            };
        }

        const envFile = join(root, '.env');
        const url =
            process.env[options.databaseUrlEnv] ??
            (existsSync(envFile)
                ? parseDotenv(readFileSync(envFile, 'utf8'))[
                      options.databaseUrlEnv
                  ]
                : undefined);
        const watchedFiles = existsSync(envFile) ? [envFile] : [];
        if (!url) {
            const unavailable = `tssql has nothing to type this statement against: set "schema" in the tssql entry of contentMappers in tsconfig.json, or ${options.databaseUrlEnv} in the environment or in .env.`;
            return {
                project: new Project(options, {
                    unavailable,
                    code: Code.NoDatabase
                }),
                result: {
                    configIdentity: identity('none'),
                    watchedFiles,
                    optionDiagnostics: diagnostics
                }
            };
        }
        try {
            const { openPostgres } = await import('./describe/postgres.ts');
            const db = await openPostgres(url);
            const [row] = (await db.query(fingerprintSql)) as Array<{
                fingerprint: string;
            }>;
            const fingerprint = row?.fingerprint;
            const typer = await postgresTyper(db, options.driver);
            const source: Source = {
                typer: () => Promise.resolve(typer),
                close: () => db.close()
            };
            return {
                project: new Project(options, source),
                result: {
                    configIdentity: identity(withoutPassword(url), fingerprint),
                    watchedFiles,
                    optionDiagnostics: diagnostics
                }
            };
        } catch (e) {
            const unavailable = (e as Error).message;
            return {
                project: new Project(options, {
                    unavailable,
                    code: Code.Unavailable
                }),
                result: {
                    configIdentity: identity(
                        withoutPassword(url),
                        'unreachable',
                        unavailable
                    ),
                    watchedFiles,
                    optionDiagnostics: diagnostics
                }
            };
        }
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

/** The files (not folders) the patterns match, each pattern's in name order. */
function schemaFiles(
    root: string,
    patterns: string[],
    diagnostics: OptionDiagnosticResult[]
): string[] {
    const files: string[] = [];
    patterns.forEach((pattern, i) => {
        const matched = globSync(pattern, { cwd: root })
            .toSorted()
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
