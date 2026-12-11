// A load hook that changes the TypeScript of `.tssql` files that the next
// hook loads, as a hook that serves source from elsewhere would. Registered
// before tssql/register, it runs after it, through tssql's `nextLoad`.

import { registerHooks } from 'node:module';

registerHooks({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (!url.endsWith('.tssql')) {
            return loaded;
        }
        return {
            ...loaded,
            source: String(loaded.source).replace(
                'active = ',
                'active is not distinct from '
            )
        };
    }
});
