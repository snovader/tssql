-- Keys that Postgres checks before each statement ends, and DEFERRABLE ones, which a transaction
-- may break until the commit: each way of declaring one, and each way a table gets one. Then keys
-- that DROP CONSTRAINT drops by the name that Postgres gave them.

-- A key of each kind on one table: immediate, deferrable, and initially deferred.
create table items (
    id int primary key,
    code text not null unique deferrable,
    position int unique initially deferred,
    label text
);

-- A deferrable primary key, whose column is NOT NULL all the same.
create table nodes (
    id int primary key deferrable,
    parent int,
    name text not null
);

-- A column's attributes in the other order: INITIALLY IMMEDIATE first keeps what follows it on
-- the same key.
create table ordered (
    id int primary key initially immediate deferrable,
    code text unique initially immediate deferrable,
    tag text unique not deferrable initially immediate
);

-- Table constraints.
create table pairs (
    a int not null,
    b int not null,
    note text,
    constraint pairs_ab unique (a, b) deferrable initially deferred,
    constraint pairs_b_note unique (b, note) not deferrable initially immediate
);

create table versions (
    id int,
    rev int,
    primary key (id, rev) deferrable initially deferred
);

-- Keys added later, one of them over a unique index that becomes the constraint.
create table later (id int, ref int, slot int, tag text);
alter table later add primary key (id) deferrable initially deferred;
alter table later add constraint later_ref unique (ref) deferrable;
create unique index later_slot_idx on later (slot);
alter table later add constraint later_slot unique using index later_slot_idx deferrable;
create unique index later_tag_idx on later (tag);
alter table later add unique using index later_tag_idx;

-- A table that copies its keys, and a partition that takes its parent's.
create table copies (like items including all);

create table parted (id int, part int, primary key (id, part) deferrable initially deferred)
    partition by list (part);
create table parted_one partition of parted for values in (1);

-- Partitions whose deferrable keys stand in for their table's immediate ones: attached, there
-- before the table's key, and made deferrable of the index that is attached.
create table split (id int, part int, unique (id, part)) partition by list (part);
create table split_one (id int, part int, unique (id, part) deferrable);
alter table split attach partition split_one for values in (1);

create table halves (id int, part int) partition by list (part);
create table halves_one partition of halves for values in (1);
alter table halves_one add unique (id, part) deferrable;
alter table halves add unique (id, part);

create table thirds (id int, part int) partition by list (part);
create table thirds_one (id int, part int);
create unique index thirds_one_idx on thirds_one (id, part);
create unique index thirds_idx on thirds (id, part);
alter table thirds attach partition thirds_one for values in (1);
alter table thirds_one add constraint thirds_one_key unique using index thirds_one_idx deferrable;

-- Keys that a DROP CONSTRAINT drops by the name Postgres gave them. Each pinned a row before.
-- LIKE names a copied key after its new table: duplicates_a_b_key, not duplicates_originals_...
create table originals (id int, a int, b int, unique (a, b));
create table duplicates (like originals including indexes);
alter table duplicates drop constraint duplicates_a_b_key;

-- A primary key that a UNIQUE constraint on its column merges into takes the constraint's name.
create table merged (id int primary key, constraint merged_id unique (id));
alter table merged drop constraint merged_id;

-- A column's constraint by its own name; an index renamed, and its constraint with it.
create table named (id int constraint named_id unique, ref int unique);
alter table named drop constraint named_id;
alter index named_ref_key rename to named_ref;
alter table named drop constraint named_ref;

-- A name a relation already has takes a number; one cut to 63 bytes.
create table clash_id_key (x int);
create table clash (id int unique);
alter table clash drop constraint clash_id_key1;
create table aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (id int unique);
alter table aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    drop constraint aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_id_key;

-- A key goes with its INCLUDE columns.
create table included (id int, note text, unique (id) include (note));
alter table included drop column note;

-- A name that an index the typer leaves out may have taken: Postgres names the key
-- unsure_id_key1, and the typer can't tell which name it took.
create table unsure (id int);
create index unsure_id_key on unsure (id) where id > 0;
alter table unsure add unique (id);
alter table unsure drop constraint unsure_id_key1;

-- A partitioned table's key goes from its partitions with it, where it has the partition's name.
create table regions (id int, region int, a int) partition by list (region);
create table regions_one partition of regions for values in (1);
alter table regions add unique (region, a);
alter table regions drop constraint regions_region_a_key;

-- An index ON ONLY a partitioned table, and a key that ALTER TABLE ONLY adds, make no key of a
-- partition. Nor of the table: the index is invalid until each partition's is attached.
create table zones (id int, zone int, a int) partition by list (zone);
create table zones_one partition of zones for values in (1);
create unique index on only zones (zone, a);
alter table only zones add unique (zone, id);

-- An index renamed by a name without a schema is the search path's: another schema's key of the
-- name keeps it.
create schema other;
create table other.labels (id int unique);
create table labels (id int unique);
alter index labels_id_key rename to labels_id;
alter table other.labels drop constraint labels_id_key;

-- The same where the number cuts the name a byte shorter: a table has the first name, an index
-- the typer leaves out the next, and Postgres names the key bbb..._id_idx2.
create table bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb_id_idx (x int);
create table bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb (id int);
create index on bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb (id) where id > 0;
create unique index on bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb (id);
drop index bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb_id_idx2;

-- A copy is named by the names that its index has for its columns, which RENAME COLUMN leaves:
-- renamed_copy_a_key. A renamed INCLUDE column takes its key with it when dropped.
create table renamed (a int unique);
alter table renamed rename a to b;
create table renamed_copy (like renamed including indexes);
alter table renamed_copy drop constraint renamed_copy_a_key;
create table kept (id int, note text, unique (id) include (note));
alter table kept rename note to memo;
alter table kept drop column memo;

-- LIKE copies the indexes in the order they were made: an index that the typer leaves out takes
-- mixed_copy_a_idx, and a constraint made of the first index takes places_copy_a_key.
create table mixed (a int);
create index on mixed (a);
create unique index on mixed (a);
create table mixed_copy (like mixed including indexes);
drop index mixed_copy_a_idx1;
create table places (a int);
create unique index places_first on places (a);
alter table places add unique (a);
alter table places add constraint places_c unique using index places_first deferrable;
create table places_copy (like places including indexes);
alter table places_copy drop constraint places_copy_a_key1;

-- A foreign key goes with the column, the key or the table that it references, and a key made
-- after takes the name it had: links_e_key, not links_e_key1.
create table targets (id int primary key, code int unique);
create table links (a int, b int, c int, d int, e int, f int,
    constraint links_d_key foreign key (a) references targets,
    constraint links_e_key foreign key (b) references targets (code));
alter table targets drop column code cascade;
alter table links add unique (e);
alter table links drop constraint links_e_key;
alter table targets drop constraint targets_pkey cascade;
alter table links add unique (d);
alter table links drop constraint links_d_key;
create table gone (id int primary key);
alter table links add constraint links_f_key foreign key (c) references gone;
alter table gone rename to left_behind;
drop table left_behind cascade;
alter table links add unique (f);
alter table links drop constraint links_f_key;

-- An ALTER TABLE drops before it adds, whatever the order of its subcommands: the new key takes
-- the name that the dropped one had, replaced_a_key, and goes with it.
create table replaced (a int, unique (a));
alter table replaced add unique (a), drop constraint replaced_a_key;
alter table replaced drop constraint replaced_a_key;

-- A constraint made deferrable of an index unsure of its name: the typer gives up on it, and the
-- index may be the one that Postgres made deferrable.
create table deferred_using (a int);
create index on deferred_using ((a + 1));
create unique index on deferred_using (a);
alter table deferred_using add constraint deferred_using_c unique using index deferred_using_a_idx initially deferred;

-- An index renamed by a name that an earlier schema of the path may have but needn't: Postgres
-- renames the later schema's, which a drop by the new name then takes.
create schema early;
create table early.hidden (a int);
create index on early.hidden ((a + 1));
create table shown (a int);
create unique index shown_a_idx on shown (a);
set search_path = early, public;
alter index shown_a_idx rename to shown_renamed;
set search_path = public;
drop index shown_renamed;

-- DROP CONSTRAINT drops a foreign key, and never a unique index of the same name, which keeps
-- the name: the key made next is named fk_index_b_key1.
create table fk_target (id int primary key);
create table fk_index (a int, b int);
create unique index fk_index_b_key on fk_index (a);
alter table fk_index add constraint fk_index_b_key foreign key (b) references fk_target;
alter table fk_index drop constraint fk_index_b_key;
alter table fk_index add unique (b);
alter table fk_index drop constraint fk_index_b_key1;

-- A foreign key goes with the key that dropping an INCLUDE column drops, and with the key of a
-- table that references itself under its new name: the keys made next take their names.
create table inc_target (id int, note int, unique (id) include (note));
create table inc_ref (a int, b int,
    constraint inc_ref_b_key foreign key (a) references inc_target (id));
alter table inc_target drop column note cascade;
alter table inc_ref add unique (b);
alter table inc_ref drop constraint inc_ref_b_key;
create table self_old (id int primary key, parent int, b int,
    constraint self_new_b_key foreign key (parent) references self_old);
alter table self_old rename to self_new;
alter table self_new drop constraint self_old_pkey cascade;
alter table self_new add unique (b);
alter table self_new drop constraint self_new_b_key;

-- An ALTER TABLE that the typer gives up on in one subcommand: Postgres ran it whole, so its
-- other subcommands are followed. Here the DROP CONSTRAINT drops undone_a_key.
create table undone (a int, b int, unique (a));
create index on undone ((b + 1));
create unique index on undone (b);
alter table undone drop constraint undone_a_key, add constraint undone_c unique using index undone_b_idx;

-- DROP INDEX without a schema drops an index of the search path's: another schema's keeps its
-- name, so the key made next there is named off_path_b_idx1.
create schema off_path;
create table off_path.kept (a int, b int);
create unique index off_path_b_idx on off_path.kept (a);
drop index if exists off_path_b_idx;
create table off_path.off_path (a int, b int);
create unique index on off_path.off_path (b);
drop index off_path.off_path_b_idx1;

-- A table's own foreign keys go with it to another schema, and a CASCADE drop of its key there
-- drops them: the key made next takes the name one of them had.
create schema moved_to;
create table moved (id int primary key, parent int, b int,
    constraint moved_b_key foreign key (parent) references moved);
alter table moved set schema moved_to;
alter table moved_to.moved drop constraint moved_pkey cascade;
alter table moved_to.moved add unique (b);
alter table moved_to.moved drop constraint moved_b_key;

-- A foreign key references the table of its name that the search path finds first, though the
-- table it is on has the name too: dropping that table's key drops it.
create schema near;
set search_path = near, public;
create table near.twin (id int primary key);
create table public.twin (id int primary key, p int, b int,
    constraint twin_b_key foreign key (p) references twin);
set search_path = public;
alter table near.twin drop constraint twin_pkey cascade;
alter table twin add unique (b);
alter table twin drop constraint twin_b_key;
