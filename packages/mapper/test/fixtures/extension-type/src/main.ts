import type { RowOf } from 'tssql';
import { emails } from './queries.tssql';

export const email = (row: RowOf<ReturnType<typeof emails>>): string =>
    row.email;
