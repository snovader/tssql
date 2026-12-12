// The typer's types as TypeScript source text, for each driver.
import { describe, expect, it } from 'hypotes';
import { columnType, inputType, outputType, paramType, type Driver } from '../source/render.ts';
import { Schema, type Typed } from '../source/typer.ts';

const schemaSql = `
    create type mood as enum ('happy', 'sad', 'it''s "fine"');
    create domain email as text;
    create domain moods as mood[];
    create type place as (lat float8, lon float8);
    create table t (
        id int8 primary key,
        mood mood not null,
        moods mood[],
        email email,
        many moods,
        span interval,
        during tstzrange not null,
        slots int4multirange,
        doc jsonb,
        docs json[],
        home place,
        names text[] not null,
        price numeric not null,
        at timestamptz not null,
        spot point
    );`;

async function typed(sql: string): Promise<Typed> {
    const schema = await Schema.load([{ file: 'schema.sql', sql: schemaSql }]);
    const typing = schema.type(sql);
    if (typing.kind !== 'typed') {
        throw new Error(`expected types, got ${JSON.stringify(typing)}`);
    }
    return typing;
}

const row = async (driver: Driver): Promise<Record<string, string>> =>
    Object.fromEntries(
        (await typed('select * from t')).columns.map(c => [c.name, columnType(c, driver)])
    );

describe('rendering', () => {
    it("a row as node-postgres decodes it: arrays of the schema's own types stay text", async () => {
        expect(await row('pg')).toEqual({
            id: 'string',
            mood: '"happy" | "sad" | "it\'s \\"fine\\""',
            moods: 'string | null',
            email: 'string | null',
            many: 'string | null',
            span: '{ years?: number; months?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number } | null',
            during: 'string',
            slots: 'string | null',
            doc: 'unknown | null',
            docs: 'unknown[] | null',
            home: 'string | null',
            names: 'string[]',
            price: 'string',
            at: 'Date',
            spot: '{ x: number; y: number } | null'
        });
    });

    it('a row as postgres.js decodes it: every array parsed', async () => {
        expect(await row('postgres')).toMatchObject({
            id: 'string',
            moods: '("happy" | "sad" | "it\'s \\"fine\\"")[] | null',
            many: '("happy" | "sad" | "it\'s \\"fine\\"")[] | null',
            span: 'string | null',
            spot: 'string | null'
        });
    });

    it('a row as PGlite decodes it: an int8 is a number', async () => {
        expect(await row('pglite')).toMatchObject({
            id: 'number',
            moods: 'string | null',
            span: 'string | null'
        });
    });

    it('parameters as every driver accepts them, nullable where the statement lets them be', async () => {
        const { params } = await typed(
            'update t set mood = $1, moods = $2, email = $3, span = $4, doc = $5, names = $6, price = $7, at = $8, during = $9 where id = $10'
        );
        expect(params.map(paramType)).toEqual([
            '"happy" | "sad" | "it\'s \\"fine\\""',
            'readonly ("happy" | "sad" | "it\'s \\"fine\\"")[] | null',
            'string | null',
            'string | null',
            'unknown | null',
            'readonly string[]',
            'number | string',
            'Date | string',
            'string',
            'number | bigint | string'
        ]);
    });

    it('JSON built in the statement as its shape, the same for every driver', async () => {
        const { columns } = await typed(
            "select json_build_object('id', id, 'home', home, 'at', at) as built, doc from t"
        );
        const shape =
            '{ id: number; home: { lat: number | "NaN" | "Infinity" | "-Infinity" | null; lon: number | "NaN" | "Infinity" | "-Infinity" | null } | null; at: string }';
        for (const driver of ['pg', 'postgres', 'pglite'] as const) {
            expect(columns.map(c => columnType(c, driver))).toEqual([shape, 'unknown | null']);
        }
    });

    it('a type with no data as unknown, and one it has no name for as a string', () => {
        expect(outputType(undefined, 'pg')).toBe('unknown');
        expect(inputType(undefined)).toBe('unknown');
        const opaque = { name: 'geometry', schema: 'public', kind: 'base', category: 'U' } as const;
        expect(outputType(opaque, 'pg')).toBe('string');
        expect(inputType(opaque)).toBe('string');
        expect(outputType({ name: 'e', schema: 'public', kind: 'enum', category: 'E' }, 'pg')).toBe(
            'string'
        );
    });
});
