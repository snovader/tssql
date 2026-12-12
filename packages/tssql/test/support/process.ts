// Runs Node and other commands as a user would, in a process of their own

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** The package's directory */
export const packageDirectory: string = join(import.meta.dirname, '../..');

/**
 * The tsc of the workspace's pinned `typescript`, found through the package
 * itself: Yarn's pnpm linker writes no node_modules/.bin
 */
export const tscBin: string = join(
    dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
    'bin/tsc'
);

/** The directory of a fixture */
export function fixture(name: string): string {
    return join(packageDirectory, 'test/fixtures', name);
}

export interface Ran {
    status: number | null;
    stdout: string;
    stderr: string;
}

/** Runs a command and waits for it */
export function run(
    command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): Ran {
    const { status, stdout, stderr } = spawnSync(command, args, {
        cwd: options.cwd ?? packageDirectory,
        env: { ...process.env, ...options.env },
        encoding: 'utf8'
    });
    return { status, stdout, stderr };
}

/** Runs this Node with the arguments */
export function node(
    args: string[],
    options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): Ran {
    // Without the test runner's options, such as its own --test flags
    return run(process.execPath, args, {
        ...options,
        env: {
            NODE_OPTIONS: undefined,
            NODE_TEST_CONTEXT: undefined,
            ...options.env
        }
    });
}

/** A new, empty directory, and a function that removes it */
export function temporaryDirectory(): { path: string; remove(): void } {
    const path = mkdtempSync(join(tmpdir(), 'tssql-'));
    return {
        path,
        remove() {
            rmSync(path, { recursive: true, force: true });
        }
    };
}

/** What the fixture app prints: the query of `activeUsers(true)` */
export const APP_OUTPUT = `${JSON.stringify({
    text: 'select id, name from users where active = $1',
    values: [true]
})}\n`;

/** Throws with the command's output unless it succeeded, for setup that must */
export function succeeded(ran: Ran, what: string): void {
    if (ran.status !== 0) {
        throw new Error(
            `${what} failed with ${ran.status}:\n${ran.stdout}${ran.stderr}`
        );
    }
}
