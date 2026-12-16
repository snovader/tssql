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
-- A NOT NULL domain promises nothing of a column of its type: see CREATE DOMAIN's notes.
create domain counted as int not null;
create table tallies (
  n counted,
  m counted not null
);
create table tally_sources (n counted);
create view tally_view as
  select s.n from (values (1)) v (k) left join tally_sources s on true;
create materialized view tally_snapshot as
  select s.n from (values (1)) v (k) left join tally_sources s on true;
