// The mapper as tsc runs it: `tsc --runExternalCode` over the projects in test/fixtures.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { fixtures, tsc } from "./helpers.ts";

/** `file(line,column)` of a piece of a fixture's file, as tsc prints it. */
function at(project: string, file: string, needle: string): string {
  const text = readFileSync(join(fixtures, project, file), "utf8");
  const before = text.slice(0, text.indexOf(needle));
  assert.ok(before.length < text.length, `${needle} not in ${file}`);
  return `${file}(${before.split("\n").length},${before.length - before.lastIndexOf("\n")})`;
}

const noDatabase = { DATABASE_URL: undefined };

test("a project whose statements all type", async () => {
  const result = await tsc("basic", [], noDatabase);
  assert.equal(result.output, "");
  assert.equal(result.code, 0);
});

test("declarations carry the database's types", async () => {
  const out = join(fixtures, "..", "..", "out", "basic");
  rmSync(out, { recursive: true, force: true });
  const result = await tsc("basic", ["--noEmit", "false", "--declaration", "--emitDeclarationOnly", "--rootDir", "src", "--outDir", out], noDatabase);
  assert.equal(result.output, "");
  const d = readFileSync(join(out, "queries.d.tssql.ts"), "utf8");
  assert.match(d, /export declare function getUser\(id: number\): import\("tssql"\)\.Query<\{\s*id: number;\s*name: string;\s*email: string \| null;\s*created_at: Date;\s*\}>/);
  assert.match(d, /status: "draft" \| "published" \| "archived";/);
  assert.match(d, /latest_title: string \| null;\s*n: string;\s*body: string;/);
  assert.match(d, /createUser: \(name: string, email: string \| null\) => import\("tssql"\)\.Query<\{\s*id: number;\s*\}>/);
});

test("the database's errors, at their place in the .tssql file", async () => {
  const result = await tsc("sql-errors", [], noDatabase);
  const file = "src/bad.tssql";
  assert.deepEqual(result.output.split("\n"), [
    `${at("sql-errors", file, "nmae")}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`,
    `${at("sql-errors", file, "bdy")}: error tssql1001: column "bdy" does not exist (when \`byTitle\` is falsy). Perhaps you meant to reference the column "posts.body".`,
    `${at("sql-errors", file, "flag} is null")}: error tssql1001: could not determine data type of parameter \${flag}`,
  ]);
});

test("TypeScript's errors: a value of the wrong type, a column that is not there", async () => {
  const result = await tsc("ts-errors", [], noDatabase);
  assert.deepEqual(result.output.split("\n"), [
    `${at("ts-errors", "src/main.ts", "nmae")}: error TS2339: Property 'nmae' does not exist on type '{ id: number; name: string; }'.`,
    `${at("ts-errors", "src/queries.tssql", "email}`")}: error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.`,
  ]);
});

test("invalid options, at their place in tsconfig.json", async () => {
  const result = await tsc("bad-options", [], noDatabase);
  assert.deepEqual(result.output.split("\n").map((l) => l.replace(/^tsconfig\.json\(\d+,\d+\): /, "")), [
    "error tssql1100: No file matches 'missing/*.sql'.",
    `error tssql1100: 'driver' must be one of "pg", "postgres", "pglite".`,
    "error tssql1100: Unknown tssql option 'colour'. Known options: schema, databaseUrlEnv, driver, modules, maxVariants.",
  ]);
});

test("nothing to type against", async () => {
  const result = await tsc("no-db", [], noDatabase);
  assert.match(result.output, /^src\/q\.tssql\(3,26\): error tssql1003: tssql has nothing to type this statement against/);
});

describe("a running database named by an environment variable", () => {
  let pglite: PGlite;
  let server: PGLiteSocketServer;
  before(async () => {
    pglite = await PGlite.create();
    await pglite.exec(readFileSync(join(fixtures, "basic", "schema.sql"), "utf8"));
    server = new PGLiteSocketServer({ db: pglite, port: 0 });
    await server.start();
  });
  after(async () => {
    await server.stop();
    await pglite.close();
  });

  test("types the statements", async () => {
    const out = join(fixtures, "..", "..", "out", "live");
    rmSync(out, { recursive: true, force: true });
    const url = `postgres://postgres@${server.getServerConn()}/postgres`;
    const result = await tsc("live", ["--noEmit", "false", "--declaration", "--emitDeclarationOnly", "--rootDir", "src", "--outDir", out], { TSSQL_TEST_DATABASE_URL: url });
    assert.equal(result.output, "");
    assert.match(readFileSync(join(out, "q.d.tssql.ts"), "utf8"), /name: string;\s*title: string \| null;\s*status: "draft" \| "published" \| "archived" \| null;/);
  });

  test("says when it cannot be reached", async () => {
    const result = await tsc("live", [], { TSSQL_TEST_DATABASE_URL: "postgres://postgres@127.0.0.1:1/postgres" });
    assert.match(result.output, /error tssql1004: Could not connect to the database/);
  });
});
