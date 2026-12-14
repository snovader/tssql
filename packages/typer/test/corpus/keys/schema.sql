-- Keys that Postgres checks before each statement ends, and DEFERRABLE ones, which a transaction
-- may break until the commit: each way of declaring one, and each way a table gets one.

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
