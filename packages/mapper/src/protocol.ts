// The content mapper protocol, as specified in microsoft/typescript-go#4712 and
// microsoft/TypeScript#63936. Positions are in the encoding `initialize` picks: UTF-16 here, the
// encoding of JavaScript strings, so offsets into `content` need no conversion.

export type PositionEncoding = "utf-8" | "utf-16";

export type InitializeParams = { positionEncodings: PositionEncoding[]; locale?: string };
export type InitializeResult = { positionEncoding: PositionEncoding; diagnosticSource: string };

export type OpenProjectParams = {
  /** Absolute tsconfig path, or "" for a project without a config file. */
  configFileName: string;
  projectHandle: string;
  options?: Record<string, unknown>;
  compilerOptions: Record<string, unknown>;
};
export type OptionDiagnostic = { path: (string | number)[]; messageText: string; code: number };
export type OpenProjectResult = { configIdentity?: string; watchedFiles?: string[]; optionDiagnostics?: OptionDiagnostic[] };

export type TransformParams = { fileName: string; content: string; projectHandle: string };

/** [virtualStart, virtualLength, originalStart, originalLength, kind, features?] */
export type SpanMapping = [number, number, number, number, SpanMapKind, number?];
export type MapperDiagnostic = { messageText: string; start: number; length: number; code: number };
export type TransformResult = {
  text: string;
  extension: ".ts";
  mappings?: SpanMapping[];
  diagnostics?: MapperDiagnostic[];
};

export const SpanMapKind = { Verbatim: 0, Atom: 1, Alias: 2 } as const;
export type SpanMapKind = (typeof SpanMapKind)[keyof typeof SpanMapKind];

export const SpanMapFeature = {
  None: 0,
  Hover: 1 << 0,
  Definition: 1 << 3,
  TypeDefinition: 1 << 4,
  References: 1 << 6,
} as const;

/** The codes of tssql's own diagnostics, shown as `tssql<code>`. */
export const Code = {
  /** The database refused the statement. */
  Database: 1001,
  /** The statement has more combinations of optional fragments than `maxVariants`. */
  TooManyVariants: 1002,
  /** No schema and no database to type statements against. */
  NoDatabase: 1003,
  /** The schema files could not be loaded, or the database could not be reached. */
  Unavailable: 1004,
  /** A bug in tssql. */
  Internal: 1005,
  /** An invalid value in the content mapper's options. */
  InvalidOption: 1100,
} as const;
