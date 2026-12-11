// Prints a query from a `.tssql` file, or where a function in one threw

import { activeUsers, fail } from './queries.tssql';

if (process.argv.includes('--fail')) {
    try {
        fail('on purpose');
    } catch (error) {
        console.log((error as Error).stack?.split('\n')[1]?.trim());
    }
} else {
    const { text, values } = activeUsers(true);
    console.log(JSON.stringify({ text, values }));
}
