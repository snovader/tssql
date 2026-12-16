insert into items values (1, null, '{}'), (2, '2', '{"a": 1}');
insert into pairs values (1, 2);
insert into derived (id, a) values (1, 'x'), (2, null);
insert into moments values
  (1, '2020-01-01 12:34:56+00', '2020-01-01 12:34:56', '2020-01-01', '1 mon 2 days 03:04:05', '12:34', '12:34+02', '((0,0),(1,1))', '<(0,0),1>', '((0,0),(1,1),(1,0))'),
  (2, 'infinity', 'infinity', 'infinity', 'infinity', '24:00', '24:00-15:59', '((0,0),(0,0))', '<(0,0),0>', '[(0,0),(1,1)]'),
  (3, '-infinity', '-infinity', '-infinity', '-infinity', '00:00', '00:00+15:59', '((5,5),(6,6))', '<(1,1),2>', '((0,0))');
-- An empty scalar sub-SELECT is a NULL of the domain's type already, which no check stops.
insert into tallies (n, m) values ((select n from tallies where false), 1);
