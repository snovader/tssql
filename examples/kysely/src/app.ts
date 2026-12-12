// The example's story: an author and a reader, a few posts, and what a reader
// sees of them. Each step runs a query from a `.tssql` file through Kysely,
// and what comes back has the types that the mapper inferred from the
// migrations.

import type { Kysely } from 'kysely';
import { execute } from 'tssql/kysely';
import { createPost, postById, publishPost, searchPosts } from './posts.tssql';
import { one, optional } from './rows.ts';
import { authorStats, createUser, userByEmail } from './users.tssql';

export interface Report {
    author: string;
    found: string | undefined;
    feed: string[];
    tagged: string[];
    body: string | null | undefined;
    stats: Array<{ name: string; published: number }>;
}

const drafts = [
    { title: 'Hello', tags: ['intro'], publish: true },
    { title: 'Fragments', tags: ['sql', 'howto'], publish: true },
    { title: 'Draft', tags: [], publish: false }
];

/**
 * Writes the drafts, and publishes those meant to be. Run in a transaction:
 * `execute` takes a transaction as it takes a `Kysely`.
 */
async function writePosts(
    db: Kysely<unknown>,
    authorId: number
): Promise<number[]> {
    const ids: number[] = [];
    for (const draft of drafts) {
        const body = `About ${draft.title}.`;
        const post = await one(
            db,
            createPost(authorId, draft.title, body, draft.tags)
        );

        if (draft.publish) {
            await one(db, publishPost(post.id));
        }
        ids.push(post.id);
    }
    return ids;
}

export async function run(db: Kysely<unknown>): Promise<Report> {
    const ada = await one(db, createUser('Ada', 'ada@example.com', 'author'));
    await one(db, createUser('Brian', 'brian@example.com', 'reader'));
    const ids = await db.transaction().execute(trx => writePosts(trx, ada.id));

    const found = await optional(db, userByEmail('brian@example.com'));
    const feed = await execute(db, searchPosts({ authorId: ada.id }));
    const tagged = await execute(db, searchPosts({ tag: 'sql' }));
    const post = await optional(db, postById(ids[1]));
    const stats = await execute(db, authorStats());

    return {
        author: ada.name,
        found: found?.name,
        feed: feed.map(p => p.title),
        tagged: tagged.map(p => p.title),
        body: post?.body,
        stats: stats.map(s => ({ name: s.name, published: s.published }))
    };
}
