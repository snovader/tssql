import assert from "node:assert/strict";
import { test } from "node:test";
import { isFragment, sql } from "../src/index.ts";
import { compile } from "../src/kysely.ts";
import { prepared, statementName } from "../src/pg.ts";

test("numbers each value", () => {
  const q = sql`select * from users where id = ${1} and name = ${"a"}`;
  assert.equal(q.text, "select * from users where id = $1 and name = $2");
  assert.deepEqual(q.values, [1, "a"]);
});

test("splices fragments and numbers their values in order", () => {
  const status = "published";
  const filter = sql.fragment`and status = ${status}`;
  const q = sql`select * from posts where author_id = ${7} ${filter} ${true ? sql`and title ilike ${"%x%"}` : sql``} limit ${10}`;
  assert.equal(q.text, "select * from posts where author_id = $1 and status = $2 and title ilike $3 limit $4");
  assert.deepEqual(q.values, [7, "published", "%x%", 10]);
});

test("an empty fragment adds nothing", () => {
  const q = sql`select 1 ${false ? sql`where false` : sql``}`;
  assert.equal(q.text, "select 1 ");
  assert.deepEqual(q.values, []);
});

test("a query is also a fragment, for subqueries", () => {
  const sub = sql`select author_id from posts where status = ${"draft"}`;
  const q = sql`select * from users where id in (${sub}) and id > ${3}`;
  assert.ok(isFragment(sub));
  assert.equal(q.text, "select * from users where id in (select author_id from posts where status = $1) and id > $2");
  assert.deepEqual(q.values, ["draft", 3]);
});

test("reads the template raw, except escaped backticks and dollars", () => {
  const q = sql`select '\d+' ~ name, \`x\`, '\${y}' from t`;
  assert.equal(q.text, "select '\\d+' ~ name, `x`, '${y}' from t");
});

test("pg: a prepared statement's name follows its text", () => {
  const a = prepared(sql`select ${1}`);
  assert.equal(a.text, "select $1");
  assert.deepEqual(a.values, [1]);
  assert.equal(a.name, statementName("select $1"));
  assert.notEqual(statementName("select $1"), statementName("select $2"));
  assert.ok(a.name.length <= 63);
});

test("kysely: compiles to a raw CompiledQuery", () => {
  const compiled = compile(sql`select ${1} as x`);
  assert.equal(compiled.sql, "select $1 as x");
  assert.deepEqual(compiled.parameters, [1]);
  assert.equal(compiled.query.kind, "RawNode");
});
