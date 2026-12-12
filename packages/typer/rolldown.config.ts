import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'rolldown';
import packageJson from './package.json' with { type: 'json' };

/** The SQL parser and PGlite, which the package's users install, and which stay imports */
const EXTERNAL: string[] = [
    ...Object.keys(packageJson.dependencies),
    ...Object.keys(packageJson.peerDependencies)
];

/** Whether an import names one of the external packages, or a subpath of one */
function isExternal(id: string): boolean {
    return EXTERNAL.some(name => id === name || id.startsWith(`${name}/`));
}

/**
 * Writes `builtins.json` into `dist/`, where the catalog reads it, relative
 * to the module that reads it, the first time that a statement is typed
 */
function builtins(): Plugin {
    return {
        name: 'builtins',
        generateBundle() {
            this.emitFile({
                type: 'asset',
                fileName: 'builtins.json',
                source: readFileSync(
                    join(import.meta.dirname, 'source/builtins.json')
                )
            });
        }
    };
}

/**
 * Bundles each of the package's entry points into a module in `dist/`, as
 * it's published, with `builtins.json` beside them. What they load with
 * `import()` stays in chunks of its own, so that importing `@tssql/typer`
 * still never loads PGlite. tsc writes the declarations beside them, with
 * `tsconfig.dist.json`.
 */
export default defineConfig({
    input: {
        index: join(import.meta.dirname, 'source/index.ts'),
        pglite: join(import.meta.dirname, 'source/pglite.ts'),
        render: join(import.meta.dirname, 'source/render.ts')
    },
    platform: 'node',
    external: isExternal,
    plugins: [builtins()],
    output: {
        dir: join(import.meta.dirname, 'dist'),
        format: 'esm',
        // Empties it first, as `rm -rf dist` would, which Yarn's shell runs
        // from the system, and Windows doesn't have
        cleanDir: true
    }
});
