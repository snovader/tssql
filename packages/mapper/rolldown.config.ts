import { join } from 'node:path';
import { defineConfig } from 'rolldown';
import packageJson from './package.json' with { type: 'json' };

/**
 * The typer, the parsers, PGlite and the database client, which install with
 * the package, and which stay imports: some load native or WebAssembly code
 * from beside their own modules
 */
const EXTERNAL: string[] = Object.keys(packageJson.dependencies);

/** Whether an import names one of the external packages, or a subpath of one */
function isExternal(id: string): boolean {
    return EXTERNAL.some(name => id === name || id.startsWith(`${name}/`));
}

/**
 * Bundles the package's entry point and the process that TypeScript starts
 * into modules in `dist/`, as they're published. What the mapper loads with
 * `import()` stays in chunks of its own, so that the process still answers
 * `initialize` before it loads a typer. tsc writes the declarations beside
 * them, with `tsconfig.dist.json`.
 */
export default defineConfig({
    input: {
        index: join(import.meta.dirname, 'source/index.ts'),
        main: join(import.meta.dirname, 'source/main.ts')
    },
    platform: 'node',
    external: isExternal,
    output: {
        dir: join(import.meta.dirname, 'dist'),
        format: 'esm',
        // Empties it first, as `rm -rf dist` would, which Yarn's shell runs
        // from the system, and Windows doesn't have
        cleanDir: true
    }
});
