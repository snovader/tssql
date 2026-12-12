create extension if not exists citext;
create type post_status as enum ('draft', 'published', 'archived');
create domain email as citext check (value like '%@%');
create table users (
  id serial primary key,
  name text not null,
  email email unique,
  bio text,
  settings jsonb not null default '{}'
);
create table posts (
  id serial primary key,
  user_id int not null references users(id),
  title text not null,
  body text,
  status post_status not null default 'draft',
  rating int check (rating between 1 and 5),
  created_at timestamptz not null default now()
);
create view user_post_counts as
  select u.id as user_id, u.name, count(p.id) as post_count, max(p.created_at) as last_post
  from users u left join posts p on p.user_id = u.id
  group by u.id;
create function slugify(t text) returns text language sql immutable strict
  as $$ select lower(regexp_replace(t, '[^a-zA-Z0-9]+', '-', 'g')) $$;
create function author_name(post_id int) returns text language sql stable
  as $$ select u.name from posts p join users u on u.id = p.user_id where p.id = post_id $$;
