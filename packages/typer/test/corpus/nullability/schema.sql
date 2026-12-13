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
create table moments (
  id int primary key,
  at timestamptz not null,
  ts timestamp not null,
  d date not null,
  span interval not null,
  tod time not null,
  todz timetz not null,
  b box not null,
  c circle not null,
  p path not null
);
