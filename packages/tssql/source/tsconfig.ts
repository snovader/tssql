// A project's tsconfig.json, as far as `tssql doctor` needs it: its
// contentMappers, the config that declares them, and the compiler options
// that decide where declarations go. It reads the files itself, since tssql
// has no dependencies and TypeScript 7 has no JavaScript API for configs:
// JSON with comments and trailing commas, and `extends` by path or package.

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';

export interface ContentMappers {
    /** The entries, as the config has them */
    entries: unknown[];
    /** The config that declares them, which TypeScript resolves their packages from */
    file: string;
}

/** The options that decide where the declarations of `.tssql` files go, paths absolute */
export interface CompilerOptions {
    declaration?: boolean;
    composite?: boolean;
    outDir?: string;
    declarationDir?: string;
    rootDir?: string;
}

export interface TsConfig {
    /** The config's absolute path */
    file: string;
    /** Its contentMappers, or those of the last config it extends that has them */
    contentMappers?: ContentMappers;
    /** Its compilerOptions, over those of the configs it extends */
    compilerOptions: CompilerOptions;
}

const PATH_OPTIONS = ['outDir', 'declarationDir', 'rootDir'] as const;

/**
 * Reads a config and the configs it extends. Throws, with a message that
 * names the file, for a config that can't be read or parsed, or an `extends`
 * that names no file.
 */
export function readTsConfig(file: string): TsConfig {
    return read(resolve(file), dirname(resolve(file)), []);
}

function read(file: string, configDir: string, seen: string[]): TsConfig {
    if (seen.includes(file)) {
        throw new Error(`${file} extends itself`);
    }
    let raw: Record<string, unknown>;
    try {
        raw = asObject(parseJsonc(readFileSync(file, 'utf8')));
    } catch (error) {
        throw new Error(`can't read ${file}: ${(error as Error).message}`, {
            cause: error
        });
    }

    const bases = extendsOf(raw).map(spec =>
        read(resolveExtends(spec, file), configDir, [...seen, file])
    );
    const config: TsConfig = { file, compilerOptions: {} };
    for (const base of bases) {
        Object.assign(config.compilerOptions, base.compilerOptions);
        config.contentMappers = base.contentMappers ?? config.contentMappers;
    }

    Object.assign(
        config.compilerOptions,
        ownCompilerOptions(raw, file, configDir)
    );
    if (Array.isArray(raw.contentMappers)) {
        config.contentMappers = { entries: raw.contentMappers, file };
    }
    return config;
}

function extendsOf(raw: Record<string, unknown>): string[] {
    const value = raw.extends;
    if (typeof value === 'string') {
        return [value];
    }
    return Array.isArray(value)
        ? value.filter(spec => typeof spec === 'string')
        : [];
}

/**
 * The config that an `extends` names, as TypeScript finds it: a path, or a
 * package's file. Measured on typescript@7.1.1-rc, a package's config is what
 * its `exports` name, the file itself with `.json`, the file that "tsconfig"
 * in its package.json names, or its tsconfig.json, and never its "main".
 */
function resolveExtends(spec: string, from: string): string {
    const found =
        spec.startsWith('.') || isAbsolute(spec)
            ? fileOf(resolve(dirname(from), spec))
            : packageConfig(createRequire(from), spec);
    if (!found) {
        throw new Error(`${from} extends '${spec}', which names no file`);
    }
    return found;
}

/** The file at a path, as it is or with `.json` */
function fileOf(path: string): string | undefined {
    return [path, `${path}.json`].find(candidate => existsSync(candidate));
}

/** The config that a package, or a path in one, names */
function packageConfig(
    require: NodeJS.Require,
    spec: string
): string | undefined {
    return (
        resolveJson(require, spec) ??
        resolveJson(require, `${spec}.json`) ??
        tsconfigField(require, spec) ??
        resolveJson(require, `${spec}/tsconfig.json`)
    );
}

/** The JSON file that Node resolves a specifier to, if it resolves to one: a "main" names JavaScript */
function resolveJson(
    require: NodeJS.Require,
    spec: string
): string | undefined {
    try {
        const found = require.resolve(spec);
        return found.endsWith('.json') ? found : undefined;
    } catch {
        return undefined;
    }
}

/** The file that "tsconfig" names in the package.json of a package, or of a folder of one */
function tsconfigField(
    require: NodeJS.Require,
    spec: string
): string | undefined {
    const manifest = resolveJson(require, `${spec}/package.json`);
    if (!manifest) {
        return undefined;
    }
    try {
        const field = asObject(
            JSON.parse(readFileSync(manifest, 'utf8'))
        ).tsconfig;
        return typeof field === 'string'
            ? resolve(dirname(manifest), field)
            : undefined;
    } catch {
        // Not a package.json that names a config
        return undefined;
    }
}

/** The options that matter here, with paths resolved from the config that sets them */
function ownCompilerOptions(
    raw: Record<string, unknown>,
    file: string,
    configDir: string
): CompilerOptions {
    const options = asObject(raw.compilerOptions ?? {});
    const own: CompilerOptions = {};
    for (const name of ['declaration', 'composite'] as const) {
        if (typeof options[name] === 'boolean') {
            own[name] = options[name];
        }
    }
    for (const name of PATH_OPTIONS) {
        const value = options[name];
        if (typeof value === 'string') {
            // `${configDir}` is the directory of the project's own config,
            // whichever config sets the option
            own[name] = value.startsWith('${configDir}')
                ? resolve(configDir, `.${value.slice('${configDir}'.length)}`)
                : resolve(dirname(file), value);
        }
    }
    return own;
}

function asObject(value: unknown): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('expected an object');
    }
    return value as Record<string, unknown>;
}

/** A string, or a comment */
const COMMENT = /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** A string, or a comma before a closing bracket */
const TRAILING_COMMA = /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g;

const keepStrings = (_: string, string?: string): string => string ?? '';

/**
 * The value of JSON with comments and trailing commas, as tsconfig.json and
 * VS Code's settings.json are, after a byte order mark if it has one. Throws
 * as `JSON.parse` does.
 */
export function parseJsonc(text: string): unknown {
    // Comments go first, since one may stand between a comma and a bracket
    return JSON.parse(
        withoutByteOrderMark(text)
            .replaceAll(COMMENT, keepStrings)
            .replaceAll(TRAILING_COMMA, keepStrings)
    );
}

/** The text after a byte order mark, which TypeScript accepts and `JSON.parse` doesn't */
function withoutByteOrderMark(text: string): string {
    return text.startsWith('\uFEFF') ? text.slice(1) : text;
}
