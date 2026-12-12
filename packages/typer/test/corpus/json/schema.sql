-- A schema for JSON built in statements: every kind of value Postgres writes into JSON
-- differently, an enum with a cast to json of its own, and columns that hold json already.
create type priority as enum ('low', 'high');
create type level as enum ('one', 'two');
create type point2 as (x int, y int);
create domain score as numeric not null;

create function level_json(l level) returns json
    language sql immutable
    as $$ select json_build_object('level', l::text) $$;
create cast (level as json) with function level_json(level);

create table teams (
    id int8 primary key,
    name text not null,
    "DisplayName" text,
    founded date,
    settings jsonb,
    notes json
);

create table members (
    id int primary key,
    team_id int8 references teams,
    name text not null,
    nickname text,
    rate numeric,
    ratio float8 not null,
    joined timestamptz not null,
    birthday date,
    avatar bytea,
    priority priority not null,
    level level,
    spot point2,
    tags text[] not null,
    grid int[],
    rank score
);

create table tasks (
    id int primary key,
    member_id int references members,
    title text not null,
    done boolean not null,
    due timestamp,
    estimate interval,
    weight int2
);
