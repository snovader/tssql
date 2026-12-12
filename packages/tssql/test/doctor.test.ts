// `tssql doctor` on projects set up wrong in each way that keeps the content
// mapper from typing them: what tsc prints for each, which hides the cause or
// doesn't name it, and what the command prints. The projects are in temporary
// folders, outside the workspace, whose node_modules would hold the mapper
// for any project inside it.
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'hypotes';
import { node, packageDirectory, temporaryDirectory, tscBin, type Ran } from './support/process.ts';

const cli = join(packageDirectory, 'source/cli.ts');
const mapperDirectory = join(packageDirectory, '../mapper');

const TSCONFIG = {
    compilerOptions: {
        module: 'NodeNext',
        target: 'ESNext',
        noEmit: true,
        strict: true,
        rewriteRelativeImportExtensions: true,
        skipLibCheck: true,
        types: []
    },
    contentMappers: [{ package: '@tssql/mapper', options: { schema: 'schema.sql' } }],
    include: ['src']
};

/** A project of one `.tssql` file and a `.ts` file that imports it */
const PROJECT: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'app', private: true, type: 'module' }),
    'tsconfig.json': JSON.stringify(TSCONFIG, null, 4),
    'schema.sql': 'create table users (id int primary key, name text not null);\n',
    'src/users.tssql': [
        "import { sql } from 'tssql';",
        '',
        'export const userById = (id: number) => sql`select name from users where id = ${id}`;',
        ''
    ].join('\n'),
    'src/main.ts': "export { userById } from './users.tssql';\n"
};

const IMPORT_ERROR =
    "src/main.ts(1,26): error TS2307: Cannot find module './users.tssql' or its corresponding type declarations.";

const directories: Array<{ remove(): void }> = [];

afterAll(() => {
    for (const directory of directories) {
        directory.remove();
    }
});

interface Setup {
    files?: Record<string, string | undefined>;
    /** Folders, relative to the root, whose node_modules link the mapper and tssql */
    installIn?: string[];
}

/** A new folder with the files, and the packages linked where it says; the project is its root */
function setUp({ files = {}, installIn = ['.'] }: Setup = {}): string {
    const directory = temporaryDirectory();
    directories.push(directory);
    for (const [path, content] of Object.entries({ ...PROJECT, ...files })) {
        if (content != null) {
            mkdirSync(dirname(join(directory.path, path)), { recursive: true });
            writeFileSync(join(directory.path, path), content);
        }
    }
    for (const folder of installIn) {
        const nodeModules = join(directory.path, folder, 'node_modules');
        mkdirSync(join(nodeModules, '@tssql'), { recursive: true });
        symlinkSync(mapperDirectory, join(nodeModules, '@tssql/mapper'));
        symlinkSync(packageDirectory, join(nodeModules, 'tssql'));
    }
    return directory.path;
}

/** `tssql doctor` in the folder, with the environment's additions */
function doctor(cwd: string, args: string[] = [], env: Record<string, string> = {}): Ran {
    return node([cli, 'doctor', ...args], { cwd, env });
}

/** `tsc -p .`, with --runExternalCode unless it's told otherwise */
function tsc(cwd: string, { runExternalCode = true, env = {} } = {}): string {
    const args = ['-p', '.', ...(runExternalCode ? ['--runExternalCode'] : [])];
    return node([tscBin, ...args], { cwd, env }).stdout.trim();
}

/** A `node` that answers `-p` with a version, as Node does, and fails to run anything else */
function brokenNode(): string {
    const directory = temporaryDirectory();
    directories.push(directory);
    const script = join(directory.path, 'node');
    writeFileSync(
        script,
        [
            '#!/bin/sh',
            'if [ "$1" = "-p" ]; then echo "v20.0.0 (/old/bin/node)"; exit 0; fi',
            'echo "SyntaxError: Unexpected token \'with\'" >&2',
            'exit 1',
            ''
        ].join('\n')
    );
    chmodSync(script, 0o755);
    return directory.path;
}

const lines = (output: string): string[] => output.split('\n').filter(Boolean);

/** The project's files in a folder of the root */
function inFolder(folder: string): Record<string, string | undefined> {
    const files: Record<string, string | undefined> = {};
    for (const [path, content] of Object.entries(PROJECT)) {
        files[path] = undefined;
        files[join(folder, path)] = content;
    }
    return files;
}

describe('tssql doctor', () => {
    it('finds nothing wrong with a project whose mapper runs', () => {
        const project = setUp();
        expect(tsc(project)).toBe('');

        const { status, stdout } = doctor(project);
        expect(status).toBe(0);
        expect(lines(stdout)[0]).toBe('tssql doctor: tsconfig.json');
        expect(lines(stdout)[1]).toMatch(
            /^@tssql\/mapper 0\.0\.0, in node_modules\/@tssql\/mapper, runs under node v\d+\.\d+\.\d+ \(.+\)\.$/
        );
        expect(lines(stdout)[2]).toBe('No problems found.');
    });

    it('names a config without the mapper, of which tsc says nothing', () => {
        const project = setUp({
            files: { 'tsconfig.json': JSON.stringify({ ...TSCONFIG, contentMappers: undefined }) }
        });
        expect(tsc(project)).toBe(IMPORT_ERROR);

        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        expect(stdout).toContain(
            'error: tsconfig.json names no content mapper for .tssql files. TypeScript reports TS2307'
        );
        expect(stdout).toContain(
            '  fix: Add { "package": "@tssql/mapper", "options": { "schema": "<your schema files>" } } to "contentMappers" in tsconfig.json.'
        );
    });

    it('names a mapper that is not installed, with the install command of the lockfile', () => {
        const project = setUp({ installIn: [], files: { 'pnpm-lock.yaml': '' } });
        expect(lines(tsc(project))).toEqual([
            IMPORT_ERROR,
            "tsconfig.json(13,24): error TS18075: The content mapper package '@tssql/mapper' could not be resolved."
        ]);

        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        expect(stdout).toContain(
            `error: @tssql/mapper isn't installed where TypeScript looks for it: in a node_modules in ./ or a folder above it. TypeScript reports TS18075, "could not be resolved", on tsconfig.json`
        );
        expect(stdout).toContain(
            '  fix: Install it in the project: pnpm add --save-dev @tssql/mapper.'
        );
    });

    it('looks for the mapper from the config that declares contentMappers, as TypeScript does', () => {
        // The base config is in a folder of its own, and the mapper only in the project's
        const project = setUp({
            installIn: ['app'],
            files: {
                'configs/tsconfig.base.json': JSON.stringify({
                    contentMappers: TSCONFIG.contentMappers
                }),
                ...inFolder('app'),
                'app/tsconfig.json': JSON.stringify({
                    ...TSCONFIG,
                    extends: '../configs/tsconfig.base.json',
                    contentMappers: undefined
                })
            }
        });
        const app = join(project, 'app');
        expect(lines(tsc(app))).toEqual([
            IMPORT_ERROR,
            "../configs/tsconfig.base.json(1,31): error TS18075: The content mapper package '@tssql/mapper' could not be resolved."
        ]);

        const { stdout } = doctor(app);
        expect(stdout).toContain('on ../configs/tsconfig.base.json, after TS2307');
        expect(stdout).toContain(
            '  fix: Install it where ../configs/tsconfig.base.json, which declares contentMappers, finds it, or move contentMappers into tsconfig.json.'
        );
    });

    it('warns of a mapper above the package, which an editor opened on the package does not load', () => {
        // A workspace's package, with the mapper hoisted to the root by Yarn
        const project = setUp({
            installIn: ['.'],
            files: { ...inFolder('packages/app'), 'yarn.lock': '' }
        });
        const app = join(project, 'packages/app');
        // tsc finds it, and the language server reports TS18124: test/lsp.test.ts of the mapper
        expect(tsc(app)).toBe('');

        const { status, stdout } = doctor(app);
        expect(status).toBe(0);
        expect(stdout).toContain(
            "warning: @tssql/mapper is installed in ../../node_modules/, above the folder of this package (./). tsc finds it, but an editor opened on ./ alone doesn't load it"
        );
        expect(stdout).toContain(
            "  fix: Open ../../ in the editor, or install the mapper in this package's own node_modules: with Yarn, set nodeLinker: pnpm in .yarnrc.yml"
        );
        expect(lines(stdout).at(-1)).toBe('0 errors, 1 warning.');
    });

    it('names each script that runs tsc or tsrs on the project without --runExternalCode', () => {
        const scripts = {
            typecheck: 'tsc -p . && echo checked',
            ok: 'tsc --runExternalCode',
            other: 'tsc -p other.json',
            // tsc reads its flags in any case
            lower: 'tsc --runexternalcode',
            upper: 'tsc -P other.json',
            build: 'tsrs -b',
            server: 'tsc --lsp --stdio',
            test: 'node --test'
        };
        const project = setUp({
            files: {
                'package.json': JSON.stringify({ name: 'app', type: 'module', scripts })
            }
        });
        expect(lines(tsc(project, { runExternalCode: false }))).toEqual([
            IMPORT_ERROR,
            "tsconfig.json(11,5): error TS18068: Content mappers require the '--runExternalCode' command line flag to be enabled."
        ]);

        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        const errors = lines(stdout).filter(line => line.startsWith('error:'));
        expect(
            errors.map(line => /The script "(\w+)" runs `([^`]+)`/.exec(line)?.slice(1))
        ).toEqual([
            ['typecheck', 'tsc -p .'],
            ['build', 'tsrs -b']
        ]);
        expect(stdout).toContain('  fix: Add --runExternalCode to the command in "typecheck".');
    });

    it("names VS Code's setting that turns content mappers off, in the package's folder or above", () => {
        const root = setUp({
            installIn: ['app'],
            files: {
                ...inFolder('app'),
                // With a comment and a trailing comma, as VS Code allows
                '.vscode/settings.json':
                    '{\n    // Off\n    "js/ts.contentMappers.enabled": false,\n}\n'
            }
        });
        // Above the package, it applies only where VS Code has that folder open
        const above = doctor(join(root, 'app'));
        expect(above.status).toBe(0);
        expect(above.stdout).toContain(
            'warning: ../.vscode/settings.json sets "js/ts.contentMappers.enabled" to false, so VS Code opened on ../ runs no content mapper: it reports TS18068'
        );

        const own = setUp({
            files: { '.vscode/settings.json': '{ "js/ts.contentMappers.enabled": false }' }
        });
        const inPackage = doctor(own);
        expect(inPackage.status).toBe(1);
        expect(inPackage.stdout).toContain(
            'error: .vscode/settings.json sets "js/ts.contentMappers.enabled" to false, so VS Code opened on ./ runs no content mapper: it reports TS18068'
        );
    });

    it('names declarations that go to a package of another module format', () => {
        const project = setUp({
            files: {
                'tsconfig.json': JSON.stringify({
                    ...TSCONFIG,
                    compilerOptions: {
                        ...TSCONFIG.compilerOptions,
                        declaration: true,
                        rootDir: 'src',
                        outDir: 'dist'
                    }
                }),
                'dist/package.json': JSON.stringify({ type: 'commonjs' })
            }
        });
        expect(tsc(project)).toBe(
            "src/users.tssql(1,1): error TS18125: The content mapper '@tssql/mapper' returned virtual extension '.ts', whose module format does not match declaration output 'users.d.ts'."
        );

        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        expect(stdout).toContain(
            'error: The .tssql files are ES modules, as package.json says, and their declarations go to ./dist/, where they would be CommonJS, as dist/package.json says. TypeScript reports TS18125'
        );
        expect(stdout).toContain(
            '  fix: Give ./dist/ a package.json with "type": "module", or write the declarations inside the package of the .tssql files.'
        );
    });

    it('shows what a mapper that its Node cannot run wrote to stderr, which tsc drops', () => {
        const project = setUp();
        const path = `${brokenNode()}:${process.env.PATH}`;
        expect(tsc(project, { env: { PATH: path } })).toBe(
            [
                "src/users.tssql(1,1): error TS18069: The content mapper '@tssql/mapper' failed to transform this file.",
                '  The content mapper process failed while handling the project request.'
            ].join('\n')
        );

        const { status, stdout } = doctor(project, [], { PATH: path });
        expect(status).toBe(1);
        expect(lines(stdout).slice(1, 4)).toEqual([
            'error: @tssql/mapper doesn\'t run. Its process ended before it answered, with exit code 1. TypeScript reports TS18069, "The content mapper process failed", on each .tssql file, and drops what the process wrote to stderr:',
            "    SyntaxError: Unexpected token 'with'",
            "  fix: If Node can't run the mapper, put a Node that it supports first on the PATH. `node` on PATH is v20.0.0 (/old/bin/node), and the mapper's package names Node >=26. An editor may run the mapper on a Node of its own, which this doesn't check."
        ]);
    });

    it('names another fix for a mapper that answers a request with an error', () => {
        // A stand-in for the mapper, which refuses whatever it's asked
        const refusing = [
            "process.stdin.on('data', () => {",
            "    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Unknown method' } });",
            "    process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n' + body);",
            '});',
            ''
        ].join('\n');
        const project = setUp({
            installIn: [],
            files: {
                'node_modules/@tssql/mapper/package.json': JSON.stringify({
                    name: '@tssql/mapper',
                    version: '9.9.9',
                    type: 'module',
                    typescript: { contentMapper: { exec: ['node', 'refusing.js'] } }
                }),
                'node_modules/@tssql/mapper/refusing.js': refusing
            }
        });

        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        expect(stdout).toContain(
            "error: @tssql/mapper doesn't run. It refused 'initialize': Unknown method. TypeScript reports TS18069"
        );
        expect(stdout).toContain(
            "  fix: Install the same version of tssql and @tssql/mapper: the doctor speaks the mapper's protocol as its own version knows it."
        );
    });

    it('says what a mapper that runs refuses in its options, and why it types no statement', () => {
        // tsc reports the statements untyped, and not the option that causes it
        const missing = setUp({
            files: {
                'tsconfig.json': JSON.stringify({
                    ...TSCONFIG,
                    contentMappers: [
                        { package: '@tssql/mapper', options: { schema: 'missing.sql' } }
                    ]
                })
            }
        });
        expect(tsc(missing)).toBe(
            'src/users.tssql(3,41): error tssql1004: tssql found no schema files: see "schema" in the tssql entry of contentMappers in tsconfig.json.'
        );

        const { status, stdout } = doctor(missing);
        expect(status).toBe(1);
        expect(lines(stdout).filter(line => !line.startsWith('@tssql/mapper 0.0.0'))).toEqual([
            'tssql doctor: tsconfig.json',
            "error: @tssql/mapper refuses an option of its entry in tsconfig.json: No file matches 'missing.sql'. TypeScript reports tssql1100 on tsconfig.json, or only what follows from it on the .tssql files.",
            '  fix: Correct the option in the @tssql/mapper entry of "contentMappers" in tsconfig.json. The mapper\'s README lists the options.',
            'error: @tssql/mapper runs, but can\'t type the project\'s statements: tssql found no schema files: see "schema" in the tssql entry of contentMappers in tsconfig.json. TypeScript reports tssql1004 on each .tssql file that has a statement.',
            '  fix: Fix what the message names: the options in the @tssql/mapper entry of "contentMappers" in tsconfig.json, the schema files, or the database.',
            '2 errors, 0 warnings.'
        ]);
    });

    it('says what the mapper refuses in an option that leaves the statements typed', () => {
        const project = setUp({
            files: {
                'tsconfig.json': JSON.stringify({
                    ...TSCONFIG,
                    contentMappers: [
                        {
                            package: '@tssql/mapper',
                            options: { schema: 'schema.sql', maxVariants: 'many' }
                        }
                    ]
                })
            }
        });
        expect(tsc(project)).toMatch(
            /^tsconfig\.json\(\d+,\d+\): error tssql1100: 'maxVariants' must be a positive integer\.$/
        );

        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        expect(stdout).toContain(
            "error: @tssql/mapper refuses an option of its entry in tsconfig.json: 'maxVariants' must be a positive integer. TypeScript reports tssql1100 on tsconfig.json"
        );
        expect(lines(stdout).at(-1)).toBe('1 error, 0 warnings.');
    });

    it('says when there is no node to start the mapper with', () => {
        const project = setUp();
        const empty = temporaryDirectory();
        directories.push(empty);

        const { status, stdout } = doctor(project, [], { PATH: empty.path });
        expect(status).toBe(1);
        expect(stdout).toContain(
            "error: @tssql/mapper doesn't run. TypeScript's command for it, `node mapper.js`, doesn't start: spawn node ENOENT."
        );
        expect(stdout).toContain(
            '  fix: Install Node.js, so that `node` is on the PATH of the program that runs TypeScript.'
        );
    });

    it('takes a tsconfig.json, or a folder with one, and says when there is none', () => {
        const project = setUp();
        expect(doctor(dirname(project), [join(project, 'tsconfig.json')]).status).toBe(0);
        expect(doctor(dirname(project), [project]).status).toBe(0);

        const { status, stdout } = doctor(project, ['src']);
        expect(status).toBe(1);
        expect(stdout).toContain('error: There is no src/tsconfig.json.');
    });

    it('names a config that extends one that is not there', () => {
        const project = setUp({
            files: { 'tsconfig.json': JSON.stringify({ ...TSCONFIG, extends: './missing.json' }) }
        });
        const { status, stdout } = doctor(project);
        expect(status).toBe(1);
        expect(stdout).toMatch(
            /error: The project's config can't be read: .*tsconfig\.json extends '\.\/missing\.json', which names no file\./
        );
    });

    it('reads a config that extends a package, whose config TypeScript finds without its main', () => {
        // Measured on typescript@7.1.1-rc: `extends` of a package takes its
        // tsconfig.json, or the file that "tsconfig" in its package.json
        // names, and never its "main"
        const base = JSON.stringify({ compilerOptions: TSCONFIG.compilerOptions });
        const extending = JSON.stringify({ ...TSCONFIG, compilerOptions: {}, extends: 'shared' });
        const packages: Array<Record<string, string>> = [
            {
                'node_modules/shared/package.json': JSON.stringify({ main: 'index.js' }),
                'node_modules/shared/tsconfig.json': base
            },
            {
                'node_modules/shared/package.json': JSON.stringify({
                    main: 'index.js',
                    tsconfig: './base.json'
                }),
                'node_modules/shared/base.json': base
            }
        ];
        for (const files of packages) {
            const project = setUp({
                files: {
                    ...files,
                    'node_modules/shared/index.js': 'module.exports = {};\n',
                    'tsconfig.json': extending
                }
            });
            expect(tsc(project)).toBe('');

            const { status, stdout } = doctor(project);
            expect(lines(stdout).at(-1)).toBe('No problems found.');
            expect(status).toBe(0);
        }
    });

    it('reads a config that starts with a byte order mark, as TypeScript does', () => {
        const project = setUp({
            files: { 'tsconfig.json': `\uFEFF${JSON.stringify(TSCONFIG)}` }
        });
        expect(tsc(project)).toBe('');

        const { status, stdout } = doctor(project);
        expect(lines(stdout).at(-1)).toBe('No problems found.');
        expect(status).toBe(0);
    });

    it('refuses more than one project', () => {
        const { status, stderr } = doctor(setUp(), ['a', 'b']);
        expect(status).toBe(2);
        expect(stderr).toContain('tssql doctor [project]');
    });
});
