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

/** The config that an `extends` names, as TypeScript finds it: a path, or a package's file */
function resolveExtends(spec: string, from: string): string {
    if (spec.startsWith('.') || isAbsolute(spec)) {
        const path = resolve(dirname(from), spec);
        const found = [path, `${path}.json`].find(candidate =>
            existsSync(candidate)
        );
        if (found) {
            return found;
        }
    } else {
        const require = createRequire(from);
        for (const candidate of [
            spec,
            `${spec}.json`,
            `${spec}/tsconfig.json`
        ]) {
            try {
                return require.resolve(candidate);
            } catch {
                // The next form, as TypeScript tries them
            }
        }
    }
    throw new Error(`${from} extends '${spec}', which names no file`);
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
 * VS Code's settings.json are. Throws as `JSON.parse` does.
 */
export function parseJsonc(text: string): unknown {
    // Comments go first, since one may stand between a comma and a bracket
    return JSON.parse(
        text
            .replaceAll(COMMENT, keepStrings)
            .replaceAll(TRAILING_COMMA, keepStrings)
    );
}
