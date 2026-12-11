import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { init } from 'es-module-lexer';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { outputSpecifier, rewriteImports, stripSource } from '../source/strip.ts';
import { fixture, node, packageDirectory, temporaryDirectory } from './support/process.ts';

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
                    'const e = import(`./e.ts`);'
                ].join('\n')
            )
        ).toBe(
            [
                "import a from './a.js';",
                'export * from "./b.js";',
                "export { c } from './c.mjs';",
                "const d = import('./d.js');",
                'const e = import(`./e.js`);'
            ].join('\n')
        );
    });

    it('keeps strings, templates, and imports it cannot read', () => {
        const js = [
            "const s = `from './a.ts'`;",
            'const t = "import \'./a.ts\'";',
            'const u = import(`./${name}.ts`);',
            "const v = import('./' + name);"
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

    it('names the file for syntax that needs more than stripping', () => {
        expect(() => stripSource('enum E { A }', 'src/q.tssql')).toThrow(/^src\/q\.tssql: /);
    });
});

describe('tssql strip, on a library that tsc built', () => {
    const directory = temporaryDirectory();
    const library = join(directory.path, 'library');
    const consumer = join(directory.path, 'consumer');
    const installed = join(consumer, 'node_modules/fixture-library');
    const usage = [
        "import { activeUsers, loadFormat } from 'fixture-library';",
        'const { text, values } = activeUsers(true);',
        'const { quoted } = await loadFormat();',
        "console.log(JSON.stringify({ text, values, quoted: quoted('x') }));"
    ].join('\n');

    beforeAll(() => {
        cpSync(fixture('library'), library, { recursive: true });
        // A consumer that installed the library and tssql
        mkdirSync(join(consumer, 'node_modules'), { recursive: true });
        symlinkSync(packageDirectory, join(consumer, 'node_modules/tssql'), 'dir');
        writeFileSync(join(consumer, 'package.json'), '{ "type": "module" }\n');
        writeFileSync(join(consumer, 'main.js'), usage);
    });

    afterAll(() => {
        directory.remove();
    });

    it('leaves the consumer unable to import the library without it', () => {
        cpSync(library, installed, { recursive: true });
        const { status, stderr } = node(['main.js'], { cwd: consumer });
        expect(status).toBe(1);
        expect(stderr).toContain('ERR_MODULE_NOT_FOUND');
        expect(stderr).toContain('queries.js');
    });

    it('writes queries.js beside the declarations that tsc emitted', () => {
        const { status, stdout, stderr } = node([cli, 'strip', 'src', 'dist'], {
            cwd: library
        });
        expect(stderr).toBe('');
        expect(stdout).toBe('');
        expect(status).toBe(0);

        const source = readFileSync(join(library, 'src/queries.tssql'), 'utf8');
        const js = readFileSync(join(library, 'dist/queries.js'), 'utf8');
        expect(js).toContain("import { quoted } from './format.js';");
        expect(js).toContain("return import('./format.js');");
        expect(js).toContain("-- from './format.ts'`;");
        expect(js).not.toContain('Query<User>');
        expect(js.split('\n')).toHaveLength(source.split('\n').length);
        expect(readFileSync(join(library, 'dist/queries.d.ts'), 'utf8')).toBe(
            readFileSync(join(fixture('library'), 'dist/queries.d.ts'), 'utf8')
        );
        expect(existsSync(join(library, 'dist/index.js'))).toBe(true);
    });

    it('lets plain Node import the library from node_modules', () => {
        cpSync(library, installed, { recursive: true });
        const { status, stdout, stderr } = node(['main.js'], { cwd: consumer });
        expect(stderr).toBe('');
        expect(JSON.parse(stdout)).toEqual({
            text: "select id, name as $1 from users where active = $2 -- from './format.ts'",
            values: ['"name"', true],
            quoted: '"x"'
        });
        expect(status).toBe(0);
    });

    it('refuses to write ES modules where Node reads CommonJS', () => {
        const commonjs = join(directory.path, 'commonjs');
        cpSync(library, commonjs, { recursive: true });
        writeFileSync(join(commonjs, 'package.json'), '{ "type": "commonjs" }\n');
        const { status, stderr } = node([cli, 'strip', 'src', 'dist'], {
            cwd: commonjs
        });
        expect(status).toBe(1);
        expect(stderr).toContain('tssql strip writes ES modules');
    });

    it('explains its usage', () => {
        const { status, stderr } = node([cli, 'strip', 'src'], { cwd: library });
        expect(status).toBe(2);
        expect(stderr).toContain('Usage: tssql strip <rootDir> <outDir>');
    });
});
