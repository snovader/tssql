import { execFile } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DescribeFailure } from "../src/describe/types.ts";
import type { StatementTypes, Typer } from "../src/postgres/typer.ts";

export const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const fixtures = join(packageDir, "test", "fixtures");

/** The fixtures resolve "@tssql/mapper" through a link to this package; tssql and kysely resolve from it. */
export function linkMapper(): void {
  const link = join(fixtures, "node_modules", "@tssql", "mapper");
  if (existsSync(link)) return;
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync("../../../..", link);
}

export type Tsc = { code: number; output: string };

export function tsc(project: string, args: string[] = [], env: Record<string, string | undefined> = {}): Promise<Tsc> {
  linkMapper();
  const bin = join(packageDir, "node_modules", ".bin", "tsc");
  const environment = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete environment[k];
  return new Promise((done) => {
    execFile(bin, ["-p", join(fixtures, project), "--runExternalCode", "--pretty", "false", ...args], { cwd: join(fixtures, project), env: environment }, (error, stdout, stderr) => {
      done({ code: typeof error?.code === "number" ? error.code : 0, output: (stdout + stderr).trim() });
    });
  });
}

/** A typer that answers from a function of the statement's text, whitespace collapsed. */
export function fakeTyper(answer: (text: string) => StatementTypes | DescribeFailure): Typer & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    async statement(text) {
      const normal = text.replace(/\s+/g, " ").trim();
      seen.push(normal);
      return answer(normal);
    },
  };
}

export const ok = (columns: Record<string, string>, params: string[] = []): StatementTypes => ({
  ok: true,
  columns: Object.entries(columns).map(([name, type]) => ({ name, type })),
  params,
});
