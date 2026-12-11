import { type Query } from 'tssql';
export interface User {
    id: number;
    name: string;
}
export declare function activeUsers(active: boolean): Query<User>;
export declare function loadFormat(): Promise<typeof import('./format.js')>;
