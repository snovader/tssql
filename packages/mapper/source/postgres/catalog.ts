// What the mapper reads from Postgres' catalog to render a statement's types, cached for the life
// of the project: types, with their elements, domains' base types and enums' labels. What it reads
// for nullability, tables' columns among it, is `@tssql/typer`'s DatabaseCatalog.
import type { Describer } from '../describe/types.ts';

export interface TypeInfo {
    oid: number;
    name: string;
    /** pg_type.typtype: b base, c composite, d domain, e enum, p pseudo, r range, m multirange. */
    kind: string;
    /** The element type of an array, else 0. */
    elem: number;
    /** The base type of a domain, else 0. */
    base: number;
    /** pg_type.typcategory: A for arrays. */
    category: string;
    labels: string[];
}

interface TypeRow {
    oid: number;
    typname: string;
    kind: string;
    elem: number;
    base: number;
    category: string;
}

interface LabelRow {
    oid: number;
    enumlabel: string;
}

export class Catalog {
    readonly #db: Describer;
    readonly #types = new Map<number, TypeInfo>();

    constructor(db: Describer) {
        this.#db = db;
    }

    type(oid: number): TypeInfo | undefined {
        return this.#types.get(oid);
    }

    /** Loads the types and everything they refer to; `type()` answers for them afterwards. */
    async loadTypes(oids: Iterable<number>): Promise<void> {
        let wanted = [...new Set(oids)].filter(
            oid => oid !== 0 && !this.#types.has(oid)
        );
        while (wanted.length > 0) {
            const rows = (await this.#db.query(
                'select oid::int as oid, typname, typtype::text as kind, typelem::int as elem, typbasetype::int as base, typcategory::text as category from pg_type where oid = any($1::int[])',
                [oidList(wanted)]
            )) as TypeRow[];
            const enums = rows.filter(r => r.kind === 'e').map(r => r.oid);
            const labels = new Map<number, string[]>();
            if (enums.length > 0) {
                const labelRows = (await this.#db.query(
                    'select enumtypid::int as oid, enumlabel from pg_enum where enumtypid = any($1::int[]) order by enumtypid, enumsortorder',
                    [oidList(enums)]
                )) as LabelRow[];
                for (const r of labelRows) {
                    labels.set(r.oid, [
                        ...(labels.get(r.oid) ?? []),
                        r.enumlabel
                    ]);
                }
            }
            for (const r of rows) {
                this.#types.set(r.oid, {
                    oid: r.oid,
                    name: r.typname,
                    kind: r.kind,
                    elem: r.elem,
                    base: r.base,
                    category: r.category,
                    labels: labels.get(r.oid) ?? []
                });
            }
            // An OID the catalog does not know would be asked for forever.
            for (const oid of wanted) {
                if (!this.#types.has(oid)) {
                    this.#types.set(oid, {
                        oid,
                        name: 'unknown',
                        kind: 'p',
                        elem: 0,
                        base: 0,
                        category: 'X',
                        labels: []
                    });
                }
            }
            wanted = rows
                .flatMap(r => [r.elem, r.base])
                .filter(oid => oid !== 0 && !this.#types.has(oid));
        }
    }
}

/** An int[] parameter as Postgres' own literal, which every client sends as is. */
const oidList = (oids: number[]): string => `{${oids.join(',')}}`;
