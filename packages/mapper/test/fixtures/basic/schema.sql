create type post_status as enum ('draft', 'published', 'archived');

create table users (
  id serial primary key,
  name text not null,
  email text unique,
  created_at timestamptz not null default now()
);

create table posts (
  id serial primary key,
  author_id int not null references users(id),
  title text not null,
  body text,
  status post_status not null default 'draft',
  tags text[] not null default '{}',
  views int8 not null default 0
);
