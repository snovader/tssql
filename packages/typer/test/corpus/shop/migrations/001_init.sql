-- A shop schema, written as migrations applied in name order.
create type order_status as enum ('pending', 'paid', 'shipped');
create domain email as text check (value like '%@%');
create domain positive_cents as int8 not null check (value > 0);
create type money_amount as (currency char(3), cents int8);

create table customers (
  id bigint generated always as identity primary key,
  email email not null unique,
  name text not null,
  nickname varchar(40),
  created_at timestamptz not null default now()
);

create table products (
  id serial primary key,
  sku text not null,
  title text not null,
  price positive_cents,
  tags text[] not null default '{}',
  attrs jsonb,
  constraint products_sku_key unique (sku)
);

create table orders (
  id bigserial primary key,
  customer_id bigint not null references customers (id),
  status order_status not null default 'pending',
  note text,
  placed_at timestamp
);

create table order_lines (
  order_id bigint not null references orders (id),
  product_id int not null references products (id),
  qty int not null,
  unit_cents int8 not null,
  total_cents int8 generated always as (qty * unit_cents) stored,
  primary key (order_id, product_id)
);
