#!/usr/bin/env node
// The `tssql` command: `tssql strip <rootDir> <outDir>`, the JavaScript of a
// library's `.tssql` files beside what tsc emits, and `tssql doctor
// [project]`, what keeps the content mapper from typing a project

import { parseArgs } from 'node:util';
import { diagnose, type Diagnosis } from './doctor.ts';
import { stripDirectory } from './strip.ts';

const USAGE = `Usage: tssql strip <rootDir> <outDir>
       tssql doctor [project]

strip   Writes the JavaScript of each .tssql file under rootDir to the same
        path under outDir, with .js for .tssql, as tsc writes that of .ts
        files. Run it after tsc, with tsc's rootDir and outDir:

            tsc && tssql strip src dist

doctor  Says what keeps the content mapper from typing the .tssql files of a
        project, and how to fix it. project is a tsconfig.json, or a folder
        with one; by default the current folder. It starts the mapper as
        TypeScript does. Exits with 1 when it finds an error.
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
    if (args.help) {
        process.stdout.write(USAGE);
        return;
    }
    const [command, ...rest] = args.positionals;
    if (command === 'strip' && rest.length === 2) {
        await strip(rest[0] ?? '', rest[1] ?? '');
    } else if (command === 'doctor' && rest.length <= 1) {
        await doctor(rest[0] ?? '.');
    } else {
        process.stderr.write(USAGE);
        process.exitCode = 2;
    }
}

async function strip(rootDir: string, outDir: string): Promise<void> {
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

async function doctor(project: string): Promise<void> {
    const diagnosis = await diagnose(project);
    process.stdout.write(format(diagnosis));
    if (diagnosis.findings.some(finding => finding.level === 'error')) {
        process.exitCode = 1;
    }
}

/** A diagnosis as the command prints it: each finding, and a summary */
function format({ config, findings, started }: Diagnosis): string {
    const lines = [`tssql doctor: ${config}`, ''];
    if (started) {
        lines.push(
            `@tssql/mapper ${started.version}, in ${started.directory}, runs under node ${started.node}.`,
            ''
        );
    }
    for (const finding of findings) {
        lines.push(`${finding.level}: ${finding.message}`);
        const output = finding.output?.trim();
        if (output) {
            lines.push(...firstLines(output, 15).map(line => `    ${line}`));
        }
        lines.push(`  fix: ${finding.fix}`, '');
    }
    const errors = findings.filter(finding => finding.level === 'error').length;
    const warnings = findings.length - errors;
    lines.push(
        findings.length === 0
            ? 'No problems found.'
            : `${count(errors, 'error')}, ${count(warnings, 'warning')}.`
    );
    return `${lines.join('\n')}\n`;
}

/** The first lines of a process's output, where Node puts the error, and how many it leaves out */
function firstLines(output: string, max: number): string[] {
    const lines = output.split('\n');
    return lines.length > max
        ? [...lines.slice(0, max), `(${lines.length - max} more lines)`]
        : lines;
}

function count(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? '' : 's'}`;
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
