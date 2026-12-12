// Which drivers decode a row alike. A row's types are those of the project's driver, and another
// driver may decode a column to another type: an int8 is a string in pg, a number in PGlite. The
// mapper writes the drivers that agree into the query's type, so that an adapter for another
// driver refuses it. Each typer renders the row for every driver and compares: rendering is a
// few string lookups per column, and the typers cache the answer by the statement's text.
import type { Driver } from './typer.ts';

export const drivers: Driver[] = ['pg', 'postgres', 'pglite'];

/**
 * Each column's type as `driver` decodes it, and the drivers that decode every column to the
 * same type, `driver` among them
 */
export function decodedAlike<C>(
    columns: C[],
    render: (column: C, driver: Driver) => string,
    driver: Driver
): { types: string[]; drivers: Driver[] } {
    const types = columns.map(c => render(c, driver));
    const alike = drivers.filter(
        d => d === driver || columns.every((c, i) => render(c, d) === types[i])
    );
    return { types, drivers: alike };
}
