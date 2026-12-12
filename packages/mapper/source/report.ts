// How a statement's errors reach TypeScript. Every error the mapper finds in a
// file (the database's, too many variants, nothing to type against) goes
// through `report`, in one of two ways, by its kind (`ErrorKind` in typer.ts):
//
// - Transform diagnostics, the protocol's: each error shows at its place with
//   its code, checking or not. But `tsc` treats them as parse errors, and a
//   project with any of them gets no type errors at all, in any file
//   (microsoft/TypeScript#65462, closed as intended); TypeScript's
//   documentation says not to report semantic errors this way.
//
// - Directives: an error becomes an Expect diagnostic directive (what
//   `// @ts-expect-error` is) over an empty statement appended to the virtual
//   file, which nothing can fail, with the error as its "unused" message.
//   TypeScript reports it among the type errors, at the error's place with its
//   code, and the project's other type errors still show. Directives weren't
//   made for this, and the checker reports them, so `tsc --noCheck` and
//   `// @ts-nocheck` drop the errors.
//
// "by-kind", the default, sends a syntax error, which is a parse error as the
// protocol means one, and a failure, which nothing should silence, as
// transform diagnostics, and a semantic error as a directive. "diagnostics"
// sends them all as transform diagnostics: it is the fallback should a
// TypeScript release break the directives, and the one way to have semantic
// errors in a run that doesn't check.
//
// The language server shows the same in both. The measurements are in
// docs/research/sql-error-reporting.md.
import {
    DiagnosticDirectivePolicy,
    type Diagnostic,
    type MappedDiagnosticDirective,
    type SpanMapSegment,
    type TransformResult
} from './protocol.ts';
import type { ErrorKind } from './typer.ts';

export type SqlErrors = 'by-kind' | 'diagnostics';

/** An error in a file, and its kind, which decides how it reaches TypeScript */
export interface Found extends Diagnostic {
    kind: ErrorKind;
}

/** A file as TypeScript will see it, before its errors */
export interface Mapped {
    text: string;
    mappings: SpanMapSegment[];
}

export function report(
    mapped: Mapped,
    errors: Found[],
    how: SqlErrors
): TransformResult {
    const diagnostics: Diagnostic[] = [];
    const directed: Diagnostic[] = [];
    for (const { kind, ...error } of errors) {
        if (how === 'by-kind' && kind === 'semantic') {
            directed.push(error);
        } else {
            diagnostics.push(error);
        }
    }

    return {
        ...mapped,
        extension: '.ts',
        ...(directed.length > 0 && directives(mapped.text, directed)),
        ...(diagnostics.length > 0 && { diagnostics })
    };
}

/** The file's text with a statement for each error to direct, and the directives over them */
function directives(
    mapped: string,
    errors: Diagnostic[]
): Pick<TransformResult, 'text' | 'diagnosticDirectives'> {
    let text = mapped;
    const directives: MappedDiagnosticDirective[] = errors.map((e, i) => {
        // A line of its own, after whatever the file ends with
        text += '\n;';
        return [
            e.start,
            e.length,
            text.length - 1,
            text.length,
            DiagnosticDirectivePolicy.Expect,
            i
        ];
    });
    return {
        text,
        diagnosticDirectives: {
            unusedExpectDirectiveDiagnostics: errors.map(e => ({
                code: e.code,
                messageText: e.messageText
            })),
            directives
        }
    };
}
