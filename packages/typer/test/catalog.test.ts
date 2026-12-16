// What the static catalog makes of DDL: views typed at CREATE, migrations replayed in order,
// domains, generated columns, extensions and the search path, and the names Postgres gives keys
// and foreign keys where it can't tell them.
import { describe, expect, it } from 'hypotes';
import { SchemaError } from '../source/ddl.ts';
import { Schema } from '../source/typer.ts';
import { columnsOf, schemaOf, typed, typesOf } from './helpers.ts';

describe('the static catalog', () => {
    it('keeps the columns a SELECT * view was created with', async () => {
        const schema =
            'create table t (a int not null); create view v as select * from t; alter table t add column b text;';
        expect(await typesOf(schema, 'select * from v')).toEqual({ a: 'int4' });
        expect(await typesOf(schema, 'select * from t')).toEqual({ a: 'int4', b: 'text?' });
    });

    it("keeps a view's column name after the table's column is renamed", async () => {
        const schema =
            'create table t (a int not null); create view v as select a from t; alter table t rename column a to b;';
        expect(await typesOf(schema, 'select * from v')).toEqual({ a: 'int4' });
    });

    it('carries nullability through views on views', async () => {
        const schema = `
            create table p (id int primary key, name text not null);
            create table c (id int primary key, p_id int not null references p, note text);
            create view pc as select p.id, p.name, c.note, c.id as c_id from p left join c on c.p_id = p.id;
            create view named as select id, name, coalesce(note, '') as note from pc;
            create view only_children as select * from pc where c_id is not null;`;
        expect(await typesOf(schema, 'select * from pc')).toEqual({
            id: 'int4',
            name: 'text',
            note: 'text?',
            c_id: 'int4?'
        });
        expect(await typesOf(schema, 'select * from named')).toEqual({
            id: 'int4',
            name: 'text',
            note: 'text'
        });
        // A strict test in a view's WHERE narrows the columns of the view below it.
        expect(await typesOf(schema, 'select * from only_children')).toEqual({
            id: 'int4',
            name: 'text',
            note: 'text?',
            c_id: 'int4'
        });
    });

    it('follows drops, re-creates, DROP ... CASCADE and renamed tables', async () => {
        const schema = `
            create table a (id int primary key);
            create view va as select id from a;
            alter table a rename to b;
            create view vb as select id from va;
            drop view va cascade;
            create view va as select id, id * 2 as twice from b;`;
        expect(await typesOf(schema, 'select * from va')).toEqual({ id: 'int4', twice: 'int4' });
        await expect(typesOf(schema, 'select * from vb')).rejects.toThrow(
            'relation "vb" does not exist'
        );
    });

    it('refuses DROP without CASCADE while a view depends on the table', async () => {
        await expect(
            schemaOf('create table a (id int); create view v as select id from a; drop table a;')
        ).rejects.toThrow(SchemaError);
    });

    it('places a schema error at its statement in its file', async () => {
        const error = await schemaOf(
            'create table a (id int);\ncreate view v as select nope from a;'
        ).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SchemaError);
        expect((error as SchemaError).file).toBe('schema.sql');
        expect((error as SchemaError).message).toContain('column "nope" does not exist');
        expect((error as SchemaError).position).toBe(50);
        // The message names the place as a compiler does: file, line, column
        expect((error as SchemaError).message).toBe(
            'schema.sql:2:25: column "nope" does not exist'
        );
        expect((error as SchemaError).reason).toBe('column "nope" does not exist');
    });

    // The parser counts characters: `xyz` starts the second line, after three characters
    // outside the BMP on the first
    it('places a syntax error after characters outside the BMP at its line', async () => {
        await expect(schemaOf('create table "😀😀😀" (id int);\nxyz;')).rejects.toThrow(
            'schema.sql:2:1: syntax error at or near "xyz"'
        );
    });

    it('keeps a column of a NOT NULL domain nullable, but not a parameter written to it', async () => {
        // Postgres' rule, checked on PGlite 0.6.3: a NULL of the domain's type gets into the
        // column unchecked, but a NULL parameter is refused as it is converted to the domain.
        const schema = `
            create domain cents as int8 not null;
            create domain later as int;
            create domain loose as int not null;
            create table t (price cents, own cents not null, a later, b loose);
            alter domain later set not null;
            alter domain loose drop not null;`;
        expect(await typesOf(schema, 'select price, own, a, b from t')).toEqual({
            price: 'int8?',
            own: 'int8',
            a: 'int4?',
            b: 'int4?'
        });
        const insert = typed(
            (await schemaOf(schema)).type(
                'insert into t (price, own, a, b) values ($1, $2, $3, $4)'
            )
        );
        expect(insert.params.map(p => p.nullable)).toEqual([false, false, false, true]);
    });

    it('makes a generated column of non-null inputs non-null', async () => {
        const schema = `
            create domain cents as int8 not null;
            create table t (
                price int8 not null, qty int not null, loose cents,
                total int8 generated always as (price * qty) stored,
                maybe int8 generated always as (price * nullif(qty, 0)) stored,
                scaled int8 generated always as (loose * qty) stored);`;
        expect(await typesOf(schema, 'select price, total, maybe, scaled from t')).toEqual({
            price: 'int8',
            total: 'int8',
            maybe: 'int8?',
            scaled: 'int8?'
        });
    });

    it('says which file a warning, and what it cannot follow, come from', async () => {
        const extension = await Schema.load([
            { file: 'a.sql', sql: 'create table t (id int);' },
            { file: 'b.sql', sql: 'create extension citext; create table u (name citext);' }
        ]);
        expect(
            extension.warnings.filter(w => w.message.includes('is not defined')).map(w => w.file)
        ).toEqual(['b.sql']);
        const guarded = await Schema.load([
            {
                file: 'c.sql',
                sql: `do $$ begin create type mood as enum ('ok'); exception when duplicate_object then null; end $$;
                      create table u (m mood);`
            }
        ]);
        expect(guarded.unfollowed).toEqual({
            file: 'c.sql',
            message: 'a DO block runs DDL that the static catalog cannot follow'
        });
        // What the block may have made is no error of the file's
        expect(guarded.warnings.at(-1)).toEqual({
            file: 'c.sql',
            message:
                'type "mood" does not exist, as far as the static catalog can tell after the DO block'
        });
        expect(guarded.type('select m from u').kind).toBe('gave-up');
        // Without the DO block, the same is the file's error
        await expect(
            Schema.load([{ file: 'd.sql', sql: 'create table u (m mood);' }])
        ).rejects.toThrow('d.sql:1:19: type "mood" does not exist');
    });

    it("keeps an extension's type opaque and does not guess its functions", async () => {
        const schema = await schemaOf(
            'create extension citext; create table t (name citext not null);'
        );
        expect(schema.warnings.some(w => w.message.includes('extension "citext"'))).toBe(true);
        const plain = schema.type('select name from t');
        expect(plain.kind === 'typed' && plain.columns[0]?.type.opaque).toBe(true);
        expect(schema.type('select name from t where name = $1').kind).toBe('gave-up');
    });

    it('follows search_path and schema-qualified names', async () => {
        const schema =
            'create schema app; set search_path = app, public; create table users (id int primary key); create table public.users (uid text);';
        expect(await typesOf(schema, 'select * from users')).toEqual({ id: 'int4' });
        expect(await typesOf(schema, 'select * from public.users')).toEqual({ uid: 'text?' });
    });

    it('makes a range type and its multirange', async () => {
        const schema = 'create type floatrange as range (subtype = float8);';
        expect(await typesOf(schema, "select '[1,2]'::floatrange as r")).toEqual({
            r: 'floatrange'
        });
        expect(await typesOf(schema, "select '{[1,2]}'::floatmultirange as m")).toEqual({
            m: 'floatmultirange'
        });
    });
});

describe('the names Postgres gives keys and foreign keys', () => {
    // The names below were measured on PGlite 0.6.3 (Postgres 19). A key that its statement
    // names not takes the first free name of the table, its columns and a label, as
    // test/corpus/ddl/scenarios.ts checks against PGlite. Where an index or a sequence that the
    // catalog leaves out may hold that name, the catalog can't tell which name Postgres chose.
    const conflict = (name: string): string =>
        `insert into t values (1) on conflict on constraint ${name} do nothing`;

    it('gives up on ON CONFLICT by a name that an index it leaves out may have taken', async () => {
        // Postgres names the key t_id_key1, since the partial index has t_id_key.
        const schema = await schemaOf(`
            create table t (id int);
            create index t_id_key on t (id) where id > 0;
            alter table t add unique (id);`);
        expect(schema.type(conflict('t_id_key1')).kind).toBe('gave-up');
        expect(schema.type(conflict('t_id_key')).kind).toBe('gave-up');
        expect(schema.type(conflict('t_other')).kind).toBe('error');
        // The key pins a row all the same.
        expect(typed(schema.type('select * from t where id = $1')).cardinality).toBe('zero-or-one');
    });

    it('takes a sequence, a CHECK constraint and a renamed index to hold the names they have', async () => {
        // Postgres names each key t_id_key1.
        for (const other of [
            'create sequence t_id_key',
            'alter table t add constraint t_id_key check (id > 0)',
            'create index i on t (id); alter index i rename to t_id_key'
        ]) {
            const schema = await schemaOf(
                `create table t (id int); ${other}; alter table t add unique (id);`
            );
            expect(schema.type(conflict('t_id_key1')).kind, other).toBe('gave-up');
        }
        // A name of another schema's is no matter: Postgres names the key t_id_key.
        const schema = await schemaOf(`
            create schema s;
            create sequence s.t_id_key;
            create table t (id int unique);`);
        expect(schema.type(conflict('t_id_key')).kind).toBe('typed');
        expect(schema.type(conflict('t_id_key1')).kind).toBe('error');
    });

    it('takes an index over an expression to hold any default name of an index', async () => {
        // Postgres names the expression's index t_lower_idx, and the unique index t_lower_idx1.
        const schema = await schemaOf(`
            create table t (id int, lower text);
            create index on t (lower(lower));
            create unique index on t (lower);
            alter table t add unique using index t_lower_idx1;`);
        expect(schema.warnings.map(w => w.message)).toEqual([
            'constraint using index t_lower_idx1, which is no unique index of t that the typer follows'
        ]);
    });

    it('is unsure of a foreign key name that a CHECK constraint may have, not an index', async () => {
        // Postgres names the foreign keys t_a_fkey1, after the CHECK constraint, and u_a_fkey,
        // since it numbers a foreign key's name only against constraints. Each is renamed to the
        // name its table's key on b would take, which then takes t_b_key1 and u_b_key1.
        const schema = await schemaOf(`
            create table r (id int primary key);
            create table t (a int references r, b int, constraint t_a_fkey check (a > 0));
            create index u_a_fkey on r (id);
            create sequence u_a_fkey1;
            create table u (a int references r, b int);
            alter table t rename constraint t_a_fkey1 to t_b_key;
            alter table u rename constraint u_a_fkey to u_b_key;
            alter table t add unique (b);
            alter table u add unique (b);`);
        const conflict = (table: string, name: string): string =>
            `insert into ${table} values (1) on conflict on constraint ${name} do nothing`;
        expect(schema.type(conflict('t', 't_b_key1')).kind).toBe('gave-up');
        expect(schema.type(conflict('u', 'u_b_key1')).kind).toBe('typed');
        expect(schema.type(conflict('u', 'u_b_key')).kind).toBe('error');
        expect(schema.warnings).toEqual([]);
    });

    it('follows the rest of an ALTER TABLE that it gives up on in one subcommand', async () => {
        // Postgres runs the statement whole, as PGlite shows: t_a_key goes, c comes, and t_b_idx
        // becomes the deferrable constraint t_u.
        const schema = await schemaOf(`
            create table t (a int unique, b int);
            create index on t ((b + 1));
            create unique index on t (b);
            alter table t drop constraint t_a_key, add column c text not null,
                add constraint t_u unique using index t_b_idx deferrable;`);
        expect(schema.warnings.map(w => w.message)).toEqual([
            'constraint using index t_b_idx, which is no unique index of t that the typer follows'
        ]);
        expect(columnsOf(schema.type('select * from t'))).toEqual({
            a: 'int4?',
            b: 'int4?',
            c: 'text'
        });
        expect(typed(schema.type('select * from t where a = $1')).cardinality).toBe('many');
        expect(typed(schema.type('select * from t where b = $1')).cardinality).toBe('many');
    });

    it('lets go the keys that a DROP INDEX without a schema may drop, in each schema of the path', async () => {
        // early's index over an expression may be named shown_a_idx, though Postgres named it
        // hidden_expr_idx: the typer can't tell which schema's index went, so neither pins a row.
        // A schema off the path keeps its key.
        const schema = await schemaOf(`
            create schema early;
            create schema off;
            create table early.hidden (a int);
            create index on early.hidden ((a + 1));
            create table shown (a int);
            create unique index shown_a_idx on shown (a);
            create table off.shown (a int);
            create unique index shown_a_idx on off.shown (a);
            set search_path = early, public;
            drop index shown_a_idx;
            set search_path = public;`);
        expect(typed(schema.type('select * from shown where a = $1')).cardinality).toBe('many');
        expect(typed(schema.type('select * from off.shown where a = $1')).cardinality).toBe(
            'zero-or-one'
        );
    });

    it('lets a key unsure of its name go, where a statement may rename it', async () => {
        const schema = await schemaOf(`
            create table t (id int);
            create index t_id_key on t (id) where id > 0;
            alter table t add unique (id);
            alter table t rename constraint t_id_key1 to t_id;`);
        expect(schema.warnings.map(w => w.message)).toEqual([
            "t's key on (id) may be t_id_key1, which is renamed: the typer can't tell its name, and it pins no row"
        ]);
        expect(typed(schema.type('select * from t where id = $1')).cardinality).toBe('many');
    });
});
