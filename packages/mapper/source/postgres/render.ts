import type { SqlType } from '@tssql/typer';
// The catalog's types as TypeScript types: the catalog's rows become the plain type data that
// `@tssql/typer/render` renders, so that a statement typed by a database and one typed from the
// schema files get the same TypeScript.
import {
    inputType as renderInput,
    outputType as renderOutput
} from '@tssql/typer/render';
import type { Driver } from '../config.ts';
import type { Catalog } from './catalog.ts';

const kinds: Record<string, SqlType['kind']> = {
    b: 'base',
    c: 'composite',
    d: 'domain',
    e: 'enum',
    p: 'pseudo',
    r: 'range',
    m: 'multirange'
};

/** A type the catalog has loaded, with the types it refers to, as plain data. */
function sqlType(
    oid: number,
    catalog: Catalog,
    depth = 0
): SqlType | undefined {
    const t = catalog.type(oid);
    // The depth is a guard against a cycle in the catalog's data: deeper nesting renders as `unknown`
    if (!t || depth > 8) {
        return undefined;
    }
    const isArray = t.category === 'A' && t.elem !== 0;
    const element = isArray ? sqlType(t.elem, catalog, depth + 1) : undefined;
    const base =
        t.kind === 'd' ? sqlType(t.base, catalog, depth + 1) : undefined;
    return {
        name: t.name,
        // The renderer goes by a type's name alone
        schema: '',
        kind: isArray ? 'array' : (kinds[t.kind] ?? 'base'),
        category: t.category,
        ...(element && { element }),
        ...(base && { base }),
        ...(t.kind === 'e' && { labels: t.labels })
    };
}

export const outputType = (
    oid: number,
    catalog: Catalog,
    driver: Driver
): string => renderOutput(sqlType(oid, catalog), driver);

export const inputType = (oid: number, catalog: Catalog): string =>
    renderInput(sqlType(oid, catalog));
