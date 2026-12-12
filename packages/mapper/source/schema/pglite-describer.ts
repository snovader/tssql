// Postgres (PGlite) behind the static typer, as the checked typer's describer. A statement that
// Postgres types in the static typer's place (a give-up, a false error, or in "checked" a
// different answer) gets the nullability the Postgres typer gives it: nullability.ts reads the
// statement next to PGlite's catalog. PGlite's own describer would take every column to be
// nullable and no parameter. Loaded only when PGlite is started.
import type { Typing } from '@tssql/typer';
import { PgliteDescriber } from '@tssql/typer/pglite';
import { describeStatement } from '../describe/pglite.ts';
import type { Describer } from '../describe/types.ts';
import { Catalog } from '../postgres/catalog.ts';
import { nullability } from '../postgres/nullability.ts';

export interface StatementDescriber {
    type(sql: string): Promise<Typing>;
    close(): Promise<void>;
}

/** PGlite with the schema files, as the static typer resolves names (its search_path) */
export async function openDescriber(
    files: string[],
    root: string,
    searchPath: string[]
): Promise<StatementDescriber> {
    const pg = await PgliteDescriber.open(files, { root, searchPath });
    // The mapper's view of the same PGlite: columns' tables, and the catalog
    const db: Describer = {
        describe: text => pg.use(p => describeStatement(p, text)),
        query: (text, values = []) =>
            pg.use(async p => (await p.query(text, values)).rows),
        close: () => pg.close()
    };
    const catalog = new Catalog(db);
    return {
        async type(sql) {
            const typing = await pg.type(sql);
            if (typing.kind !== 'typed') {
                return typing;
            }
            const described = await db.describe(sql);
            if (!described.ok) {
                return typing;
            }
            const nulls = await nullability(
                sql,
                described.columns,
                described.params.length,
                catalog
            );
            return {
                ...typing,
                columns: typing.columns.map((c, i) => ({
                    name: c.name,
                    type: c.type,
                    nullable: nulls.columns[i] ?? true
                })),
                params: typing.params.map((p, i) => ({
                    type: p.type,
                    nullable: nulls.params[i] ?? false
                }))
            };
        },
        close: () => pg.close()
    };
}
