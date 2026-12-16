// The protocol's methods as the server answers them, called without a
// TypeScript process, over projects written to temporary folders
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'hypotes';
import { Project } from '../source/project.ts';
import { Code } from '../source/protocol.ts';
import { handlers } from '../source/server.ts';
import { fixtures } from './helpers.ts';

const queries = join(fixtures, 'basic', 'src', 'queries.tssql');
const content = readFileSync(queries, 'utf8');
const dirs: string[] = [];

/** A folder with a tsconfig.json and the given files and folders */
function projectDir(entries: Record<string, string | null>): string {
    const dir = mkdtempSync(join(tmpdir(), 'tssql-project-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'tsconfig.json'), '{}');
    for (const [name, text] of Object.entries(entries)) {
        if (text === null) {
            mkdirSync(join(dir, name), { recursive: true });
        } else {
            writeFileSync(join(dir, name), text);
        }
    }
    return dir;
}

afterAll(() => {
    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('the server', () => {
    it("opens a project whose .env can't be read, and says so for its files", async () => {
        const unhandled: unknown[] = [];
        const record = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', record);
        try {
            // A .env that is a folder makes reading it throw
            const dir = projectDir({ '.env': null });
            const mapper = handlers();
            await mapper.openProject({
                configFileName: join(dir, 'tsconfig.json'),
                projectHandle: 'p',
                options: { databaseUrlEnv: 'TSSQL_TEST_UNSET_URL' },
                compilerOptions: {}
            });
            const result = await mapper.transform({
                fileName: queries,
                content,
                projectHandle: 'p'
            });
            expect(result.diagnostics?.[0]).toMatchObject({
                code: Code.Unavailable,
                messageText: expect.stringMatching(/^\.env: EISDIR/)
            });
            await new Promise(done => {
                setImmediate(done);
            });
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', record);
        }
    });

    it('takes only files from a schema glob, and reports one that matches a folder', async () => {
        const dir = projectDir({ db: null, 'db/schema.sql': 'create table t (id int);' });
        const mapper = handlers();
        const opened = await mapper.openProject({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: ['db', 'db/*'] },
            compilerOptions: {}
        });
        expect(opened.watchedFiles).toEqual([join(dir, 'db', 'schema.sql')]);
        expect(opened.optionDiagnostics).toEqual([
            { path: ['schema', 0], messageText: "No file matches 'db'.", code: Code.InvalidOption }
        ]);
        await mapper.closeProject({ projectHandle: 'p' });
    });

    it('reports a project whose schema matches no files on each statement', async () => {
        const dir = projectDir({ db: null });
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'db' },
            compilerOptions: {}
        });
        const result = await project.transform(content);
        expect(result.diagnostics?.[0]).toMatchObject({
            code: Code.Unavailable,
            messageText: expect.stringMatching(/found no schema files/)
        });
    });

    it('says for a file without a project that it has none', async () => {
        const result = await handlers().transform({
            fileName: queries,
            content,
            projectHandle: 'never opened'
        });
        expect(result.diagnostics?.[0]).toMatchObject({
            code: Code.Internal,
            messageText: expect.stringMatching(/no project for this file/)
        });
    });

    it('says that a project is closed, for a statement that comes after', async () => {
        const { project } = await Project.open({
            configFileName: join(fixtures, 'basic', 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        await project.close();
        const result = await project.transform(content);
        expect(result.diagnostics?.[0]).toMatchObject({
            code: Code.Unavailable,
            messageText: 'tssql closed this project.'
        });
    });

    it('rejects an invalid statement once the project is closed, rather than start PGlite', async () => {
        const { project } = await Project.open({
            configFileName: join(fixtures, 'basic', 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        // The static typer is loaded, and PGlite isn't yet
        const typed = await project.transform(content);
        expect(typed.diagnostics).toBeUndefined();
        expect(typed.diagnosticDirectives).toBeUndefined();
        await project.close();
        // The server answers a transform that rejects with an error for the file
        await expect(
            project.transform(
                'import { sql } from "tssql";\nexport const q = () => sql`select nmae from users`;'
            )
        ).rejects.toThrow(/the typer is closed/);
    });

    it("reports a schema file's syntax error in Postgres' words, for either typer", async () => {
        const dir = projectDir({
            'schema.sql': 'create table t (id int);\ncreate tabel u (id int);'
        });
        for (const typer of ['static', 'pglite']) {
            const { project } = await Project.open({
                configFileName: join(dir, 'tsconfig.json'),
                projectHandle: 'p',
                options: { schema: 'schema.sql', typer },
                compilerOptions: {}
            });
            const result = await project.transform(content);
            expect(result.diagnostics?.[0], typer).toMatchObject({
                code: Code.Unavailable,
                messageText:
                    'Postgres refuses the schema files, so tssql types none of the statements: schema.sql:2:8: syntax error at or near "tabel"'
            });
            await project.close();
        }
    });

    it('says that Postgres refuses the schema files when a statement needs it', async () => {
        // The static typer takes a type it doesn't know for the extension's, and PGlite doesn't
        // have the extension
        const schema = readFileSync(join(fixtures, 'basic', 'schema.sql'), 'utf8');
        const dir = projectDir({
            'schema.sql': `${schema}\ncreate extension nope;\ncreate table u (id nope);`
        });
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        const typed = await project.transform(content);
        expect(typed.diagnostics).toBeUndefined();
        expect(typed.diagnosticDirectives).toBeUndefined();
        const bad = await project.transform(
            'import { sql } from "tssql";\nexport const q = () => sql`select nmae from users`;'
        );
        expect(
            bad.diagnosticDirectives?.unusedExpectDirectiveDiagnostics.map(d => d.messageText)
        ).toEqual([
            // Postgres places no error of CREATE EXTENSION: it is at the statement's line
            `column "nmae" does not exist. Not confirmed by Postgres (PGlite), which refused the schema files: schema.sql:${schema.split('\n').length + 1}:1: extension "nope" is not available.`
        ]);
        // What the static typer gives up on, nothing can type: a failure, which isn't a directive
        const unknown = await project.transform(
            'import { sql } from "tssql";\nexport const q = () => sql`select json_array(select id from users) as ids`;'
        );
        expect(unknown.diagnosticDirectives).toBeUndefined();
        expect(unknown.diagnostics?.map(d => d.messageText)).toEqual([
            expect.stringMatching(/^tssql can't type this statement from the schema files: /)
        ]);
        await project.close();
    });

    it('types schema files with a DO block that runs DDL as "pglite" does, and says why', async () => {
        // The idempotent idiom: the static typer can't know what the block made, and would give
        // up on every statement
        const dir = projectDir({
            'schema.sql': `do $$ begin
                create type mood as enum ('ok', 'sad');
            exception when duplicate_object then null;
            end $$;
            create table users (id serial primary key, name text not null, mood mood not null, bio text);`
        });
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        const result = await project.transform(
            'import { sql } from "tssql";\nexport const q = () => sql`select id, name, mood, bio from users`;'
        );
        expect(result.diagnosticDirectives).toBeUndefined();
        // NOT NULL as Postgres' catalog says, and the one nullable column says why it may be
        // The row type is declared after the file's last line, so the note's line breaks move
        // nothing in the statement
        expect(result.text).toContain(
            'export const q = () => sql<{ [K in keyof __tssql_row_0]: __tssql_row_0[K] }, [], "many">`select'
        );
        expect(result.text).toContain(
            '`;\ntype __tssql_row_0 = { id: number; name: string; mood: "ok" | "sad"; \n/** tssql: typed by Postgres (PGlite), which may take a column to be nullable that isn\'t, since the static typer can\'t follow the schema files: schema.sql: a DO block runs DDL that the static catalog cannot follow. */\nbio: string | null };'
        );
        await project.close();
    });

    // A project is typed by PGlite alone with "typer": "pglite", and where the static typer can't
    // follow the schema files. PGlite is then opened as it is behind the static typer: the same
    // statement types in each mode, and differs only in what the static typer knows more of
    it('opens PGlite alike in every mode: with the extensions it bundles, and a search_path', async () => {
        const unfollowed =
            "do $$ begin create type public.mood as enum ('ok'); exception when duplicate_object then null; end $$;";
        const schemas = {
            // An extension that PGlite bundles
            extension:
                'create extension citext;\ncreate table u (id int primary key, email citext not null);',
            // As pg_dump writes its files: an empty search_path, and every name qualified
            dumped: "select pg_catalog.set_config('search_path', '', false);\ncreate table public.u (id int primary key, email text not null);"
        };
        const modes: Array<{ typer: string; schema: (sql: string) => string }> = [
            { typer: 'static', schema: sql => sql },
            { typer: 'checked', schema: sql => sql },
            { typer: 'pglite', schema: sql => sql },
            { typer: 'static', schema: sql => `${sql}\n${unfollowed}` }
        ];
        for (const [name, sql] of Object.entries(schemas)) {
            for (const mode of modes) {
                const dir = projectDir({ 'schema.sql': mode.schema(sql) });
                const { project } = await Project.open({
                    configFileName: join(dir, 'tsconfig.json'),
                    projectHandle: 'p',
                    options: { schema: 'schema.sql', typer: mode.typer },
                    compilerOptions: {}
                });
                const result = await project.transform(
                    'import { sql } from "tssql";\nexport const q = (id: number) => sql`select email from u where id = ${id}`;'
                );
                const label = `${name}, ${mode.typer}`;
                expect(result.diagnostics, label).toBeUndefined();
                expect(result.diagnosticDirectives, label).toBeUndefined();
                // The row type is inline, or declared after the file where a column has a note
                expect(result.text, label).toMatch(/email: string }/);
                expect(result.text, label).toMatch(/, \[number\], "(zero-or-one|many)">`select/);
                await project.close();
            }
        }
    });

    it("says on hover that a type the schema files don't define is taken for an extension's", async () => {
        const dir = projectDir({
            'schema.sql':
                'create extension citext;\ncreate table u (id int primary key, email citext not null, aliases citext[]);'
        });
        const text =
            'import { sql } from "tssql";\nexport const q = () => sql`select id, email, aliases from u`;';
        const note =
            '/** tssql: type "citext" is defined nowhere in the schema files. The static typer takes it for an extension\'s, whose values arrive as text. If no extension makes it, the schema files are wrong. */';
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        const result = await project.transform(text);
        // A note, not an error: the build passes, as it did before the note
        expect(result.diagnosticDirectives).toBeUndefined();
        expect(result.diagnostics).toBeUndefined();
        expect(result.text).toContain(
            'sql<{ [K in keyof __tssql_row_0]: __tssql_row_0[K] }, [], "many">`select'
        );
        expect(result.text).toContain(
            `\ntype __tssql_row_0 = { id: number; \n${note}\nemail: string; \n${note}\naliases: string[] | null };`
        );
        await project.close();
        // Where Postgres checks the statement and agrees, the type is the extension's
        const checked = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql', typer: 'checked' },
            compilerOptions: {}
        });
        expect((await checked.project.transform(text)).text).toContain(
            'sql<{ id: number; email: string; aliases: string[] | null }, [], "many">'
        );
        await checked.project.close();
    });

    it("keeps an @ in a note from starting a JSDoc tag, and the row type's name from one in the file", async () => {
        const dir = projectDir({
            'schema.sql':
                'create extension citext;\ncreate table u (id int primary key, email "x @acme y" not null);'
        });
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        const result = await project.transform(
            'import { sql } from "tssql";\ntype __tssql_row_0 = 1;\nexport const q = () => sql`select email from u`;'
        );
        expect(result.text).toContain(
            'sql<{ [K in keyof __tssql_row_1]: __tssql_row_1[K] }, [], "many">'
        );
        // A word joiner before the @: after a space, it would start a tag
        expect(result.text).toContain('/** tssql: type "x \u2060@acme y" is defined nowhere');
        await project.close();
    });
});

// A project's configIdentity is made of its schema files as they were when it opened, so every
// statement is typed from that text until TypeScript opens the project again: the static typer's
// and PGlite's alike, however long after the project opened either starts
describe('a project on schema files', () => {
    const intSchema = 'create table t (x int not null);';
    const textSchema = 'create table t (x text not null);';
    // The static typer can't follow the DO block, so PGlite types every statement
    const unfollowed =
        "do $$ begin create type mood as enum ('ok'); exception when duplicate_object then null; end $$;\n";
    const statement = (text: string): string =>
        `import { sql } from "tssql";\nexport const q = () => sql\`${text}\`;`;

    /** The project on the folder's schema.sql, and its configIdentity */
    async function open(
        dir: string,
        typer: string
    ): Promise<{ project: Project; configIdentity: string | undefined }> {
        const { project, result } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql', typer },
            compilerOptions: {}
        });
        return { project, configIdentity: result.configIdentity };
    }

    /** The type that the statement gets for its column x, without its NULL */
    async function typeOfX(project: Project, text: string): Promise<string | undefined> {
        const result = await project.transform(statement(text));
        expect(result.diagnostics, text).toBeUndefined();
        expect(result.diagnosticDirectives, text).toBeUndefined();
        return /\bx: (\w+)/.exec(result.text ?? '')?.[1];
    }

    // Each mode, with what it types statically before the edit, and a statement that starts
    // PGlite after it: the static typer gives up on TABLESAMPLE
    const modes = [
        { name: 'static', typer: 'static', prefix: '', static: true },
        { name: 'checked', typer: 'checked', prefix: '', static: true },
        { name: 'pglite', typer: 'pglite', prefix: '', static: false },
        { name: 'whole-schema fallback', typer: 'static', prefix: unfollowed, static: false }
    ];

    for (const mode of modes) {
        it(`types from the schema files as they were when it opened, until it opens again: ${mode.name}`, async () => {
            const dir = projectDir({ 'schema.sql': mode.prefix + intSchema });
            const before = await open(dir, mode.typer);
            if (mode.static) {
                expect(await typeOfX(before.project, 'select x from t')).toBe('number');
            }

            writeFileSync(join(dir, 'schema.sql'), mode.prefix + textSchema);
            expect(await typeOfX(before.project, 'select x from t tablesample system(5)')).toBe(
                'number'
            );
            await before.project.close();

            const after = await open(dir, mode.typer);
            expect(after.configIdentity).not.toBe(before.configIdentity);
            expect(await typeOfX(after.project, 'select x from t')).toBe('string');
            expect(await typeOfX(after.project, 'select x from t tablesample system(5)')).toBe(
                'string'
            );
            await after.project.close();
        });

        it(`types from the schema files as they were when it opened, edited before its first statement: ${mode.name}`, async () => {
            const dir = projectDir({ 'schema.sql': mode.prefix + intSchema });
            const { project } = await open(dir, mode.typer);
            writeFileSync(join(dir, 'schema.sql'), mode.prefix + textSchema);
            expect(await typeOfX(project, 'select x from t')).toBe('number');
            expect(await typeOfX(project, 'select x from t tablesample system(5)')).toBe('number');
            await project.close();
        });
    }

    it('keeps its configIdentity when opened again on unchanged schema files', async () => {
        const dir = projectDir({ 'schema.sql': intSchema, 'more.sql': 'create table u (y int);' });
        const options = { schema: ['schema.sql', 'more.sql'] };
        const first = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options,
            compilerOptions: {}
        });
        const second = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options,
            compilerOptions: {}
        });
        expect(second.result.configIdentity).toBe(first.result.configIdentity);
        expect(second.result.watchedFiles).toEqual([
            join(dir, 'schema.sql'),
            join(dir, 'more.sql')
        ]);
        await first.project.close();
        await second.project.close();
    });

    it('types from its schema files after one is deleted, statically and on PGlite', async () => {
        const dir = projectDir({ 'schema.sql': intSchema });
        const { project } = await open(dir, 'static');
        unlinkSync(join(dir, 'schema.sql'));
        expect(await typeOfX(project, 'select x from t')).toBe('number');
        expect(await typeOfX(project, 'select x from t tablesample system(5)')).toBe('number');
        await project.close();
    });

    it("names a schema file by its path from the project's folder, in Postgres' errors", async () => {
        const dir = projectDir({
            db: null,
            'db/schema.sql': 'create table t (id int);\ncreate tabel u (id int);'
        });
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'db/*.sql', typer: 'pglite' },
            compilerOptions: {}
        });
        const result = await project.transform(content);
        expect(result.diagnostics?.[0]?.messageText).toBe(
            'Postgres refuses the schema files, so tssql types none of the statements: db/schema.sql:2:8: syntax error at or near "tabel"'
        );
        await project.close();
    });
});
