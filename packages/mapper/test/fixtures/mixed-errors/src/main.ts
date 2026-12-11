import type { RowOf } from 'tssql';
import { getPost } from './queries.tssql';

declare const post: RowOf<ReturnType<typeof getPost>>;
export const views: number = post.title;
