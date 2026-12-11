// The mapper as an editor sees it: `tsc --lsp --stdio`, driven the way VS Code drives it.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fixtures, linkMapper, packageDir } from "./helpers.ts";

class Client {
  readonly #server: ChildProcess;
  readonly #pending = new Map<number, (message: any) => void>();
  #seq = 0;
  #buffer = Buffer.alloc(0);

  constructor(cwd: string) {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    this.#server = spawn(join(packageDir, "node_modules", ".bin", "tsc"), ["--lsp", "--stdio"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    this.#server.stdout!.on("data", (chunk: Buffer) => this.#read(chunk));
  }

  #write(message: object) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
    this.#server.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.#server.stdin!.write(body);
  }

  #read(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const end = this.#buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      const length = Number(/Content-Length: (\d+)/i.exec(this.#buffer.subarray(0, end).toString())![1]);
      if (this.#buffer.length < end + 4 + length) return;
      const message = JSON.parse(this.#buffer.subarray(end + 4, end + 4 + length).toString());
      this.#buffer = this.#buffer.subarray(end + 4 + length);
      if (message.id !== undefined && this.#pending.has(message.id)) {
        this.#pending.get(message.id)!(message);
        this.#pending.delete(message.id);
      } else if (message.id !== undefined && message.method) {
        // Requests from the server (configuration, capability registration) get empty answers.
        this.#write({ id: message.id, result: message.method === "workspace/configuration" ? (message.params?.items ?? []).map(() => null) : null });
      }
    }
  }

  request(method: string, params: object): Promise<any> {
    const id = ++this.#seq;
    this.#write({ id, method, params });
    return new Promise((done) => this.#pending.set(id, (m) => done(m.result ?? m.error)));
  }

  notify(method: string, params: object) {
    this.#write({ method, params });
  }

  async close() {
    await this.request("shutdown", {});
    this.notify("exit", {});
    this.#server.kill();
  }
}

let client: Client;
const project = join(fixtures, "basic");
const uri = (file: string) => pathToFileURL(join(project, file)).href;
const text = (file: string) => readFileSync(join(project, file), "utf8");

/** The LSP position of `needle` in a file, `delta` characters in. */
function position(file: string, needle: string, delta = 0) {
  const t = text(file);
  const index = t.indexOf(needle);
  assert.ok(index >= 0, `${needle} not in ${file}`);
  const before = t.slice(0, index + delta);
  return { line: before.split("\n").length - 1, character: before.length - before.lastIndexOf("\n") - 1 };
}

before(async () => {
  linkMapper();
  client = new Client(project);
  await client.request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(project).href,
    capabilities: { textDocument: { hover: { contentFormat: ["plaintext"] } } },
    initializationOptions: { runExternalCode: true },
    workspaceFolders: [{ uri: pathToFileURL(project).href, name: "basic" }],
  });
  client.notify("initialized", {});
  for (const file of ["src/queries.tssql", "src/main.ts"]) {
    client.notify("textDocument/didOpen", { textDocument: { uri: uri(file), languageId: "typescript", version: 1, text: text(file) } });
  }
});

after(() => client.close());

test("completion inside a ${} of a .tssql file", async () => {
  const result = await client.request("textDocument/completion", { textDocument: { uri: uri("src/queries.tssql") }, position: position("src/queries.tssql", "${opts.authorId}", 7) });
  const labels = (result.items ?? result).map((i: { label: string }) => i.label.replace(/\?$/, ""));
  assert.deepEqual(labels.sort(), ["authorId", "search", "withBody"]);
});

test("hover on a query shows the row the database gave it", async () => {
  const result = await client.request("textDocument/hover", { textDocument: { uri: uri("src/queries.tssql") }, position: position("src/queries.tssql", "getUser", 2) });
  assert.match(result.contents.value, /function getUser\(id: number\): Query<\{\s*id: number;\s*name: string;\s*email: string \| null;\s*created_at: Date;\s*\}>/);
});

test("go-to-definition from a .ts file lands in the .tssql file", async () => {
  const result = await client.request("textDocument/definition", { textDocument: { uri: uri("src/main.ts") }, position: position("src/main.ts", "getUser,", 2) });
  const target = Array.isArray(result) ? result[0] : result;
  assert.equal(target.uri ?? target.targetUri, uri("src/queries.tssql"));
  assert.deepEqual((target.range ?? target.targetSelectionRange).start, position("src/queries.tssql", "getUser"));
});

test("an edit that breaks a statement is reported where it is", async () => {
  const broken = text("src/queries.tssql").replace("u.name as author", "u.nmae as author");
  client.notify("textDocument/didChange", { textDocument: { uri: uri("src/queries.tssql"), version: 2 }, contentChanges: [{ text: broken }] });
  const result = await client.request("textDocument/diagnostic", { textDocument: { uri: uri("src/queries.tssql") } });
  const items = result.items.map((d: { source: string; message: string; range: { start: unknown } }) => ({ source: d.source, message: d.message, start: d.range.start }));
  const index = broken.indexOf("u.nmae");
  const before = broken.slice(0, index);
  assert.deepEqual(items, [
    {
      source: "tssql",
      message: 'column u.nmae does not exist. Perhaps you meant to reference the column "u.name".',
      start: { line: before.split("\n").length - 1, character: before.length - before.lastIndexOf("\n") - 1 },
    },
  ]);
});
