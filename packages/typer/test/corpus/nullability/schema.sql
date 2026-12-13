create table items (
  id int primary key,
  label text,
  data jsonb not null
);
create table pairs (
  x int not null,
  y int not null
);
create table derived (
  id int primary key,
  a text,
  g text generated always as (a || '!') stored,
  k int not null default 1
);
