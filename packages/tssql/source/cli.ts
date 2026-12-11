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

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' } }
});
const [command, rootDir, outDir, ...rest] = positionals;

if (values.help) {
    process.stdout.write(USAGE);
} else if (command !== 'strip' || !rootDir || !outDir || rest.length > 0) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
} else {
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
