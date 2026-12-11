import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { Driver } from "../src/config.ts";
import { openPglite } from "../src/describe/pglite.ts";
import { openPostgres } from "../src/describe/postgres.ts";
import type { Describer } from "../src/describe/types.ts";
import { PostgresTyper } from "../src/postgres/typer.ts";

const schema = `
  create type mood as enum ('happy', 'sad');
  create domain email_address as text check (value like '%@%');
  create table users (
    id serial primary key,
    name text not null,
    email email_address,
    moods mood[] not null default '{}',
    created_at timestamptz not null default now()
  );
  create table posts (
    id serial primary key,
    author_id int not null references users(id),
    title text not null,
    body text,
    views int8 not null default 0,
    tags text[] not null default '{}'
  );
`;

let db: Describer;
const typers = new Map<Driver, PostgresTyper>();

async function types(text: string, driver: Driver = "pg") {
  if (!typers.has(driver)) typers.set(driver, new PostgresTyper(db, driver));
  const result = await typers.get(driver)!.statement(text);
  assert.ok(result.ok, `expected types, got: ${!result.ok && result.message}`);
  return { row: Object.fromEntries(result.columns.map((c) => [c.name, c.type])), params: result.params };
}

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "tssql-"));
  writeFileSync(join(dir, "schema.sql"), schema);
  db = await openPglite([join(dir, "schema.sql")], dir);
});
after(() => db.close());

describe("types", () => {
  test("a table's columns, NOT NULL or not", async () => {
    assert.deepEqual(await types("select id, name, email, created_at from users where id = $1"), {
      row: { id: "number", name: "string", email: "string | null", created_at: "Date" },
      params: ["number"],
    });
  });

  test("enums, domains and arrays", async () => {
    const { row } = await types("select moods, email, tags from users, posts");
    assert.deepEqual(row, { moods: "string", email: "string | null", tags: "string[]" });
    // postgres.js parses arrays of every type, enums included.
    assert.equal((await types("select moods from users", "postgres")).row.moods, '("happy" | "sad")[]');
    assert.equal((await types("select 'happy'::mood as m")).row.m, '"happy" | "sad"');
  });

  test("what each driver makes of an int8", async () => {
    assert.equal((await types("select views from posts", "pg")).row.views, "string");
    assert.equal((await types("select views from posts", "pglite")).row.views, "number");
    assert.deepEqual((await types("select id from posts where views > $1")).params, ["number | bigint | string"]);
  });

  test("an error, where the database places it", async () => {
    const result = await new PostgresTyper(db, "pg").statement("select nmae from users");
    assert.deepEqual(result, { ok: false, message: 'column "nmae" does not exist', position: 8, hint: 'Perhaps you meant to reference the column "users.name".' });
  });
});

describe("nullability", () => {
  test("the null side of an outer join", async () => {
    const { row } = await types("select u.id, u.name, p.title, p.id as post_id from users u left join posts p on p.author_id = u.id");
    assert.deepEqual(row, { id: "number", name: "string", title: "string | null", post_id: "number | null" });
    const right = await types("select u.name, p.title from users u right join posts p on p.author_id = u.id");
    assert.deepEqual(right.row, { name: "string | null", title: "string" });
    const star = await types("select p.* from users u left join posts p on p.author_id = u.id");
    assert.equal(star.row.title, "string | null");
  });

  test("a strict test in WHERE rules the null side out", async () => {
    const { row, params } = await types("select u.id, p.title, p.body from users u left join posts p on p.author_id = u.id where p.title ilike $1");
    assert.deepEqual(row, { id: "number", title: "string", body: "string | null" });
    assert.deepEqual(params, ["string"]);
    assert.equal((await types("select body from posts where body is not null")).row.body, "string");
  });

  test("expressions", async () => {
    const { row } = await types("select count(*) as n, count(*)::int as m, coalesce(body, '') as b, max(views) as top, exists(select 1) as e, 1 as one, title || '!' as t from posts group by body, title");
    assert.deepEqual(row, { n: "string", m: "number", b: "string", top: "string | null", e: "boolean", one: "number", t: "string" });
  });

  test("a CTE or a set operation is not followed", async () => {
    assert.equal((await types("with x as (select id from users) select id from x")).row.id, "number | null");
    assert.equal((await types("select id from users union select id from posts")).row.id, "number | null");
  });

  test("parameters that the statement lets be NULL", async () => {
    assert.deepEqual((await types("insert into users (name, email) values ($1, $2) returning id")).params, ["string", "string | null"]);
    assert.deepEqual((await types("update users set email = $1, name = $2 where id = $3")).params, ["string | null", "string", "number"]);
    assert.deepEqual((await types("select id from posts where ($1::int is null or author_id = $1)")).params, ["number | null"]);
    assert.deepEqual((await types("select id from posts where body is not distinct from $1")).params, ["string | null"]);
  });
});

describe("a running Postgres, through postgres.js", () => {
  let server: PGLiteSocketServer;
  let pglite: PGlite;
  let live: Describer;

  before(async () => {
    pglite = await PGlite.create();
    await pglite.exec(schema);
    server = new PGLiteSocketServer({ db: pglite, port: 0 });
    await server.start();
    live = await openPostgres(`postgres://postgres@${server.getServerConn()}/postgres`);
  });
  after(async () => {
    await live.close();
    await server.stop();
    await pglite.close();
  });

  test("describes like PGlite does", async () => {
    const typer = new PostgresTyper(live, "postgres");
    const result = await typer.statement("select u.id, p.title, u.moods from users u left join posts p on p.author_id = u.id where u.id = $1");
    assert.deepEqual(result, { ok: true, columns: [{ name: "id", type: "number" }, { name: "title", type: "string | null" }, { name: "moods", type: '("happy" | "sad")[]' }], params: ["number"] });
    const failure = await typer.statement("select nmae from users");
    assert.equal(failure.ok, false);
    assert.equal(!failure.ok && failure.position, 8);
  });

  test("says when the database cannot be reached", async () => {
    await assert.rejects(openPostgres("postgres://postgres@127.0.0.1:1/postgres"), /Could not connect to the database/);
  });
});
