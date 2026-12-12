// What each statement's cardinality lets it be run with, and what that returns
import { none, one, oneOrNull, run, type Queryable } from 'tssql/pg';
import {
    createUser,
    posts,
    renameUser,
    touch,
    userById,
    userCount,
    usersBy
} from './queries.tssql';

export async function allowed(client: Queryable): Promise<void> {
    const user: { id: number; name: string } | null = await oneOrNull(
        client,
        userById(1)
    );
    const count: { n: number } = await one(client, userCount());
    const created: { id: number } = await one(client, createUser('a'));
    const all: Array<{ id: number; title: string }> = await run(
        client,
        posts()
    );
    const some: Array<{ id: number }> = await run(client, usersBy(1));
    const touched: { id: number } | null = await oneOrNull(
        client,
        touch(1, true)
    );
    await none(client, renameUser(1, 'b'));
    console.log(user, count, created, all, some, touched);
}

export async function refused(client: Queryable): Promise<void> {
    // @ts-expect-error -- a key pins at most one row, which may be none
    await one(client, userById(1));
    // @ts-expect-error -- at most one row may be null
    const user: { id: number; name: string } = await oneOrNull(
        client,
        userById(1)
    );
    // @ts-expect-error -- any number of rows
    await oneOrNull(client, posts());
    // @ts-expect-error -- the variant without WHERE returns any number of rows
    await oneOrNull(client, usersBy(1));
    // @ts-expect-error -- the variant without RETURNING returns none
    await one(client, touch(1, false));
    // @ts-expect-error -- an UPDATE without RETURNING has no row to return
    await one(client, renameUser(1, 'b'));
    // @ts-expect-error -- a query of rows isn't run for none
    await none(client, userCount());
    console.log(user);
}
