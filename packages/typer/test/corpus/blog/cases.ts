import { q, variants, type Case } from '../../case.ts';

/** The prototype's `basic` and `sql-errors` fixtures, every variant of each template. */
export const cases: Case[] = [
    'select id, name, email, created_at from users where id = ?',
    `
        select p.id, p.title, [p.body,] u.name as author, p.status, p.tags, p.views
        from posts p join users u on u.id = p.author_id
        where p.status = 'published'
        [and p.author_id = ?]
        [and p.title ilike ?]
        order by p.id desc`,
    `select u.id, u.name, p.title as latest_title, count(*) as n, coalesce(p.body, '') as body
     from users u left join posts p on p.author_id = u.id
     group by u.id, u.name, p.title, p.body`,
    'insert into users (name, email) values (?, ?) returning id',
    'select id, nmae from users where id = ?',
    'select id from posts where title = ?',
    'select id from posts where bdy = ?',
    'select ? is null as x'
]
    .flatMap(t => variants(t))
    .map(sql => q(sql));
