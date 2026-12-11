// A Postgres for the drivers to connect to: PGlite, served over a socket on a
// free port, with a table of users

import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

export interface Database {
    /** A connection string for the server */
    url: string;
    close(): Promise<void>;
}

export interface User {
    id: number;
    name: string;
    active: boolean;
}

export async function startDatabase(): Promise<Database> {
    const db = await PGlite.create();
    await db.exec(`
        create table users (id int primary key, name text not null, active boolean not null);
        insert into users values (1, 'ada', true), (2, 'brian', false), (3, 'cleo', true);
    `);
    const server = new PGLiteSocketServer({ db, port: 0, maxConnections: 4 });
    await server.start();
    return {
        url: `postgres://postgres@${server.getServerConn()}/postgres?sslmode=disable`,
        async close() {
            await server.stop();
            await db.close();
        }
    };
}
