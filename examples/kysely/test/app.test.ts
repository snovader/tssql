// The example as its user runs it: `yarn start` prints what the app found,
// and the rows that come back hold values of the types that the mapper gave
// them. `yarn test` runs this file with `--import tssql/register`, which
// loads the `.tssql` files that it imports.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'hypotes';
import { execute, one, oneOrNull } from 'tssql/kysely';
import { openDatabase, type Database } from '../src/database.ts';
import { createPost, publishPost, searchPosts } from '../src/posts.tssql';
import type { PostStatus, Role } from '../src/schema.tssql';
import { authorStats, createUser } from '../src/users.tssql';

const example = join(import.meta.dirname, '..');

let db: Database;

beforeEach(async () => {
    db = await openDatabase();
});

afterEach(() => db.destroy());

it('prints the report, as `yarn start` does', () => {
    const { status, stdout, stderr } = spawnSync(
        process.execPath,
        ['--import', 'tssql/register', 'src/main.ts'],
        { cwd: example, encoding: 'utf8' }
    );

    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({
        author: 'Ada',
        found: 'Brian',
        feed: ['Fragments', 'Hello'],
        tagged: ['Fragments'],
        body: 'About Fragments.',
        stats: [{ name: 'Ada', published: 2 }]
    });
    expect(status).toBe(0);
});

it('decodes each column to the type that the mapper inferred', async () => {
    const user = await one(db, createUser('Ada', 'ada@example.com', 'author'));
    const post = await one(db, createPost(user.id, 'Hello', null, ['intro']));
    const published = await oneOrNull(db, publishPost(post.id));
    const [stats] = await execute(db, authorStats());

    // Each annotation is what tsc checks the row's column against; the
    // assertion, what PGlite decoded
    const createdAt: Date = user.created_at;
    const publishedAt: Date | null | undefined = published?.published_at;
    const count: number = stats.published;
    const role: Role = user.role;
    const status: PostStatus | undefined = published?.status;
    expect(createdAt).toBeInstanceOf(Date);
    expect(publishedAt).toBeInstanceOf(Date);
    expect(count).toBe(1);
    expect(role).toBe('author');
    expect(status).toBe('published');
});

it('returns the columns of the variant that ran', async () => {
    const user = await one(db, createUser('Ada', 'ada@example.com', 'author'));
    const post = await one(db, createPost(user.id, 'Hello', 'Hi.', []));
    await oneOrNull(db, publishPost(post.id));

    const [brief] = await execute(db, searchPosts({}));
    const [full] = await execute(db, searchPosts({ withBody: true }));

    expect(Object.keys(brief)).toEqual(['id', 'title', 'tags', 'published_at']);
    expect('body' in full ? full.body : undefined).toBe('Hi.');
});

it('finds nothing where no row matches: an empty list or null, not an error', async () => {
    expect(await execute(db, searchPosts({ tag: 'nothing' }))).toEqual([]);
    expect(await oneOrNull(db, publishPost(1))).toBeNull();
});
