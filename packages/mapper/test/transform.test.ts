import assert from "node:assert/strict";
import { test } from "node:test";
import { Code } from "../src/protocol.ts";
import { transform } from "../src/transform.ts";
import { fakeTyper, ok } from "./helpers.ts";

const src = (body: string) => `import { sql } from "tssql";\n${body}`;
const run = (source: string, typer = fakeTyper(() => ok({}))) => transform(source, { modules: ["tssql"], maxVariants: 64, typer });
const after = (text: string) => text.slice(text.indexOf("\n") + 1);
const at = (source: string, needle: string) => ({ start: source.indexOf(needle), length: needle.length });

test("leaves a file without statements as it is", async () => {
  const source = "export const x = 1;";
  const result = await run(source);
  assert.equal(result.text, source);
  assert.deepEqual(result.mappings, [[0, source.length, 0, source.length, 0]]);
});

test("puts the row and the parameters after the tag, and maps the rest verbatim", async () => {
  const source = src("export const q = (id: number) => sql`select id, name from users where id = ${id}`;");
  const typer = fakeTyper(() => ok({ id: "number", name: "string" }, ["number"]));
  const result = await run(source, typer);
  assert.deepEqual(typer.seen, ["select id, name from users where id = $1"]);
  assert.equal(after(result.text), "export const q = (id: number) => sql<{ id: number; name: string }, [number]>`select id, name from users where id = ${id}`;");
  const tagEnd = source.indexOf("sql`") + 3;
  const inserted = "<{ id: number; name: string }, [number]>".length;
  assert.deepEqual(result.mappings, [
    [0, tagEnd, 0, tagEnd, 0],
    [tagEnd + inserted, source.length - tagEnd, tagEnd, source.length - tagEnd, 0],
  ]);
  assert.deepEqual(result.diagnostics, []);
});

test("types fragments and choices; the row is the union of the variants'", async () => {
  const source = src("const pub = sql.fragment`status = 'published'`;\nsql`select id ${b ? sql`, body` : sql``} from posts where ${pub} and author_id = ${a}`;");
  const typer = fakeTyper((text) => (text.includes("body") ? ok({ id: "number", body: "string | null" }, ["number"]) : ok({ id: "number" }, ["number"])));
  const result = await run(source, typer);
  assert.equal(
    after(result.text),
    "const pub = sql.fragment<[]>`status = 'published'`;\n" +
      "sql<{ id: number; body: string | null } | { id: number }, [ReturnType<typeof sql.fragment>, ReturnType<typeof sql.fragment>, number]>" +
      "`select id ${b ? sql<never, []>`, body` : sql<never, []>``} from posts where ${pub} and author_id = ${a}`;",
  );
});

test("places a database error where the database points", async () => {
  const source = src("sql`select id, nmae from users`;");
  const typer = fakeTyper(() => ({ ok: false, message: 'column "nmae" does not exist', position: 12 }));
  const result = await run(source, typer);
  assert.deepEqual(result.diagnostics, [{ messageText: 'column "nmae" does not exist', ...at(source, "nmae"), code: Code.Database }]);
  // A statement that does not type gets no type arguments.
  assert.equal(result.text, source);
});

test("names a parameter as written, and puts its error on it", async () => {
  const source = src("sql`select ${opts.flag} is null`;");
  const typer = fakeTyper(() => ({ ok: false, message: "could not determine data type of parameter $1" }));
  const result = await run(source, typer);
  assert.deepEqual(result.diagnostics, [{ messageText: "could not determine data type of parameter ${opts.flag}", ...at(source, "opts.flag"), code: Code.Database }]);
});

test("says which variant an error belongs to when not all have it", async () => {
  const source = src("sql`select id from posts where ${byTitle ? sql`title = ${q}` : sql`bdy = ${q}`}`;");
  const typer = fakeTyper((text) => (text.includes("bdy") ? { ok: false, message: 'column "bdy" does not exist', position: text.indexOf("bdy") + 1 } : ok({ id: "number" }, ["string"])));
  const result = await run(source, typer);
  assert.deepEqual(result.diagnostics, [{ messageText: 'column "bdy" does not exist (when `byTitle` is falsy)', ...at(source, "bdy"), code: Code.Database }]);
});

test("refuses a statement with more variants than maxVariants", async () => {
  const flags = Array.from({ length: 7 }, (_, i) => `\${f${i} ? sql\`and a${i}\` : sql\`\`}`).join(" ");
  const source = src(`sql\`select 1 where true ${flags}\`;`);
  const result = await run(source);
  assert.equal(result.diagnostics?.[0]?.code, Code.TooManyVariants);
  assert.match(result.diagnostics![0]!.messageText, /128 combinations/);
});

test("reports a column name that a row object would lose", async () => {
  const source = src("sql`select u.id, p.id from users u, posts p`;");
  const result = await run(source, fakeTyper(() => ok({}, [])));
  assert.deepEqual(result.diagnostics, []);
  const dup = await run(source, fakeTyper(() => ({ ok: true, columns: [{ name: "id", type: "number" }, { name: "id", type: "number" }], params: [] })));
  assert.match(dup.diagnostics![0]!.messageText, /'id' appears more than once/);
  assert.match(dup.text, /sql<\{ id: number \}, \[\]>/);
});

test("says why nothing is typed when there is no database", async () => {
  const source = src("sql`select 1`;");
  const result = await transform(source, { modules: ["tssql"], maxVariants: 64, typer: { unavailable: "no database", code: Code.NoDatabase } });
  assert.deepEqual(result.diagnostics, [{ messageText: "no database", start: source.indexOf("sql`"), length: 3, code: Code.NoDatabase }]);
});

test("leaves explicit type arguments alone but still checks the statement", async () => {
  const source = src("sql<{ a: string }>`select 1 as a`;");
  const typer = fakeTyper(() => ok({ a: "number" }));
  const result = await run(source, typer);
  assert.equal(result.text, source);
  assert.equal(typer.seen.length, 1);
});
