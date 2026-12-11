-- A schema for the nullability bugs other tools have documented (docs/research/landscape.md,
-- "Where static nullability is documented wrong"): each case in cases.ts names its issue.
create table users (
  id int generated always as identity primary key,
  name text not null,
  bio text,
  active boolean not null default true,
  manager_id int references users (id),
  score int,
  created_at timestamptz not null default now()
);

create table posts (
  id serial primary key,
  author_id int not null references users (id),
  title text not null,
  body text,
  tags text[] not null default '{}',
  rating numeric,
  published_at timestamptz
);

create table comments (
  id serial primary key,
  post_id int not null references posts (id),
  author_id int references users (id),
  body text not null,
  created_at timestamptz not null default now()
);

create table tags (
  id serial primary key,
  label text not null unique
);

create table post_tags (
  post_id int not null references posts (id),
  tag_id int not null references tags (id),
  primary key (post_id, tag_id)
);
