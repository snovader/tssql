// The content mapper protocol: the subset of it that tssql uses, written by
// hand from `typescript/schemas/contentmapper.schema.json`, which TypeScript
// ships from 7.1 RC and promises to keep backward compatible. A test checks
// these types and the messages the mapper sends against that schema, so that
// `typescript` stays a development dependency. Positions are in the encoding
// that `initialize` picks: UTF-16 here, the encoding of JavaScript strings, so
// offsets into `content` need no conversion.

export type PositionEncoding = 'utf-8' | 'utf-16';

export interface InitializeParams {
    positionEncodings: PositionEncoding[];
    locale?: string;
}

export interface InitializeResult {
    positionEncoding: PositionEncoding;
    diagnosticSource: string;
}

export interface OpenProjectParams {
    /** The absolute tsconfig path, or "" for a project without a config file */
    configFileName: string;
    projectHandle: string;
    options?: Record<string, unknown>;
    compilerOptions: Record<string, unknown>;
}

export interface OptionDiagnosticResult {
    path: Array<string | number>;
    messageText: string;
    code: number;
}

export interface OpenProjectResult {
    configIdentity?: string;
    watchedFiles?: string[];
    optionDiagnostics?: OptionDiagnosticResult[];
}

export interface CloseProjectParams {
    projectHandle: string;
}

export interface TransformParams {
    fileName: string;
    content: string;
    projectHandle: string;
}

export const SpanMapKind = { Verbatim: 0, Atom: 1, Alias: 2 } as const;
export type SpanMapKind = (typeof SpanMapKind)[keyof typeof SpanMapKind];

/** [virtualStart, virtualLength, originalStart, originalLength, kind, features?] */
export type SpanMapSegment =
    | [number, number, number, number, SpanMapKind]
    | [number, number, number, number, SpanMapKind, number];

export const DiagnosticDirectivePolicy = { Ignore: 0, Expect: 1 } as const;
export type DiagnosticDirectivePolicy =
    (typeof DiagnosticDirectivePolicy)[keyof typeof DiagnosticDirectivePolicy];

/**
 * [originalStart, originalLength, virtualStart, virtualEnd, policy,
 * unusedExpectDirectiveIndex?]
 */
export type MappedDiagnosticDirective =
    | [number, number, number, number, DiagnosticDirectivePolicy]
    | [number, number, number, number, DiagnosticDirectivePolicy, number];

export interface UnusedExpectDirectiveDiagnostic {
    code: number;
    messageText: string;
}

export interface DiagnosticDirectives {
    unusedExpectDirectiveDiagnostics: UnusedExpectDirectiveDiagnostic[];
    directives: MappedDiagnosticDirective[];
}

/** An error in the original file's coordinates */
export interface Diagnostic {
    messageText: string;
    start: number;
    length: number;
    code: number;
}

export interface TransformResult {
    text: string;
    /**
     * `.ts`: the virtual file is TypeScript in the module format of the
     * `.tssql` file's package, as a `.ts` file beside it would be
     */
    extension: '.ts';
    mappings?: SpanMapSegment[];
    diagnosticDirectives?: DiagnosticDirectives;
    diagnostics?: Diagnostic[];
}

/** The codes of tssql's own diagnostics, shown as `tssql<code>` */
export const Code = {
    /** The database refused the statement */
    Database: 1001,
    /** The statement has more variants than `maxVariants`: more paths through its choices */
    TooManyVariants: 1002,
    /** No schema and no database to type statements against */
    NoDatabase: 1003,
    /** The schema files couldn't be loaded, or the database couldn't be reached */
    Unavailable: 1004,
    /** A bug in tssql */
    Internal: 1005,
    /** `SqlType`'s argument isn't the name of a type, as a string literal */
    SqlTypeName: 1006,
    /** An invalid value in the content mapper's options */
    InvalidOption: 1100
} as const;
