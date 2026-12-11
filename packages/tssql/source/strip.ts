// The JavaScript of a library's `.tssql` files. With the content mapper, tsc
// emits `queries.d.ts` for `queries.tssql`, and rewrites imports of it to
// `./queries.js`, but writes no `queries.js`. This writes it, with Node's own
// type stripping, as `node --import tssql/register` runs it.

import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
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

const REWRITTEN = /(?<!\.d)(\.tssql|\.tsx?|\.mts|\.cts)$/;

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
    const files = findTssql(resolve(rootDir)).map(source => ({
        source,
        output: join(
            resolve(outDir),
            relative(resolve(rootDir), source).replace(/\.tssql$/, '.js')
        )
    }));
    for (const { source, output } of files) {
        assertModuleScope(output);
        const js = stripSource(readFileSync(source, 'utf8'), source);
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

/** Rewrites the relative imports of TypeScript to those of its JavaScript */
export function rewriteImports(js: string): string {
    const [imports] = parse(js);
    let out = '';
    let last = 0;
    for (const entry of imports) {
        if (entry.type === 'import-meta' || entry.specifier === undefined) {
            continue;
        }
        if (entry.type === 'dynamic' && entry.glob) {
            continue;
        }
        const specifier = outputSpecifier(entry.specifier);
        if (specifier === entry.specifier) {
            continue;
        }
        // A dynamic import's range is its argument, with the quotes
        const quotes = entry.type === 'dynamic' ? 1 : 0;
        out += js.slice(last, entry.start + quotes) + specifier;
        last = entry.end - quotes;
    }
    return out + js.slice(last);
}

/** The specifier as tsc emits it: relative TypeScript as its JavaScript */
export function outputSpecifier(specifier: string): string {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        return specifier;
    }
    return specifier.replace(
        REWRITTEN,
        extension => OUTPUT_EXTENSIONS[extension] ?? extension
    );
}

/** The `.tssql` files under the directory, outside node_modules and hidden directories */
function findTssql(directory: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
                found.push(...findTssql(path));
            }
        } else if (entry.name.endsWith('.tssql')) {
            found.push(path);
        }
    }
    return found.toSorted();
}

/**
 * Fails unless Node loads a `.js` file at the path as an ES module, which
 * the output is. A CommonJS build's `require('./queries.js')` would fail
 * later, in the library's users.
 */
function assertModuleScope(path: string): void {
    for (let directory = dirname(path); ; directory = dirname(directory)) {
        const packageJson = join(directory, 'package.json');
        if (existsSync(packageJson)) {
            const { type } = JSON.parse(readFileSync(packageJson, 'utf8')) as {
                type?: unknown;
            };
            if (type === 'module') {
                return;
            }
            throw new Error(
                `${path} would be CommonJS, as ${packageJson} has no "type": "module". ` +
                    'tssql strip writes ES modules.'
            );
        }
        if (dirname(directory) === directory) {
            throw new Error(
                `${path} has no package.json with "type": "module" above it. ` +
                    'tssql strip writes ES modules.'
            );
        }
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
