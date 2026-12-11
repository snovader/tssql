create type mood as enum ('happy', 'sad');
create domain email_address as text check (value like '%@%');
create table users (
  id serial primary key,
  name text not null,
  email email_address,
  moods mood[] not null default '{}',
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
