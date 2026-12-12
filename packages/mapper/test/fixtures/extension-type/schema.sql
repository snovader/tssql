create extension citext;

create table users (
  id serial primary key,
  email citext not null
);
