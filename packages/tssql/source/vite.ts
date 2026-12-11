// Vite: compiles `.tssql` files as the TypeScript that they are, in the dev
// server and in builds. `plugins: [tssql()]` in vite.config.ts.

import { transformWithOxc, type Plugin } from 'vite';

/** A `.tssql` module's id, which may carry a query, such as `?v=…` */
const TSSQL = /\.tssql(?:$|\?)/;

export function tssql(): Plugin {
    return {
        name: 'tssql',
        // Before Vite's own transforms, which see JavaScript in its place
        enforce: 'pre',
        transform: {
            filter: { id: TSSQL },
            async handler(code, id) {
                const [path = id] = id.split('?');
                const { code: js, map } = await transformWithOxc(code, path, {
                    lang: 'ts'
                });
                return { code: js, map };
            }
        }
    };
}
