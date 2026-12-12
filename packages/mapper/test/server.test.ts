import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    it('survives a project that fails to open, and says so for its files', async () => {
        const unhandled: unknown[] = [];
        const record = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', record);
        try {
            // A .env that is a folder makes reading it throw
            const dir = projectDir({ '.env': null });
            const mapper = handlers();
            await expect(
                mapper.openProject({
                    configFileName: join(dir, 'tsconfig.json'),
                    projectHandle: 'p',
                    options: { databaseUrlEnv: 'TSSQL_TEST_UNSET_URL' },
                    compilerOptions: {}
                })
            ).rejects.toThrow(/EISDIR/);
            const result = await mapper.transform({
                fileName: queries,
                content,
                projectHandle: 'p'
            });
            expect(result.diagnostics?.[0]).toMatchObject({
                code: Code.Internal,
                messageText: expect.stringMatching(/no project for this file/)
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

    it("doesn't start PGlite for a project that is closed", async () => {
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

    it("doesn't start PGlite for an invalid statement once the project is closed", async () => {
        const { project } = await Project.open({
            configFileName: join(fixtures, 'basic', 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        // The static typer is loaded, and PGlite isn't yet
        expect((await project.transform(content)).diagnostics ?? []).toEqual([]);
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
                messageText: 'schema.sql: syntax error at or near "tabel"'
            });
            await project.close();
        }
    });

    it('says that Postgres refuses the schema files when a statement needs it', async () => {
        // The static typer takes a type it doesn't know for an extension's
        const schema = readFileSync(join(fixtures, 'basic', 'schema.sql'), 'utf8');
        const dir = projectDir({ 'schema.sql': `${schema}\ncreate table u (id nope);` });
        const { project } = await Project.open({
            configFileName: join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        expect((await project.transform(content)).diagnostics ?? []).toEqual([]);
        const bad = await project.transform(
            'import { sql } from "tssql";\nexport const q = () => sql`select nmae from users`;'
        );
        expect(bad.diagnostics?.map(d => d.messageText)).toEqual([
            'column "nmae" does not exist. Not confirmed by Postgres (PGlite), which refused the schema files: schema.sql: type "nope" does not exist.'
        ]);
        await project.close();
    });
});
