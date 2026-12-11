// The content mapper process, started by tsc for a project whose tsconfig.json lists
// `{ "package": "@tssql/mapper", "extensions": [".tssql"] }` under contentMappers.
import { Project } from "./project.ts";
import { Code, type InitializeParams, type InitializeResult, type OpenProjectParams, type TransformParams, type TransformResult } from "./protocol.ts";
import { debug, serve } from "./rpc.ts";
import { identity } from "./transform.ts";

const projects = new Map<string, Promise<Project>>();

serve({
  initialize(params: InitializeParams): InitializeResult {
    // Offsets into a JavaScript string are UTF-16, so that is the encoding that needs no conversion.
    if (!params.positionEncodings?.includes("utf-16")) throw new Error("tssql needs the utf-16 position encoding.");
    return { positionEncoding: "utf-16", diagnosticSource: "tssql" };
  },

  async openProject(params: OpenProjectParams) {
    const opened = Project.open(params);
    projects.set(params.projectHandle, opened.then((o) => o.project));
    return (await opened).result;
  },

  async transform(params: TransformParams): Promise<TransformResult> {
    // An exception would make TypeScript treat the file as empty and, after five, stop asking.
    try {
      const project = await projects.get(params.projectHandle);
      if (!project) {
        return { ...identity(params.content), diagnostics: [{ messageText: "tssql has no project for this file; restart the TypeScript server.", start: 0, length: 0, code: Code.Internal }] };
      }
      const started = performance.now();
      const result = await project.transform(params.content);
      debug(`${params.fileName}: ${(performance.now() - started).toFixed(1)} ms`);
      return result;
    } catch (e) {
      debug(`${params.fileName}: ${(e as Error).stack}`);
      return { ...identity(params.content), diagnostics: [{ messageText: `tssql failed on this file: ${(e as Error).message}`, start: 0, length: 0, code: Code.Internal }] };
    }
  },

  async closeProject({ projectHandle }: { projectHandle: string }) {
    const project = projects.get(projectHandle);
    projects.delete(projectHandle);
    await (await project?.catch(() => undefined))?.close();
    return {};
  },
});
