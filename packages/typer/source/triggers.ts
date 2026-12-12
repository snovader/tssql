// Triggers and rules on a table: what can skip or change the rows that an INSERT, UPDATE or
// DELETE returns, which the statement itself doesn't show.
//
// A BEFORE ... FOR EACH ROW trigger that returns NULL skips the row, so that RETURNING gives none
// of it, and one that returns another row changes what RETURNING shows. The static typer doesn't
// read a trigger's function, so it takes any such trigger to do both. A DO INSTEAD rule replaces
// the write, and its RETURNING, with the rule's actions; Postgres also refuses some writes on a
// table that has rules. Row-level security needs nothing here: it makes an INSERT fail rather
// than skip its row, and only filters the rows of an UPDATE or DELETE, whose cardinality never
// promises a row. Each was checked on PGlite 0.6.3 (Postgres 19).
//
// Postgres clones a row-level trigger of a partitioned table into each of its partitions, those
// attached later too, and removes the clones from a partition that is detached. The catalog keeps
// the clones as Postgres does, so that a partition's triggers are its own list.
import { SqlError } from './ast.ts';
import type {
    Relation,
    Rule,
    StaticCatalog,
    Trigger,
    WriteEvent
} from './catalog.ts';

/** The partitions of a partitioned table, which its row-level triggers are cloned into. */
function partitions(rel: Relation): Relation[] {
    return (rel.children ?? []).filter(c => c.partition);
}

function findTrigger(rel: Relation, name: string): Trigger {
    const t = rel.triggers?.find(x => x.name === name);
    if (t == null) {
        throw new SqlError(
            `trigger "${name}" for table "${rel.name}" does not exist`
        );
    }
    return t;
}

/** Clones a row-level trigger into the partitions of a table, and theirs. */
function cloneInto(rel: Relation, t: Trigger): void {
    for (const p of partitions(rel)) {
        if (p.triggers?.some(x => x.name === t.name)) {
            throw new SqlError(
                `trigger "${t.name}" for relation "${p.name}" already exists`
            );
        }
        (p.triggers ??= []).push({ ...t, before: [...t.before], clone: true });
        cloneInto(p, t);
    }
}

/** Removes the clones of a trigger from the partitions of a table, and from theirs. */
function removeClones(rel: Relation, name: string): void {
    for (const p of partitions(rel)) {
        if (p.triggers != null) {
            p.triggers = p.triggers.filter(x => !(x.clone && x.name === name));
        }
        removeClones(p, name);
    }
}

/** Applies a change to a trigger and to its clones in the partitions of the table. */
function withClones(
    rel: Relation,
    name: string,
    change: (t: Trigger) => void
): void {
    for (const p of partitions(rel)) {
        const clone = p.triggers?.find(x => x.clone && x.name === name);
        if (clone != null) {
            change(clone);
            withClones(p, name, change);
        }
    }
}

/** CREATE [OR REPLACE] TRIGGER. */
export function createTrigger(
    rel: Relation,
    trigger: Trigger,
    replace: boolean
): void {
    const existing = rel.triggers?.find(x => x.name === trigger.name);
    if (existing?.clone) {
        throw new SqlError(
            `trigger "${trigger.name}" for relation "${rel.name}" is an internal or a child trigger`
        );
    }
    if (existing != null && !replace) {
        throw new SqlError(
            `trigger "${trigger.name}" for relation "${rel.name}" already exists`
        );
    }
    if (existing != null) {
        rel.triggers = rel.triggers?.filter(x => x !== existing);
        removeClones(rel, trigger.name);
    }
    (rel.triggers ??= []).push(trigger);
    if (trigger.row) {
        cloneInto(rel, trigger);
    }
}

/** DROP TRIGGER, which drops its clones with it. A clone can't be dropped on its own. */
export function dropTrigger(
    cat: StaticCatalog,
    rel: Relation,
    name: string,
    missingOk: boolean
): void {
    const t = rel.triggers?.find(x => x.name === name);
    if (t == null && missingOk) {
        return;
    }
    if (findTrigger(rel, name).clone) {
        const parent = [...cat.relations.values()].find(r =>
            r.children?.includes(rel)
        );
        throw new SqlError(
            `cannot drop trigger ${name} on table ${rel.name} because trigger ${name} on table ${parent?.name} requires it`
        );
    }
    rel.triggers = rel.triggers?.filter(x => x !== t);
    removeClones(rel, name);
}

/**
 * ALTER TABLE ... ENABLE or DISABLE TRIGGER: one by its name, or all of the table's (ALL, USER).
 * It reaches the clones in the partitions, but under ONLY, and leaves the partitions' own.
 */
export function enableTriggers(
    rel: Relation,
    name: string | undefined,
    enabled: boolean,
    recurse: boolean
): void {
    const named =
        name == null ? (rel.triggers ?? []) : [findTrigger(rel, name)];
    for (const t of named) {
        t.enabled = enabled;
        if (recurse) {
            withClones(rel, t.name, clone => {
                clone.enabled = enabled;
            });
        }
    }
}

/** ALTER TRIGGER ... RENAME TO, which renames the clones too. A clone can't be renamed. */
export function renameTrigger(
    rel: Relation,
    name: string,
    newname: string
): void {
    const t = findTrigger(rel, name);
    if (t.clone) {
        throw new SqlError(
            `cannot rename trigger "${name}" on table "${rel.name}"`
        );
    }
    if (rel.triggers?.some(x => x.name === newname)) {
        throw new SqlError(
            `trigger "${newname}" for relation "${rel.name}" already exists`
        );
    }
    t.name = newname;
    withClones(rel, name, clone => {
        clone.name = newname;
    });
}

/** A table that becomes a partition: the clones of its partitioned table's row-level triggers. */
export function cloneTriggers(parent: Relation, partition: Relation): void {
    for (const t of parent.triggers ?? []) {
        if (t.row) {
            if (partition.triggers?.some(x => x.name === t.name)) {
                throw new SqlError(
                    `trigger "${t.name}" for relation "${partition.name}" already exists`
                );
            }
            (partition.triggers ??= []).push({
                ...t,
                before: [...t.before],
                clone: true
            });
            cloneInto(partition, t);
        }
    }
}

/** A partition that is detached: the clones go, from it and from its own partitions. */
export function removeClonedTriggers(partition: Relation): void {
    const clones = (partition.triggers ?? []).filter(x => x.clone);
    partition.triggers = partition.triggers?.filter(x => !x.clone);
    for (const t of clones) {
        removeClones(partition, t.name);
    }
}

function findRule(rel: Relation, name: string): Rule {
    const r = rel.rules?.find(x => x.name === name);
    if (r == null) {
        throw new SqlError(
            `rule "${name}" for relation "${rel.name}" does not exist`
        );
    }
    return r;
}

/** CREATE [OR REPLACE] RULE. A rule replaced stays disabled if it was. */
export function createRule(rel: Relation, rule: Rule, replace: boolean): void {
    const existing = rel.rules?.find(x => x.name === rule.name);
    if (existing != null && !replace) {
        throw new SqlError(
            `rule "${rule.name}" for relation "${rel.name}" already exists`
        );
    }
    if (existing != null) {
        Object.assign(existing, { ...rule, enabled: existing.enabled });
        return;
    }
    (rel.rules ??= []).push(rule);
}

/** DROP RULE. */
export function dropRule(
    rel: Relation,
    name: string,
    missingOk: boolean
): void {
    if (missingOk && !rel.rules?.some(x => x.name === name)) {
        return;
    }
    const r = findRule(rel, name);
    rel.rules = rel.rules?.filter(x => x !== r);
}

/** ALTER TABLE ... ENABLE or DISABLE RULE. */
export function enableRule(
    rel: Relation,
    name: string,
    enabled: boolean
): void {
    findRule(rel, name).enabled = enabled;
}

/** ALTER RULE ... RENAME TO. */
export function renameRule(rel: Relation, name: string, newname: string): void {
    const r = findRule(rel, name);
    if (rel.rules?.some(x => x.name === newname)) {
        throw new SqlError(
            `rule "${newname}" for relation "${rel.name}" already exists`
        );
    }
    r.name = newname;
}

/**
 * An enabled BEFORE ROW trigger that a write of a table may fire, on the table or on the tables
 * the write reaches: an INSERT, the partition it routes the row to; an UPDATE or DELETE without
 * ONLY, the tables that inherit from it and its partitions. An UPDATE that moves a row to another
 * partition deletes it from one and inserts it into the other, so the partitions' triggers count
 * for every event.
 */
export function beforeRowTrigger(
    rel: Relation,
    events: WriteEvent[],
    reach: 'partitions' | 'children' | 'none'
): Trigger | undefined {
    const own = rel.triggers?.find(
        t => t.enabled && t.before.some(e => events.includes(e))
    );
    if (own != null || reach === 'none') {
        return own;
    }
    const below =
        reach === 'partitions' ? partitions(rel) : (rel.children ?? []);
    const all: WriteEvent[] =
        reach === 'children' ? ['insert', 'update', 'delete'] : events;
    for (const child of below) {
        const t = beforeRowTrigger(child, all, reach);
        if (t != null) {
            return t;
        }
    }
    return undefined;
}

/** An enabled rule of a table on one of the events. */
export function ruleOn(rel: Relation, events: WriteEvent[]): Rule | undefined {
    return rel.rules?.find(r => r.enabled && events.includes(r.event));
}
