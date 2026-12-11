// The four methods of the content mapper protocol, as tssql answers them.
// `initialize` answers at once: TypeScript waits at most 5 seconds from the
// process's start (10 from 7.2), and nothing here loads PGlite, a database
// client or the SQL parser until a project types its first statement.
import { Project } from './project.ts';
import {
    Code,
    type CloseProjectParams,
    type InitializeParams,
    type InitializeResult,
    type OpenProjectParams,
    type OpenProjectResult,
    type TransformParams,
    type TransformResult
} from './protocol.ts';
import { debug } from './rpc.ts';
import { identity } from './transform.ts';

export interface Handlers {
    initialize(params: InitializeParams): InitializeResult;
    openProject(params: OpenProjectParams): Promise<OpenProjectResult>;
    transform(params: TransformParams): Promise<TransformResult>;
    closeProject(params: CloseProjectParams): Promise<null>;
}

export function handlers(): Handlers {
    const projects = new Map<string, Promise<Project>>();

    const failed = (content: string, messageText: string): TransformResult => ({
        ...identity(content),
        diagnostics: [{ messageText, start: 0, length: 0, code: Code.Internal }]
    });

    return {
        initialize(params) {
            // Offsets into a JavaScript string are UTF-16, so that is the
            // encoding that needs no conversion
            if (!params.positionEncodings.includes('utf-16')) {
                throw new Error('tssql needs the utf-16 position encoding.');
            }
            return { positionEncoding: 'utf-16', diagnosticSource: 'tssql' };
        },

        async openProject(params) {
            const opened = Project.open(params);
            projects.set(
                params.projectHandle,
                opened.then(o => o.project)
            );
            return (await opened).result;
        },

        async transform(params) {
            // An exception would make TypeScript treat the file as empty and,
            // after five, stop asking
            try {
                const project = await projects.get(params.projectHandle);
                if (!project) {
                    return failed(
                        params.content,
                        'tssql has no project for this file; restart the TypeScript server.'
                    );
                }
                const started = performance.now();
                const result = await project.transform(params.content);
                debug(
                    `${params.fileName}: ${(performance.now() - started).toFixed(1)} ms`
                );
                return result;
            } catch (error) {
                debug(`${params.fileName}: ${(error as Error).stack}`);
                return failed(
                    params.content,
                    `tssql failed on this file: ${(error as Error).message}`
                );
            }
        },

        async closeProject({ projectHandle }) {
            const project = projects.get(projectHandle);
            projects.delete(projectHandle);
            await (await project?.catch(() => undefined))?.close();
            return null;
        }
    };
}
