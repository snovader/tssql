-- Triggers and rules that skip or change the rows a write returns, and those that don't.

-- Skips the row whose name is 'skip'; keeps any other.
create function skip_named() returns trigger language plpgsql as $$
begin
  if (tg_op = 'DELETE' and old.name = 'skip') or (tg_op <> 'DELETE' and new.name = 'skip') then
    return null;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

-- Clears the note of the row written.
create function clear_note() returns trigger language plpgsql as $$
begin
  new.note := null;
  return new;
end $$;

-- BEFORE ROW triggers on each write.
create table items (id serial primary key, name text not null, note text);
create trigger items_skip before insert or update or delete on items
  for each row execute function skip_named();

-- One that changes the row, and leaves NOT NULL to hold.
create table notes (id serial primary key, name text not null, note text);
create trigger notes_clear before update on notes
  for each row when (new.name = 'clear') execute function clear_note();

-- Only BEFORE UPDATE: an INSERT keeps its row, but not an ON CONFLICT DO UPDATE.
create table counters (id int primary key, name text not null, note text);
create trigger counters_skip before update on counters
  for each row execute function skip_named();

-- Triggers that skip nothing: AFTER, statement-level, disabled, dropped.
create table quiet (id serial primary key, name text not null, note text);
create trigger quiet_after after insert on quiet for each row execute function skip_named();
create trigger quiet_statement before insert on quiet for each statement execute function skip_named();
create trigger quiet_disabled before insert on quiet for each row execute function skip_named();
alter table quiet disable trigger quiet_disabled;
create trigger quiet_dropped before insert on quiet for each row execute function skip_named();
alter trigger quiet_dropped on quiet rename to quiet_renamed;
drop trigger quiet_renamed on quiet;
create trigger quiet_all before update on quiet for each row execute function skip_named();
alter table quiet disable trigger all;

-- Enabled for replicas only: it fires in a session that is one.
create table replicated (id serial primary key, name text not null);
create trigger replicated_skip before insert on replicated for each row execute function skip_named();
alter table replicated enable replica trigger replicated_skip;

-- A partitioned table: its row triggers are cloned into its partitions, those attached later
-- too, and a partition's own trigger fires for a row routed to it.
create table parts (id int not null, kind int not null, name text not null) partition by list (kind);
create table parts_one partition of parts for values in (1);
create table parts_two (id int not null, kind int not null, name text not null);
create trigger parts_two_skip before insert on parts_two for each row execute function skip_named();
alter table parts attach partition parts_two for values in (2);

create table cloned (id int not null, kind int not null, name text not null) partition by list (kind);
create trigger cloned_skip before insert on cloned for each row execute function skip_named();
create table cloned_one (id int not null, kind int not null, name text not null);
alter table cloned attach partition cloned_one for values in (1);
create table cloned_gone partition of cloned for values in (2);
alter table cloned detach partition cloned_gone;
-- Disabled on the partitioned table only: the clones still fire.
create table cloned_only (id int not null, kind int not null, name text not null) partition by list (kind);
create table cloned_only_one partition of cloned_only for values in (1);
create trigger cloned_only_skip before insert on cloned_only for each row execute function skip_named();
alter table only cloned_only disable trigger cloned_only_skip;

-- A table that inherits: its trigger fires for its own rows, not for its parent's.
create table animals (id serial primary key, name text not null, note text);
create table birds (wings int) inherits (animals);
create trigger birds_skip before insert or update on birds for each row execute function skip_named();

-- Rules: DO ALSO leaves RETURNING to the write; DO INSTEAD replaces it.
create table logged (id serial primary key, name text not null);
create table log (name text);
create rule logged_also as on insert to logged do also insert into log values (new.name);
create table redirected (id serial primary key, name text not null);
create rule redirected_instead as on insert to redirected do instead
  insert into log values (new.name) returning null::int, name;
create table muted (id serial primary key, name text not null);
create rule muted_nothing as on delete to muted do instead nothing;
create rule muted_off as on update to muted do instead nothing;
alter table muted disable rule muted_off;

-- Row-level security: a write the policies refuse fails, rather than skipping its row.
create table secured (id serial primary key, name text not null);
alter table secured enable row level security;
create policy secured_named on secured using (name <> '') with check (name <> '');
