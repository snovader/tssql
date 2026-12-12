// How many rows a statement returns, from keys and the statement's shape.
import { beforeAll, describe, expect, it } from 'hypotes';
import { Schema } from '../source/typer.ts';
import { shopSchema, suites } from './corpus/index.ts';
import { typed } from './helpers.ts';

describe('cardinality from keys', () => {
    let schema: Schema;
    beforeAll(async () => {
        schema = await Schema.load(shopSchema);
    });

    const cardinality = (sql: string): string => typed(schema.type(sql)).cardinality;

    it('is at most one row where WHERE pins a primary or unique key', () => {
        expect(cardinality('select * from customers where id = $1')).toBe('zero-or-one');
        expect(cardinality('select * from customers where email = $1')).toBe('zero-or-one');
        expect(
            cardinality('select * from order_lines where order_id = $1 and product_id = $2')
        ).toBe('zero-or-one');
        expect(cardinality('select * from order_lines where order_id = $1')).toBe('many');
    });

    it('stays at most one row through joins that follow a foreign key to its key', () => {
        expect(
            cardinality(
                'select o.id, c.name from orders o join customers c on c.id = o.customer_id where o.id = $1'
            )
        ).toBe('zero-or-one');
        expect(
            cardinality(
                'select o.id, l.qty from orders o join order_lines l on l.order_id = o.id where o.id = $1'
            )
        ).toBe('many');
    });

    it('knows aggregates, single-row INSERTs, LIMIT 1 and UPDATE by key', () => {
        expect(cardinality('select count(*) from orders')).toBe('one');
        expect(
            cardinality('insert into customers (email, name) values ($1, $2) returning id')
        ).toBe('one');
        expect(
            cardinality(
                'insert into customers (email, name) values ($1, $2) on conflict do nothing returning id'
            )
        ).toBe('zero-or-one');
        expect(cardinality('select id from orders order by placed_at desc limit 1')).toBe(
            'zero-or-one'
        );
        expect(cardinality('update orders set note = $1 where id = $2 returning id')).toBe(
            'zero-or-one'
        );
        expect(cardinality('update orders set note = $1 where id = $2')).toBe('none');
    });
});

// The suite with seed rows (test/corpus/triggers) holds each answer against the rows Postgres
// returns, which catches a cardinality too narrow. These catch one wider than the triggers and
// rules make it: Postgres skipped no row in these, on PGlite 0.6.3.
describe('cardinality under triggers and rules', () => {
    let schema: Schema;
    beforeAll(async () => {
        const triggers = suites.find(s => s.name === 'triggers');
        schema = await Schema.load(triggers?.files ?? []);
    });

    const cardinality = (sql: string): string => typed(schema.type(sql)).cardinality;
    const notNull = (sql: string): boolean[] =>
        typed(schema.type(sql)).columns.map(c => !c.nullable);

    it('is at most one row where a BEFORE ROW trigger may skip the row', () => {
        expect(cardinality('insert into items (name) values ($1) returning id')).toBe(
            'zero-or-one'
        );
        expect(
            cardinality(
                'insert into counters values ($1, $2) on conflict (id) do update set note = excluded.name returning id'
            )
        ).toBe('zero-or-one');
        expect(cardinality('insert into parts values ($1, $2, $3) returning id')).toBe(
            'zero-or-one'
        );
        expect(cardinality('insert into cloned_only_one values ($1, 1, $2) returning id')).toBe(
            'zero-or-one'
        );
    });

    it('stays one row where no trigger on the event is enabled', () => {
        for (const sql of [
            'insert into counters values ($1, $2) returning id',
            'insert into quiet (name) values ($1) returning id',
            'insert into parts_one values ($1, 1, $2) returning id',
            'insert into cloned_gone values ($1, 2, $2) returning id',
            'insert into animals (name) values ($1) returning id',
            'insert into logged (name) values ($1) returning id',
            'insert into secured (name) values ($1) returning id'
        ]) {
            expect(cardinality(sql), sql).toBe('one');
        }
    });

    it('keeps what WHERE tested only where no BEFORE UPDATE trigger may change the row', () => {
        expect(
            notNull('update notes set name = $1 where id = $2 and note is not null returning note')
        ).toEqual([false]);
        expect(notNull('update quiet set name = $1 where note is not null returning note')).toEqual(
            [true]
        );
        expect(
            notNull('update only animals set name = $1 where note is not null returning note')
        ).toEqual([true]);
        expect(notNull('delete from notes where note is not null returning note')).toEqual([true]);
    });

    it('types a write that a rule leaves alone, and gives up on one it rewrites', () => {
        expect(cardinality('insert into redirected (name) values ($1)')).toBe('none');
        expect(cardinality('update muted set name = $1 where id = $2 returning id')).toBe(
            'zero-or-one'
        );
        expect(schema.type('insert into redirected (name) values ($1) returning id, name')).toEqual(
            {
                kind: 'gave-up',
                reason: 'rule "redirected_instead" of redirected rewrites the INSERT'
            }
        );
    });
});
