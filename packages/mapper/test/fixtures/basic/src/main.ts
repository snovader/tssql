import type { RowOf } from 'tssql';
import {
    createUser,
    getUser,
    listPosts,
    usersWithLatestPost
} from './queries.tssql';

export type User = RowOf<ReturnType<typeof getUser>>;
export type Post = RowOf<ReturnType<typeof listPosts>>;
export type Latest = RowOf<ReturnType<typeof usersWithLatestPost>>;
export type Created = RowOf<ReturnType<typeof createUser>>;
