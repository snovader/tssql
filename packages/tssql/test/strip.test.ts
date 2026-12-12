// `tssql strip`: the specifiers and imports that it rewrites, the source that it
// strips, and the command over a copy of the fixture library, which tsc builds
// with the content mapper
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { init } from 'es-module-lexer';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { outputSpecifier, rewriteImports, stripSource } from '../source/strip.ts';
import {
    fixture,
    node,
    packageDirectory,
    run,
    succeeded,
    temporaryDirectory,
    tscBin,
    type Ran
} from './support/process.ts';

const cli = join(packageDirectory, 'source/cli.ts');

describe('outputSpecifier', () => {
    it('rewrites relative TypeScript as tsc does, and .tssql to .js', () => {
        expect(outputSpecifier('./queries.tssql')).toBe('./queries.js');
        expect(outputSpecifier('../a/b.ts')).toBe('../a/b.js');
        expect(outputSpecifier('./b.tsx')).toBe('./b.js');
        expect(outputSpecifier('./b.mts')).toBe('./b.mjs');
        expect(outputSpecifier('./b.cts')).toBe('./b.cjs');
    });

    it('keeps packages, JavaScript and declarations', () => {
        expect(outputSpecifier('tssql')).toBe('tssql');
        expect(outputSpecifier('some/file.ts')).toBe('some/file.ts');
        expect(outputSpecifier('./b.js')).toBe('./b.js');
        expect(outputSpecifier('./b.d.ts')).toBe('./b.d.ts');
        expect(outputSpecifier('./b.d.mts')).toBe('./b.d.mts');
        expect(outputSpecifier('./b.d.tssql.ts')).toBe('./b.d.tssql.ts');
    });

    it('keeps an extension without a name before it', () => {
        expect(outputSpecifier('./.ts')).toBe('./.ts');
        expect(outputSpecifier('../.tssql')).toBe('../.tssql');
    });
});

describe('rewriteImports', () => {
    beforeAll(async () => {
        await init();
    });

    it('rewrites static and dynamic imports and re-exports', () => {
        expect(
            rewriteImports(
                [
                    "import a from './a.ts';",
                    'export * from "./b.tssql";',
                    "export { c } from './c.mts';",
                    "const d = import('./d.ts');",
                    'const e = import(`./e.ts`);',
                    "const f = import('./f.ts', { with: {} });"
                ].join('\n')
            )
        ).toBe(
            [
                "import a from './a.js';",
                'export * from "./b.js";',
                "export { c } from './c.mjs';",
                "const d = import('./d.js');",
                'const e = import(`./e.js`);',
                "const f = import('./f.js', { with: {} });"
            ].join('\n')
        );
    });

    it('changes the extension alone, as written', () => {
        expect(rewriteImports("import a from './it\\'s.ts';")).toBe("import a from './it\\'s.js';");
    });

    it('keeps strings, templates, and imports whose argument is not a string', () => {
        const js = [
            "const s = `from './a.ts'`;",
            'const t = "import \'./a.ts\'";',
            'const u = import(`./${name}.ts`);',
            "const v = import('./' + name);",
            "const w = import(('./a.ts'));"
        ].join('\n');
        expect(rewriteImports(js)).toBe(js);
    });
});

describe('stripSource', () => {
    beforeAll(async () => {
        await init();
    });

    it('keeps lines and columns', () => {
        const ts = 'const a: number = 1;\ninterface B {}\nexport const c = a as number;\n';
        expect(stripSource(ts, 'q.tssql')).toBe(
            'const a         = 1;\n              \nexport const c = a          ;\n'
        );
    });

    it('rewrites an import once its types are stripped', () => {
        expect(stripSource("import('./d.ts' as string);", 'q.tssql')).toBe(
            "import('./d.js'          );"
        );
    });

    it('names the file for syntax that needs more than stripping', () => {
        expect(() => stripSource('enum E { A }', 'src/q.tssql')).toThrow(/^src\/q\.tssql: /);
    });
});

describe('tssql strip, on a library that tsc built', () => {
    const directory = temporaryDirectory();
    const built = join(directory.path, 'built');
    let copies = 0;

    beforeAll(() => {
        // Into a copy, whose package.json makes the declarations ES modules,
        // as the .tssql file is (TS18125); tsc finds the mapper from the
        // fixture's tsconfig.json, in the workspace
        cpSync(fixture('library'), built, { recursive: true });
        linkTssql();
        const tsc = run(tscBin, [
            '-p',
            fixture('library'),
            '--runExternalCode',
            '--pretty',
            'false',
            '--outDir',
            join(built, 'dist')
        ]);
        succeeded(tsc, 'tsc');
    });

    /**
     * Links this package into fixtures/node_modules, where the library finds
     * "tssql" as a dependency: its package.json stops it from referring to
     * tssql's own by name, and the workspace links tssql only into the
     * node_modules of the packages that depend on it
     */
    function linkTssql(): void {
        const link = fixture('node_modules/tssql');
        if (!existsSync(link)) {
            mkdirSync(dirname(link), { recursive: true });
            symlinkSync('../../..', link, 'dir');
        }
    }

    /** A copy of the library that tsc built, with its package.json's `type` changed if given */
    function library(type?: string | null): string {
        const path = join(directory.path, `library-${copies++}`);
        cpSync(built, path, { recursive: true });
        if (type !== undefined) {
            const packageJson = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as {
                type?: string;
            };
            if (type === null) {
                delete packageJson.type;
            } else {
                packageJson.type = type;
            }
            writeFileSync(join(path, 'package.json'), JSON.stringify(packageJson));
        }
        return path;
    }

    function strip(path: string, ...args: string[]): Ran {
        return node([cli, 'strip', 'src', 'dist', ...args], { cwd: path });
    }

    /** Installs the library in a new project, as a dependency, and imports it there */
    function importInstalled(path: string): Ran {
        const consumer = join(directory.path, `consumer-${copies++}`);
        mkdirSync(join(consumer, 'node_modules'), { recursive: true });
        symlinkSync(packageDirectory, join(consumer, 'node_modules/tssql'), 'dir');
        cpSync(path, join(consumer, 'node_modules/fixture-library'), {
            recursive: true
        });
        writeFileSync(
            join(consumer, 'main.js'),
            [
                "import { activeUsers, loadFormat } from 'fixture-library';",
                'const { text, values } = activeUsers(true);',
                'const { quoted } = await loadFormat();',
                "console.log(JSON.stringify({ text, values, quoted: quoted('x') }));"
            ].join('\n')
        );
        writeFileSync(join(consumer, 'package.json'), '{ "type": "module" }\n');
        return node(['main.js'], { cwd: consumer });
    }

    afterAll(() => {
        directory.remove();
    });

    it('is what lets the library be imported: without it, queries.js is missing', () => {
        const { status, stderr } = importInstalled(library());
        expect(status).toBe(1);
        expect(stderr).toContain('ERR_MODULE_NOT_FOUND');
        expect(stderr).toContain('queries.js');
    });

    it('writes queries.js beside the declarations that tsc emitted', () => {
        const path = library();
        const { status, stdout, stderr } = strip(path);
        expect(stderr).toBe('');
        expect(stdout).toBe('');
        expect(status).toBe(0);

        const source = readFileSync(join(path, 'src/queries.tssql'), 'utf8');
        const js = readFileSync(join(path, 'dist/queries.js'), 'utf8');
        expect(js).toContain("import { quoted } from './format.js';");
        expect(js).toContain("return import('./format.js');");
        expect(js).toContain("-- from './format.ts'`;");
        expect(js).not.toContain('Query<User>');
        expect(js.split('\n')).toHaveLength(source.split('\n').length);
        expect(readFileSync(join(path, 'dist/queries.d.ts'), 'utf8')).toBe(
            readFileSync(join(built, 'dist/queries.d.ts'), 'utf8')
        );
    });

    it('lets plain Node import the library from node_modules', () => {
        const path = library();
        strip(path);
        const { status, stdout, stderr } = importInstalled(path);
        expect(stderr).toBe('');
        expect(JSON.parse(stdout)).toEqual({
            text: "select id, name from users where active = $1 and name <> $2 -- from './format.ts'",
            values: [true, '"name"'],
            quoted: '"x"'
        });
        expect(status).toBe(0);
    });

    it('writes where Node detects ES modules, in a package without a type', () => {
        const path = library(null);
        expect(strip(path).status).toBe(0);
        const { status, stderr } = importInstalled(path);
        expect(stderr).not.toContain('Error');
        expect(status).toBe(0);
    });

    it('refuses to write where Node reads CommonJS, and writes nothing', () => {
        const path = library('commonjs');
        const { status, stderr } = strip(path);
        expect(status).toBe(1);
        expect(stderr).toContain('"type": "commonjs". tssql strip writes ES modules.');
        expect(existsSync(join(path, 'dist/queries.js'))).toBe(false);
    });

    it('names a package.json that it cannot read', () => {
        const path = library();
        writeFileSync(join(path, 'package.json'), '{');
        const { status, stderr } = strip(path);
        expect(status).toBe(1);
        expect(stderr).toContain(join(path, 'package.json'));
    });

    it("refuses to overwrite tsc's output for a file of the same name, and writes nothing", () => {
        const path = library();
        writeFileSync(join(path, 'src/format.tssql'), 'export const x = 1;\n');
        const tscOutput = readFileSync(join(path, 'dist/format.js'), 'utf8');
        const { status, stderr } = strip(path);
        expect(status).toBe(1);
        expect(stderr).toContain('src/format.ts would both be');
        expect(readFileSync(join(path, 'dist/format.js'), 'utf8')).toBe(tscOutput);
        expect(existsSync(join(path, 'dist/queries.js'))).toBe(false);
    });

    it('follows a linked directory', () => {
        const path = library();
        const linked = join(directory.path, `linked-${copies++}`);
        mkdirSync(linked);
        writeFileSync(join(linked, 'more.tssql'), 'export const x: number = 1;\n');
        symlinkSync(linked, join(path, 'src/linked'), 'dir');
        expect(strip(path).status).toBe(0);
        expect(readFileSync(join(path, 'dist/linked/more.js'), 'utf8')).toBe(
            'export const x         = 1;\n'
        );
    });

    it('says that it found no .tssql files, and succeeds', () => {
        const path = join(directory.path, `empty-${copies++}`);
        mkdirSync(join(path, 'src'), { recursive: true });
        const { status, stderr } = strip(path);
        expect(status).toBe(0);
        expect(stderr).toContain('tssql: no .tssql files under src');
        expect(existsSync(join(path, 'dist'))).toBe(false);
    });

    it('explains its usage', () => {
        const { status, stderr } = node([cli, 'strip', 'src'], { cwd: library() });
        expect(status).toBe(2);
        expect(stderr).toContain('Usage: tssql strip <rootDir> <outDir>');
    });

    it('explains its usage for an unknown option', () => {
        const { status, stderr } = strip(library(), '--bogus');
        expect(status).toBe(2);
        expect(stderr).toContain("tssql: Unknown option '--bogus'");
        expect(stderr).toContain('Usage: tssql strip <rootDir> <outDir>');
    });
});
