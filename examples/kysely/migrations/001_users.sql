-- Who writes posts. The role is an enum, which a query's row gets as the
-- union of its labels.
create type user_role as enum ('reader', 'author', 'editor');

create table users (
    id int generated always as identity primary key,
    name text not null,
    email text not null unique,
    role user_role not null default 'reader',
    created_at timestamptz not null default now()
);
