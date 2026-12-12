-- Rows for the triggers suite: in each table that is written, a row that its trigger skips (the
-- triggers are off while it is inserted) and one that it keeps.
alter table items disable trigger items_skip;
insert into items (name, note) values ('keep', 'a'), ('skip', 'b');
alter table items enable trigger items_skip;
insert into notes (name, note) values ('keep', 'a'), ('clear', 'b');
insert into counters values (1, 'keep', 'a'), (2, 'skip', 'b');
insert into quiet (name, note) values ('skip', 'a');
insert into animals (name, note) values ('skip', 'a');
insert into birds (name, note, wings) values ('keep', 'a', 2);
insert into muted (name) values ('skip');
