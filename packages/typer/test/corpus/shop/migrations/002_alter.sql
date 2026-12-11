alter table orders add column shipped_at timestamptz;
alter table orders alter column placed_at set not null;
alter table orders alter column placed_at type timestamptz;
alter table customers rename column nickname to handle;
alter table products add column discontinued boolean not null default false;
alter type order_status add value 'cancelled';
create unique index customers_handle_idx on customers (handle);
create schema audit;
create table audit.events (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  actor bigint references customers (id),
  payload jsonb not null
);
