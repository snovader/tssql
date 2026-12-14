import { q, type Case } from '../../case.ts';

/**
 * Statements that pin a key, over keys/schema.sql. A DEFERRABLE key pins no row: SET CONSTRAINTS
 * can defer it to the commit, and until then a transaction may hold rows that break it. Each case
 * that pins one breaks it in `setup` first, so that a cardinality of `zero-or-one` fails when the
 * case is run. Each `setup` was run on PGlite, and the statement after it returned two rows, but
 * where a key that Postgres checks before the statement ends pins the row. So do the setups of
 * the cases over keys that the schema drops by the names Postgres gave them.
 */
export const cases: Case[] = [
    // A key of each kind on one table
    run('select * from items where id = $1', [1]),
    run(
        'select * from items where code = $1',
        ['c'],
        "set constraints items_code_key deferred; insert into items values (3, 'c', 3), (4, 'c', 4)"
    ),
    run(
        'select * from items where position = $1',
        [3],
        "insert into items values (3, 'c', 3), (4, 'd', 3)"
    ),
    run(
        'select label from items where position = $1 and id = $2',
        [3, 3],
        "insert into items values (3, 'c', 3), (4, 'd', 3)"
    ),
    // A write's own WHERE
    run(
        'update items set label = $2 where position = $1 returning id',
        [3, 'x'],
        "insert into items values (3, 'c', 3), (4, 'd', 3)"
    ),
    run(
        'delete from items where position = $1 returning id',
        [3],
        "insert into items values (3, 'c', 3), (4, 'd', 3)"
    ),
    run('update items set label = $2 where id = $1 returning id', [1, 'x']),
    // A deferrable primary key: its column stays NOT NULL
    run(
        'select id, name from nodes where id = $1',
        [3],
        "set constraints all deferred; insert into nodes values (3, null, 'a'), (3, null, 'b')"
    ),
    run('select id, parent from nodes', [], undefined, ['parent']),
    // A join that follows a deferrable key
    run(
        'select i.id, n.name from items i join nodes n on n.id = i.id where i.id = $1',
        [1],
        "set constraints all deferred; insert into nodes values (1, null, 'again')"
    ),
    run(
        'select i.id, n.name from nodes n join items i on i.id = n.id where n.id = $1',
        [1],
        "set constraints all deferred; insert into nodes values (1, null, 'again')"
    ),
    // A column's attributes with INITIALLY IMMEDIATE before DEFERRABLE
    run(
        'select * from ordered where id = $1',
        [3],
        "set constraints all deferred; insert into ordered values (3, 'c', 'v'), (3, 'd', 'w')"
    ),
    run(
        'select * from ordered where code = $1',
        ['c'],
        "set constraints all deferred; insert into ordered values (3, 'c', 'v'), (4, 'c', 'w')"
    ),
    run('select * from ordered where tag = $1', ['t']),
    // Table constraints, deferrable or not
    run(
        'select * from pairs where a = $1 and b = $2',
        [2, 2],
        "insert into pairs values (2, 2, 'x'), (2, 2, 'y')",
        ['note']
    ),
    run('select * from pairs where b = $1 and note = $2', [1, 'x']),
    run(
        'select * from versions where id = $1 and rev = $2',
        [2, 1],
        'insert into versions values (2, 1), (2, 1)'
    ),
    // Keys added later, and over a unique index
    run(
        'select * from later where id = $1',
        [3],
        'insert into later values (3, 3, 3), (3, 4, 4)',
        ['ref', 'slot', 'tag']
    ),
    run(
        'select * from later where ref = $1',
        [3],
        'set constraints later_ref deferred; insert into later values (3, 3, 3), (4, 3, 4)',
        ['slot', 'tag']
    ),
    run(
        'select * from later where slot = $1',
        [3],
        'set constraints later_slot deferred; insert into later values (3, 3, 3), (4, 4, 3)',
        ['ref', 'tag']
    ),
    run('select * from later where tag = $1', ['a'], undefined, [
        'ref',
        'slot'
    ]),
    // Not the index's columns: no key pins a row
    run(
        'select * from later where id = $1 and ref = $2 and slot = $3',
        [3, 3, 3],
        'set constraints all deferred; insert into later values (3, 3, 3), (3, 3, 3)',
        ['tag']
    ),
    // Keys copied by LIKE, and a partition's
    run('select * from copies where id = $1', [1], undefined, [
        'position',
        'label'
    ]),
    run(
        'select * from copies where position = $1',
        [3],
        "insert into copies values (3, 'c', 3), (4, 'd', 3)",
        ['label']
    ),
    run(
        'select * from parted_one where id = $1 and part = $2',
        [3, 1],
        'insert into parted values (3, 1), (3, 1)'
    ),
    run(
        'select * from parted where id = $1 and part = $2',
        [3, 1],
        'insert into parted values (3, 1), (3, 1)'
    ),
    // A table's immediate key that a partition's deferrable key stands in for
    ...['split', 'halves', 'thirds'].map(table =>
        run(
            `select * from ${table} where id = $1 and part = $2`,
            [3, 1],
            `set constraints all deferred; insert into ${table} values (3, 1), (3, 1)`
        )
    ),
    // Keys dropped by the name Postgres gave them
    run(
        'select * from duplicates where a = $1 and b = $2',
        [2, 2],
        'insert into duplicates values (2, 2, 2), (3, 2, 2)',
        ['id']
    ),
    run(
        'select * from merged where id = $1',
        [2],
        'insert into merged values (2), (2)'
    ),
    run(
        'select * from named where id = $1',
        [2],
        'insert into named values (2, 2), (2, 3)',
        ['ref']
    ),
    run(
        'select * from named where ref = $1',
        [2],
        'insert into named values (2, 2), (3, 2)',
        ['id']
    ),
    run(
        'select * from clash where id = $1',
        [2],
        'insert into clash values (2), (2)'
    ),
    run(
        'select * from aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa where id = $1',
        [2],
        'insert into aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa values (2), (2)'
    ),
    run(
        'select * from included where id = $1',
        [2],
        'insert into included values (2), (2)'
    ),
    run(
        'select * from unsure where id = $1',
        [2],
        'insert into unsure values (2), (2)'
    ),
    run(
        'select * from bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb where id = $1',
        [2],
        'insert into bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb values (2), (2)'
    ),
    // A partition's key that went with its table's, and keys that never reached a partition
    run(
        'select * from regions_one where region = $1 and a = $2',
        [1, 2],
        'insert into regions values (2, 1, 2), (3, 1, 2)',
        ['id']
    ),
    run(
        'select * from zones_one where zone = $1 and a = $2',
        [1, 2],
        'insert into zones_one values (2, 1, 2), (3, 1, 2)',
        ['id']
    ),
    run(
        'select * from zones_one where zone = $1 and id = $2',
        [1, 2],
        'insert into zones_one values (2, 1, 2), (2, 1, 3)',
        ['a']
    ),
    run(
        'select * from zones where zone = $1 and a = $2',
        [1, 2],
        'insert into zones values (2, 1, 2), (3, 1, 2)',
        ['id']
    ),
    run(
        'select * from zones where zone = $1 and id = $2',
        [1, 2],
        'insert into zones values (2, 1, 2), (2, 1, 3)',
        ['a']
    ),
    // A key of another schema that kept its name when the search path's index was renamed
    run(
        'select * from other.labels where id = $1',
        [2],
        'insert into other.labels values (2), (2)'
    ),
    run('select * from labels where id = $1', [1]),
    // Copies named by their index's own column names, and in the order the indexes were made
    run(
        'select * from renamed_copy where b = $1',
        [2],
        'insert into renamed_copy values (2), (2)'
    ),
    run(
        'select * from kept where id = $1',
        [2],
        'insert into kept values (2), (2)'
    ),
    run(
        'select * from mixed_copy where a = $1',
        [2],
        'insert into mixed_copy values (2), (2)'
    ),
    run(
        'select * from places_copy where a = $1',
        [2],
        'set constraints all deferred; insert into places_copy values (2), (2)'
    ),
    // Keys named as the foreign keys that went with what they referenced, and dropped by name
    ...['d', 'e', 'f'].map(column =>
        run(
            `select * from links where ${column} = $1`,
            [2],
            'insert into links values (null, null, null, 2, 2, 2), (null, null, null, 2, 2, 2)',
            ['a', 'b', 'c', 'd', 'e', 'f'].filter(n => n !== column)
        )
    ),
    // A key replaced in one ALTER TABLE, and dropped by its name. A key that USING INDEX may
    // have made deferrable, and one that a rename from another schema's path may have reached.
    run(
        'select * from replaced where a = $1',
        [2],
        'insert into replaced values (2), (2)'
    ),
    run(
        'select * from deferred_using where a = $1',
        [2],
        'insert into deferred_using values (2), (2)'
    ),
    run(
        'select * from shown where a = $1',
        [2],
        'insert into shown values (2), (2)'
    ),
    // Keys named as a unique index that a DROP CONSTRAINT left, and as foreign keys that went
    // with an INCLUDE column's key and with a renamed table's own key
    run(
        'select * from fk_index where b = $1',
        [2],
        'insert into fk_index values (2, 2), (3, 2)'
    ),
    run(
        'select * from inc_ref where b = $1',
        [2],
        'insert into inc_ref values (null, 2), (null, 2)',
        ['a']
    ),
    run(
        'select * from self_new where b = $1',
        [2],
        'insert into self_new values (2, null, 2), (3, null, 2)',
        ['parent']
    ),
    // A key that an ALTER TABLE dropped, though the typer gave up on another of its subcommands
    run(
        'select * from undone where a = $1',
        [2],
        'insert into undone values (2, 2), (2, 3)',
        ['b']
    ),
    // Keys named as an index of a schema off the path, which DROP INDEX left, and as foreign
    // keys that went with a moved table's key and with the key of the table they reference
    run(
        'select * from off_path.off_path where b = $1',
        [2],
        'insert into off_path.off_path values (2, 2), (3, 2)',
        ['a']
    ),
    run(
        'select * from moved_to.moved where b = $1',
        [2],
        'insert into moved_to.moved values (2, null, 2), (3, null, 2)',
        ['parent']
    ),
    run(
        'select * from twin where b = $1',
        [2],
        'insert into twin values (2, null, 2), (3, null, 2)',
        ['p']
    )
];

/** A statement, its arguments, the setup that breaks the key it pins, and its nullable columns. */
function run(
    sql: string,
    args: unknown[],
    setup?: string,
    nullable?: string[]
): Case {
    return {
        ...q(sql, nullable),
        args,
        ...(setup != null && { setup })
    };
}
