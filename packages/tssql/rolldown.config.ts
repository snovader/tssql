import { join } from 'node:path';
import { defineConfig } from 'rolldown';
import packageJson from './package.json' with { type: 'json' };

/** The drivers and bundlers that the package's users install, which stay imports */
const EXTERNAL: string[] = Object.keys(packageJson.peerDependencies);

/** Whether an import names one of the external packages, or a subpath of one */
function isExternal(id: string): boolean {
    return EXTERNAL.some(name => id === name || id.startsWith(`${name}/`));
}

/**
 * Bundles each of the package's entry points into a module in `dist/`, as
 * it's published, with es-module-lexer inside the command's, so that the
 * package has no dependencies. tsc writes the declarations beside them, with
 * `tsconfig.dist.json`.
 */
export default defineConfig({
    input: {
        index: join(import.meta.dirname, 'source/index.ts'),
        kysely: join(import.meta.dirname, 'source/kysely.ts'),
        pg: join(import.meta.dirname, 'source/pg.ts'),
        postgres: join(import.meta.dirname, 'source/postgres.ts'),
        register: join(import.meta.dirname, 'source/register.ts'),
        vite: join(import.meta.dirname, 'source/vite.ts'),
        cli: join(import.meta.dirname, 'source/cli.ts')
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
