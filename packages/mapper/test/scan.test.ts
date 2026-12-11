import assert from "node:assert/strict";
import { test } from "node:test";
import { scan } from "../src/scan.ts";
import { render, variants } from "../src/variants.ts";

const src = (body: string) => `import { sql } from "tssql";\n${body}`;
const kinds = (source: string, root = 0) => scan(source, ["tssql"])!.roots[root]!.slots.map((s) => s.kind);

test("finds nothing without an import of the tag", () => {
  assert.deepEqual(scan("const q = sql`select 1`;", ["tssql"])!.roots, []);
  assert.deepEqual(scan('import type { sql } from "tssql";\nconst q = sql`select 1`;', ["tssql"])!.roots, []);
});

test("follows the tag's local name and the configured modules", () => {
  const roots = scan('import { sql as q } from "my-db";\nq`select 1`;', ["my-db"])!.roots;
  assert.equal(roots.length, 1);
  assert.equal(roots[0]!.local, "q");
});

test("classifies each interpolation", () => {
  const source = src(`
    const active = sql.fragment\`deleted_at is null\`;
    export const q = (id: number, all: boolean) => sql\`select * from users where id = \${id} and \${active} \${all ? sql\`\` : sql\`and admin\`}\`;
  `);
  assert.deepEqual(kinds(source), ["value", "fragment", "choice"]);
});

test("inline fragments are not statements of their own; a value's sql`` is", () => {
  const source = src("sql`select ${f(sql`select 2`)} ${sql`and x`}`;");
  const { roots } = scan(source, ["tssql"])!;
  assert.equal(roots.length, 2);
  assert.equal(source.slice(roots[1]!.node.start, roots[1]!.node.end), "sql`select 2`");
});

test("a const query can be interpolated as a subquery and is still a statement", () => {
  const source = src("const sub = sql`select author_id from posts`;\nsql`select * from users where id in (${sub})`;");
  const { roots } = scan(source, ["tssql"])!;
  assert.equal(roots.length, 2);
  assert.equal(roots[1]!.slots[0]!.kind, "fragment");
});

test("a const declared twice is not resolved", () => {
  const source = src("{ const f = sql.fragment`a`; }\n{ const f = sql.fragment`b`; }\nsql`select ${f}`;");
  assert.deepEqual(kinds(source), ["value"]);
});

test("notes explicit type arguments", () => {
  assert.equal(scan(src("sql<{ a: 1 }>`select 1 as a`;"), ["tssql"])!.roots[0]!.typed, true);
});

test("renders every combination of choices, with a map back to the file", () => {
  const source = src("sql`select * from t where a = ${x} ${c ? sql`and b = ${y}` : sql``} order by \\`id\\``;");
  const root = scan(source, ["tssql"])!.roots[0]!;
  const all = [...variants(root, source)];
  assert.deepEqual(
    all.map((v) => v.text),
    ["select * from t where a = $1 and b = $2 order by `id`", "select * from t where a = $1  order by `id`"],
  );
  const v = render(root, source, all[0]!.picks);
  const at = v.text.indexOf("b =");
  const seg = v.segments.find((s) => at >= s.at && at < s.at + s.length)!;
  assert.equal(source.slice(seg.orig + (at - seg.at), seg.orig + (at - seg.at) + 3), "b =");
  assert.equal(v.values.map((s) => source.slice(s.node.start, s.node.end)).join(), "x,y");
});
