import { q, variants, type Case } from '../../case.ts';

/** The prototype's Kysely example, every variant of each template. */
export const cases: Case[] = [
    'insert into users (name, email) values (?, ?) returning id',
    `insert into posts (author_id, title, body, status) values (?, ?, ?, ?)
     returning id, created_at`,
    `select p.id, p.title, [p.body,] u.name as author, p.created_at
     from posts p join users u on u.id = p.author_id
     where p.status = 'published'
     [and p.author_id = ?]
     [and p.title ilike ?]
     order by p.created_at desc, p.id desc`,
    `select u.id, u.name, count(p.id)::int as posts, max(p.created_at) as latest
     from users u left join posts p on p.author_id = u.id and p.status = 'published'
     group by u.id, u.name
     order by u.name`,
    'select id, name, email from users where id = ?',
    'select id, name, email from users where email = ?'
]
    .flatMap(t => variants(t))
    .map(sql => q(sql));
