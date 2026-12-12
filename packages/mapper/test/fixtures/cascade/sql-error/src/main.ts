import { oneOrNull, type Queryable } from 'tssql/pg';
import { userByEmail, type User } from './users.tssql';

export async function greet(client: Queryable): Promise<string> {
    const user = await oneOrNull(client, userByEmail('ada@example.com'));
    return user ? `${user.name} <${user.email}>` : 'nobody';
}

export const names = (users: User[]): string[] => users.map(u => u.name);
