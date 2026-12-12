import type { RowOf } from 'tssql';
import { getUser } from './queries.tssql';

declare const user: RowOf<ReturnType<typeof getUser>>;
export const id: number = user.id;
