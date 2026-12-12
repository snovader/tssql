-- Posts, by their authors
create type post_status as enum ('draft', 'published');

create table posts (
  id serial primary key,
  author_id int not null references accounts (id),
  title text not null,
  status post_status not null default 'draft'
);
