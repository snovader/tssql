// The four methods of the content mapper protocol, as tssql answers them.
// `initialize` answers at once: TypeScript waits at most 5 seconds from the
// process's start (10 from 7.2). Nothing loads PGlite or the SQL parser until
// a project types its first statement; a project on DATABASE_URL connects to
// its database when it opens (see project.ts). `initialize` fails where
// TypeScript doesn't offer UTF-16 positions, the one encoding the mapper has.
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
import { report } from './report.ts';
import { debug } from './rpc.ts';
import { identity } from './transform.ts';

export interface Handlers {
    initialize(params: InitializeParams): InitializeResult;
    openProject(params: OpenProjectParams): Promise<OpenProjectResult>;
    transform(params: TransformParams): Promise<TransformResult>;
    closeProject(params: CloseProjectParams): Promise<null>;
}

export function handlers(): Handlers {
    // A project that failed to open is undefined, so that no promise here
    // rejects without a handler, which would end the process
    const projects = new Map<string, Promise<Project | undefined>>();

    // A failure is a transform diagnostic, whatever "sqlErrors" says, so
    // that it shows whether or not TypeScript checks
    const failed = (content: string, messageText: string): TransformResult => {
        const { text, mappings = [] } = identity(content);
        return report(
            { text, mappings },
            [
                {
                    messageText,
                    start: 0,
                    length: 0,
                    code: Code.Internal,
                    kind: 'failure'
                }
            ],
            'diagnostics'
        );
    };

    const close = async (handle: string): Promise<void> => {
        const project = projects.get(handle);
        projects.delete(handle);
        await (await project)?.close();
    };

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
            // Opening a handle again replaces the project, which is closed
            if (projects.has(params.projectHandle)) {
                void close(params.projectHandle);
            }
            const opened = Project.open(params);
            projects.set(
                params.projectHandle,
                opened.then(
                    o => o.project,
                    () => undefined
                )
            );
            return (await opened).result;
        },

        async transform(params) {
            // An exception would make TypeScript treat the file as empty and,
            // after five, stop asking
            const project = await projects.get(params.projectHandle);
            if (!project) {
                return failed(
                    params.content,
                    'tssql has no project for this file; restart the TypeScript server.'
                );
            }
            try {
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
            await close(projectHandle);
            return null;
        }
    };
}
