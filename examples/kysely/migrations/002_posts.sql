-- What users write. A post is a draft until it's published, when it gets the
-- time of publishing.
create type post_status as enum ('draft', 'published', 'archived');

create table posts (
    id int generated always as identity primary key,
    author_id int not null references users (id),
    title text not null,
    body text,
    status post_status not null default 'draft',
    tags text[] not null default '{}',
    published_at timestamptz,
    created_at timestamptz not null default now()
);

create index posts_author_id on posts (author_id);
