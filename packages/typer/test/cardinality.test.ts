// How many rows a statement returns, from keys and the statement's shape.
import { beforeAll, describe, expect, it } from 'hypotes';
import { Schema } from '../source/typer.ts';
import { shopSchema } from './corpus/index.ts';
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
