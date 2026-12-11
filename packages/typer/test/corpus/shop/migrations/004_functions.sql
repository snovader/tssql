create function order_total(order_id bigint) returns int8
  language sql stable strict
  as $$ select sum(total_cents) from order_lines where order_lines.order_id = $1 $$;

create function customer_orders(cid bigint)
  returns table (order_id bigint, status order_status, placed_at timestamptz)
  language sql stable
  as $$ select id, status, placed_at from orders where customer_id = cid $$;

create function slugify(t text) returns text language plpgsql immutable strict as $$
begin
  return lower(regexp_replace(t, '[^a-z0-9]+', '-', 'gi'));
end $$;

create view order_totals as select id, order_total(id) as total from orders;
