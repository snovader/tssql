// What the mapper's tests share: the fixture projects, tsc and tsrs as
// processes, and a typer that answers what a test says
import { execFile } from 'node:child_process';
import {
    mkdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    statSync,
    symlinkSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { drivers } from '../source/drivers.ts';
import type {
    Cardinality,
    Driver,
    StatementResult,
    StatementTypes,
    Typer
} from '../source/typer.ts';

export const packageDir = resolve(import.meta.dirname, '..');
export const fixtures = join(packageDir, 'test', 'fixtures');

const bin = (pkg: string, name: string): string =>
    join(
        dirname(createRequire(import.meta.url).resolve(`${pkg}/package.json`)),
        'bin',
        name
    );

/** The tsc of the workspace's pinned `typescript` */
export const tscBin = bin('typescript', 'tsc');

/** tsrs, the Rust port of tsc that the workspace typechecks with */
export const tsrsBin = bin('tsrs', 'tsrs');

/**
 * Links the package into fixtures/node_modules, where the fixtures' tsconfigs
 * find it as "@tssql/mapper". Nothing else provides it: the workspace installs
 * with Yarn's pnpm linker, which links the mapper into the node_modules of the
 * packages that depend on it, and none is above the fixtures. The language
 * server also loads a content mapper only from a node_modules inside an open
 * workspace folder (microsoft/TypeScript#64837), and its tests open the
 * fixtures folder.
 */
export function linkMapper(): void {
    linkIntoFixtures('@tssql/mapper', packageDir);
}

/**
 * Links fixtures/failing/mapper, which is this mapper with a transform that
 * throws, into fixtures/node_modules, where the failing fixture's tsconfig
 * finds it as "tssql-failing-mapper"
 */
export function linkFailingMapper(): void {
    linkIntoFixtures(
        'tssql-failing-mapper',
        join(fixtures, 'failing', 'mapper')
    );
}

/**
 * Links a package into fixtures/node_modules, by a relative link, so that a
 * moved checkout keeps it. Test files run in processes of their own, at once,
 * so it creates the link and takes EEXIST for another's, rather than checking
 * first. An existing entry must resolve to the target: it throws, and leaves
 * the entry as it is, when the entry is dangling or resolves elsewhere.
 */
function linkIntoFixtures(name: string, target: string): void {
    const link = join(fixtures, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    try {
        symlinkSync(relative(dirname(link), target), link);
        return;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw error;
        }
    }

    const resolved = resolveLink(link);
    if (resolved !== realpathSync(target)) {
        throw new Error(
            `${link} resolves to ${resolved}, not to ${target}. Remove it to have the tests link it.`
        );
    }
}

/** Where an existing entry resolves to, or an error that says it is dangling */
function resolveLink(link: string): string {
    try {
        return realpathSync(link);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
        throw new Error(
            `${link} links to ${readlinkSync(link)}, which does not exist. Remove it to have the tests link it.`,
            { cause: error }
        );
    }
}

export interface Tsc {
    code: number;
    output: string;
}

/**
 * Runs tsc, or another compiler, over a fixture: a folder with a
 * tsconfig.json, or a tsconfig file inside one
 */
export function tsc(
    project: string,
    args: string[] = [],
    env: Record<string, string | undefined> = {},
    compiler = tscBin
): Promise<Tsc> {
    const path = join(fixtures, project);
    const cwd = statSync(path).isDirectory() ? path : dirname(path);
    const environment = { ...process.env, ...env };
    for (const [k, v] of Object.entries(env)) {
        if (v == null) {
            delete environment[k];
        }
    }
    return new Promise(done => {
        execFile(
            compiler,
            ['-p', path, '--runExternalCode', '--pretty', 'false', ...args],
            { cwd, env: environment },
            (error, stdout, stderr) => {
                done({
                    code: typeof error?.code === 'number' ? error.code : 0,
                    output: (stdout + stderr).trim()
                });
            }
        );
    });
}

/** `file(line,column)` of a piece of a fixture's file, as tsc prints it */
export function at(project: string, file: string, needle: string): string {
    const text = readFileSync(join(fixtures, project, file), 'utf8');
    const index = text.indexOf(needle);
    if (index === -1) {
        throw new Error(`${needle} not in ${file}`);
    }
    const before = text.slice(0, index);
    return `${file}(${before.split('\n').length},${before.length - before.lastIndexOf('\n')})`;
}

/**
 * A select of `n` choices, each in the first arm of the one before, whose second arms end in
 * the literals `0` to `n - 1`, and whose last choice's first arm is `n`: `n + 1` paths, of
 * `2 ** n` combinations
 */
export function nestedChoices(n: number): string {
    const level = (i: number): string =>
        i === n
            ? `${n}`
            : '${c' + i + ' ? sql`' + level(i + 1) + '` : sql`' + i + '`}';
    return 'sql`select ' + level(0) + '`;';
}

/** A select of `n` choices one after the other, none inside another: `2 ** n` paths */
export function independentChoices(n: number): string {
    const choices = Array.from(
        { length: n },
        (_, i) => '${f' + i + ' ? sql`and a' + i + '` : sql``}'
    );
    return 'sql`select 1 where true ' + choices.join(' ') + '`;';
}

/** A typer that answers from a function of the statement's text, whitespace collapsed */
export function fakeTyper(
    answer: (text: string) => StatementResult
): Typer & { seen: string[] } {
    const seen: string[] = [];
    return {
        seen,
        statement(text) {
            const normal = text.replaceAll(/\s+/g, ' ').trim();
            seen.push(normal);
            return Promise.resolve(answer(normal));
        }
    };
}

export const ok = (
    columns: Record<string, string>,
    params: string[] = [],
    cardinality: Cardinality = 'many',
    decodedBy: Driver[] = drivers
): StatementTypes => ({
    ok: true,
    columns: Object.entries(columns).map(([name, type]) => ({ name, type })),
    params,
    cardinality,
    drivers: decodedBy
});
