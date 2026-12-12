-- Rows for the JSON corpus: NULLs everywhere they may be, NaN and the infinities, a team with
-- no members, a member with no tasks, empty arrays and arrays with NULL elements, two-dimensional
-- arrays, and text outside the Basic Multilingual Plane.
insert into teams (id, name, "DisplayName", founded, settings, notes) values
    (1, 'Core', 'The Core 🚀', '2001-02-03', '{"theme": "dark", "flags": [1, 2]}', '{"a": 1, "a": 2}'),
    (2, 'Edge', null, null, 'null', null),
    (3, 'Empty', '', '-infinity', null, '[]'),
    (9007199254740993, 'Big', 'big', 'infinity', '{}', 'null');

insert into members (id, team_id, name, nickname, rate, ratio, joined, birthday, avatar, priority, level, spot, tags, grid, rank) values
    (1, 1, 'Ada', 'ada', 12.50, 0.5, '2020-01-01 10:00+00', '1990-12-10', '\xdeadbeef', 'high', 'one', '(1,2)', '{a,b}', '{{1,2},{3,4}}', 1.5),
    (2, 1, 'Bo', null, 'NaN', 'Infinity', 'infinity', null, null, 'low', null, null, '{}', '{}', 'NaN'),
    (3, 2, 'Cy 😀', '', '-Infinity', '-Infinity', '-infinity', '2000-02-29', '\x', 'low', 'two', '(,)', '{NULL,c}', '{1,NULL}', 'Infinity'),
    (4, null, 'Di', null, null, 'NaN', '1999-12-31 23:59:59.999+00', null, null, 'high', null, '(3,)', '{d}', null, 0),
    (5, 9007199254740993, 'Ed', 'e', 99999999999999999999.5, 1e300, '2024-06-06 06:06+00', null, '\x00', 'low', 'one', null, '{e,NULL}', '{{1},{NULL}}', -1);

insert into tasks (id, member_id, title, done, due, estimate, weight) values
    (1, 1, 'write', true, '2024-01-01 09:00', '1 day', 3),
    (2, 1, 'read', false, null, null, null),
    (3, 3, 'ship', false, 'infinity', '2 hours 30 minutes', -1),
    (4, null, 'orphan', true, '2024-02-29 00:00', '-1 mons', 0),
    (5, 5, 'big', false, '-infinity', '0', 32767);
