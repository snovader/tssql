-- How much each author has published. Postgres keeps no NOT NULL for a view's
-- columns; the typer works them out from the view's query.
create view author_stats as
select
    u.id as author_id,
    u.name,
    count(p.id) as published,
    max(p.published_at) as last_published_at
from users u
left join posts p on p.author_id = u.id and p.status = 'published'
where u.role <> 'reader'
group by u.id, u.name;
