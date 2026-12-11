// Small helpers for tests of the static typer over a schema written inline.
import { Schema, type Typed, type Typing } from '../source/typer.ts';

export function schemaOf(sql: string): Promise<Schema> {
    return Schema.load([{ file: 'schema.sql', sql }]);
}

export function typed(t: Typing): Typed {
    if (t.kind !== 'typed') {
        throw new Error(
            t.kind === 'error' ? t.message : `gave up: ${t.reason}`
        );
    }
    return t;
}

/** Each column's type name, with `?` when it is nullable. */
export function columnsOf(t: Typing): Record<string, string> {
    return Object.fromEntries(
        typed(t).columns.map(c => [
            c.name,
            c.type.name + (c.nullable ? '?' : '')
        ])
    );
}

export async function typesOf(
    schema: string,
    sql: string
): Promise<Record<string, string>> {
    return columnsOf((await schemaOf(schema)).type(sql));
}
