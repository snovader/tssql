// The JavaScript of a library's `.tssql` files. The content mapper declares
// `.js` as a `.tssql` file's output, so tsc emits `queries.d.ts` for
// `queries.tssql` and rewrites imports of it to `./queries.js`, but writes no
// `queries.js`, as it writes no JavaScript for a mapped file. This writes it,
// with Node's own type stripping, as `node --import tssql/register` runs it.

import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    statSync,
    writeFileSync
} from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { init, parse } from 'es-module-lexer';

/** The extensions that tsc's `rewriteRelativeImportExtensions` rewrites, and `.tssql` */
const OUTPUT_EXTENSIONS: Record<string, string> = {
    '.tssql': '.js',
    '.ts': '.js',
    '.tsx': '.js',
    '.mts': '.mjs',
    '.cts': '.cjs'
};

/** The extension of a file with a name before it, as `./.ts` has none */
const REWRITTEN = /(?<=[^/])(\.tssql|\.tsx?|\.mts|\.cts)$/;

/** Declarations, which tsc doesn't rewrite: `.d.ts`, `.d.mts`, `.d.cts` and `.d.tssql.ts` */
const DECLARATION = /\.d\.(?:[^./]+\.)?[cm]?ts$/;

export interface StrippedFile {
    source: string;
    output: string;
}

/**
 * Writes the JavaScript of each `.tssql` file under `rootDir` to the same
 * path under `outDir`, with `.js` for `.tssql`, as tsc does for `.ts` files:
 * types stripped, and relative imports of TypeScript rewritten to the
 * JavaScript that tsc writes. The lines and columns stay those of the
 * `.tssql` file, except on a rewritten import.
 */
export async function stripDirectory(
    rootDir: string,
    outDir: string
): Promise<StrippedFile[]> {
    await init();
    const root = resolve(rootDir);
    const files = findTssql(root).map(source => ({
        source,
        output: join(
            resolve(outDir),
            relative(root, source).replace(/\.tssql$/, '.js')
        )
    }));
    // Checks and strips every file before it writes any, so that a file that
    // fails either leaves outDir as it was
    const stripped = files.map(({ source, output }) => {
        assertOnlySource(source, output);
        assertModuleScope(output);
        return {
            output,
            js: stripSource(readFileSync(source, 'utf8'), source)
        };
    });
    for (const { output, js } of stripped) {
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, js);
    }
    return files;
}

/**
 * The JavaScript of a `.tssql` file's source. `init()` from es-module-lexer
 * must have resolved.
 */
export function stripSource(code: string, path: string): string {
    let js: string;
    try {
        js = quietly(() => stripTypeScriptTypes(code, { mode: 'strip' }));
    } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`, {
            cause: error
        });
    }
    return rewriteImports(js);
}

/**
 * Rewrites the relative imports of TypeScript to those of its JavaScript,
 * where the specifier is a string literal, as tsc does where it can tell at
 * compile time. It changes the extension alone, as written.
 */
export function rewriteImports(js: string): string {
    const [imports] = parse(js);
    let out = '';
    let last = 0;
    for (const entry of imports) {
        if (entry.type === 'import-meta' || entry.specifier == null) {
            continue;
        }
        if (entry.type === 'dynamic' && entry.glob) {
            continue;
        }
        const extensions = rewrittenExtension(entry.specifier);
        // A dynamic import's range is its argument, with the quotes
        const end = entry.type === 'dynamic' ? entry.end - 1 : entry.end;
        if (!extensions || !js.slice(last, end).endsWith(extensions[0])) {
            continue;
        }
        out += js.slice(last, end - extensions[0].length) + extensions[1];
        last = end;
    }
    return out + js.slice(last);
}

/** The specifier as tsc emits it: relative TypeScript as its JavaScript */
export function outputSpecifier(specifier: string): string {
    const extensions = rewrittenExtension(specifier);
    return extensions
        ? specifier.slice(0, -extensions[0].length) + extensions[1]
        : specifier;
}

/** The extension that tsc rewrites in the specifier, and what to */
function rewrittenExtension(specifier: string): [string, string] | undefined {
    if (
        (!specifier.startsWith('./') && !specifier.startsWith('../')) ||
        DECLARATION.test(specifier)
    ) {
        return undefined;
    }
    const [extension] = REWRITTEN.exec(specifier) ?? [];
    const output = extension == null ? undefined : OUTPUT_EXTENSIONS[extension];
    return extension == null || output == null
        ? undefined
        : [extension, output];
}

/**
 * The `.tssql` files under the directory, outside node_modules and hidden
 * directories, through symbolic links, each directory once
 */
function findTssql(directory: string, seen = new Set<string>()): string[] {
    const real = realpathSync(directory);
    if (seen.has(real)) {
        return [];
    }
    seen.add(real);
    const found: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        const stats = entry.isSymbolicLink() ? statSync(path) : entry;
        if (stats.isDirectory()) {
            if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
                found.push(...findTssql(path, seen));
            }
        } else if (entry.name.endsWith('.tssql')) {
            found.push(path);
        }
    }
    return found.sort();
}

/**
 * Fails where tsc writes the same output for another file beside the
 * `.tssql` file, such as `queries.ts` beside `queries.tssql`, which tssql
 * strip would overwrite
 */
function assertOnlySource(source: string, output: string): void {
    const stem = source.slice(0, -'.tssql'.length);
    for (const extension of ['.ts', '.tsx', '.js', '.jsx']) {
        if (existsSync(stem + extension)) {
            throw new Error(
                `${source} and ${stem}${extension} would both be ${output}.`
            );
        }
    }
}

/**
 * Fails where Node would load a `.js` file at the path as CommonJS: in the
 * scope of a package.json whose `type` isn't `module`. The output is an ES
 * module, and a CommonJS build's `require('./queries.js')` would fail in the
 * library's users. Without a `type`, Node detects the ES module's syntax.
 */
function assertModuleScope(path: string): void {
    for (let directory = dirname(path); ; directory = dirname(directory)) {
        const packageJson = join(directory, 'package.json');
        if (existsSync(packageJson)) {
            const { type } = readPackageJson(packageJson);
            if (type == null || type === 'module') {
                return;
            }
            throw new Error(
                `${path} would load as CommonJS, as ${packageJson} has ` +
                    `"type": ${JSON.stringify(type)}. tssql strip writes ES modules.`
            );
        }
        if (dirname(directory) === directory) {
            return;
        }
    }
}

function readPackageJson(path: string): { type?: unknown } {
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as { type?: unknown };
    } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`, {
            cause: error
        });
    }
}

/** Runs the function without Node's warning that `stripTypeScriptTypes` is experimental */
function quietly<T>(run: () => T): T {
    const emitWarning = process.emitWarning.bind(process);
    process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
        const message = typeof warning === 'string' ? warning : warning.message;
        if (!message.includes('stripTypeScriptTypes')) {
            (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
        }
    };
    try {
        return run();
    } finally {
        process.emitWarning = emitWarning;
    }
}
