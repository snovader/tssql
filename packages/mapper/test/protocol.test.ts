// protocol.ts against the schema of the protocol that TypeScript ships,
// typescript/schemas/contentmapper.schema.json: the hand-written types field by
// field, and the messages the mapper sends, as JSON Schema validates them.
// `typescript` is a development dependency, so the mapper never loads it.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'hypotes';
import {
    DiagnosticDirectivePolicy,
    SpanMapKind,
    type CloseProjectParams,
    type Diagnostic,
    type DiagnosticDirectives,
    type InitializeParams,
    type InitializeResult,
    type OpenProjectParams,
    type OpenProjectResult,
    type OptionDiagnosticResult,
    type PositionEncoding,
    type TransformParams,
    type TransformResult,
    type UnusedExpectDirectiveDiagnostic
} from '../source/protocol.ts';
import { handlers } from '../source/server.ts';
import { fixtures } from './helpers.ts';

interface Schema {
    $ref?: string;
    type?: string | string[];
    properties?: Record<string, Schema>;
    required?: string[];
    items?: Schema | Schema[];
    minItems?: number;
    maxItems?: number;
    enum?: unknown[];
    const?: unknown;
    oneOf?: Schema[];
    anyOf?: Schema[];
    allOf?: Schema[];
    minimum?: number;
    maximum?: number;
    pattern?: string;
    title?: string;
    'x-methods'?: Record<string, { params: Schema; result: Schema }>;
    definitions?: Record<string, Schema>;
}

const schema = JSON.parse(
    readFileSync(
        createRequire(import.meta.url).resolve('typescript/schemas/contentmapper.schema.json'),
        'utf8'
    )
) as Schema;

function definition(name: string): Schema {
    const found = schema.definitions?.[name];
    if (!found) {
        throw new Error(`no definition ${name} in the schema`);
    }
    return found;
}

const resolveRef = (s: Schema): Schema =>
    s.$ref ? resolveRef(definition(s.$ref.replace('#/definitions/', ''))) : s;

/** An object schema's properties and required names, through `allOf` */
function shapeOf(s: Schema): { properties: Record<string, Schema>; required: string[] } {
    const own = resolveRef(s);
    const parts = (own.allOf ?? []).map(shapeOf);
    return {
        properties: Object.assign({}, ...parts.map(p => p.properties), own.properties),
        required: [...parts.flatMap(p => p.required), ...(own.required ?? [])]
    };
}

function typeOf(value: unknown): string {
    if (value === null) {
        return 'null';
    }
    if (Array.isArray(value)) {
        return 'array';
    }
    return Number.isInteger(value) ? 'integer' : typeof value;
}

/**
 * What is wrong with a value, by the parts of JSON Schema that the protocol's
 * schema uses. Stricter than JSON Schema in one way: an object may not have
 * properties that its schema doesn't name.
 */
function problems(value: unknown, s: Schema, path = '$'): string[] {
    const r = resolveRef(s);
    const out: string[] = [];
    if (r.type != null) {
        const types = Array.isArray(r.type) ? r.type : [r.type];
        const actual = typeOf(value);
        if (!types.includes(actual) && !(actual === 'integer' && types.includes('number'))) {
            return [`${path}: ${actual}, not ${types.join(' or ')}`];
        }
    }
    if (r.const != null && value !== r.const) {
        out.push(`${path}: not ${JSON.stringify(r.const)}`);
    }
    if (r.enum && !r.enum.includes(value)) {
        out.push(`${path}: ${JSON.stringify(value)} not in ${JSON.stringify(r.enum)}`);
    }
    if (typeof value === 'number') {
        if (r.minimum != null && value < r.minimum) {
            out.push(`${path}: below ${r.minimum}`);
        }
        if (r.maximum != null && value > r.maximum) {
            out.push(`${path}: above ${r.maximum}`);
        }
    }
    if (typeof value === 'string' && r.pattern && !new RegExp(r.pattern, 'u').test(value)) {
        out.push(`${path}: doesn't match ${r.pattern}`);
    }
    for (const alternatives of [r.oneOf, r.anyOf]) {
        if (alternatives && !alternatives.some(a => problems(value, a, path).length === 0)) {
            out.push(`${path}: matches none of the alternatives`);
        }
    }
    if (Array.isArray(value)) {
        if (r.minItems != null && value.length < r.minItems) {
            out.push(`${path}: fewer than ${r.minItems} items`);
        }
        if (r.maxItems != null && value.length > r.maxItems) {
            out.push(`${path}: more than ${r.maxItems} items`);
        }
        const { items } = r;
        value.forEach((item, i) => {
            const itemSchema = Array.isArray(items) ? items[i] : items;
            if (itemSchema) {
                out.push(...problems(item, itemSchema, `${path}[${i}]`));
            }
        });
    }
    if (typeOf(value) === 'object' && (r.properties ?? r.allOf)) {
        const { properties, required } = shapeOf(r);
        const object = value as Record<string, unknown>;
        for (const key of required) {
            if (!(key in object)) {
                out.push(`${path}: no ${key}`);
            }
        }
        for (const [key, v] of Object.entries(object)) {
            const property = properties[key] as Schema | undefined;
            if (property) {
                out.push(...problems(v, property, `${path}.${key}`));
            } else {
                out.push(`${path}: ${key} isn't in the schema`);
            }
        }
    }
    return out;
}

const expectValid = (value: unknown, name: string): void => {
    expect(problems(value, definition(name))).toEqual([]);
};

/** Each property of a type, and whether it's required: checked by TypeScript */
type Shape<T> = {
    [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? 'optional' : 'required';
};

/**
 * protocol.ts's types, which `satisfies` holds to the types themselves, and
 * the schema's properties that each leaves out on purpose
 */
const types = {
    InitializeParams: {
        shape: {
            positionEncodings: 'required',
            locale: 'optional'
        } satisfies Shape<InitializeParams>
    },
    InitializeResult: {
        shape: {
            positionEncoding: 'required',
            diagnosticSource: 'required'
        } satisfies Shape<InitializeResult>
    },
    OpenProjectParams: {
        shape: {
            configFileName: 'required',
            projectHandle: 'required',
            options: 'optional',
            compilerOptions: 'required'
        } satisfies Shape<OpenProjectParams>
    },
    OpenProjectResult: {
        shape: {
            configIdentity: 'optional',
            watchedFiles: 'optional',
            optionDiagnostics: 'optional'
        } satisfies Shape<OpenProjectResult>
    },
    OptionDiagnosticResult: {
        shape: {
            path: 'required',
            messageText: 'required',
            code: 'required'
        } satisfies Shape<OptionDiagnosticResult>
    },
    CloseProjectParams: {
        shape: { projectHandle: 'required' } satisfies Shape<CloseProjectParams>
    },
    TransformParams: {
        shape: {
            fileName: 'required',
            content: 'required',
            projectHandle: 'required'
        } satisfies Shape<TransformParams>
    },
    TransformResult: {
        shape: {
            text: 'required',
            extension: 'required',
            mappings: 'optional',
            diagnosticDirectives: 'optional',
            diagnostics: 'optional'
        } satisfies Shape<TransformResult>,
        // Extra virtual files, which tssql has no use for
        omitted: ['supplemental']
    },
    Diagnostic: {
        shape: {
            messageText: 'required',
            start: 'required',
            length: 'required',
            code: 'required'
        } satisfies Shape<Diagnostic>
    },
    DiagnosticDirectives: {
        shape: {
            unusedExpectDirectiveDiagnostics: 'required',
            directives: 'required'
        } satisfies Shape<DiagnosticDirectives>
    },
    UnusedExpectDirectiveDiagnostic: {
        shape: {
            code: 'required',
            messageText: 'required'
        } satisfies Shape<UnusedExpectDirectiveDiagnostic>
    }
};

describe('protocol.ts', () => {
    it.each(Object.entries(types))('declares %s as the schema does', (name, type) => {
        const { properties, required } = shapeOf(definition(name));
        const omitted: string[] = 'omitted' in type ? type.omitted : [];
        const declared: Record<string, string> = type.shape;
        expect(Object.keys(declared).sort()).toEqual(
            Object.keys(properties)
                .filter(p => !omitted.includes(p))
                .sort()
        );
        expect(
            Object.keys(declared)
                .filter(p => declared[p] === 'required')
                .sort()
        ).toEqual(required.sort());
    });

    it('names the schema’s enums and position encodings', () => {
        expect(
            Object.fromEntries((definition('SpanMapKind').oneOf ?? []).map(k => [k.title, k.const]))
        ).toEqual(SpanMapKind);
        expect(Object.values(DiagnosticDirectivePolicy)).toEqual(
            definition('DiagnosticDirectivePolicy').enum
        );
        const encodings = { 'utf-8': true, 'utf-16': true } satisfies Record<
            PositionEncoding,
            true
        >;
        expect(Object.keys(encodings)).toEqual(definition('PositionEncoding').enum);
        const extension: TransformResult['extension'] = '.ts';
        expect(shapeOf(definition('MappedOutput')).properties.extension?.enum).toContain(extension);
    });

    it('answers every method of the schema, and no other', () => {
        expect(Object.keys(handlers()).sort()).toEqual(
            Object.keys(schema['x-methods'] ?? {}).sort()
        );
    });
});

describe("the mapper's messages", () => {
    const mapper = handlers();
    const project = (name: string): string => join(fixtures, name, 'tsconfig.json');
    const read = (name: string, file: string): string =>
        readFileSync(join(fixtures, name, file), 'utf8');

    it('initialize', () => {
        const params: InitializeParams = { positionEncodings: ['utf-8', 'utf-16'] };
        expectValid(params, 'InitializeParams');
        expectValid(mapper.initialize(params), 'InitializeResult');
    });

    it('initialize fails without UTF-16 positions, the one encoding it has', () => {
        expect(() => mapper.initialize({ positionEncodings: ['utf-8'] })).toThrow(
            /utf-16 position encoding/
        );
    });

    it('openProject, transform and closeProject', async () => {
        const open = async (
            name: string,
            options: Record<string, unknown>
        ): Promise<OpenProjectResult> => {
            const params: OpenProjectParams = {
                configFileName: project(name),
                projectHandle: name,
                options,
                compilerOptions: {}
            };
            expectValid(params, 'OpenProjectParams');
            return mapper.openProject(params);
        };
        const transform = (
            handle: string,
            name: string,
            file: string
        ): Promise<TransformResult> => {
            const params: TransformParams = {
                fileName: join(fixtures, name, file),
                content: read(name, file),
                projectHandle: handle
            };
            expectValid(params, 'TransformParams');
            return mapper.transform(params);
        };

        // Transform diagnostics for this project; the default, by kind, for mixed-errors
        const basic = await open('basic', { schema: 'schema.sql', sqlErrors: 'diagnostics' });
        expectValid(basic, 'OpenProjectResult');
        // With a schema, so that no DATABASE_URL of the machine's is used
        const bad = await open('bad-options', {
            schema: '../basic/schema.sql',
            driver: 'mysql'
        });
        expectValid(bad, 'OpenProjectResult');
        expect(bad.optionDiagnostics).toHaveLength(1);
        const byKind = await open('mixed-errors/combined', { schema: '../../basic/schema.sql' });
        expectValid(byKind, 'OpenProjectResult');

        const typed = await transform('basic', 'basic', 'src/queries.tssql');
        expectValid(typed, 'TransformResult');
        expect(typed.mappings?.length).toBeGreaterThan(1);
        const diagnostics = await transform('basic', 'sql-errors', 'src/bad.tssql');
        expectValid(diagnostics, 'TransformResult');
        expect(diagnostics.diagnostics).toHaveLength(3);
        // A semantic error as a directive and a syntax error as a diagnostic, in one result
        const both = await transform(
            'mixed-errors/combined',
            'mixed-errors/combined',
            'src/queries.tssql'
        );
        expectValid(both, 'TransformResult');
        expect(both.diagnosticDirectives?.directives).toHaveLength(1);
        expect(both.diagnostics).toHaveLength(1);
        const orphan = await transform('none', 'basic', 'src/main.ts');
        expectValid(orphan, 'TransformResult');

        for (const projectHandle of ['basic', 'bad-options', 'mixed-errors/combined']) {
            const params: CloseProjectParams = { projectHandle };
            expectValid(params, 'CloseProjectParams');
            expect(problems(await mapper.closeProject(params), { type: 'null' })).toEqual([]);
        }
    });
});
