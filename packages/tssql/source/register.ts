// `node --import tssql/register main.ts`: a `.tssql` file is TypeScript, so
// Node's own type stripping runs it. Its types are for the type checker
// alone; at run time a query is just the `sql` tag.

import { registerHooks, type LoadHookSync } from 'node:module';

const load: LoadHookSync = (url, context, nextLoad) => {
    if (!isTssql(url)) {
        return nextLoad(url, context);
    }
    if (url.includes('/node_modules/')) {
        throw new Error(
            `Node doesn't strip types in node_modules, so it can't run ${url}. ` +
                'A library publishes the JavaScript of its .tssql files, ' +
                'which `tssql strip` writes beside what tsc emits.'
        );
    }
    // Node's own load reads the file, or a hook before this one serves it,
    // and Node strips the types of a module in this format, even under
    // --no-strip-types
    return nextLoad(url, { ...context, format: 'module-typescript' });
};

function isTssql(url: string): boolean {
    return url.startsWith('file:') && new URL(url).pathname.endsWith('.tssql');
}

registerHooks({ load });
