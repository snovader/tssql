// Where the static typer and Postgres are known to disagree over the corpus, and why: each
// statement of the corpus that is not listed here must agree. The package's README describes the
// same gaps in prose.
import type { DifferenceKind } from '../source/pglite.ts';
import type { DdlKind } from './ddl.ts';

export interface Known {
    kind: DifferenceKind;
    why: string;
}

const groups: Array<{
    kind: DifferenceKind;
    why: string;
    statements: string[];
}> = [
    {
        kind: 'false-error',
        why: "parser: the grammar is libpg-query's Postgres 18, which has no IGNORE NULLS; PGlite is Postgres 19",
        statements: [
            'select lag(staff_id) ignore nulls over (order by visit_id), first_value(reason) ignore nulls over (order by visit_id) from visits'
        ]
    },
    {
        kind: 'missed-error',
        why: 'DISTINCT: ORDER BY against DISTINCT ON, and inside an aggregate with DISTINCT, is not checked',
        statements: [
            'select array_agg(distinct reason order by visit_id) from visits',
            'select distinct on (patient_id) visit_id from visits order by scheduled_for'
        ]
    },
    {
        kind: 'missed-error',
        why: 'WITH: a data-modifying WITH below the top level is not refused',
        statements: [
            'select * from (with t as (delete from audit_log returning *) select * from t) x'
        ]
    },
    {
        kind: 'missed-error',
        why: 'collations: collation names are not checked',
        statements: ['select mrn collate "nope" from patients']
    },
    {
        kind: 'missed-error',
        why: 'comparability: whether a type can be compared for DISTINCT, GROUP BY, ORDER BY or UNION is not checked',
        statements: [
            'select distinct intake from patients',
            'select intake from patients union select intake from patients',
            'select intake, count(*) from patients group by intake',
            'select mrn from patients order by intake'
        ]
    },
    {
        kind: 'missed-error',
        why: 'grouping: GROUP BY validity through grouping sets and subqueries is not checked',
        statements: [
            'select clinic_id, grouping(status) from visits group by clinic_id',
            'select patient_id, (select v.fee) from visits v group by patient_id',
            'select patient_id, fee from visits group by rollup (patient_id)'
        ]
    },
    {
        kind: 'missed-error',
        why: 'literals: input of regclass, jsonpath, time zones and anonymous composites is not checked',
        statements: [
            'select mrn from patients where home = \'("12 Byron Ln",London,N1)\'',
            "select 'no_such_table'::regclass",
            "select mrn from patients where registered_at = '2020-01-01 00:00 +25:00'",
            "select timestamptz '2021-01-01 00:00 Mars/Phobos'",
            "select mrn from patients where home = 'x'",
            "select mrn from patients where profile @? '$.a['"
        ]
    },
    {
        kind: 'missed-error',
        why: "recursive queries: the restrictions on a recursive query's form are not checked",
        statements: [
            'with recursive t(n) as (select 1 union all select s.staff_id from staff s left join t on t.n = s.manager_id) select * from t',
            'with recursive t(n) as (select 1 union all select max(n) + 1 from t) select * from t',
            'with recursive t(n) as (select 1 union all select (select n + 1 from t)) select * from t',
            'with recursive t(n) as (select 1 union all select n + 1 from t where n < 3 order by 1) select * from t'
        ]
    },
    {
        kind: 'missed-error',
        why: 'set operations: ORDER BY after a set operation is not checked against its output columns',
        statements: [
            'select patient_id from patients union select visit_id from visits order by mrn',
            'select patient_id from patients union select visit_id from visits order by patient_id + 1'
        ]
    },
    {
        kind: 'missed-error',
        why: 'set-returning functions: where a set-returning function may be called is not checked',
        statements: [
            'select sum(generate_series(1, 3))',
            'select mrn from patients where generate_series(1, 2) = 1',
            'select case when true then generate_series(1, 2) end'
        ]
    },
    {
        kind: 'missed-error',
        why: 'subqueries: the column count of an IN subquery is not checked',
        statements: [
            'select mrn from patients where patient_id in (select patient_id, visit_id from visits)'
        ]
    },
    {
        kind: 'missed-error',
        why: "type modifiers: a type's modifiers are not checked",
        statements: [
            'select 1::numeric(2000)',
            "select 'a'::varchar(0)",
            'select 1::text(5)'
        ]
    },
    {
        kind: 'error-message',
        why: 'functions: WITHIN GROUP on a plain aggregate is reported as a missing function',
        statements: ['select count(*) within group (order by fee) from visits']
    },
    {
        kind: 'error-message',
        why: 'names: Postgres words a reference it cannot reach differently',
        statements: [
            'select given_name.family_name.x.y from patients',
            'select patients.mrn from patients p',
            'select * from patients p, (select * from visits v where v.patient_id = p.patient_id) x'
        ]
    },
    {
        kind: 'error-message',
        why: 'parameters: a parameter used with two types is reported as the type mismatch it causes',
        statements: [
            'insert into audit_log (action, actor) values ($1, $1)',
            'select $1 from patients group by $1 having $1'
        ]
    },
    {
        kind: 'error-message',
        why: 'recursive queries: a malformed recursive query is reported as a missing relation',
        statements: [
            'with recursive t as (select n from t) select * from t',
            'with recursive t(n) as (select 1 union all select n + 1 from t union all select n + 2 from t) select * from t',
            'with recursive t(n) as (select n from t union all select 1) select * from t'
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: JSON_ARRAY(query)',
        statements: ['select json_array(select id from users) as ids']
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: a field of an anonymous record',
        statements: [
            "select (row(1, 'a')).f1",
            "select (pair).f1 from (select row(1, 'a') as pair) pairs"
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: JSON_TABLE',
        statements: [
            "select jt.* from patients p, json_table(p.profile, '$.tags[*]' columns (ord for ordinality, tag text path '$', missing int path '$.nope')) jt",
            "select p.patient_id, jt.phone from patients p left join json_table(p.profile, '$.contact' columns (phone text path '$.phone')) jt on true"
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: MERGE',
        statements: [
            "MERGE INTO vehicles v USING (VALUES ($1::text, $2::int)) AS src(plate, depot) ON v.plate = src.plate WHEN MATCHED THEN UPDATE SET depot_id = src.depot WHEN NOT MATCHED THEN INSERT (depot_id, kind, plate, capacity) VALUES (src.depot, 'van', src.plate, 100)",
            "merge into audit_log a using (values (1, 'x')) s(id, act) on a.log_id = s.id when matched then update set action = s.act when not matched then insert (action) values (s.act) returning merge_action(), a.*"
        ]
    },
    {
        kind: 'gave-up',
        why: "not typed statically: a write that a rule rewrites, whose actions aren't followed",
        statements: [
            'insert into redirected (name) values ($1) returning id, name',
            'delete from muted where id = $1 returning id',
            'insert into logged (id, name) values ($1, $2) on conflict (id) do nothing returning id',
            'with l as (insert into logged (name) values ($1) returning id) select id from l'
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: TABLESAMPLE',
        statements: [
            'select visit_id, staff_id from visits tablesample system (100) repeatable (1) where staff_id is not null',
            'select mrn from patients tablesample nope (10)',
            'select patient_id, phone from patients tablesample bernoulli (100)',
            "select mrn from patients tablesample bernoulli ('x')",
            'select * from clinic_load tablesample system (10)'
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: UPDATE SET (...) = (subquery)',
        statements: [
            "update rooms set (label, floor_area) = (select 'L', 1.5) where clinic_id = 1 and room_no = 2 returning *",
            "update rooms set (label, floor_area) = (select 'L') where clinic_id = 1"
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: a * outside a target list',
        statements: [
            "select row(1, 'a'), row(1, 2) = row(1, 2), row(clinic_id, name), (1, 'a'), c.location = row('a', 'b', 'c')::address, row(c.*), c::text, count(c) over () from clinics c"
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: a recursive query with SEARCH or CYCLE',
        statements: [
            'with recursive sub as (select staff_id, manager_id from staff where manager_id is null union all select s.staff_id, s.manager_id from staff s join sub on s.manager_id = sub.staff_id) search depth first by staff_id set ord cycle staff_id set is_cycle using path select staff_id, manager_id, is_cycle from sub order by ord',
            'with recursive t(n) as (select 1 union all select n + 1 from t where n < 3) cycle nope set c using p select * from t'
        ]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: an UPDATE of part of a column',
        statements: ["update patients set home.zip = 'x'"]
    },
    {
        kind: 'gave-up',
        why: 'not typed statically: writing through a view',
        statements: [
            "update active_staff set role = 'x' where staff_id = 1 returning *",
            "insert into clinic_load (name) values ('x')",
            "update clinic_load set name = 'x'",
            'delete from patient_last_visit'
        ]
    }
];

/** The known differences, by statement. */
export const known = new Map<string, Known>(
    groups.flatMap(g =>
        g.statements.map(sql => [sql, { kind: g.kind, why: g.why }] as const)
    )
);

/**
 * Statements whose columns the analysis of a described statement (nullability.ts) calls NOT
 * NULL, where the truth it is held against calls them nullable: each with those columns, and why.
 * Without a hand-written truth, the static typer's answer stands in for it, and may be the one
 * that's wrong.
 */
const describedGroups: Array<{
    why: string;
    statements: Array<[sql: string, columns: string[]]>;
}> = [
    {
        why: 'the static typer, standing in for the truth, calls nullable whatever reads a column that ROLLUP groups; coalesce() and IS NULL over one are not NULL in the subtotal rows, as running them shows',
        statements: [
            [
                "select coalesce(status::text, 'all') as status, count(*) from visits group by rollup (status)",
                ['status']
            ],
            [
                'select clinic_id is null as total, clinic_id + 1 as next, count(*) from visits group by rollup (clinic_id)',
                ['total']
            ]
        ]
    },
    {
        why: "the static typer, standing in for the truth, takes the fields of `(p).*` for a composite type's, which have no NOT NULL; p is a table's row, whose NOT NULL columns Postgres describes as the table's",
        statements: [
            [
                'select (p).*, (p).mrn, p.home, (p.home).city, (p).home.street from patients p where patient_id = 1',
                [
                    'patient_id',
                    'mrn',
                    'given_name',
                    'family_name',
                    'born_on',
                    'tags',
                    'registered_at',
                    'priority',
                    'mrn'
                ]
            ]
        ]
    }
];

export const knownDescribed = new Map<
    string,
    { columns: string[]; why: string }
>(
    describedGroups.flatMap(g =>
        g.statements.map(
            ([sql, columns]) => [sql, { columns, why: g.why }] as const
        )
    )
);

/** The known differences of the DDL scenarios: by scenario, each a kind, its statement, and why. */
export const knownDdl: Record<
    string,
    Array<{ kind: DdlKind; sql?: string; why: string }> | undefined
> = {
    'composite types: attributes added, dropped, retyped, renamed': [
        {
            kind: 'error-message',
            sql: "select row('a', 'b', 'c', 'd')::addr",
            why: 'Postgres converts the fields before it counts them'
        }
    ],
    'a default of the wrong type is refused': [
        {
            kind: 'schema-missed-error',
            why: 'a default is not checked against its column type'
        }
    ],
    'data that Postgres refuses stops the script': [
        {
            kind: 'schema-missed-error',
            why: 'rows are not followed, so a constraint they break goes unseen'
        }
    ],
    'an aggregate in the old syntax is not followed': [
        {
            kind: 'gave-up',
            sql: 'select longest(word) from w',
            why: 'the old aggregate syntax is skipped, and a statement that uses the aggregate gives up'
        }
    ],
    'a function with %TYPE in its signature is not followed': [
        {
            kind: 'gave-up',
            sql: 'select same_id(id) from t',
            why: '%TYPE is skipped, and a statement that calls the function gives up'
        }
    ],
    sequences: [
        {
            kind: 'false-error',
            sql: 'select last_value, is_called from counter',
            why: 'sequences are not relations of the static catalog'
        },
        {
            kind: 'missed-error',
            sql: "select nextval('nope')",
            why: 'sequences are not relations of the static catalog'
        }
    ],
    'functions: created, replaced, overloaded and dropped': [
        {
            kind: 'error-message',
            sql: 'select proc(1)',
            why: 'procedures are not followed'
        },
        { kind: 'gave-up', sql: 'call proc(1)', why: 'not typed statically' }
    ],
    'a SQL function whose body is wrong is refused': [
        { kind: 'schema-missed-error', why: "a function's body is not read" }
    ],
    'a SQL function whose body returns the wrong type is refused': [
        { kind: 'schema-missed-error', why: "a function's body is not read" }
    ],
    'dropping a function a view uses is refused': [
        {
            kind: 'schema-missed-error',
            why: 'what depends on a function is not followed'
        }
    ],
    'dropping a missing constraint is refused': [
        {
            kind: 'schema-missed-error',
            why: 'CHECK constraints are not followed by name'
        }
    ],
    'views with options and check option; temporary views': [
        {
            kind: 'gave-up',
            sql: 'insert into chk2 (id, b) values (1, $1) returning *',
            why: 'not typed statically'
        }
    ],
    'a DO block changes the schema out of sight': [
        {
            kind: 'gave-up',
            sql: 'select * from "public"."made"',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        },
        {
            kind: 'gave-up',
            sql: 'select * from "public"."t"',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        },
        {
            kind: 'gave-up',
            sql: 'select hidden from t',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        },
        {
            kind: 'gave-up',
            sql: 'select x from made',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        }
    ],
    'a DO block that creates a type only where it is missing': [
        {
            kind: 'gave-up',
            sql: 'insert into t values ($1, $2)',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        },
        {
            kind: 'gave-up',
            sql: 'select * from "public"."t"',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        },
        {
            kind: 'gave-up',
            sql: 'select id, m from t',
            why: 'a DO block that runs DDL makes the static typer give up on every statement'
        }
    ],
    'a DO block that performs a function of the schema changes it out of sight':
        [
            {
                kind: 'gave-up',
                sql: 'select * from "public"."t"',
                why: 'a DO block that calls a function of the schema makes the static typer give up on every statement'
            },
            {
                kind: 'gave-up',
                sql: 'select hidden from t',
                why: 'a DO block that calls a function of the schema makes the static typer give up on every statement'
            }
        ],
    'a DO block that calls a procedure of the schema changes it out of sight': [
        {
            kind: 'gave-up',
            sql: 'select * from "public"."u"',
            why: 'a DO block that calls a procedure of the schema makes the static typer give up on every statement'
        },
        {
            kind: 'gave-up',
            sql: 'select x from u',
            why: 'a DO block that calls a procedure of the schema makes the static typer give up on every statement'
        }
    ],
    'a DO block that calls a procedure named as a built-in function changes it out of sight':
        [
            {
                kind: 'gave-up',
                sql: 'select * from "public"."t"',
                why: 'a DO block that calls a procedure makes the static typer give up on every statement'
            },
            {
                kind: 'gave-up',
                sql: 'select hidden from t',
                why: 'a DO block that calls a procedure makes the static typer give up on every statement'
            }
        ],
    'a DO block that performs a function of the schema inside a statement changes it out of sight':
        [
            {
                kind: 'gave-up',
                sql: 'select * from "public"."t"',
                why: 'a DO block that calls a function of the schema makes the static typer give up on every statement'
            },
            {
                kind: 'gave-up',
                sql: 'select hidden from t',
                why: 'a DO block that calls a function of the schema makes the static typer give up on every statement'
            }
        ],
    'a DO block that performs from a function of the schema changes it out of sight':
        [
            {
                kind: 'gave-up',
                sql: 'select * from "public"."t"',
                why: 'a DO block that calls a function of the schema makes the static typer give up on every statement'
            },
            {
                kind: 'gave-up',
                sql: 'select hidden from t',
                why: 'a DO block that calls a function of the schema makes the static typer give up on every statement'
            }
        ],
    'an extension Postgres does not have is refused': [
        {
            kind: 'schema-missed-error',
            why: 'which extensions Postgres has is not known'
        }
    ],
    'columns reordered by drop and add': [
        {
            kind: 'gave-up',
            sql: 'select row(t.*) from t',
            why: 'not typed statically'
        }
    ],
    'NOT NULL that is NOT VALID still lets old NULLs through': [
        {
            kind: 'missed-not-null',
            sql: 'select * from "public"."t"',
            why: 'NOT VALID leaves old rows unchecked, so the column is kept nullable though Postgres marks it NOT NULL'
        }
    ]
};
