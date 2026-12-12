// A schema with every kind of type the renderer knows, and statements over it: what the
// schema-file typer and the PGlite typer are compared on
export const schema = `
    create type mood as enum ('happy', 'sad');
    create domain email_address as text check (value like '%@%');
    create domain score as int not null check (value >= 0);
    create type place as (lat float8, lon float8);
    create table users (
        id serial primary key,
        name text not null,
        email email_address,
        moods mood[] not null default '{}',
        mood mood,
        created_at timestamptz not null default now()
    );
    create table posts (
        id serial primary key,
        author_id int not null references users(id),
        title text not null,
        body text,
        views int8 not null default 0,
        tags text[] not null default '{}'
    );
    create table things (
        id uuid primary key,
        small int2 not null,
        big int8,
        ratio float4,
        price numeric(10, 2) not null,
        cost money,
        flag bool not null,
        day date not null,
        at timestamp,
        clock time,
        span interval,
        during tstzrange,
        days daterange not null,
        slots int4multirange,
        doc json,
        meta jsonb not null,
        raw bytea,
        spot point,
        area circle,
        addr inet,
        home place,
        homes place[],
        score score,
        scores score[],
        ints int4[] not null,
        bigs int8[],
        stamps timestamptz[],
        docs jsonb[],
        code char(3),
        label varchar(20) not null,
        bits bit(4),
        search tsvector,
        x xml
    );
    create view authors as select u.id, u.name, count(p.id) as posts from users u left join posts p on p.author_id = u.id group by u.id;
`;

export const statements = [
    'select id, name, email, created_at from users where id = $1',
    'select moods, email, tags from users, posts',
    'select mood, moods from users',
    "select 'happy'::mood as m",
    'select views from posts',
    'select id from posts where views > $1',
    'select u.id, u.name, p.title, p.id as post_id from users u left join posts p on p.author_id = u.id',
    'select u.name, p.title from users u right join posts p on p.author_id = u.id',
    'select p.* from users u left join posts p on p.author_id = u.id',
    'select u.id, p.title, p.body from users u left join posts p on p.author_id = u.id where p.title ilike $1',
    'select body from posts where body is not null',
    "select count(*) as n, count(*)::int as m, coalesce(body, '') as b, max(views) as top, exists(select 1) as e, 1 as one, title || '!' as t from posts group by body, title",
    'with x as (select id from users) select id from x',
    'select id from users union select id from posts',
    'insert into users (name, email) values ($1, $2) returning id',
    'update users set email = $1, name = $2 where id = $3',
    'select id from posts where ($1::int is null or author_id = $1)',
    'select id from posts where body is not distinct from $1',
    'select * from things',
    'select * from things where id = $1',
    'insert into things (id, small, price, flag, day, days, meta, ints, label) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    'update things set big = $1, ratio = $2, cost = $3, at = $4, clock = $5, span = $6, during = $7, slots = $8, doc = $9, raw = $10, spot = $11, addr = $12, home = $13, homes = $14, score = $15, scores = $16, bigs = $17, stamps = $18, docs = $19, code = $20, bits = $21 where id = $22',
    'select * from authors',
    'select id, posts from authors where name = $1',
    'select $1::mood as m, $2::mood[] as ms, $3::text[] as ts',
    "select array_agg(id) as ids, array_agg(mood) as moods, json_agg(name) as names, jsonb_build_object('a', 1) as o from users",
    'select lower(during) as lo, days * days as overlap, ints[1] as first, ints || $1 as more from things',
    'select t.small + t.big as sum, t.price * 2 as double, t.day - 1 as before, now() - t.at as age from things t',
    'select u.mood = $1 as same, u.created_at > $2 as later from users u',
    'delete from posts where id = any($1) returning id, title',
    'select id from users where name in ($1, $2) limit $3 offset $4',
    'select nmae from users',
    'select id from userz',
    'select id from users where',
    'select id from users where id = $1::mood',
    ''
];
