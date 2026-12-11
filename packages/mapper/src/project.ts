// One TypeScript project's view of tssql: its options and what types its statements, which is
// PGlite loaded with its schema files or the database DATABASE_URL names.
import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseDotenv, parseOptions, type Options } from "./config.ts";
import { openPglite } from "./describe/pglite.ts";
import { openPostgres } from "./describe/postgres.ts";
import type { Describer } from "./describe/types.ts";
import { PostgresTyper, type Typer } from "./postgres/typer.ts";
import { Code, type OpenProjectParams, type OpenProjectResult, type OptionDiagnostic, type TransformResult } from "./protocol.ts";
import { debug } from "./rpc.ts";
import { transform } from "./transform.ts";

/** Bumped when the mapper's output changes, so incremental builds type the files again. */
const VERSION = 1;

const fingerprintSql = `
  select md5(coalesce(string_agg(x, ',' order by x), '')) as fingerprint from (
    select c.oid::text || ':' || c.relname || ':' || a.attname || ':' || a.atttypid::text || ':' || a.attnotnull::text as x
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where a.attnum > 0 and not a.attisdropped and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
    union all
    select t.oid::text || ':' || e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid
  ) s`;

type Source = { typer: () => Promise<Typer>; close: () => Promise<void> };

export class Project {
  readonly options: Options;
  readonly #source: Source | { unavailable: string; code: number };

  private constructor(options: Options, source: Source | { unavailable: string; code: number }) {
    this.options = options;
    this.#source = source;
  }

  static async open(params: OpenProjectParams): Promise<{ project: Project; result: OpenProjectResult }> {
    const root = params.configFileName ? dirname(params.configFileName) : process.cwd();
    const { options, diagnostics } = parseOptions(params.options);
    const identity = (...parts: unknown[]) => createHash("sha1").update(JSON.stringify([VERSION, options, ...parts])).digest("hex");

    if (options.schema) {
      const files = schemaFiles(root, options.schema, diagnostics);
      const contents = files.map((f) => readFileSync(f, "utf8"));
      // PGlite starts on the first statement, not here: an up-to-date check opens the project too.
      let describer: Promise<Describer> | undefined;
      const start = () => (describer ??= openPglite(files, root));
      const typer = memo(async () => new PostgresTyper(await start(), options.driver));
      const source: Source = { typer, close: async () => void (await (await describer?.catch(() => undefined))?.close()) };
      return { project: new Project(options, source), result: { configIdentity: identity(files, contents), watchedFiles: files, optionDiagnostics: diagnostics } };
    }

    const envFile = join(root, ".env");
    const url = process.env[options.databaseUrlEnv] ?? (existsSync(envFile) ? parseDotenv(readFileSync(envFile, "utf8"))[options.databaseUrlEnv] : undefined);
    const watchedFiles = existsSync(envFile) ? [envFile] : [];
    if (!url) {
      const unavailable = `tssql has nothing to type this statement against: set "schema" in the tssql entry of contentMappers in tsconfig.json, or ${options.databaseUrlEnv} in the environment or in .env.`;
      return { project: new Project(options, { unavailable, code: Code.NoDatabase }), result: { configIdentity: identity("none"), watchedFiles, optionDiagnostics: diagnostics } };
    }
    try {
      const db = await openPostgres(url);
      const fingerprint = (await db.query(fingerprintSql))[0]?.fingerprint;
      const typer = new PostgresTyper(db, options.driver);
      const source: Source = { typer: async () => typer, close: () => db.close() };
      return { project: new Project(options, source), result: { configIdentity: identity(url, fingerprint), watchedFiles, optionDiagnostics: diagnostics } };
    } catch (e) {
      const unavailable = (e as Error).message;
      return { project: new Project(options, { unavailable, code: Code.Unavailable }), result: { configIdentity: identity(url, "unreachable", unavailable), watchedFiles, optionDiagnostics: diagnostics } };
    }
  }

  async transform(content: string): Promise<TransformResult> {
    let typer: Typer | { unavailable: string; code: number };
    if ("unavailable" in this.#source) typer = this.#source;
    else {
      try {
        typer = await this.#source.typer();
      } catch (e) {
        typer = { unavailable: (e as Error).message, code: Code.Unavailable };
      }
    }
    return transform(content, { modules: this.options.modules, maxVariants: this.options.maxVariants, typer });
  }

  async close(): Promise<void> {
    if (!("unavailable" in this.#source)) await this.#source.close().catch((e) => debug(`close: ${(e as Error).message}`));
  }
}

/** The files the patterns match, each pattern's in name order. */
function schemaFiles(root: string, patterns: string[], diagnostics: OptionDiagnostic[]): string[] {
  const files: string[] = [];
  patterns.forEach((pattern, i) => {
    const matched = globSync(pattern, { cwd: root }).sort().map((f) => resolve(root, f));
    if (!matched.length) diagnostics.push({ path: patterns.length === 1 ? ["schema"] : ["schema", i], messageText: `No file matches '${pattern}'.`, code: Code.InvalidOption });
    for (const f of matched) if (!files.includes(f)) files.push(f);
  });
  return files;
}

function memo<T>(fn: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= fn());
}
