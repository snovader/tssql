// Vite: compiles .tssql files as the TypeScript they are. `plugins: [tssql()]` in vite.config.ts.
import type { Plugin } from "vite";

export default function tssql(): Plugin {
  return {
    name: "tssql",
    enforce: "pre",
    async transform(code, id) {
      if (!id.split("?")[0]!.endsWith(".tssql")) return;
      const vite = await import("vite");
      // Vite 8 compiles TypeScript with Oxc; Vite 7 with esbuild.
      if ("transformWithOxc" in vite) {
        const out = await vite.transformWithOxc(code, `${id}.ts`, { lang: "ts" });
        return { code: out.code, map: out.map ?? null };
      }
      const out = await (vite as typeof import("vite")).transformWithEsbuild(code, `${id}.ts`, { loader: "ts" });
      return { code: out.code, map: out.map };
    },
  };
}
