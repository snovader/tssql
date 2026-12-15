// The names Postgres gives an index, the constraint it backs, a foreign key and a NOT NULL
// constraint, where the statement names none: indexcmds.c's ChooseIndexName and
// ChooseIndexColumnNames, tablecmds.c's ChooseForeignKeyConstraintNameAddition, and namespace.c's
// makeObjectName. A name is the table's, then the columns' (a NOT NULL's column), then a label
// (`pkey`, `key`, `idx`, `fkey`, `not_null`), cut to 63 bytes. Where the name is taken,
// ChooseRelationName and ChooseConstraintName append 1, 2, ... to the label: for an index, where
// a relation of the schema has the name, for a key, where a relation or a constraint of the
// schema has it, and for a foreign key or a NOT NULL constraint, where a constraint has it. This
// module makes the names a stem stands for, and keeps the names of what the catalog doesn't
// follow; which name is free is the catalog's to say, in ddl.ts.
import { Buffer } from 'node:buffer';

/** Postgres' NAMEDATALEN: a name has at most 63 bytes. */
const nameBytes = 63;

function byteLength(s: string): number {
    return Buffer.byteLength(s, 'utf8');
}

/** The longest start of `s` within `bytes` bytes of UTF-8 that cuts no character: pg_mbcliplen. */
function clip(s: string, bytes: number): string {
    let used = 0;
    let end = 0;
    for (const char of s) {
        used += byteLength(char);
        if (used > bytes) {
            break;
        }
        end += char.length;
    }
    return s.slice(0, end);
}

/**
 * What a default name is made of, before ChooseRelationName picks one of its names: the table's
 * name, the columns' part (none for a primary key), and the label.
 */
export interface NameStem {
    table: string;
    columns?: string;
    label: string;
}

/**
 * makeObjectName: `table_columns_label`, where table and columns are cut to fit 63 bytes, the
 * longer one first, and never the label.
 */
function objectName(
    table: string,
    columns: string | undefined,
    label: string
): string {
    const available =
        nameBytes - (columns == null ? 0 : 1) - (byteLength(label) + 1);
    let tableBytes = byteLength(table);
    let columnBytes = columns == null ? 0 : byteLength(columns);
    while (tableBytes + columnBytes > available) {
        if (tableBytes > columnBytes) {
            tableBytes--;
        } else {
            columnBytes--;
        }
    }
    const parts = [clip(table, tableBytes)];
    if (columns != null) {
        parts.push(clip(columns, columnBytes));
    }
    return [...parts, label].join('_');
}

/**
 * The stem's name after `collisions` names were taken: with no suffix first, then with the
 * label followed by 1, 2, ..., as ChooseRelationName tries them.
 */
export function stemName(stem: NameStem, collisions = 0): string {
    const label = collisions === 0 ? stem.label : `${stem.label}${collisions}`;
    return objectName(stem.table, stem.columns, label);
}

/** Whether `name` is one of the names the stem stands for. */
export function isStemName(stem: NameStem, name: string): boolean {
    const digits = /\d*$/.exec(name)?.[0] ?? '';
    if (digits.startsWith('0')) {
        return false;
    }
    return stemName(stem, digits === '' ? 0 : Number(digits)) === name;
}

/**
 * ChooseIndexColumnNames: an index's columns, key and INCLUDE, by name, where a name that comes
 * again takes 1, 2, ..., so that `(a, a)` is `a, a1`.
 */
function indexColumnNames(columns: string[]): string[] {
    const names: string[] = [];
    for (const column of columns) {
        let name = column;
        for (let i = 1; names.includes(name); i++) {
            const suffix = String(i);
            name = clip(column, nameBytes - suffix.length) + suffix;
        }
        names.push(name);
    }
    return names;
}

/**
 * ChooseIndexNameAddition and ChooseForeignKeyConstraintNameAddition: the names joined by `_`.
 * Postgres stops at the name that takes them past 63 bytes, since makeObjectName cuts the rest.
 */
function nameAddition(names: string[]): string {
    let addition = '';
    for (const name of names) {
        addition += addition === '' ? name : `_${name}`;
        if (byteLength(addition) > nameBytes) {
            break;
        }
    }
    return addition;
}

/** What kind of index a default name is for: each takes its own label. */
export type IndexKind = 'primary' | 'unique' | 'index';

/**
 * The stem of the default name of an index of `table` over `columns`, key and INCLUDE, as
 * ChooseIndexName makes it: `t_pkey` for a primary key, `t_a_b_key` for a UNIQUE constraint,
 * and `t_a_idx` for an index that is no constraint.
 */
export function indexStem(
    table: string,
    kind: IndexKind,
    columns: string[]
): NameStem {
    if (kind === 'primary') {
        return { table, label: 'pkey' };
    }
    return {
        table,
        columns: nameAddition(indexColumnNames(columns)),
        label: kind === 'unique' ? 'key' : 'idx'
    };
}

/**
 * The stem of the default name of a foreign key of `table` over `columns`, its referencing ones:
 * `t_a_b_fkey`. A column named twice is named twice, as `t_a_a_fkey`, unlike an index's.
 */
export function foreignKeyStem(table: string, columns: string[]): NameStem {
    return { table, columns: nameAddition(columns), label: 'fkey' };
}

/** The stem of the default name of a NOT NULL constraint of `table`'s `column`: `t_a_not_null`. */
export function notNullStem(table: string, column: string): NameStem {
    return { table, columns: column, label: 'not_null' };
}

/**
 * Whether a statement that names `name` may mean the key or the foreign key: by its name, or
 * where it is unsure of its name, by any of its stem's.
 */
export function mayBeNamed(
    key: { name: string; unsure?: NameStem },
    name: string
): boolean {
    return key.unsure == null
        ? key.name === name
        : isStemName(key.unsure, name);
}

/**
 * What takes a default name in Postgres: a relation of the schema, for an index's name
 * (ChooseRelationName), a relation or a constraint, for a key's, and a constraint, for a foreign
 * key's (ChooseConstraintName).
 */
export type TakenBy = 'relations' | 'relations and constraints' | 'constraints';

/**
 * The names in a schema of what the catalog doesn't follow, such as sequences, other indexes and
 * CHECK constraints, which a default name may not take. Plain data, which the catalog's snapshot
 * clones.
 */
export interface OtherNames {
    /** Names of relations: sequences and indexes. */
    relations: Set<string>;
    /**
     * Names of constraints: CHECK, EXCLUDE and trigger ones. An EXCLUDE constraint's index has
     * its name.
     */
    constraints: Set<string>;
    /**
     * Stems of default names, by their first name. A stem's label says what may have its names:
     * no name of an index's stem is a foreign key's, nor the other way round. A stem whose
     * numbered names makeObjectName cuts is also here by each of those without its number, with
     * the number's count of digits: `cutKey`.
     */
    stems: Map<string, NameStem[]>;
    /** Labels, where any default name with the label may be taken: an expression's index's. */
    labels: Set<string>;
}

export function otherNames(): OtherNames {
    return {
        relations: new Set(),
        constraints: new Set(),
        stems: new Map(),
        labels: new Set()
    };
}

/**
 * The most digits of a number that a cut stem is looked up by: makeObjectName cuts a name by
 * the count of its number's digits alone, so each count has one name without the number.
 */
const cutDigits = 6;

/** The key of a stem's names whose number has `digits` digits, and which are cut to fit it. */
const cutKey = (unnumbered: string, digits: number): string =>
    `${unnumbered}\0${digits}`;

export function addOtherStem(others: OtherNames, stem: NameStem): void {
    const first = stemName(stem);
    const keys = [first];
    for (let digits = 1; digits <= cutDigits; digits++) {
        const unnumbered = stemName(stem, 10 ** (digits - 1)).slice(0, -digits);
        if (unnumbered !== first) {
            keys.push(cutKey(unnumbered, digits));
        }
    }
    for (const key of keys) {
        const stems = others.stems.get(key);
        if (stems == null) {
            others.stems.set(key, [stem]);
        } else {
            stems.push(stem);
        }
    }
}

/** Whether something the catalog doesn't follow, of what `by` says, may have the name. */
export function mayBeOthers(
    others: OtherNames,
    name: string,
    by: TakenBy
): boolean {
    const relations = by !== 'constraints';
    const constraints = by !== 'relations';
    if (
        (relations && others.relations.has(name)) ||
        (constraints && others.constraints.has(name))
    ) {
        return true;
    }
    const digits = /\d*$/.exec(name)?.[0] ?? '';
    const label = /_([a-z]+)\d*$/.exec(name)?.[1];
    if (relations && label != null && others.labels.has(label)) {
        return true;
    }
    // A stem's name with a number is its first name with the number, unless the number made
    // makeObjectName cut it: then it is under the cut name. Past `cutDigits` digits, every stem
    // is tried.
    const unnumbered = name.slice(0, name.length - digits.length);
    const stems =
        digits.length > cutDigits
            ? new Set([...others.stems.values()].flat())
            : [
                  ...(others.stems.get(unnumbered) ?? []),
                  ...(others.stems.get(cutKey(unnumbered, digits.length)) ?? [])
              ];
    for (const stem of stems) {
        if (isStemName(stem, name)) {
            return true;
        }
    }
    return false;
}
