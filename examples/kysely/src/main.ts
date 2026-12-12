// Runs the example against an in-memory database and prints what it found:
// `node --import tssql/register src/main.ts`

import { run } from './app.ts';
import { openDatabase } from './database.ts';

const db = await openDatabase();
try {
    console.log(JSON.stringify(await run(db), null, 4));
} finally {
    await db.destroy();
}
