// How a statement's errors reach TypeScript. Every error the mapper finds in a
// file (the database's, too many variants, nothing to type against) goes
// through `report`, in one of two ways:
//
// - "directives", the default: each error becomes an Expect diagnostic
//   directive (what `// @ts-expect-error` is) over an empty statement appended
//   to the virtual file, which nothing can fail, with the error as its "unused"
//   message. TypeScript reports it among the type errors, at the error's place
//   with its code, and the project's other type errors still show. Directives
//   weren't made for this, and the checker reports them, so `tsc --noCheck`
//   and `// @ts-nocheck` drop the errors.
//
// - "diagnostics": the protocol's transform diagnostics. Each error shows at
//   its place with its code, checking or not. But `tsc` treats them as parse
//   errors, and a project with any of them gets no type errors at all, in any
//   file (microsoft/TypeScript#65462, closed as intended); TypeScript's
//   documentation says not to report semantic errors this way.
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

export type SqlErrors = 'diagnostics' | 'directives';

/** A file as TypeScript will see it, before its errors */
export interface Mapped {
    text: string;
    mappings: SpanMapSegment[];
}

export function report(
    mapped: Mapped,
    errors: Diagnostic[],
    how: SqlErrors
): TransformResult {
    const result: TransformResult = { ...mapped, extension: '.ts' };
    if (errors.length === 0) {
        return result;
    }
    if (how === 'diagnostics') {
        return { ...result, diagnostics: errors };
    }
    let { text } = mapped;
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
        ...result,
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
