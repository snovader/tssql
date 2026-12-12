export const statements = {
    positional: `select id, name from users where id = $1`,
    positional_untyped_insert: `insert into posts (user_id, title, body) values ($1, $2, $3) returning id`,
    lateral_json: `select u.id, (select jsonb_agg(jsonb_build_object('t', p.title, 'r', p.rating)) from posts p where p.user_id = u.id) as posts from users u`,
    cte_limit1: `with recent as (select * from posts order by created_at desc) select title from recent limit 1`
};
