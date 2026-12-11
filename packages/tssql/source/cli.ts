#!/usr/bin/env node
// `tssql strip <rootDir> <outDir>`: the JavaScript of a library's `.tssql`
// files, beside what tsc emits

import { parseArgs } from 'node:util';
import { stripDirectory } from './strip.ts';

const USAGE = `Usage: tssql strip <rootDir> <outDir>

Writes the JavaScript of each .tssql file under rootDir to the same path under
outDir, with .js for .tssql, as tsc writes that of .ts files. Run it after tsc,
with tsc's rootDir and outDir:

    tsc && tssql strip src dist
`;

await main();

async function main(): Promise<void> {
    let args: Arguments;
    try {
        args = parse();
    } catch (error) {
        process.stderr.write(`tssql: ${(error as Error).message}\n\n${USAGE}`);
        process.exitCode = 2;
        return;
    }
    const [command, rootDir, outDir, ...rest] = args.positionals;
    if (args.help) {
        process.stdout.write(USAGE);
        return;
    }
    if (command !== 'strip' || !rootDir || !outDir || rest.length > 0) {
        process.stderr.write(USAGE);
        process.exitCode = 2;
        return;
    }
    try {
        const files = await stripDirectory(rootDir, outDir);
        if (files.length === 0) {
            process.stderr.write(`tssql: no .tssql files under ${rootDir}\n`);
        }
    } catch (error) {
        process.stderr.write(`tssql: ${(error as Error).message}\n`);
        process.exitCode = 1;
    }
}

interface Arguments {
    help: boolean;
    positionals: string[];
}

/** The arguments, or an error for an unknown option */
function parse(): Arguments {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { help: { type: 'boolean', short: 'h' } }
    });
    return { help: values.help === true, positionals };
}
