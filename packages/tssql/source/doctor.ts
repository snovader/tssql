// `tssql doctor`: what keeps the content mapper from typing a project's
// `.tssql` files, and how to fix it. A mapper that doesn't load can't say why,
// and TypeScript says it in a way that's easy to miss: TS2307 on each import
// of a `.tssql` file, with the cause on tsconfig.json, last in tsc's output
// and only among an editor's problems. A mapper that dies is TS18069, with
// what it wrote to stderr dropped. This looks where TypeScript looks, starts
// the mapper as TypeScript does, and names each problem with the message that
// TypeScript gives for it. docs/research/setup-failures.md has the
// measurements behind each check.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
    probeMapper,
    type Failure,
    type MapperProblem
} from './mapper-probe.ts';
import { parseJsonc, readTsConfig, type TsConfig } from './tsconfig.ts';

export const MAPPER = '@tssql/mapper';

export interface Finding {
    /** An error keeps `.tssql` files from being typed; a warning, in some setups */
    level: 'error' | 'warning';
    /** What's wrong, and what TypeScript says about it */
    message: string;
    /** What to do about it */
    fix: string;
    /** What the mapper's process wrote to stderr, for a mapper that doesn't run */
    output?: string;
}

export interface Diagnosis {
    /** The tsconfig.json that was checked */
    config: string;
    findings: Finding[];
    /** The mapper, where it started */
    started?: { directory: string; version: string; node: string };
}

export interface DoctorOptions {
    /** Paths in messages are relative to it; by default the working directory */
    cwd?: string;
    /** How long to wait for each answer of the mapper, in milliseconds */
    timeout?: number;
}

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** What the checks share: the project, and how its paths are shown */
interface Context {
    /** The project's tsconfig.json */
    file: string;
    config: TsConfig;
    /** The folder of the package that holds the project, which an editor opens */
    packageRoot: string;
    manager: PackageManager | undefined;
    show: Show;
}

/** The mapper as the project names it and the package manager installed it */
interface Mapper {
    entry: Record<string, unknown>;
    /** The config that lists the entry: the project's, or one that it extends */
    declaring: string;
    /** The package's directory, as node_modules has it: a link, where the package manager links */
    directory: string;
    /** The node_modules that holds it */
    nodeModules: string;
    manifest: Manifest;
    exec: string[];
}

interface Manifest {
    version?: string;
    engines?: { node?: string };
    typescript?: { contentMapper?: { exec?: unknown } };
}

/**
 * Checks the project of a tsconfig.json, or of a directory that has one.
 * Never throws for what it finds: each problem is a finding.
 */
export async function diagnose(
    project: string,
    options: DoctorOptions = {}
): Promise<Diagnosis> {
    const show = new Show(options.cwd ?? process.cwd());
    const file = configFile(resolve(show.cwd, project));
    const diagnosis: Diagnosis = { config: show.path(file), findings: [] };
    const { findings } = diagnosis;

    const config = readConfig(file, show, findings);
    if (!config) {
        return diagnosis;
    }
    const packageRoot = dirname(nearest('package.json', dirname(file)) ?? file);
    const context: Context = {
        file,
        config,
        packageRoot,
        manager: packageManager(packageRoot),
        show
    };

    const mapper = findMapper(context, findings);
    if (!mapper) {
        return diagnosis;
    }
    findings.push(
        ...outsidePackage(context, mapper),
        ...withoutRunExternalCode(context),
        ...turnedOffInVsCode(context),
        ...moduleFormat(context)
    );

    const node = nodeOnPath(mapper.directory);
    const probed = await probeMapper({
        exec: mapper.exec,
        directory: mapper.directory,
        configFile: file,
        options: mapper.entry.options,
        timeout: options.timeout ?? 10_000
    });
    if (probed.ok) {
        diagnosis.started = {
            directory: show.path(mapper.directory),
            version: mapper.manifest.version ?? 'unknown',
            node: node ?? 'unknown'
        };
        const config = show.path(mapper.declaring);
        findings.push(
            ...probed.problems.map(problem => notTyping(problem, config))
        );
    } else {
        findings.push(notRunning(probed, mapper, node));
    }
    return diagnosis;
}

/** Paths as the user's shell would name them, relative to its working directory */
class Show {
    readonly cwd: string;

    constructor(cwd: string) {
        this.cwd = cwd;
    }

    path(to: string): string {
        return relative(this.cwd, to) || '.';
    }

    /** A folder's path, which ends with a slash, and starts with `./` where it would start with a name */
    folder(to: string): string {
        const path = this.path(to);
        const dotted =
            path === '.' || path === '..' || path.startsWith(`..${sep}`)
                ? path
                : `.${sep}${path}`;
        return `${dotted}${sep}`;
    }
}

/** The config a path names: the file itself, or a directory's tsconfig.json */
function configFile(path: string): string {
    return existsSync(path) && statSync(path).isDirectory()
        ? join(path, 'tsconfig.json')
        : path;
}

function readConfig(
    file: string,
    show: Show,
    findings: Finding[]
): TsConfig | undefined {
    if (!existsSync(file)) {
        findings.push({
            level: 'error',
            message: `There is no ${show.path(file)}.`,
            fix: "Run tssql doctor in the project's folder, or name its config: tssql doctor path/to/tsconfig.json."
        });
        return undefined;
    }
    try {
        return readTsConfig(file);
    } catch (error) {
        findings.push({
            level: 'error',
            message: `The project's config can't be read: ${(error as Error).message}.`,
            fix: 'Fix the config; tsc reports the same problem.'
        });
        return undefined;
    }
}

/** The project's entry for the mapper, and its package, found as TypeScript finds it */
function findMapper(context: Context, findings: Finding[]): Mapper | undefined {
    const { config, show } = context;
    const entry = config.contentMappers?.entries.find(
        candidate => isObject(candidate) && candidate.package === MAPPER
    );
    if (!isObject(entry)) {
        findings.push(notConfigured(show.path(context.file)));
        return undefined;
    }

    // TypeScript resolves the package from the config that declares the
    // entry, which may be one that the project's config extends
    const declaring = config.contentMappers?.file ?? context.file;
    const manifestFile = nearest(
        join('node_modules', MAPPER, 'package.json'),
        dirname(declaring)
    );
    if (!manifestFile) {
        findings.push(notInstalled(context, declaring));
        return undefined;
    }

    const directory = dirname(manifestFile);
    const manifest = (readJson(manifestFile) ?? {}) as Manifest;
    const exec = manifest.typescript?.contentMapper?.exec;
    if (!Array.isArray(exec) || !exec.every(part => typeof part === 'string')) {
        findings.push({
            level: 'error',
            message: `${show.folder(directory)} is no content mapper: its package.json has no "typescript.contentMapper.exec".`,
            fix: `Reinstall ${MAPPER}.`
        });
        return undefined;
    }
    return {
        entry,
        declaring,
        directory,
        nodeModules: dirname(dirname(directory)),
        manifest,
        exec
    };
}

function notConfigured(config: string): Finding {
    return {
        level: 'error',
        message: `${config} names no content mapper for .tssql files. TypeScript reports TS2307, "Cannot find module", on each import of a .tssql file, and nothing that says why.`,
        fix: `Add { "package": "${MAPPER}", "options": { "schema": "<your schema files>" } } to "contentMappers" in ${config}.`
    };
}

function notInstalled(
    { file, manager, show }: Context,
    declaring: string
): Finding {
    const install = {
        npm: `npm install --save-dev ${MAPPER}`,
        pnpm: `pnpm add --save-dev ${MAPPER}`,
        yarn: `yarn add --dev ${MAPPER}`,
        bun: `bun add --dev ${MAPPER}`
    }[manager ?? 'npm'];
    const message = `${MAPPER} isn't installed where TypeScript looks for it: in a node_modules in ${show.folder(dirname(declaring))} or a folder above it. TypeScript reports TS18075, "could not be resolved", on ${show.path(declaring)}, after TS2307 on each import of a .tssql file.`;
    if (declaring === file) {
        return {
            level: 'error',
            message,
            fix: `Install it in the project: ${install}.`
        };
    }
    return {
        level: 'error',
        message,
        fix: `Install it where ${show.path(declaring)}, which declares contentMappers, finds it, or move contentMappers into ${show.path(file)}.`
    };
}

/** A mapper that an editor opened on the package's own folder can't load */
function outsidePackage(
    { packageRoot, manager, show }: Context,
    mapper: Mapper
): Finding[] {
    const nodeModules = mapper.nodeModules;
    const to = relative(packageRoot, nodeModules);
    if (!to.startsWith('..') && !isAbsolute(to)) {
        return [];
    }
    const own = {
        npm: 'with npm, set install-strategy=linked in the .npmrc beside package-lock.json, and run npm install',
        pnpm: `with pnpm, list ${MAPPER} in this package's devDependencies, without node-linker=hoisted`,
        yarn: 'with Yarn, set nodeLinker: pnpm in .yarnrc.yml, or "installConfig": { "hoistingLimits": "workspaces" } in this package\'s package.json, and run yarn install',
        bun: `with bun, list ${MAPPER} in this package's devDependencies`
    };
    const ways = manager
        ? own[manager]
        : [own.npm, own.pnpm, own.yarn].join('; ');
    const folder = show.folder(packageRoot);
    return [
        {
            level: 'warning',
            message: `${MAPPER} is installed in ${show.folder(nodeModules)}, above the folder of this package (${folder}). tsc finds it, but an editor opened on ${folder} alone doesn't load it: the language server loads a content mapper only from a node_modules inside an open folder. It reports TS18124, "outside the open workspace", on tsconfig.json, and TS2307 on each import of a .tssql file.`,
            fix: `Open ${show.folder(dirname(nodeModules))} in the editor, or install the mapper in this package's own node_modules: ${ways}.`
        }
    ];
}

/** The scripts of the package that run tsc or tsrs on the project without --runExternalCode */
function withoutRunExternalCode({ file, packageRoot }: Context): Finding[] {
    const scripts = readJson(join(packageRoot, 'package.json'))?.scripts;
    if (!isObject(scripts)) {
        return [];
    }
    const findings: Finding[] = [];
    for (const [name, script] of Object.entries(scripts)) {
        const commands =
            typeof script === 'string' ? script.split(/&&|\|\||[;|]/) : [];
        for (const command of commands.map(c => c.trim())) {
            if (
                !checksWithoutMappers(command.split(/\s+/), packageRoot, file)
            ) {
                continue;
            }
            findings.push({
                level: 'error',
                message: `The script "${name}" runs \`${command}\`, without --runExternalCode, which TypeScript needs to run a content mapper. It reports TS2307 on each import of a .tssql file, and TS18068, "Content mappers require the '--runExternalCode' command line flag", last.`,
                fix: `Add --runExternalCode to the command in "${name}".`
            });
        }
    }
    return findings;
}

/** Whether a command runs tsc or tsrs on the project of `file`, without running content mappers */
function checksWithoutMappers(
    words: string[],
    cwd: string,
    file: string
): boolean {
    const at = words.findIndex(word => /(?:^|\/)(?:tsc|tsrs)$/.test(word));
    const args = words.slice(at + 1);
    // TypeScript reads its flags in any case, as `--runexternalcode`
    const flags = args.map(arg => arg.toLowerCase());
    // Not TypeScript, with the flag, or in a mode that checks nothing
    if (
        at === -1 ||
        flags.some(flag =>
            /^--?(?:runexternalcode|lsp|api|version|v|help|h|init|showconfig)$/.test(
                flag
            )
        )
    ) {
        return false;
    }

    // The project of -p, the projects that -b names, or the config in the
    // folder that the script runs in
    const projectAt = flags.findIndex(
        flag => flag === '-p' || flag === '--project'
    );
    const build = flags.includes('-b') || flags.includes('--build');
    let projects = projectAt === -1 ? [] : [args[projectAt + 1] ?? '.'];
    if (build) {
        projects = args.filter(arg => !arg.startsWith('-'));
    }
    if (projects.length === 0) {
        projects = ['.'];
    }
    return projects.some(project => configFile(resolve(cwd, project)) === file);
}

/**
 * VS Code's settings, in the package's folder or a folder above it, that turn
 * content mappers off: an error in the package's own folder, and a warning
 * above it
 */
function turnedOffInVsCode({ packageRoot, show }: Context): Finding[] {
    const findings: Finding[] = [];
    for (const directory of ancestors(packageRoot)) {
        const settings = join(directory, '.vscode', 'settings.json');
        if (readJson(settings)?.['js/ts.contentMappers.enabled'] !== false) {
            continue;
        }
        // The settings of a folder above apply only where VS Code has that
        // folder open, as a mapper above the package loads only there
        findings.push({
            level: directory === packageRoot ? 'error' : 'warning',
            message: `${show.path(settings)} sets "js/ts.contentMappers.enabled" to false, so VS Code opened on ${show.folder(directory)} runs no content mapper: it reports TS18068, "Content mappers require the '--runExternalCode' command line flag", on tsconfig.json, and TS2307 on each import of a .tssql file.`,
            fix: `Remove the setting from ${show.path(settings)}. VS Code runs content mappers only in a trusted workspace, too.`
        });
    }
    return findings;
}

/** Declarations written into a package of another module format than the .tssql files' */
function moduleFormat({ config, file, show }: Context): Finding[] {
    const { declaration, composite, declarationDir, outDir, rootDir } =
        config.compilerOptions;
    const out = declarationDir ?? outDir;
    if (!(declaration || composite) || !out) {
        return [];
    }
    const sourcePackage = nearest('package.json', rootDir ?? dirname(file));
    const outPackage = nearest('package.json', out);
    const source = moduleType(sourcePackage);
    const output = moduleType(outPackage);
    if (source === output) {
        return [];
    }

    const describe = (
        type: 'module' | 'commonjs',
        packageJson: string | undefined
    ): string =>
        `${type === 'module' ? 'ES modules' : 'CommonJS'}, ${packageJson ? `as ${show.path(packageJson)} says` : 'as no package.json says otherwise'}`;
    return [
        {
            level: 'error',
            message: `The .tssql files are ${describe(source, sourcePackage)}, and their declarations go to ${show.folder(out)}, where they would be ${describe(output, outPackage)}. TypeScript reports TS18125, "whose module format does not match declaration output", on each .tssql file.`,
            fix: `Give ${show.folder(out)} a package.json with "type": "${source}", or write the declarations inside the package of the .tssql files.`
        }
    ];
}

function moduleType(packageJson: string | undefined): 'module' | 'commonjs' {
    return packageJson && readJson(packageJson)?.type === 'module'
        ? 'module'
        : 'commonjs';
}

/** What a mapper that runs says of the project: an option it refuses, or why it types no statement */
function notTyping(
    { about, code, message }: MapperProblem,
    config: string
): Finding {
    const said = /[.!?]$/.test(message) ? message : `${message}.`;
    const entry = `the ${MAPPER} entry of "contentMappers" in ${config}`;
    if (about === 'options') {
        return {
            level: 'error',
            message: `${MAPPER} refuses an option of its entry in ${config}: ${said} TypeScript reports tssql${code} on ${config}, or only what follows from it on the .tssql files.`,
            fix: `Correct the option in ${entry}. The mapper's README lists the options.`
        };
    }
    return {
        level: 'error',
        message: `${MAPPER} runs, but can't type the project's statements: ${said} TypeScript reports tssql${code} on each .tssql file that has a statement.`,
        fix: `Fix what the message names: the options in ${entry}, the schema files, or the database.`
    };
}

function notRunning(
    {
        failure,
        reason,
        stderr
    }: { failure: Failure; reason: string; stderr: string },
    mapper: Mapper,
    node: string | undefined
): Finding {
    return {
        level: 'error',
        message: `${MAPPER} doesn't run. ${reason} TypeScript reports TS18069, "The content mapper process failed", on each .tssql file${stderr.trim() ? ', and drops what the process wrote to stderr:' : '.'}`,
        output: stderr,
        fix: node
            ? fixFor(failure, node, mapper.manifest.engines?.node)
            : 'Install Node.js, so that `node` is on the PATH of the program that runs TypeScript.'
    };
}

/** What to do about a mapper that `node` starts, by how it fails */
function fixFor(
    failure: Failure,
    node: string,
    engines: string | undefined
): string {
    const versions = `\`node\` on PATH is ${node}${engines ? `, and the mapper's package names Node ${engines}` : ''}.`;
    switch (failure) {
        case 'start':
        case 'exit':
            return `If Node can't run the mapper, put a Node that it supports first on the PATH. ${versions} An editor may run the mapper on a Node of its own, which this doesn't check.`;
        case 'timeout':
            return `If the project is on a database URL, check that the database answers: the mapper connects to it. Run tssql doctor with TSSQL_DEBUG=1 to see what the mapper logs. ${versions}`;
        case 'refused':
            return `Install the same version of tssql and ${MAPPER}: the doctor speaks the mapper's protocol as its own version knows it.`;
    }
}

/** The version and path of the Node that the command `node` starts, from a directory, as TypeScript starts it */
function nodeOnPath(cwd: string): string | undefined {
    const ran = spawnSync(
        'node',
        ['-p', 'process.version + " (" + process.execPath + ")"'],
        {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, NODE_OPTIONS: undefined }
        }
    );
    return ran.status === 0 ? ran.stdout.trim() : undefined;
}

/** The package manager whose lockfile is nearest the package */
function packageManager(from: string): PackageManager | undefined {
    const lockfiles: Array<[string, PackageManager]> = [
        ['pnpm-lock.yaml', 'pnpm'],
        ['yarn.lock', 'yarn'],
        ['package-lock.json', 'npm'],
        ['bun.lock', 'bun'],
        ['bun.lockb', 'bun']
    ];
    for (const directory of ancestors(from)) {
        const found = lockfiles.find(([lockfile]) =>
            existsSync(join(directory, lockfile))
        );
        if (found) {
            return found[1];
        }
    }
    return undefined;
}

/**
 * The nearest file at a path relative to a directory or one above it, as
 * TypeScript looks for packages: without following links, since the language
 * server judges where a node_modules is by its own path
 */
function nearest(path: string, from: string): string | undefined {
    for (const directory of ancestors(from)) {
        if (existsSync(join(directory, path))) {
            return join(directory, path);
        }
    }
    return undefined;
}

/** A directory, and each directory above it */
function* ancestors(directory: string): Generator<string> {
    for (let current = directory; ; current = dirname(current)) {
        yield current;
        if (dirname(current) === current) {
            return;
        }
    }
}

function readJson(file: string): Record<string, unknown> | undefined {
    try {
        const value = parseJsonc(readFileSync(file, 'utf8'));
        return isObject(value) ? value : undefined;
    } catch {
        // Missing, or not JSON: as for TypeScript, there's nothing there
        return undefined;
    }
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
