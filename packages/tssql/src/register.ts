// `node --import tssql/register main.ts`: a .tssql file is TypeScript, so Node's own type stripping
// runs it. Its types exist only for the type checker; at run time a query is just the `sql` tag.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !new URL(url).pathname.endsWith(".tssql")) return nextLoad(url, context);
    return { format: "module-typescript", source: readFileSync(fileURLToPath(url), "utf8"), shortCircuit: true };
  },
});
