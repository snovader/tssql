// The content mapper's options: the `options` object of its `contentMappers` entry in tsconfig.json.
import { Code, type OptionDiagnostic } from "./protocol.ts";

export type Driver = "pg" | "postgres" | "pglite";
export const drivers: readonly Driver[] = ["pg", "postgres", "pglite"];

export type Options = {
  /** Schema files (globs, relative to tsconfig.json) loaded into PGlite, in name order. */
  schema: string[] | undefined;
  /** The environment variable that holds the connection string, when `schema` is not set. */
  databaseUrlEnv: string;
  /** Which client decodes the rows, which decides their types: an int8 is a string in pg. */
  driver: Driver;
  /** The modules whose `sql` export is the tag. */
  modules: string[];
  /** How many combinations of optional fragments one statement may have. */
  maxVariants: number;
};

const known = ["schema", "databaseUrlEnv", "driver", "modules", "maxVariants"];

export function parseOptions(raw: Record<string, unknown> | undefined): { options: Options; diagnostics: OptionDiagnostic[] } {
  const diagnostics: OptionDiagnostic[] = [];
  const bad = (path: (string | number)[], messageText: string) => diagnostics.push({ path, messageText, code: Code.InvalidOption });
  const input = raw ?? {};
  for (const key of Object.keys(input)) if (!known.includes(key)) bad([key], `Unknown tssql option '${key}'. Known options: ${known.join(", ")}.`);

  const strings = (key: string): string[] | undefined => {
    const value = input[key];
    if (value === undefined) return undefined;
    if (typeof value === "string") return [value];
    if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;
    bad([key], `'${key}' must be a string or an array of strings.`);
    return undefined;
  };

  const schema = strings("schema");
  const modules = strings("modules") ?? ["tssql"];

  let databaseUrlEnv = "DATABASE_URL";
  if (input.databaseUrlEnv !== undefined) {
    if (typeof input.databaseUrlEnv === "string" && input.databaseUrlEnv) databaseUrlEnv = input.databaseUrlEnv;
    else bad(["databaseUrlEnv"], "'databaseUrlEnv' must be the name of an environment variable.");
  }

  let driver: Driver = "pg";
  if (input.driver !== undefined) {
    if (drivers.includes(input.driver as Driver)) driver = input.driver as Driver;
    else bad(["driver"], `'driver' must be one of ${drivers.map((d) => `"${d}"`).join(", ")}.`);
  }

  let maxVariants = 64;
  if (input.maxVariants !== undefined) {
    if (Number.isInteger(input.maxVariants) && (input.maxVariants as number) >= 1) maxVariants = input.maxVariants as number;
    else bad(["maxVariants"], "'maxVariants' must be a positive integer.");
  }

  return { options: { schema, databaseUrlEnv, driver, modules, maxVariants }, diagnostics };
}

/** KEY=value lines of a .env file; quotes around a value are dropped. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]!] = value;
  }
  return out;
}
