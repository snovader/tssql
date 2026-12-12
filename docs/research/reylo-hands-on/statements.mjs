export const statements = {
    outer_join: `select u.id, u.name, p.title, p.status from users u left join posts p on p.user_id = u.id`,
    outer_join_where: `select u.id, p.title from users u left join posts p on p.user_id = u.id where p.id is not null`,
    aggregate: `select count(*) as n, max(created_at) as latest, avg(rating) as avg_rating from posts where user_id = :uid`,
    group_by: `select user_id, count(*) as n from posts group by user_id`,
    unique_lookup: `select id, name, email, bio from users where id = :id`,
    json_build: `select u.id, json_build_object('name', u.name, 'posts', coalesce(json_agg(json_build_object('id', p.id, 'title', p.title, 'status', p.status)) filter (where p.id is not null), '[]')) as doc from users u left join posts p on p.user_id = u.id where u.id = :id group by u.id`,
    jsonb_column: `select settings, settings->>'theme' as theme from users`,
    view: `select * from user_post_counts where user_id = :id`,
    view_all: `select name, post_count, last_post from user_post_counts`,
    functions: `select slugify(title) as slug, author_name(id) as author, slugify(body) as body_slug from posts`,
    insert_returning: `insert into users (name, email, bio) values (:name, :email, :bio) returning id, email`,
    update_none: `update posts set status = :status where id = :id`,
    domain_param: `select id from users where email = :email`,
    scalar_value: `select count(*) from users`,
    error: `select u.emial from users u`
};
