import { one, oneOrNull, run, type Queryable } from 'tssql/pg';
import { postById, titles } from './posts.tssql';
import { createUser, userById } from './users.tssql';

export async function story(client: Queryable): Promise<string[]> {
    const { id } = await one(client, createUser('Ada'));
    const user = await oneOrNull(client, userById(id));
    const post = await oneOrNull(client, postById(1));
    const all = await run(client, titles());
    return [user?.name ?? '', post?.title ?? '', ...all.map(t => t.title)];
}
