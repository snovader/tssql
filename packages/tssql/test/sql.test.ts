import { describe, expect, it } from 'hypotes';
import { isFragment, sql, type Fragment } from '../source/index.ts';

/** A condition on a post's title, or nothing without a title */
function titled(title?: string): Fragment {
    return title == null ? sql`` : sql`and title ilike ${title}`;
}

describe('sql', () => {
    it('numbers each value', () => {
        const query = sql`select * from users where id = ${1} and name = ${'a'}`;
        expect(query.text).toBe('select * from users where id = $1 and name = $2');
        expect(query.values).toEqual([1, 'a']);
    });

    it('splices fragments and numbers their values in order', () => {
        const status = 'published';
        const filter = sql.fragment`and status = ${status}`;
        const query = sql`select * from posts where author_id = ${7} ${filter} ${titled('%x%')} limit ${10}`;
        expect(query.text).toBe(
            'select * from posts where author_id = $1 and status = $2 and title ilike $3 limit $4'
        );
        expect(query.values).toEqual([7, 'published', '%x%', 10]);
    });

    it('adds nothing for an empty fragment', () => {
        const query = sql`select 1 ${titled()}`;
        expect(query.text).toBe('select 1 ');
        expect(query.values).toEqual([]);
    });

    it('takes a query as a fragment, for subqueries', () => {
        const sub = sql`select author_id from posts where status = ${'draft'}`;
        const query = sql`select * from users where id in (${sub}) and id > ${3}`;
        expect(isFragment(sub)).toBe(true);
        expect(query.text).toBe(
            'select * from users where id in (select author_id from posts where status = $1) and id > $2'
        );
        expect(query.values).toEqual(['draft', 3]);
    });

    it('reads the template raw, except escaped backticks and dollars', () => {
        const query = sql`select '\d+' ~ name, \`x\`, '\${y}' from t`;
        expect(query.text).toBe("select '\\d+' ~ name, `x`, '${y}' from t");
    });
});
