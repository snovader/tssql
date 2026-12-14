// Schema files as a StaticCatalog: each DDL statement is applied in order, as Postgres would run
// them. Files are applied in the order given (a migrations directory sorted by name is a list of
// files in order).
//
// Views and materialized views are typed when they are created, by inferring their query against
// the catalog as it stands at that point: that is Postgres' own semantics (a view's `*` is
// expanded at CREATE VIEW, later ALTER TABLE ADD COLUMN does not reach it), and because Postgres
// refuses a view over something that does not exist yet, statement order is dependency order.
//
// A key or a foreign key that its statement doesn't name takes the name Postgres gives it
// (names.ts), since DROP CONSTRAINT, DROP INDEX, RENAME and ON CONFLICT ON CONSTRAINT find a key
// by its name, and a key that Postgres dropped would go on pinning rows here. Postgres numbers a
// key's name that a relation of the schema, or any constraint of it, already has, and a foreign
// key's that a constraint has. The catalog knows the names of the relations, keys, foreign keys
// and NOT NULL constraints that it follows, and keeps those of sequences, other indexes, and
// CHECK, EXCLUDE and trigger constraints. Where one of those may have a default name, its key or
// foreign key is unsure of its name: a DROP that may name it drops it, a RENAME lets it go, and
// ON CONFLICT ON CONSTRAINT gives up. What the catalog never sees can still number a name
// differently, as the README's known gaps say.
//
// NOT NULL constraints are named likewise, as ChooseConstraintName names them, numbered where any
// constraint of the schema has the name, so that DROP CONSTRAINT leaves no column NOT NULL that
// Postgres made nullable. LIKE copies them under their names, a child has its parents' under
// theirs, and dropping or renaming a parent's reaches the children's.
import { parseSync } from 'libpg-query';
import {
    get,
    kindOf,
    str,
    strs,
    GiveUp,
    SqlError,
    type Body,
    type Node
} from './ast.ts';
import {
    OID,
    type Column,
    type ForeignKey,
    type Key,
    type PgType,
    type Relation,
    type StaticCatalog,
    type WriteEvent
} from './catalog.ts';
import { displayType, resolveTypeName, Inferrer } from './infer.ts';
import {
    addOtherStem,
    foreignKeyStem,
    indexStem,
    mayBeNamed,
    mayBeOthers,
    notNullStem,
    otherNames,
    stemName,
    type IndexKind,
    type NameStem,
    type OtherNames,
    type TakenBy
} from './names.ts';
import {
    cloneTriggers,
    createRule,
    createTrigger,
    dropRule,
    dropTrigger,
    enableRule,
    enableTriggers,
    removeClonedTriggers,
    renameRule,
    renameTrigger
} from './triggers.ts';

/**
 * A schema file Postgres would refuse, or one the static catalog cannot follow. Its message
 * names the place first, as compilers do: `migrations/002.sql:6:3: relation "a" does not exist`.
 */
export class SchemaError extends Error {
    /** What is wrong, without the place: Postgres' message. */
    readonly reason: string;
    /** The file, as the caller named it. */
    readonly file: string | undefined;
    /** Where in the file: 1-based, in UTF-16 code units, as TypeScript counts. */
    readonly position: number | undefined;
    /** The line of `position`, 1-based. */
    readonly line: number | undefined;
    /** The column of `position`, 1-based, in UTF-16 code units. */
    readonly column: number | undefined;

    /**
     * `at` is where in `sql`, the file's text, the error is: 1-based, in UTF-16 code units.
     * Postgres and its parser count characters: `utf16Position` converts theirs.
     */
    constructor(
        reason: string,
        file?: string,
        at?: { sql: string; position: number }
    ) {
        const before = at?.sql.slice(0, at.position - 1);
        const line = before?.split('\n').length;
        const column =
            before == null
                ? undefined
                : before.length - before.lastIndexOf('\n');
        const place = [file, line, column].filter(p => p != null).join(':');
        super(place === '' ? reason : `${place}: ${reason}`);
        this.reason = reason;
        this.file = file;
        this.position = at?.position;
        this.line = line;
        this.column = column;
    }
}

/** Applies one file's statements to the catalog. */
export function applySql(cat: StaticCatalog, sql: string, file?: string): void {
    let stmts;
    try {
        stmts = parseSync(sql).stmts ?? [];
    } catch (e) {
        const err = e as {
            message: string;
            sqlDetails?: { cursorPosition?: number };
        };
        const at = err.sqlDetails?.cursorPosition;
        throw new SchemaError(
            err.message,
            file,
            at == null
                ? undefined
                : { sql, position: utf16Position(sql, at + 1) }
        );
    }
    // What a ROLLBACK undoes: everything since the file began or last committed, because a file
    // is run as one implicit transaction. Snapshots are only taken in a file that rolls back.
    const transaction = (stmt: Node | undefined): string | undefined =>
        get(stmt, 'TransactionStmt')?.kind;
    const rollsBack = stmts.some(s =>
        ['TRANS_STMT_ROLLBACK', 'TRANS_STMT_ROLLBACK_TO'].includes(
            transaction(s.stmt) ?? ''
        )
    );
    let base = rollsBack ? cat.snapshot() : undefined;
    let savepoints: Array<[string, () => void]> = [];
    for (const s of stmts) {
        const warned = cat.warnings.length;
        const followed = cat.unfollowed == null;
        try {
            apply(cat, s.stmt);
            const kind = rollsBack ? transaction(s.stmt) : undefined;
            const name = get(s.stmt, 'TransactionStmt')?.savepoint_name ?? '';
            if (kind === 'TRANS_STMT_COMMIT') {
                base = cat.snapshot();
                savepoints = [];
            } else if (kind === 'TRANS_STMT_ROLLBACK') {
                base?.();
                savepoints = [];
            } else if (kind === 'TRANS_STMT_SAVEPOINT') {
                savepoints.push([name, cat.snapshot()]);
            } else if (kind === 'TRANS_STMT_ROLLBACK_TO') {
                const at = savepoints.findLastIndex(([n]) => n === name);
                if (at === -1) {
                    throw new SqlError(`savepoint "${name}" does not exist`);
                }
                savepoints[at]?.[1]();
                savepoints = savepoints.slice(0, at + 1);
            }
        } catch (e) {
            if (e instanceof GiveUp) {
                cat.warnings.push({
                    ...(file != null && { file }),
                    message: e.message
                });
            } else if (e instanceof SqlError && !followed) {
                // After a DO block that ran DDL, the catalog may lack what the block made (the
                // type of `DO $$ BEGIN CREATE TYPE ... EXCEPTION WHEN duplicate_object ...`):
                // the error may be the catalog's, not the file's.
                cat.warnings.push({
                    message: `${e.message}, as far as the static catalog can tell after the DO block`
                });
            } else if (e instanceof SqlError) {
                // The parser's locations are offsets in the whole file.
                const at = e.location ?? s.stmt_location ?? 0;
                throw new SchemaError(e.message, file, {
                    sql,
                    position: charPosition(sql, at)
                });
            } else {
                throw e;
            }
        }
        if (file != null) {
            // What this statement left unfollowed is this file's
            for (const w of cat.warnings.slice(warned)) {
                w.file ??= file;
            }
            if (followed) {
                cat.locateUnfollowed(file);
            }
        }
    }
}

/**
 * A 1-based position in characters, as Postgres and its parser place an error, as a 1-based
 * position in UTF-16 code units: a character outside the Basic Multilingual Plane is two.
 */
export function utf16Position(text: string, characters: number): number {
    let offset = 0;
    for (let i = 1; i < characters && offset < text.length; i++) {
        offset += (text.codePointAt(offset) ?? 0) > 0xff_ff ? 2 : 1;
    }
    return offset + 1;
}

/** A byte offset of the parser's as a 1-based position in UTF-16 code units */
export function charPosition(text: string, byteOffset: number): number {
    return (
        Buffer.from(text, 'utf8').subarray(0, byteOffset).toString('utf8')
            .length + 1
    );
}

function qualified(
    cat: StaticCatalog,
    rv: Body<'RangeVar'> | undefined
): { schema: string; name: string } {
    return {
        schema:
            rv?.schemaname ??
            // A temporary table or view lives in the session's temporary schema.
            (rv?.relpersistence === 't' ? 'pg_temp' : cat.creationSchema),
        name: rv?.relname ?? ''
    };
}

function namesOf(
    cat: StaticCatalog,
    list: Node[] | undefined
): { schema: string; name: string } {
    const names = strs(list);
    return {
        schema:
            names.length > 1
                ? (names.at(-2) ?? cat.creationSchema)
                : cat.creationSchema,
        name: names.at(-1) ?? ''
    };
}

function findRelation(
    cat: StaticCatalog,
    rv: Body<'RangeVar'> | undefined
): Relation {
    const rel = cat.relation(rv?.relname ?? '', rv?.schemaname);
    if (rel == null) {
        throw new SqlError(
            `relation "${rv?.relname}" does not exist`,
            rv?.location
        );
    }
    return rel;
}

function findRelationIfAny(
    cat: StaticCatalog,
    rv: Body<'RangeVar'> | undefined
): Relation | undefined {
    return cat.relation(rv?.relname ?? '', rv?.schemaname);
}

/** Statements that change nothing the typer reads. */
const ignored = new Set([
    'CommentStmt',
    'GrantStmt',
    'GrantRoleStmt',
    'AlterOwnerStmt',
    // Row-level security makes a write fail rather than skip a row: see triggers.ts.
    'CreatePolicyStmt',
    'AlterPolicyStmt',
    'CreateEventTrigStmt',
    'AlterSeqStmt',
    'AlterDefaultPrivilegesStmt',
    'CreateRoleStmt',
    'AlterRoleStmt',
    'InsertStmt',
    'UpdateStmt',
    'DeleteStmt',
    'SelectStmt',
    'CreateStatsStmt',
    'ClusterStmt',
    'VacuumStmt',
    'RefreshMatViewStmt',
    'CreatePublicationStmt'
]);

/** SET search_path: a session's for good, a SET LOCAL's until the transaction ends. */
function setSearchPath(
    cat: StaticCatalog,
    names: string[],
    local: boolean
): void {
    const path = names
        .map(n => n.trim().replace(/^"(.*)"$/s, '$1'))
        .filter(n => n !== '' && n !== 'pg_catalog' && n !== '$user');
    cat.setSearchPath(path, local);
}

/** `SELECT set_config('search_path', value, is_local)` alone: the path it sets. */
function setConfigPath(s: Body<'SelectStmt'>): [string[], boolean] | undefined {
    const targets = s.targetList ?? [];
    const call = get(get(targets[0], 'ResTarget')?.val, 'FuncCall');
    if (
        targets.length !== 1 ||
        s.fromClause != null ||
        call == null ||
        strs(call.funcname).at(-1) !== 'set_config'
    ) {
        return undefined;
    }
    const [name, value, local] = (call.args ?? []).map(a => get(a, 'A_Const'));
    if (name?.sval?.sval !== 'search_path' || value?.sval == null) {
        return undefined;
    }
    return [
        (value.sval.sval ?? '').split(','),
        local?.boolval?.boolval === true
    ];
}

function apply(cat: StaticCatalog, stmt: Node | undefined): void {
    const config = get(stmt, 'SelectStmt');
    const set = config == null ? undefined : setConfigPath(config);
    if (set != null) {
        // pg_dump's SELECT pg_catalog.set_config('search_path', '', false);
        setSearchPath(cat, set[0], set[1]);
        return;
    }
    if (config?.intoClause != null) {
        // SELECT ... INTO makes a table, as CREATE TABLE AS does.
        const { intoClause, ...query } = config;
        createTableAs(cat, { into: intoClause, query: { SelectStmt: query } });
        return;
    }
    const kind = kindOf(stmt);
    if (kind != null && ignored.has(kind)) {
        return;
    }
    const b = stmt;
    if (b == null) {
        return;
    }
    if ('CreateSchemaStmt' in b) {
        const name = b.CreateSchemaStmt.schemaname ?? '';
        if (cat.schemas.has(name)) {
            if (b.CreateSchemaStmt.if_not_exists) {
                return;
            }
            throw new SqlError(`schema "${name}" already exists`);
        }
        cat.schemas.add(name);
        // The statement's elements are created in the new schema.
        const elements = b.CreateSchemaStmt.schemaElts ?? [];
        cat.withSearchPath([name, ...cat.searchPath], () => {
            for (const e of elements) {
                apply(cat, e);
            }
        });
    } else if ('AlterDomainStmt' in b) {
        alterDomain(cat, b.AlterDomainStmt);
    } else if ('AlterObjectSchemaStmt' in b) {
        setSchema(cat, b.AlterObjectSchemaStmt);
    } else if ('VariableSetStmt' in b) {
        const v = b.VariableSetStmt;
        if (v.name === 'search_path' && v.kind === 'VAR_SET_VALUE') {
            setSearchPath(
                cat,
                (v.args ?? []).map(
                    a => get(a, 'A_Const')?.sval?.sval ?? str(a)
                ),
                v.is_local === true
            );
        } else if (
            (v.name === 'search_path' &&
                (v.kind === 'VAR_SET_DEFAULT' || v.kind === 'VAR_RESET')) ||
            v.kind === 'VAR_RESET_ALL'
        ) {
            setSearchPath(cat, ['$user', 'public'], v.is_local === true);
        }
    } else if ('TransactionStmt' in b) {
        // SET LOCAL lasts to the end of the transaction.
        const kind = b.TransactionStmt.kind;
        if (kind === 'TRANS_STMT_BEGIN' || kind === 'TRANS_STMT_START') {
            cat.beginTransaction();
        } else if (
            kind === 'TRANS_STMT_COMMIT' ||
            kind === 'TRANS_STMT_ROLLBACK'
        ) {
            cat.endTransaction();
        }
    } else if ('CreateExtensionStmt' in b) {
        const name = b.CreateExtensionStmt.extname ?? '';
        cat.extensions.add(name);
        cat.warnings.push({
            message: `extension "${name}": its types, functions and operators are unknown to the static catalog`
        });
    } else if ('CreateEnumStmt' in b) {
        const { schema, name } = namesOf(cat, b.CreateEnumStmt.typeName);
        newTypeName(cat, schema, name);
        cat.addType({
            name,
            schema,
            kind: 'e',
            category: 'E',
            elem: 0,
            base: 0,
            labels: strs(b.CreateEnumStmt.vals)
        });
    } else if ('AlterEnumStmt' in b) {
        alterEnum(cat, b.AlterEnumStmt);
    } else if ('CreateDomainStmt' in b) {
        const d = b.CreateDomainStmt;
        const { schema, name } = namesOf(cat, d.domainname);
        const base = resolveTypeName(cat, d.typeName);
        const notNull = (d.constraints ?? []).some(
            c => get(c, 'Constraint')?.contype === 'CONSTR_NOTNULL'
        );
        for (const c of d.constraints ?? []) {
            domainConstraintName(cat, schema, name, get(c, 'Constraint'));
        }
        newTypeName(cat, schema, name);
        const category = cat.type(cat.baseType(base))?.category ?? 'U';
        cat.addType({
            name,
            schema,
            kind: 'd',
            category,
            elem: 0,
            base,
            notNull
        });
    } else if ('CompositeTypeStmt' in b) {
        const { schema, name } = qualified(cat, b.CompositeTypeStmt.typevar);
        const columns = (b.CompositeTypeStmt.coldeflist ?? []).map(
            d => columnDef(cat, get(d, 'ColumnDef') ?? {}).column
        );
        newTypeName(cat, schema, name);
        cat.addType({
            name,
            schema,
            kind: 'c',
            category: 'C',
            elem: 0,
            base: 0,
            columns
        });
    } else if ('CreateRangeStmt' in b) {
        createRange(cat, b.CreateRangeStmt);
    } else if ('CreateStmt' in b) {
        createTable(cat, b.CreateStmt);
    } else if ('AlterTableStmt' in b) {
        alterTable(cat, b.AlterTableStmt);
    } else if ('RenameStmt' in b) {
        rename(cat, b.RenameStmt);
    } else if ('DropStmt' in b) {
        drop(cat, b.DropStmt);
    } else if ('CreateSeqStmt' in b) {
        // Not followed, but a key's name can't be a sequence's.
        const { schema, name } = qualified(cat, b.CreateSeqStmt.sequence);
        othersOf(cat, schema).relations.add(name);
    } else if ('IndexStmt' in b) {
        createIndex(cat, b.IndexStmt);
    } else if ('ViewStmt' in b) {
        const v = b.ViewStmt;
        const { schema, name } = qualified(cat, v.view);
        const existing = cat.relations.get(`${schema}.${name}`);
        if (existing != null && !v.replace) {
            throw new SqlError(`relation "${name}" already exists`);
        }
        if (existing != null && existing.kind !== 'view') {
            throw new SqlError(`"${name}" is not a view`);
        }
        if (kindOf(v.query) !== 'SelectStmt') {
            throw new GiveUp(`view ${name}: not a SELECT`);
        }
        defineView(
            cat,
            schema,
            name,
            'view',
            v.query,
            strs(v.aliases),
            existing
        );
    } else if ('CreateTableAsStmt' in b) {
        createTableAs(cat, b.CreateTableAsStmt);
    } else if ('CreateFunctionStmt' in b) {
        createFunction(cat, b.CreateFunctionStmt);
    } else if ('CreateTrigStmt' in b) {
        createTriggerOf(cat, b.CreateTrigStmt);
    } else if ('RuleStmt' in b) {
        createRuleOf(cat, b.RuleStmt);
    } else if ('DefineStmt' in b) {
        define(cat, b.DefineStmt);
    } else if ('CreateCastStmt' in b) {
        const c = b.CreateCastStmt;
        const context = {
            COERCION_IMPLICIT: 'i',
            COERCION_ASSIGNMENT: 'a',
            COERCION_PLPGSQL: 'a',
            COERCION_EXPLICIT: 'e'
        }[c.context ?? 'COERCION_EXPLICIT'];
        cat.addCast(
            resolveTypeName(cat, c.sourcetype),
            resolveTypeName(cat, c.targettype),
            context ?? 'e'
        );
    } else if ('DoStmt' in b) {
        const body = (b.DoStmt.args ?? [])
            .map(a => get(a, 'DefElem'))
            .find(d => d?.defname === 'as');
        const code = get(body?.arg, 'String')?.sval ?? '';
        // A block that only reads or writes rows changes nothing the typer reads. One that may
        // run DDL leaves the catalog in a state the static typer cannot know: DDL of its own, or
        // a procedure, or a function that is not pg_catalog's, which may run some. No procedure
        // is pg_catalog's, and the catalog records none, so a CALL is never followed.
        const { procedures, functions } = calls(code);
        const called =
            procedures[0] ?? functions.find(names => !cat.isBuiltinProc(names));
        const message = /\b(?:create|alter|drop|execute|rename)\b/i.test(code)
            ? 'a DO block runs DDL that the static catalog cannot follow'
            : called == null
              ? undefined
              : `a DO block calls ${called.join('.')}(), which may run DDL that the static catalog cannot follow`;
        if (message != null) {
            cat.markUnfollowed(message);
            cat.warnings.push({
                message: `${message}; statements are not typed statically`
            });
        }
    } else {
        cat.warnings.push({ message: `${kind} is not modelled` });
    }
}

/** The bits of CreateTrigStmt's timing and events, as Postgres' trigger.h has them. */
const TRIGGER_TYPE = { before: 2, insert: 4, delete: 8, update: 16 };

/**
 * CREATE TRIGGER: which writes it runs before, row by row. Its function isn't read, so a BEFORE
 * ROW trigger is taken to skip or change rows, whatever its WHEN or UPDATE OF columns.
 */
function createTriggerOf(cat: StaticCatalog, b: Body<'CreateTrigStmt'>): void {
    const rel = findRelation(cat, b.relation);
    const row = b.row === true;
    const events = b.events ?? 0;
    const before =
        row && b.timing === TRIGGER_TYPE.before
            ? (['insert', 'delete', 'update'] as const).filter(
                  e => (events & TRIGGER_TYPE[e]) !== 0
              )
            : [];
    createTrigger(
        rel,
        { name: b.trigname ?? '', row, before, enabled: true },
        b.replace === true
    );
    // A constraint trigger is a constraint, whose name a default one may not take.
    if (b.isconstraint === true && b.trigname != null) {
        othersOf(cat, rel.schema).constraints.add(b.trigname);
    }
}

const ruleEvents = new Map<string, WriteEvent>([
    ['CMD_INSERT', 'insert'],
    ['CMD_UPDATE', 'update'],
    ['CMD_DELETE', 'delete']
]);

/** CREATE RULE on INSERT, UPDATE or DELETE. A table can't have one ON SELECT. */
function createRuleOf(cat: StaticCatalog, b: Body<'RuleStmt'>): void {
    const rel = findRelation(cat, b.relation);
    const event = ruleEvents.get(b.event ?? '');
    if (event == null) {
        if (rel.kind === 'table') {
            throw new SqlError(
                `relation "${rel.name}" cannot have ON SELECT rules`
            );
        }
        throw new GiveUp(`a rule ON SELECT of ${rel.name}`);
    }
    createRule(
        rel,
        {
            name: b.rulename ?? '',
            event,
            instead: b.instead === true,
            enabled: true
        },
        b.replace === true
    );
}

/** What follows a name in SQL that is no call of a function: `in (`, `exists (`, `cast(` */
const notCalls = new Set(
    `all and any array as by case cast coalesce distinct else except exists extract filter from
    greatest group having in intersect join lateral least limit not nullif offset on or over
    overlay partition position row select some substring then treat trim union using values when
    where with within`.split(/\s+/)
);

/**
 * What a PL/pgSQL block calls: the procedures of its CALLs (`call app.migrate(1)`), and every
 * function in its PERFORM statements, wherever in the statement
 * (`perform set_config('x', app.migrate()::text, false)`, `perform 1 from app.migrate()`). A
 * name in a string is none, and a keyword before a parenthesis is none.
 */
function calls(code: string): {
    procedures: string[][];
    functions: string[][];
} {
    const part = String.raw`(?:"(?:[^"]|"")+"|[\p{L}_][\p{L}\p{N}_$]*)`;
    const name = String.raw`(?<![\p{L}\p{N}_$"])(${part}(?:\s*\.\s*${part})*)\s*\(`;
    const names = (text: string, before: string): string[][] =>
        [...text.matchAll(new RegExp(before + name, 'giu'))]
            .map(m =>
                [...(m[1] ?? '').matchAll(new RegExp(part, 'gu'))].map(([p]) =>
                    p.startsWith('"')
                        ? p.slice(1, -1).replaceAll('""', '"')
                        : p.toLowerCase()
                )
            )
            .filter(
                parts =>
                    before !== '' ||
                    parts.length > 1 ||
                    !notCalls.has(parts[0] ?? '')
            );
    // A string's text is no code, and may hold the semicolon that would end the statement early
    const bare = code.replaceAll(/'(?:[^']|'')*'/g, "''");
    return {
        procedures: names(bare, String.raw`\bcall\s+`),
        functions: [...bare.matchAll(/\bperform\b([^;]*)/gi)].flatMap(m =>
            names(m[1] ?? '', '')
        )
    };
}

function alterEnum(cat: StaticCatalog, a: Body<'AlterEnumStmt'>): void {
    const names = strs(a.typeName);
    const oid = cat.lookupType(names);
    const t = oid == null ? undefined : cat.type(oid);
    if (t == null) {
        throw new SqlError(`type "${names.join('.')}" does not exist`);
    }
    const newVal = a.newVal ?? '';
    if (a.oldVal != null) {
        t.labels = t.labels.map(l => (l === a.oldVal ? newVal : l));
    } else if (!(a.skipIfNewValExists && t.labels.includes(newVal))) {
        const at =
            a.newValNeighbor == null
                ? t.labels.length
                : t.labels.indexOf(a.newValNeighbor) +
                  (a.newValIsAfter ? 1 : 0);
        t.labels.splice(at, 0, newVal);
    }
}

/** CREATE TYPE ... AS RANGE, with the multirange Postgres makes alongside. */
function createRange(cat: StaticCatalog, r: Body<'CreateRangeStmt'>): void {
    const { schema, name } = namesOf(cat, r.typeName);
    let subtype: number | undefined;
    let multirangeName = name.includes('range')
        ? name.replace('range', 'multirange')
        : `${name}_multirange`;
    for (const p of r.params ?? []) {
        const def = get(p, 'DefElem');
        if (def?.defname === 'subtype') {
            subtype = resolveTypeName(cat, get(def.arg, 'TypeName'));
        } else if (def?.defname === 'multirange_type_name') {
            multirangeName =
                strs(get(def.arg, 'TypeName')?.names).at(-1) ?? multirangeName;
        }
    }
    if (subtype == null) {
        throw new SqlError('type attribute "subtype" is required');
    }
    newTypeName(cat, schema, name);
    const range = cat.addType({
        name,
        schema,
        kind: 'r',
        category: 'R',
        elem: 0,
        base: 0,
        subtype
    });
    const multirange = cat.addType({
        name: multirangeName,
        schema,
        kind: 'm',
        category: 'R',
        elem: 0,
        base: 0,
        subtype: range.oid
    });
    range.multirange = multirange.oid;
    // The constructors CREATE TYPE makes along with them.
    const fn = (
        fname: string,
        args: number[],
        ret: number,
        variadic = 0
    ): void => {
        cat.addProc(
            {
                name: fname,
                schema,
                args,
                ret,
                retset: false,
                strict: false,
                kind: 'f',
                variadic,
                ndefaults: 0,
                ndirect: 0
            },
            true
        );
    };
    fn(name, [subtype, subtype], range.oid);
    fn(name, [subtype, subtype, OID.text], range.oid);
    fn(multirangeName, [], multirange.oid);
    fn(multirangeName, [range.oid], multirange.oid);
    fn(multirangeName, [cat.arrayOf(range.oid)], multirange.oid, range.oid);
}

/**
 * CREATE INDEX. A unique index over columns, without a predicate, is a key. The catalog leaves
 * out the others, but keeps their names, or what it knows of them, which no key's can be.
 */
function createIndex(cat: StaticCatalog, ix: Body<'IndexStmt'>): void {
    const rel = findRelationIfAny(cat, ix.relation);
    const columns = columnsOf(ix.indexParams);
    const include = columnsOf(ix.indexIncludingParams);
    if (
        rel != null &&
        ix.unique &&
        ix.whereClause == null &&
        columns != null &&
        include != null
    ) {
        const key: Key = {
            ...(ix.idxname == null
                ? defaultKeyName(cat, rel, 'index', [...columns, ...include])
                : { name: given(cat, ix.idxname) }),
            columns,
            ...(include.length > 0 && { include }),
            primary: false,
            index: true
        };
        if (ix.relation?.inh === true) {
            rel.keys.push(withPartitionsDeferrable(rel, key));
            addToPartitions(cat, rel, key);
        } else {
            addKeyOnly(cat, rel, key);
        }
        return;
    }
    const indexed =
        columns == null || include == null
            ? undefined
            : [...columns, ...include];
    if (ix.idxname != null) {
        const schema = rel?.schema ?? qualified(cat, ix.relation).schema;
        othersOf(cat, schema).relations.add(ix.idxname);
    }
    if (rel == null) {
        if (ix.idxname == null) {
            const { schema, name } = qualified(cat, ix.relation);
            otherIndex(cat, schema, name, indexed);
        }
        return;
    }
    rel.otherIndexes = true;
    if (ix.idxname == null) {
        otherIndex(cat, rel.schema, rel.name, indexed);
    }
    otherIndexOfPartitions(cat, rel, indexed);
}

/** Whether a transaction may hold rows that break the key: its own, or a partition's. */
const defers = (k: Key): boolean =>
    k.deferrable === true || k.mayDefer === true;

/** Whether two keys are over the same columns, in any order. */
function sameKeyColumns(a: Key, b: Key): boolean {
    return (
        a.columns.length === b.columns.length &&
        a.columns.every(n => b.columns.includes(n))
    );
}

/**
 * Whether a partition of `rel`, at any level, has a deferrable key over the columns of `key`.
 * Postgres attaches such an index to the table's own, rather than make the partition another:
 * the table's key is then immediate by name, and a transaction may still hold rows that break
 * it. A key of another kind over the same columns isn't attached, and counts all the same: the
 * catalog only loses a `zero-or-one` there.
 */
function partitionDefers(rel: Relation, key: Key): boolean {
    return (rel.children ?? []).some(
        child =>
            child.partition === true &&
            (child.keys.some(k => defers(k) && sameKeyColumns(k, key)) ||
                partitionDefers(child, key))
    );
}

const isDeferrableKey = (c: Body<'Constraint'>): boolean =>
    (c.contype === 'CONSTR_PRIMARY' || c.contype === 'CONSTR_UNIQUE') &&
    (c.deferrable === true || c.initdeferred === true);

/**
 * A deferrable key that a partition gets after its table has its keys. USING INDEX can make
 * it of the index that is attached to the table's key, which the partition's deferrable key
 * then stands in for. So the table's keys over the same columns are marked, and all of them
 * where the index is one that the catalog doesn't follow. A key over columns of its own is a
 * new index, and the mark only loses a `zero-or-one`.
 */
function deferParentsKeys(
    cat: StaticCatalog,
    rel: Relation,
    c: Body<'Constraint'>
): void {
    const columns =
        c.indexname == null
            ? strs(c.keys)
            : rel.keys.find(k => k.index && k.name === c.indexname)?.columns;
    const key =
        columns == null ? undefined : { name: '', columns, primary: false };

    for (const parent of cat.relations.values()) {
        if (parent.children?.includes(rel)) {
            for (const k of parent.keys) {
                if (key == null || sameKeyColumns(k, key)) {
                    deferForPartition(cat, parent, k);
                }
            }
        }
    }
}

/** A key that `rel` gets, marked where a partition's deferrable key stands in for it. */
function withPartitionsDeferrable(rel: Relation, key: Key): Key {
    if (!key.deferrable && partitionDefers(rel, key)) {
        key.mayDefer = true;
    }
    return key;
}

/**
 * Marks a key of `rel` that a partition's deferrable key now stands in for, and with it the
 * keys that it is attached to in turn, where `rel` is a partition itself.
 */
function deferForPartition(cat: StaticCatalog, rel: Relation, key: Key): void {
    if (defers(key)) {
        return;
    }
    key.mayDefer = true;
    if (!rel.partition) {
        return;
    }
    for (const parent of cat.relations.values()) {
        if (parent.children?.includes(rel)) {
            for (const k of parent.keys) {
                if (sameKeyColumns(k, key)) {
                    deferForPartition(cat, parent, k);
                }
            }
        }
    }
}

/**
 * Keeps the default name of an index of `table` that the catalog leaves out: the stem of its
 * names, where its columns are known.
 */
function otherIndex(
    cat: StaticCatalog,
    schema: string,
    table: string,
    columns: string[] | undefined
): void {
    if (columns == null) {
        // Postgres names an expression after its function, or `expr`.
        othersOf(cat, schema).labels.add('idx');
    } else {
        addOtherStem(othersOf(cat, schema), indexStem(table, 'index', columns));
    }
}

/** An index that the catalog leaves out, which Postgres makes in each partition of `rel` too. */
function otherIndexOfPartitions(
    cat: StaticCatalog,
    rel: Relation,
    columns: string[] | undefined
): void {
    for (const child of rel.children ?? []) {
        if (child.partition) {
            child.otherIndexes = true;
            otherIndex(cat, child.schema, child.name, columns);
            otherIndexOfPartitions(cat, child, columns);
        }
    }
}

/** Whether the table is partitioned, with a partition at least. */
const hasPartitions = (rel: Relation): boolean =>
    rel.children?.some(child => child.partition) === true;

/**
 * A key that CREATE INDEX ON ONLY or ALTER TABLE ONLY adds: the table's alone. Over a table
 * with partitions its index is invalid until each partition's index is attached, which the
 * catalog doesn't follow: it checks no row, so it is no key, and only its name is kept.
 */
function addKeyOnly(cat: StaticCatalog, rel: Relation, key: Key): void {
    if (hasPartitions(rel)) {
        addOtherName(othersOf(cat, rel.schema), key.name);
    } else if (key.primary) {
        rel.keys.unshift(key);
    } else {
        rel.keys.push(key);
    }
}

/**
 * A key added to a partitioned table, which Postgres adds to each partition, and theirs, by a
 * name of the partition's: but where the partition has a key that it attaches instead.
 */
function addToPartitions(cat: StaticCatalog, rel: Relation, key: Key): void {
    for (const child of rel.children ?? []) {
        if (!child.partition || child.keys.some(x => attaches(x, key))) {
            continue;
        }
        const copy = copiedKey(cat, child, key);
        if (copy.primary) {
            child.keys.unshift(copy);
        } else {
            child.keys.push(copy);
        }
        addToPartitions(cat, child, key);
    }
}

/** An index's columns by name, if each is a column rather than an expression. */
function columnsOf(elems: Node[] | undefined): string[] | undefined {
    const names = (elems ?? []).map(p => get(p, 'IndexElem')?.name);
    return names.every(n => n != null) ? names : undefined;
}

/** CREATE AGGREGATE and CREATE OPERATOR, as far as a statement's types need them. */
function define(cat: StaticCatalog, d: Body<'DefineStmt'>): void {
    const { schema, name } = namesOf(cat, d.defnames);
    const options = new Map(
        (d.definition ?? []).map(o => {
            const def = get(o, 'DefElem');
            return [def?.defname ?? '', get(def?.arg, 'TypeName')] as const;
        })
    );
    const procNamed = (
        option: string,
        args: number[]
    ): { ret: number } | undefined => {
        const names = strs(options.get(option)?.names);
        return cat
            .procs(names)
            .find(
                p =>
                    p.args.length === args.length &&
                    p.args.every((a, i) => a === args[i])
            );
    };
    if (d.kind === 'OBJECT_AGGREGATE') {
        const params = get(d.args?.[0], 'List')?.items;
        const ordered = get(d.args?.[1], 'Integer')?.ival;
        const stype = options.get('stype');
        if (
            params == null ||
            stype == null ||
            (ordered != null && ordered !== -1)
        ) {
            cat.skip(name);
            throw new GiveUp(`aggregate ${name}: its form is not modelled`);
        }
        const args = params.map(p =>
            resolveTypeName(cat, get(p, 'FunctionParameter')?.argType)
        );
        const state = resolveTypeName(cat, stype);
        let ret = state;
        if (options.has('finalfunc')) {
            const final = procNamed('finalfunc', [state]);
            if (final == null) {
                throw new GiveUp(
                    `aggregate ${name}: its final function is not followed`
                );
            }
            ret = final.ret;
        }
        cat.addProc(
            {
                name,
                schema,
                args,
                ret,
                retset: false,
                strict: false,
                kind: 'a',
                variadic: 0,
                ndefaults: 0,
                ndirect: 0
            },
            true
        );
    } else if (d.kind === 'OBJECT_OPERATOR') {
        const side = (option: string): number | undefined => {
            const tn = options.get(option);
            return tn == null ? undefined : resolveTypeName(cat, tn);
        };
        const left = side('leftarg');
        const right = side('rightarg');
        const option = options.has('function') ? 'function' : 'procedure';
        const fn =
            right == null
                ? undefined
                : procNamed(option, left == null ? [right] : [left, right]);
        if (right == null || fn == null) {
            cat.skip(name);
            throw new GiveUp(`operator ${name}: its function is not followed`);
        }
        cat.addOperator({
            name,
            kind: left == null ? 'l' : 'b',
            left: left ?? 0,
            right,
            result: fn.ret,
            code: strs(options.get(option)?.names).at(-1) ?? '',
            user: true
        });
    } else {
        cat.warnings.push({ message: `CREATE ${d.kind} is not modelled` });
    }
}

/**
 * Keeps the name of a domain's CHECK or NOT NULL constraint, which the catalog doesn't follow:
 * a constraint of a table in the schema may not take it. One that its statement doesn't name
 * is named after the domain, `d_check` or `d_not_null`, with a number where that is taken.
 */
function domainConstraintName(
    cat: StaticCatalog,
    schema: string,
    domain: string,
    c: Body<'Constraint'> | undefined
): void {
    const label =
        c?.contype === 'CONSTR_CHECK'
            ? 'check'
            : c?.contype === 'CONSTR_NOTNULL'
              ? 'not_null'
              : undefined;
    if (label == null) {
        return;
    }
    const others = othersOf(cat, schema);
    if (c?.conname == null) {
        addOtherStem(others, { table: domain, label });
    } else {
        others.constraints.add(c.conname);
    }
}

/** ALTER DOMAIN: what changes whether a value of the domain can be NULL. */
function alterDomain(cat: StaticCatalog, a: Body<'AlterDomainStmt'>): void {
    const names = strs(a.typeName);
    const oid = cat.lookupType(names);
    const t = oid == null ? undefined : cat.type(oid);
    if (t == null || t.kind !== 'd') {
        if (a.missing_ok) {
            return;
        }
        throw new SqlError(`type "${names.join('.')}" does not exist`);
    }
    const constraint = get(a.def, 'Constraint');
    if (a.subtype === 'C') {
        domainConstraintName(cat, t.schema, t.name, constraint);
    }
    if (a.subtype === 'N') {
        // DROP NOT NULL; 'O' is SET NOT NULL.
        t.notNull = false;
    } else if (a.subtype === 'O') {
        t.notNull = true;
    } else if (a.subtype === 'C' && constraint?.contype === 'CONSTR_NOTNULL') {
        t.notNull = true;
    } else if (a.subtype === 'X') {
        // The dropped constraint may be the NOT NULL one: its name is not followed.
        t.notNull = false;
    }
}

/** ALTER ... SET SCHEMA for tables, views and types. */
function setSchema(cat: StaticCatalog, a: Body<'AlterObjectSchemaStmt'>): void {
    const to = a.newschema ?? '';
    if (!cat.schemas.has(to)) {
        throw new SqlError(`schema "${to}" does not exist`);
    }
    switch (a.objectType) {
        case 'OBJECT_TABLE':
        case 'OBJECT_VIEW':
        case 'OBJECT_MATVIEW': {
            const rel = a.missing_ok
                ? findRelationIfAny(cat, a.relation)
                : findRelation(cat, a.relation);
            if (rel == null) {
                return;
            }
            if (cat.relations.has(`${to}.${rel.name}`)) {
                throw new SqlError(
                    `relation "${rel.name}" already exists in schema "${to}"`
                );
            }
            const old = `${rel.schema}.${rel.name}`;
            // Before the table leaves the catalog: its own foreign keys may reference it.
            for (const [, fk] of foreignKeysTo(cat, rel)) {
                fk.tableSchema = to;
            }
            cat.relations.delete(old);
            for (const v of cat.relations.values()) {
                v.dependsOn = v.dependsOn.map(d =>
                    d === old ? `${to}.${rel.name}` : d
                );
            }
            cat.renameType(rel.schema, rel.name, rel.name, to);
            rel.schema = to;
            cat.relations.set(`${to}.${rel.name}`, rel);
            return;
        }
        case 'OBJECT_TYPE':
        case 'OBJECT_DOMAIN': {
            const names = strs(
                get(a.object, 'List')?.items ?? get(a.object, 'TypeName')?.names
            );
            const oid = cat.lookupType(names);
            const t = oid == null ? undefined : cat.type(oid);
            if (t == null) {
                if (a.missing_ok) {
                    return;
                }
                throw new SqlError(`type "${names.join('.')}" does not exist`);
            }
            cat.renameType(t.schema, t.name, t.name, to);
            return;
        }
        default:
            cat.warnings.push({
                message: `ALTER ${a.objectType} SET SCHEMA is not modelled`
            });
    }
}

/** A new type's name must be free: a table's row type takes its name too. */
function newTypeName(cat: StaticCatalog, schema: string, name: string): void {
    if (cat.lookupType([schema, name]) != null) {
        throw new SqlError(`type "${name}" already exists`);
    }
}

function createTableAs(
    cat: StaticCatalog,
    c: Pick<
        Body<'CreateTableAsStmt'>,
        'into' | 'query' | 'if_not_exists' | 'objtype'
    >
): void {
    const { schema, name } = qualified(cat, c.into?.rel);
    if (cat.relations.has(`${schema}.${name}`)) {
        if (c.if_not_exists) {
            return;
        }
        throw new SqlError(`relation "${name}" already exists`);
    }
    const matview = c.objtype === 'OBJECT_MATVIEW';
    const rel = defineView(
        cat,
        schema,
        name,
        matview ? 'matview' : 'table',
        c.query,
        strs(c.into?.colNames)
    );
    // A table made by CREATE TABLE AS has no NOT NULL constraints: later rows may hold NULLs.
    if (!matview) {
        for (const col of rel.columns) {
            col.notNull = false;
        }
    }
}

/** Generation expressions, kept until the table's other columns are known. */
const generatedExprs = new WeakMap<Column, Node>();

/**
 * A generated column of a strict expression over NOT NULL columns is never NULL, though Postgres
 * does not mark it NOT NULL: the static catalog can say so.
 */
function inferGenerated(cat: StaticCatalog, rel: Relation): void {
    for (const c of rel.columns) {
        const expr = generatedExprs.get(c);
        if (expr == null || c.notNull) {
            continue;
        }
        try {
            if (!new Inferrer(cat).rowExpression(rel, expr).nullable) {
                c.notNull = true;
                c.derivedNotNull = true;
            }
        } catch {
            // Not followed: the column stays nullable.
        }
    }
}

/**
 * A PRIMARY KEY or UNIQUE constraint as its statement declares it, before Postgres names it,
 * with what transformIndexConstraints compares to merge two of one statement.
 */
interface KeyConstraint {
    /** Its own name, where the statement gives one. */
    name?: string;
    columns: string[];
    include: string[];
    primary: boolean;
    /** INITIALLY DEFERRED makes it deferrable too, as transformConstraintAttrs does. */
    deferrable: boolean;
    initiallyDeferred: boolean;
    nullsNotDistinct: boolean;
    withoutOverlaps: boolean;
    location?: number;
}

/**
 * A FOREIGN KEY or REFERENCES constraint as its statement declares it. Postgres names it once
 * the statement has made its table's other constraints, in the order the statement gives them.
 */
interface ForeignKeyConstraint {
    /** Its own name, where the statement gives one. */
    name?: string;
    /** The referencing columns. */
    columns: string[];
    target?: Body<'RangeVar'>;
    refColumns: string[];
}

/** A FOREIGN KEY table constraint, or a column's REFERENCES constraint on `column`. */
function foreignKeyConstraint(
    c: Body<'Constraint'>,
    column?: string
): ForeignKeyConstraint {
    return {
        ...(c.conname != null && { name: c.conname }),
        columns: column == null ? strs(c.fk_attrs) : [column],
        ...(c.pktable != null && { target: c.pktable }),
        refColumns: strs(c.pk_attrs)
    };
}

/** A PRIMARY KEY or UNIQUE table constraint. */
function keyConstraint(c: Body<'Constraint'>): KeyConstraint {
    return {
        ...(c.conname != null && { name: c.conname }),
        columns: strs(c.keys),
        include: strs(c.including),
        primary: c.contype === 'CONSTR_PRIMARY',
        deferrable: c.deferrable === true || c.initdeferred === true,
        initiallyDeferred: c.initdeferred === true,
        nullsNotDistinct: c.nulls_not_distinct === true,
        withoutOverlaps: c.without_overlaps === true,
        ...(c.location != null && { location: c.location })
    };
}

interface ColumnDefinition {
    column: Column;
    /** Its PRIMARY KEY and UNIQUE constraints, as they come. */
    keys: KeyConstraint[];
    /** Its REFERENCES constraints, as they come. */
    foreignKeys: ForeignKeyConstraint[];
    /** CHECK expressions, to be checked once the table's columns are known. */
    checks: Node[];
    /** The names its CHECK constraints give themselves, which the catalog doesn't follow. */
    checkNames: string[];
}

/**
 * A column definition. With `existing`, the entry of a partition or a typed table, which has no
 * type of its own and only adds constraints to a column the table already has.
 */
function columnDef(
    cat: StaticCatalog,
    d: Body<'ColumnDef'>,
    existing?: Column
): ColumnDefinition {
    const typeNames = strs(d.typeName?.names);
    const isSerial =
        typeNames.length === 1 &&
        /^(small|big)?serial[248]?$/.test(typeNames[0] ?? '');
    const column: Column = existing ?? {
        name: d.colname ?? '',
        type: resolveTypeName(cat, d.typeName),
        notNull: d.is_not_null === true || isSerial,
        hasDefault: isSerial || d.raw_default != null
    };
    const keys: KeyConstraint[] = [];
    const foreignKeys: ForeignKeyConstraint[] = [];
    const checks: Node[] = [];
    const checkNames: string[] = [];
    // DEFERRABLE, INITIALLY DEFERRED and their opposites come as constraints of their own, after
    // the one they qualify. INITIALLY DEFERRED alone makes it deferrable too, as
    // transformConstraintAttrs does.
    let last: KeyConstraint | undefined;
    let notNullName: string | undefined;
    const key = (con: Body<'Constraint'>, primary: boolean): KeyConstraint => {
        const k: KeyConstraint = {
            ...(con.conname != null && { name: con.conname }),
            columns: [column.name],
            include: [],
            primary,
            deferrable: false,
            initiallyDeferred: false,
            nullsNotDistinct: con.nulls_not_distinct === true,
            withoutOverlaps: false,
            ...(con.location != null && { location: con.location })
        };
        keys.push(k);
        return k;
    };
    for (const c of d.constraints ?? []) {
        const con = get(c, 'Constraint');
        if (con?.contype === 'CONSTR_ATTR_DEFERRABLE' && last != null) {
            last.deferrable = true;
            continue;
        }
        if (con?.contype === 'CONSTR_ATTR_DEFERRED' && last != null) {
            last.deferrable = true;
            last.initiallyDeferred = true;
            continue;
        }
        if (
            con?.contype === 'CONSTR_ATTR_DEFERRABLE' ||
            con?.contype === 'CONSTR_ATTR_DEFERRED' ||
            con?.contype === 'CONSTR_ATTR_NOT_DEFERRABLE' ||
            con?.contype === 'CONSTR_ATTR_IMMEDIATE'
        ) {
            continue;
        }
        last = undefined;
        switch (con?.contype) {
            case 'CONSTR_NOTNULL':
                // A column's NOT NULL constraints are one: the name that one of them gives
                // stays where another gives none, and two names are refused.
                if (con.conname != null) {
                    if (notNullName != null && notNullName !== con.conname) {
                        throw new SqlError(
                            `conflicting not-null constraint names "${notNullName}" and "${con.conname}"`,
                            con.location
                        );
                    }
                    notNullName = given(cat, con.conname);
                }
                ownNotNull(column, notNullName);
                if (con.is_no_inherit) {
                    column.notNullNoInherit = true;
                }
                break;
            case 'CONSTR_NULL':
                column.notNull = false;
                break;
            case 'CONSTR_CHECK':
                if (con.raw_expr != null) {
                    checks.push(con.raw_expr);
                }
                if (con.conname != null) {
                    checkNames.push(con.conname);
                }
                break;
            case 'CONSTR_PRIMARY':
                // Deferrable or not, the key's column is NOT NULL, which no transaction defers.
                last = key(con, true);
                column.notNull = true;
                break;
            case 'CONSTR_UNIQUE':
                last = key(con, false);
                break;
            case 'CONSTR_DEFAULT':
                column.hasDefault = true;
                break;
            case 'CONSTR_IDENTITY':
                column.identity = true;
                column.identityAlways = con.generated_when === 'a';
                column.notNull = true;
                column.hasDefault = true;
                break;
            case 'CONSTR_GENERATED':
                column.generated =
                    con.generated_kind === 'v' ? 'virtual' : 'stored';
                column.hasDefault = true;
                if (con.raw_expr != null) {
                    generatedExprs.set(column, con.raw_expr);
                }
                break;
            case 'CONSTR_FOREIGN':
                foreignKeys.push(foreignKeyConstraint(con, column.name));
                break;
            default:
                break;
        }
    }
    return { column, keys, foreignKeys, checks, checkNames };
}

/** Every node of a parse tree, depth first. */
function* walk(n: unknown): Iterable<Record<string, unknown>> {
    if (Array.isArray(n)) {
        for (const x of n) {
            yield* walk(x);
        }
    } else if (typeof n === 'object' && n != null) {
        yield n as Record<string, unknown>;
        for (const v of Object.values(n)) {
            yield* walk(v);
        }
    }
}

/** What Postgres checks of a table's CHECK and generation expressions when it is created. */
function checkExpressions(
    cat: StaticCatalog,
    rel: Relation,
    checks: Node[]
): void {
    for (const expr of checks) {
        let type;
        try {
            type = new Inferrer(cat).rowExpression(rel, expr).type;
        } catch {
            // Not followed, or an error of the typer's own: only the type is checked here.
            continue;
        }
        if (type !== OID.bool && type !== OID.unknown) {
            throw new SqlError(
                `argument of CHECK must be type boolean, not type ${displayType(cat, type)}`
            );
        }
    }
    const generated = new Set(
        rel.columns.filter(c => c.generated != null).map(c => c.name)
    );
    for (const c of rel.columns) {
        for (const node of walk(generatedExprs.get(c))) {
            const ref = (node as Node as { ColumnRef?: Body<'ColumnRef'> })
                .ColumnRef;
            const name = strs(ref?.fields).at(-1);
            if (name != null && generated.has(name)) {
                throw new SqlError(
                    `cannot use generated column "${name}" in column generation expression`,
                    ref?.location
                );
            }
        }
    }
}

/**
 * The names of the NOT NULL constraints Postgres makes, for DROP CONSTRAINT to find: those that
 * no statement named get the name Postgres chooses, in the order of the columns.
 */
function nameNotNulls(cat: StaticCatalog, rel: Relation): void {
    for (const c of rel.columns) {
        if (!c.notNull) {
            forgetNotNull(c);
        } else if (c.notNullName == null) {
            Object.assign(c, defaultNotNullName(cat, rel, c.name));
        }
    }
}

/** A column that has no NOT NULL constraint any more: what the catalog kept of it. */
function forgetNotNull(column: Column): void {
    delete column.notNullName;
    delete column.notNullUnsure;
    delete column.notNullInherited;
    delete column.notNullNoInherit;
}

/** Whether the column has a NOT NULL constraint that the table's children take. */
const passesNotNull = (column: Column | undefined): boolean =>
    column?.notNull === true && !column.notNullNoInherit;

/** The tables that `child` inherits from, or is a partition of. */
function parentsOf(cat: StaticCatalog, child: Relation): Relation[] {
    return [...cat.relations.values()].filter(r => r.children?.includes(child));
}

/** Whether a parent of `child` has a NOT NULL constraint on the column that `child` takes. */
function inheritsNotNull(
    cat: StaticCatalog,
    child: Relation,
    column: string
): boolean {
    return parentsOf(cat, child).some(p =>
        passesNotNull(p.columns.find(c => c.name === column))
    );
}

/**
 * A NOT NULL constraint that the table declares itself, under the name given, or where none is,
 * one that Postgres chooses. A parent's that the column has too stays under the table's.
 */
function ownNotNull(column: Column, name: string | undefined): void {
    column.notNull = true;
    delete column.notNullUnsure;
    delete column.notNullInherited;
    delete column.notNullNoInherit;
    if (name == null) {
        delete column.notNullName;
    } else {
        column.notNullName = name;
    }
}

/**
 * The columns that a CREATE TABLE's PRIMARY KEY, or its table-level NOT NULL, names. Where one
 * has a parent's NOT NULL constraint alone, the constraint is the table's own from here on,
 * under the name given or one that Postgres chooses for the table, as a column's NOT NULL makes
 * it. A UNIQUE constraint doesn't, nor a primary key that ALTER TABLE adds.
 */
function declareNotNulls(
    rel: Relation,
    columns: string[],
    name: string | undefined
): void {
    for (const n of columns) {
        const column = rel.columns.find(c => c.name === n);
        if (column?.notNull === true && column.notNullInherited) {
            ownNotNull(column, name);
        }
    }
}

/** A parent's NOT NULL constraint, which its child has under the parent's name. */
function inheritNotNull(column: Column, from: Column): void {
    column.notNull = true;
    column.notNullInherited = true;
    if (from.notNullName == null) {
        delete column.notNullName;
    } else {
        column.notNullName = from.notNullName;
    }
    if (from.notNullUnsure == null) {
        delete column.notNullUnsure;
    } else {
        column.notNullUnsure = from.notNullUnsure;
    }
}

/**
 * NOT NULL ... NOT VALID on a nullable column. Its name, given or chosen, is taken all the same:
 * the catalog keeps it among the names it doesn't follow, so that a NOT NULL that would take it
 * is unsure of its name.
 */
function invalidNotNull(
    cat: StaticCatalog,
    rel: Relation,
    column: Column,
    name: string | undefined
): void {
    const others = othersOf(cat, rel.schema);
    if (name == null) {
        addOtherStem(others, notNullStem(rel.name, column.name));
        return;
    }
    others.constraints.add(name);
    column.notNullInvalid = name;
}

/**
 * SET NOT NULL. Where the column has a NOT VALID constraint, Postgres validates it, under its
 * name. The catalog may have missed that constraint's drop, so it is also any of the names that
 * Postgres would choose.
 */
function validateNotNull(rel: Relation, column: Column): void {
    if (!column.notNull && column.notNullInvalid != null) {
        column.notNullName = column.notNullInvalid;
        column.notNullUnsure = notNullStem(rel.name, column.name);
    }
    delete column.notNullInvalid;
    column.notNull = true;
}

/** Whether a statement that names a constraint `name` may mean the column's NOT NULL. */
function mayNameNotNull(column: Column, name: string): boolean {
    return (
        column.notNull &&
        column.notNullName != null &&
        // One that is unsure of its name may have been renamed since, all the same.
        (column.notNullName === name ||
            mayBeNamed(
                { name: column.notNullName, unsure: column.notNullUnsure },
                name
            ))
    );
}

/**
 * The name Postgres gives a NOT NULL constraint that no statement names: ChooseConstraintName's
 * first of the stem's names that no constraint of the schema has. Unlike an index's, the name
 * may be a relation's. Where a name the catalog doesn't follow may have taken the name, Postgres
 * may have chosen a later one: the constraint is unsure of its name.
 */
function defaultNotNullName(
    cat: StaticCatalog,
    rel: Relation,
    column: string
): Pick<Column, 'notNullName' | 'notNullUnsure'> {
    const { name, unsure } = defaultName(
        cat,
        rel,
        notNullStem(rel.name, column),
        'constraints'
    );
    return { notNullName: name, ...(unsure && { notNullUnsure: unsure }) };
}

/**
 * The names of a CREATE TABLE's own NOT NULL constraints, and those that LIKE copies, are the
 * table's: no two may be the same.
 */
function checkNotNullNames(rel: Relation): void {
    const names = new Set<string>();
    for (const c of rel.columns) {
        if (
            !c.notNull ||
            c.notNullInherited ||
            c.notNullUnsure != null ||
            c.notNullName == null
        ) {
            continue;
        }
        if (names.has(c.notNullName)) {
            throw new SqlError(
                `constraint "${c.notNullName}" for relation "${rel.name}" already exists`
            );
        }
        names.add(c.notNullName);
    }
}

/** A foreign key needs its table, and a primary key or unique constraint on the columns named. */
function checkForeignKey(
    cat: StaticCatalog,
    rel: Relation,
    target: Body<'RangeVar'> | undefined,
    refColumns: string[]
): void {
    if (target == null) {
        return;
    }
    const to = referencedTable(cat, rel, target) ?? findRelation(cat, target);
    if (refColumns.length === 0) {
        const primary = to.keys.find(k => k.primary);
        if (primary == null) {
            throw new SqlError(
                `there is no primary key for referenced table "${to.name}"`
            );
        }
        if (primary.deferrable) {
            throw new SqlError(
                `cannot use a deferrable primary key for referenced table "${to.name}"`
            );
        }
        return;
    }
    for (const n of refColumns) {
        if (!to.columns.some(c => c.name === n)) {
            throw new SqlError(
                `column "${n}" referenced in foreign key constraint does not exist`
            );
        }
    }
    if (to.kind !== 'table') {
        return;
    }
    const wanted = new Set(refColumns);
    const matching = to.keys.filter(
        k =>
            k.columns.length === wanted.size &&
            k.columns.every(c => wanted.has(c))
    );
    // As transformFkeyCheckAttrs does: a deferrable key that matches only changes the message.
    if (!matching.some(k => !k.deferrable)) {
        throw new SqlError(
            matching.length > 0
                ? `cannot use a deferrable unique constraint for referenced table "${to.name}"`
                : `there is no unique constraint matching given keys for referenced table "${to.name}"`
        );
    }
}

/**
 * The table a foreign key references, if any. Postgres finds it by the search path once the
 * table that the key is on exists, so an unqualified name finds that table only where no schema
 * before its own has a table of the name. CREATE TABLE checks and adds its foreign keys before
 * the catalog has it.
 */
function referencedTable(
    cat: StaticCatalog,
    rel: Relation,
    target: Body<'RangeVar'>
): Relation | undefined {
    if (target.relname === rel.name) {
        const schemas =
            target.schemaname == null
                ? ['pg_temp', ...cat.searchPath]
                : [target.schemaname];
        for (const schema of schemas) {
            if (schema === rel.schema) {
                return rel;
            }
            const found = cat.relations.get(`${schema}.${rel.name}`);
            if (found != null) {
                return found;
            }
        }
    }
    return findRelationIfAny(cat, target);
}

/**
 * Keeps the names of a column's CHECK constraints. Its keys and foreign keys are the caller's to
 * add, in the order the statement makes them.
 */
function addCheckNames(
    cat: StaticCatalog,
    rel: Relation,
    def: ColumnDefinition
): void {
    for (const name of def.checkNames) {
        othersOf(cat, rel.schema).constraints.add(name);
    }
}

/**
 * Adds a foreign key to a table, by its own name or the one Postgres gives it. It keeps the
 * table and the columns that it references, a primary key's where it names none, since it goes
 * when one of them does.
 */
function addForeignKey(
    cat: StaticCatalog,
    rel: Relation,
    fk: ForeignKeyConstraint
): void {
    const to =
        fk.target == null ? undefined : referencedTable(cat, rel, fk.target);
    const refColumns =
        fk.refColumns.length > 0
            ? fk.refColumns
            : (to?.keys.find(k => k.primary)?.columns ?? []);

    rel.foreignKeys.push({
        ...(fk.name == null
            ? defaultName(
                  cat,
                  rel,
                  foreignKeyStem(rel.name, fk.columns),
                  'constraints'
              )
            : { name: given(cat, fk.name) }),
        columns: fk.columns,
        table: to?.name ?? fk.target?.relname ?? '',
        tableSchema: to?.schema ?? fk.target?.schemaname ?? '',
        refColumns: [...refColumns]
    });
}

const references = (fk: ForeignKey, to: Relation): boolean =>
    fk.tableSchema === to.schema && fk.table === to.name;

/** Each foreign key that references `to`, with the table that has it. */
function* foreignKeysTo(
    cat: StaticCatalog,
    to: Relation
): Generator<[Relation, ForeignKey]> {
    for (const r of cat.relations.values()) {
        for (const fk of r.foreignKeys) {
            if (references(fk, to)) {
                yield [r, fk];
            }
        }
    }
}

/**
 * Drops the foreign keys that reference `to`, and that `gone` says. Postgres drops a foreign
 * key under CASCADE with the table, the column or the key that it references, and refuses the
 * statement otherwise. A name that a dropped one had is free again for a default name.
 */
function dropForeignKeysTo(
    cat: StaticCatalog,
    to: Relation,
    gone: (fk: ForeignKey) => boolean = () => true
): void {
    // A table's foreign keys are replaced, never changed in place, so the walk goes on over
    // the list that it started on.
    for (const [r, fk] of foreignKeysTo(cat, to)) {
        if (gone(fk)) {
            r.foreignKeys = r.foreignKeys.filter(k => k !== fk);
        }
    }
}

/**
 * Drops the foreign keys that reference keys of `rel` that were dropped. A foreign key uses one
 * index, and where another key of the same columns is left, the catalog can't tell which: the
 * foreign key may be there still, so only its name is kept, among those the catalog doesn't
 * follow.
 */
function dropForeignKeysOn(
    cat: StaticCatalog,
    rel: Relation,
    keys: Key[]
): void {
    const over = (fk: ForeignKey, k: Key): boolean =>
        k.columns.length === fk.refColumns.length &&
        k.columns.every(n => fk.refColumns.includes(n));

    for (const [r, fk] of foreignKeysTo(cat, rel)) {
        if (!keys.some(k => over(fk, k))) {
            continue;
        }
        r.foreignKeys = r.foreignKeys.filter(k => k !== fk);
        if (rel.keys.some(k => over(fk, k))) {
            const others = othersOf(cat, r.schema);
            others.constraints.add(fk.name);
            if (fk.unsure != null) {
                addOtherStem(others, fk.unsure);
            }
        }
    }
}

/** Notes a name that a key, a foreign key or a NOT NULL constraint is given. */
function given(cat: StaticCatalog, name: string): string {
    cat.namesGiven.add(name);
    return name;
}

/** Keeps a name that a relation the catalog doesn't follow, and its constraint, may have. */
function addOtherName(others: OtherNames, name: string): void {
    others.relations.add(name);
    others.constraints.add(name);
}

/** The names of what the catalog doesn't follow in a schema, which no default name takes. */
function othersOf(cat: StaticCatalog, schema: string): OtherNames {
    let others = cat.otherNames.get(schema);
    if (others == null) {
        others = otherNames();
        cat.otherNames.set(schema, others);
    }
    return others;
}

/**
 * Whether a name in the schema is taken by what `by` says: `held` gives the names that the
 * schema's keys and constraints have, of those. A name is `maybe` taken where what the catalog
 * doesn't follow may have it. `rel` is the table the name is for.
 */
function nameUse(
    cat: StaticCatalog,
    rel: Relation,
    name: string,
    by: TakenBy,
    held: () => Set<string>
): 'taken' | 'maybe' | 'free' {
    const { schema } = rel;
    if (by !== 'constraints') {
        if (cat.relations.has(`${schema}.${name}`)) {
            return 'taken';
        }
        // A composite type is a relation too.
        const type = cat.lookupType([schema, name]);
        if (type != null && cat.type(type)?.kind === 'c') {
            return 'taken';
        }
    }
    if (cat.namesGiven.has(name) && held().has(name)) {
        return 'taken';
    }
    const others = cat.otherNames.get(schema);
    return others != null && mayBeOthers(others, name, by) ? 'maybe' : 'free';
}

/**
 * The names that the schema of `rel` has, by what `by` says. Each key has an index, which is a
 * relation. Its constraints are its keys, but for a unique index that is no constraint, its
 * foreign keys and its NOT NULL constraints. One that is unsure of its name holds none. `rel`
 * may be a table that is not in the catalog yet.
 */
function heldNames(
    cat: StaticCatalog,
    rel: Relation,
    by: TakenBy
): Set<string> {
    const held = new Set<string>();
    const hold = (r: Relation): void => {
        for (const k of r.keys) {
            if (k.unsure == null && (by !== 'constraints' || !k.index)) {
                held.add(k.name);
            }
        }
        if (by === 'relations') {
            return;
        }
        for (const k of r.foreignKeys) {
            if (k.unsure == null) {
                held.add(k.name);
            }
        }
        for (const c of r.columns) {
            if (c.notNull && c.notNullUnsure == null && c.notNullName != null) {
                held.add(c.notNullName);
            }
        }
    };

    hold(rel);
    for (const r of cat.relations.values()) {
        if (r.schema === rel.schema && r !== rel) {
            hold(r);
        }
    }
    return held;
}

/**
 * The name Postgres gives what `stem` names on `rel`, where its statement gives none: the first
 * of the stem's names that nothing of the schema `by` says has. Where a name the catalog doesn't
 * follow may have taken the name, Postgres may have chosen a later one: the key, the foreign key
 * or the NOT NULL constraint is unsure of its name.
 *
 * The names that keys and constraints hold are read once, and only where a candidate was ever
 * given: tables whose cut names collide try one number after another, and a look through every
 * relation for each made loading them cubic.
 */
function defaultName(
    cat: StaticCatalog,
    rel: Relation,
    stem: NameStem,
    by: TakenBy
): { name: string; unsure?: NameStem } {
    let names: Set<string> | undefined;
    const held = (): Set<string> => (names ??= heldNames(cat, rel, by));

    for (let collisions = 0; ; collisions++) {
        const name = stemName(stem, collisions);
        const use = nameUse(cat, rel, name, by, held);
        if (use === 'free') {
            return { name: given(cat, name) };
        }
        if (use === 'maybe') {
            // Any of the stem's names may be this one's from here on.
            addOtherStem(othersOf(cat, rel.schema), stem);
            return { name: given(cat, name), unsure: stem };
        }
    }
}

/** The name Postgres gives an index of `rel`, and the constraint it backs: ChooseIndexName. */
function defaultKeyName(
    cat: StaticCatalog,
    rel: Relation,
    kind: IndexKind,
    columns: string[]
): Pick<Key, 'name' | 'unsure'> {
    return defaultName(
        cat,
        rel,
        indexStem(rel.name, kind, columns),
        kind === 'index' ? 'relations' : 'relations and constraints'
    );
}

/**
 * Adds a PRIMARY KEY or UNIQUE constraint to a table, by its own name or the one Postgres gives
 * it. A primary key makes its columns NOT NULL, and comes first. The key reaches the table's
 * partitions too, but where ALTER TABLE ONLY adds it.
 */
function addKey(
    cat: StaticCatalog,
    rel: Relation,
    k: KeyConstraint,
    partitions = true
): void {
    for (const n of [...k.columns, ...k.include]) {
        if (!rel.columns.some(x => x.name === n)) {
            throw new SqlError(
                `column "${n}" named in key does not exist`,
                k.location
            );
        }
    }
    const key: Key = {
        ...(k.name == null
            ? defaultKeyName(cat, rel, k.primary ? 'primary' : 'unique', [
                  ...k.columns,
                  ...k.include
              ])
            : { name: given(cat, k.name) }),
        columns: k.columns,
        ...(k.include.length > 0 && { include: k.include }),
        primary: k.primary,
        ...(k.deferrable && { deferrable: true })
    };
    if (k.primary) {
        for (const n of k.columns) {
            const col = rel.columns.find(x => x.name === n);
            if (col != null) {
                col.notNull = true;
            }
        }
    }
    if (!partitions) {
        addKeyOnly(cat, rel, key);
        return;
    }
    if (k.primary) {
        rel.keys.unshift(withPartitionsDeferrable(rel, key));
    } else {
        rel.keys.push(withPartitionsDeferrable(rel, key));
    }
    addToPartitions(cat, rel, key);
}

/**
 * transformIndexConstraints: of a statement's equal PRIMARY KEY and UNIQUE constraints, Postgres
 * makes one index, under the first name that one of them gives, and the primary key's index
 * before the others. Each CREATE TABLE does so, and ALTER TABLE for the constraints of the
 * columns that it adds, but not for those that ADD CONSTRAINT adds.
 */
function mergeKeyConstraints(declared: KeyConstraint[]): KeyConstraint[] {
    const primary = declared.find(k => k.primary);
    const merged = primary == null ? [] : [{ ...primary }];
    for (const k of declared) {
        if (k === primary) {
            continue;
        }
        const prior = merged.find(m => sameIndex(m, k));
        if (prior == null) {
            merged.push({ ...k });
        } else if (prior.name == null && k.name != null) {
            prior.name = k.name;
        }
    }
    return merged;
}

/** What transformIndexConstraints compares, but for the access method, which is btree in both. */
function sameIndex(a: KeyConstraint, b: KeyConstraint): boolean {
    const same = (x: string[], y: string[]): boolean =>
        x.length === y.length && x.every((n, i) => n === y[i]);
    return (
        same(a.columns, b.columns) &&
        same(a.include, b.include) &&
        a.deferrable === b.deferrable &&
        a.initiallyDeferred === b.initiallyDeferred &&
        a.nullsNotDistinct === b.nullsNotDistinct &&
        a.withoutOverlaps === b.withoutOverlaps
    );
}

/**
 * Another table's key, as Postgres copies it into `rel`, with a name of `rel`'s: LIKE ...
 * INCLUDING INDEXES, and a partition's of its parent's keys. The name is made of the names
 * that the index has for its columns, which a column renamed since doesn't change, and which
 * the copy's index takes over.
 */
function copiedKey(cat: StaticCatalog, rel: Relation, k: Key): Key {
    const copy = structuredClone(k);
    delete copy.unsure;
    const kind = k.primary ? 'primary' : k.index ? 'index' : 'unique';
    return Object.assign(
        copy,
        defaultKeyName(
            cat,
            rel,
            kind,
            k.indexColumns ?? [...k.columns, ...(k.include ?? [])]
        )
    );
}

/**
 * Copies the indexes of `from` that the catalog leaves out: their names, `rel`'s, can't be
 * told, so that any default name of an index may be taken. Postgres copies a table's indexes
 * in the order they were made, the ones left out among the keys, so they are noted before a
 * key is copied: a copied unique index is then unsure of its name.
 */
function copyOtherIndexes(
    cat: StaticCatalog,
    from: Relation,
    rel: Relation
): void {
    if (from.otherIndexes) {
        rel.otherIndexes = true;
        othersOf(cat, rel.schema).labels.add('idx');
    }
}

function createTable(cat: StaticCatalog, b: Body<'CreateStmt'>): void {
    const { schema, name } = qualified(cat, b.relation);
    const key = `${schema}.${name}`;
    if (cat.relations.has(key)) {
        if (b.if_not_exists) {
            return;
        }
        throw new SqlError(`relation "${name}" already exists`);
    }
    newTypeName(cat, schema, name);
    const rel: Relation = {
        schema,
        name,
        kind: 'table',
        columns: [],
        keys: [],
        foreignKeys: [],
        dependsOn: []
    };
    // INHERITS and PARTITION OF start from the parent's columns; OF from a composite type's.
    const parents: Relation[] = [];
    for (const parent of b.inhRelations ?? []) {
        const p = findRelation(cat, get(parent, 'RangeVar'));
        parents.push(p);
        for (const c of p.columns) {
            const merged = rel.columns.find(x => x.name === c.name);
            if (merged == null) {
                const column: Column = { ...c, inherited: true };
                if (passesNotNull(c)) {
                    inheritNotNull(column, c);
                } else if (c.notNull && !c.derivedNotNull) {
                    // NOT NULL NO INHERIT is the parent's alone.
                    column.notNull = false;
                    forgetNotNull(column);
                }
                rel.columns.push(column);
            } else if (!merged.notNull && passesNotNull(c)) {
                // The first parent with a NOT NULL constraint names the child's.
                inheritNotNull(merged, c);
            }
        }
        if (b.partbound != null) {
            // A partition takes its parent's indexes first, before its own.
            copyOtherIndexes(cat, p, rel);
            for (const k of p.keys) {
                rel.keys.push(copiedKey(cat, rel, k));
            }
            rel.partition = true;
            cloneTriggers(p, rel);
        }
    }
    if (b.ofTypename != null) {
        const t = cat.type(resolveTypeName(cat, b.ofTypename));
        for (const c of t?.columns ?? []) {
            rel.columns.push({ ...c, notNull: false });
        }
    }
    const inherited = new Set(rel.columns.map(c => c.name));
    const checks: Node[] = [];
    const foreign: ForeignKeyConstraint[] = [];
    const keys: KeyConstraint[] = [];
    const likes: Relation[] = [];
    for (const elt of b.tableElts ?? []) {
        if ('ColumnDef' in elt) {
            const colname = elt.ColumnDef.colname ?? '';
            const existing = rel.columns.find(c => c.name === colname);
            if (existing != null && !inherited.has(colname)) {
                throw new SqlError(
                    `column "${colname}" specified more than once`,
                    elt.ColumnDef.location
                );
            }
            if (existing == null && elt.ColumnDef.typeName == null) {
                throw new SqlError(`column "${colname}" does not exist`);
            }
            // In a partition or a typed table, and over an inherited column, an entry only adds
            // constraints.
            const def = columnDef(
                cat,
                elt.ColumnDef,
                existing != null && elt.ColumnDef.typeName == null
                    ? existing
                    : undefined
            );
            if (existing == null) {
                rel.columns.push(def.column);
            } else if (def.column !== existing) {
                // Declared here as well as inherited: the table's own from now on.
                delete existing.inherited;
                if (def.column.notNull) {
                    ownNotNull(existing, def.column.notNullName);
                    if (def.column.notNullNoInherit) {
                        existing.notNullNoInherit = true;
                    }
                }
            }
            addCheckNames(cat, rel, def);
            keys.push(...def.keys);
            foreign.push(...def.foreignKeys);
            checks.push(...def.checks);
        } else if ('Constraint' in elt) {
            const c = elt.Constraint;
            if (
                c.contype === 'CONSTR_PRIMARY' ||
                c.contype === 'CONSTR_UNIQUE'
            ) {
                keys.push(keyConstraint(c));
            } else if (c.contype === 'CONSTR_FOREIGN') {
                foreign.push(foreignKeyConstraint(c));
            } else {
                if (c.contype === 'CONSTR_NOTNULL') {
                    declareNotNulls(
                        rel,
                        strs(c.keys),
                        c.conname == null ? undefined : given(cat, c.conname)
                    );
                }
                tableConstraint(cat, rel, c);
            }
            if (c.contype === 'CONSTR_CHECK' && c.raw_expr != null) {
                checks.push(c.raw_expr);
            }
        } else if ('TableLikeClause' in elt) {
            const src = findRelation(cat, elt.TableLikeClause.relation);
            const options = elt.TableLikeClause.options ?? 0;
            // CREATE_TABLE_LIKE_DEFAULTS, _GENERATED, _IDENTITY and _INDEXES.
            const [defaults, generated, identity, indexes] = [
                8, 16, 32, 64
            ].map(bit => (options & bit) !== 0);
            for (const c of src.columns) {
                if (rel.columns.some(x => x.name === c.name)) {
                    throw new SqlError(
                        `column "${c.name}" specified more than once`
                    );
                }
                // NOT NULL constraints are copied under their names, whatever the options.
                const copy: Column = { ...c };
                delete copy.notNullInherited;
                delete copy.inherited;
                if (!identity) {
                    delete copy.identity;
                    delete copy.identityAlways;
                }
                const expr = generatedExprs.get(c);
                if (generated && expr != null) {
                    generatedExprs.set(copy, expr);
                }
                if (!generated) {
                    delete copy.generated;
                    if (copy.derivedNotNull) {
                        // It was never NULL only for being generated.
                        copy.notNull = false;
                        delete copy.derivedNotNull;
                    }
                }
                copy.hasDefault =
                    (defaults && c.hasDefault && c.generated == null) ||
                    copy.identity === true ||
                    copy.generated != null;
                rel.columns.push(copy);
            }
            if (indexes) {
                likes.push(src);
            }
        } else {
            throw new GiveUp(`table element ${kindOf(elt)}`);
        }
    }
    for (const k of keys) {
        if (k.primary) {
            declareNotNulls(rel, k.columns, undefined);
        }
    }
    for (const k of mergeKeyConstraints(keys)) {
        addKey(cat, rel, k);
    }
    // LIKE copies its table's indexes once the table's own are made. Postgres names them anew,
    // whatever their names were.
    for (const src of likes) {
        copyOtherIndexes(cat, src, rel);
        for (const k of src.keys) {
            rel.keys.push(copiedKey(cat, rel, k));
        }
    }
    // Postgres makes the foreign keys last, each by its ALTER TABLE ... ADD CONSTRAINT, and names
    // them then: after the keys, and the CHECK and NOT NULL constraints, whatever their order.
    for (const fk of foreign) {
        checkForeignKey(cat, rel, fk.target, fk.refColumns);
        addForeignKey(cat, rel, fk);
    }
    checkExpressions(cat, rel, checks);
    inferGenerated(cat, rel);
    checkNotNullNames(rel);
    nameNotNulls(cat, rel);
    for (const p of parents) {
        (p.children ??= []).push(rel);
    }
    cat.relations.set(key, rel);
    rowType(cat, rel);
}

/**
 * Every table, view and materialized view is also a composite type of its row. The type keeps
 * its OID through the relation's changes: columns of that type elsewhere go on naming it.
 */
function rowType(cat: StaticCatalog, rel: Relation): void {
    const oid = cat.lookupType([rel.schema, rel.name]);
    const existing = oid == null ? undefined : cat.type(oid);
    if (existing?.kind === 'c') {
        existing.columns = rel.columns;
        return;
    }
    cat.addType({
        name: rel.name,
        schema: rel.schema,
        kind: 'c',
        category: 'C',
        elem: 0,
        base: 0,
        columns: rel.columns
    });
}

/**
 * ADD CONSTRAINT ... USING INDEX makes a unique index the constraint: it takes the index's
 * columns, and its name where it has none of its own.
 */
function constraintUsingIndex(
    cat: StaticCatalog,
    rel: Relation,
    c: Body<'Constraint'>,
    indexName: string
): void {
    const index = rel.keys.find(k => k.index && mayBeNamed(k, indexName));
    if (index == null || index.unsure != null) {
        // Postgres refuses any other index, but this one may be a unique index the catalog
        // leaves out, such as one over an expression. Each index that may be it may defer now.
        if (keyConstraint(c).deferrable) {
            for (const k of rel.keys) {
                if (k.index && mayBeNamed(k, indexName)) {
                    k.mayDefer = true;
                }
            }
        }
        throw new GiveUp(
            `constraint using index ${indexName}, which is no unique index of ${rel.name} that the typer follows`
        );
    }
    const at = rel.keys.indexOf(index);
    const { deferrable, primary } = keyConstraint(c);
    const key: Key = {
        name: given(cat, c.conname ?? index.name),
        columns: index.columns,
        ...(index.include && { include: index.include }),
        ...(index.indexColumns && { indexColumns: index.indexColumns }),
        primary,
        ...(deferrable && { deferrable: true })
    };
    if (primary) {
        for (const n of key.columns) {
            const col = rel.columns.find(x => x.name === n);
            if (col != null) {
                col.notNull = true;
            }
        }
        rel.keys.splice(at, 1);
        rel.keys.unshift(withPartitionsDeferrable(rel, key));
    } else {
        // The index stays where it was among the table's: LIKE and a partition copy the
        // indexes in the order they were made, and number equal names in that order.
        rel.keys[at] = withPartitionsDeferrable(rel, key);
    }
}

/**
 * A table constraint, but a foreign key, which its statement adds last. A CREATE TABLE merges its
 * PRIMARY KEY and UNIQUE constraints first, and adds them itself. `partitions` is whether a key
 * reaches the table's partitions.
 */
function tableConstraint(
    cat: StaticCatalog,
    rel: Relation,
    c: Body<'Constraint'>,
    partitions = true
): void {
    switch (c.contype) {
        case 'CONSTR_PRIMARY':
        case 'CONSTR_UNIQUE':
            if (c.indexname == null) {
                addKey(cat, rel, keyConstraint(c), partitions);
            } else {
                constraintUsingIndex(cat, rel, c, c.indexname);
            }
            return;
        case 'CONSTR_CHECK':
            if (c.conname != null) {
                othersOf(cat, rel.schema).constraints.add(c.conname);
            }
            return;
        case 'CONSTR_EXCLUSION':
            if (c.conname != null) {
                addOtherName(othersOf(cat, rel.schema), c.conname);
            }
            return;
        case 'CONSTR_NOTNULL':
            // Postgres 18: ALTER TABLE ... ADD CONSTRAINT name NOT NULL col.
            for (const n of strs(c.keys)) {
                const col = rel.columns.find(x => x.name === n);
                if (col == null) {
                    throw new SqlError(
                        `column "${n}" of relation "${rel.name}" does not exist`
                    );
                }
                // NOT VALID leaves the rows already there unchecked: they may hold NULLs.
                if (!c.skip_validation) {
                    col.notNull = true;
                    if (c.conname != null) {
                        col.notNullName = given(cat, c.conname);
                    }
                    if (c.is_no_inherit) {
                        col.notNullNoInherit = true;
                    }
                } else if (!col.notNull) {
                    invalidNotNull(cat, rel, col, c.conname);
                }
            }
            break;
        default:
            break;
    }
}

function alterTable(cat: StaticCatalog, b: Body<'AlterTableStmt'>): void {
    if (b.objtype === 'OBJECT_TYPE') {
        const names = [b.relation?.schemaname, b.relation?.relname].filter(
            n => n != null
        );
        const oid = cat.lookupType(names);
        const t = oid == null ? undefined : cat.type(oid);
        if (t?.kind !== 'c' || cat.relations.has(`${t.schema}.${t.name}`)) {
            if (t == null && b.missing_ok) {
                return;
            }
            throw new SqlError(
                t == null
                    ? `relation "${names.at(-1)}" does not exist`
                    : `"${t.name}" is not a composite type`
            );
        }
        alterComposite(cat, t, b);
        return;
    }
    const rel = b.missing_ok
        ? findRelationIfAny(cat, b.relation)
        : findRelation(cat, b.relation);
    if (rel == null) {
        return;
    }
    const cmds = dropsFirst(
        (b.cmds ?? []).map(cmd => get(cmd, 'AlterTableCmd') ?? {})
    );
    // All of an ALTER TABLE's changes happen, or none: an error undoes them.
    const undo = cmds.length > 1 ? cat.snapshot() : undefined;
    const gaveUp: GiveUp[] = [];
    try {
        alterRelation(cat, rel, cmds, b.relation?.inh === true, gaveUp);
    } catch (e) {
        undo?.();
        throw e;
    }
    reportGiveUps(cat, gaveUp);
}

/**
 * The subcommands of an ALTER TABLE that the typer gave up on. Postgres ran the statement whole,
 * so each is skipped, as it would be alone in its statement, and the others stay. A DROP
 * CONSTRAINT beside one still drops its key. The first is thrown, for applySql to report as it
 * does any give-up, and the others are warnings of their own.
 */
function reportGiveUps(cat: StaticCatalog, gaveUp: GiveUp[]): void {
    // A child gives up on what its parent gave up on, as a rule with the same reason
    const reasons = [...new Map(gaveUp.map(g => [g.message, g])).values()];
    const [first, ...rest] = reasons;
    for (const g of rest) {
        cat.warnings.push({ message: g.message });
    }
    if (first != null) {
        throw first;
    }
}

/** The subcommands that Postgres runs in its first pass, AT_PASS_DROP. */
const dropPass = new Set([
    'AT_DropColumn',
    'AT_DropConstraint',
    'AT_DropNotNull'
]);

/**
 * An ALTER TABLE's subcommands in the order that Postgres runs them, as far as it matters to the
 * catalog: its drops before the rest, each in the order written. So `ADD UNIQUE (a), DROP
 * CONSTRAINT t_a_key` gives the new key the name that the old one had.
 */
function dropsFirst(
    cmds: Array<Body<'AlterTableCmd'>>
): Array<Body<'AlterTableCmd'>> {
    const drops = cmds.filter(c => dropPass.has(c.subtype ?? ''));
    return drops.length === 0
        ? cmds
        : [...drops, ...cmds.filter(c => !dropPass.has(c.subtype ?? ''))];
}

/** ALTER TABLE subcommands that reach the tables inheriting from the one altered. */
const inheritedAlters = new Set([
    'AT_AddColumn',
    'AT_DropColumn',
    'AT_SetNotNull',
    'AT_DropNotNull',
    'AT_AlterColumnType',
    'AT_ColumnDefault'
]);

/**
 * Applies an ALTER TABLE's subcommands to `rel`, and with `recurse`, to the tables inheriting
 * from it. A subcommand that the typer gives up on is skipped, and goes into `gaveUp`. A child
 * is altered with the `parent` whose ALTER reaches it, and takes no foreign key from it: a
 * partition clones its table's, which the catalog doesn't follow.
 */
function alterRelation(
    cat: StaticCatalog,
    rel: Relation,
    cmds: Array<Body<'AlterTableCmd'>>,
    recurse: boolean,
    gaveUp: GiveUp[],
    parent?: Relation
): void {
    const notNull = new Set(
        rel.columns.filter(x => x.notNull).map(x => x.name)
    );
    // Postgres adds the foreign keys in a pass after the others' (AT_PASS_ADD_OTHERCONSTR), and
    // names and checks them then: a key or a column that a later subcommand adds may be what one
    // references. With one subcommand there's nothing to wait for, and no snapshot to undo the
    // change, so its foreign keys are checked as it runs.
    const checkLater = cmds.length > 1;
    try {
        const foreign: ForeignKeyConstraint[] = [];
        for (const cmd of cmds) {
            try {
                alterCommand(cat, rel, cmd, recurse, foreign, checkLater);
            } catch (e) {
                if (!(e instanceof GiveUp)) {
                    throw e;
                }
                gaveUp.push(e);
            }
        }
        if (parent == null) {
            for (const fk of foreign) {
                if (checkLater) {
                    checkForeignKey(cat, rel, fk.target, fk.refColumns);
                }
                addForeignKey(cat, rel, fk);
            }
        }
    } finally {
        if (parent != null) {
            inheritNewNotNulls(parent, rel, notNull);
        }
        nameNotNulls(cat, rel);
        rowType(cat, rel);
    }
    if (!recurse) {
        return;
    }
    for (const child of rel.children ?? []) {
        // A column the child declares itself stays when the parent's is dropped, as its own.
        const inherited = cmds.filter(c =>
            c.subtype === 'AT_DropColumn'
                ? child.columns.find(x => x.name === c.name)?.inherited === true
                : inheritedAlters.has(c.subtype ?? '') ||
                  (c.subtype === 'AT_AddConstraint' &&
                      get(c.def, 'Constraint')?.contype === 'CONSTR_NOTNULL' &&
                      // NOT NULL NO INHERIT is the parent's alone.
                      !get(c.def, 'Constraint')?.is_no_inherit)
        );
        // The columns the child gets from this ALTER are there for the parent's alone.
        const added = new Set(
            inherited
                .filter(c => c.subtype === 'AT_AddColumn')
                .map(c => get(c.def, 'ColumnDef')?.colname)
                .filter(n => !child.columns.some(x => x.name === n))
        );
        try {
            alterRelation(cat, child, inherited, true, gaveUp, rel);
        } catch (e) {
            if (!(e instanceof SqlError)) {
                throw e;
            }
            // A child that already has the column, say: Postgres merges the definitions.
        } finally {
            for (const x of child.columns) {
                if (added.has(x.name)) {
                    x.inherited = true;
                }
            }
        }
    }
}

/**
 * The NOT NULL constraints that a parent's ALTER TABLE gives a child, which were not there
 * before: the parent's, under the parent's names.
 */
function inheritNewNotNulls(
    parent: Relation,
    child: Relation,
    before: Set<string>
): void {
    for (const x of child.columns) {
        const from = parent.columns.find(c => c.name === x.name);
        if (
            from != null &&
            x.notNull &&
            !before.has(x.name) &&
            passesNotNull(from)
        ) {
            inheritNotNull(x, from);
        }
    }
}

/** ALTER TYPE on a composite type: its attributes added, dropped and retyped. */
function alterComposite(
    cat: StaticCatalog,
    t: PgType,
    b: Body<'AlterTableStmt'>
): void {
    const columns = [...(t.columns ?? [])];
    for (const cmd of b.cmds ?? []) {
        const c = get(cmd, 'AlterTableCmd') ?? {};
        const at = columns.findIndex(x => x.name === c.name);
        const missing = (): SqlError =>
            new SqlError(
                `column "${c.name}" of relation "${t.name}" does not exist`
            );
        if (c.subtype === 'AT_AddColumn') {
            const def = columnDef(cat, get(c.def, 'ColumnDef') ?? {});
            if (columns.some(x => x.name === def.column.name)) {
                throw new SqlError(
                    `column "${def.column.name}" of relation "${t.name}" already exists`
                );
            }
            columns.push(def.column);
        } else if (c.subtype === 'AT_DropColumn') {
            if (at === -1) {
                if (c.missing_ok) {
                    continue;
                }
                throw missing();
            }
            columns.splice(at, 1);
        } else if (c.subtype === 'AT_AlterColumnType') {
            const column = columns[at];
            if (column == null) {
                throw missing();
            }
            // Postgres refuses while a table holds the type, itself or in an array.
            for (const rel of cat.relations.values()) {
                const by = rel.columns.find(
                    x => x.type === t.oid || x.type === t.array
                );
                if (by != null && rel.kind === 'table') {
                    throw new SqlError(
                        `cannot alter type "${t.name}" because column "${rel.name}.${by.name}" uses it`
                    );
                }
            }
            columns[at] = {
                ...column,
                type: resolveTypeName(cat, get(c.def, 'ColumnDef')?.typeName)
            };
        } else {
            cat.warnings.push({
                message: `ALTER TYPE ${t.name}: ${c.subtype} is not modelled`
            });
        }
    }
    t.columns = columns;
}

/**
 * A parent's NOT NULL constraint on `column` dropped: the children's that are the parent's alone
 * go with it, and theirs in turn. Those that a child declares too stay, as do all with ONLY,
 * which become the children's own, and a column of a child's primary key stays NOT NULL. A child
 * with another parent that has the constraint keeps it, as that parent's.
 */
function dropInheritedNotNull(
    cat: StaticCatalog,
    rel: Relation,
    column: string,
    recurse: boolean
): void {
    for (const child of rel.children ?? []) {
        const x = child.columns.find(c => c.name === column);
        if (x?.notNull !== true || !x.notNullInherited) {
            continue;
        }
        if (
            !recurse ||
            child.keys.some(k => k.primary && k.columns.includes(column))
        ) {
            // The child's own from here on, but where another parent still gives it.
            if (!inheritsNotNull(cat, child, column)) {
                delete x.notNullInherited;
            }
            continue;
        }
        if (inheritsNotNull(cat, child, column)) {
            // Another parent still gives it: Postgres keeps a child's while a parent has one.
            continue;
        }
        dropNotNull(cat, child, x);
        dropInheritedNotNull(cat, child, column, true);
    }
}

/** A column that may hold NULL from now on, and what was derived from it being NOT NULL. */
function dropNotNull(cat: StaticCatalog, rel: Relation, x: Column): void {
    if (rel.keys.some(k => k.primary && k.columns.includes(x.name))) {
        throw new SqlError(`column "${x.name}" is in a primary key`);
    }
    x.notNull = false;
    forgetNotNull(x);
    delete x.notNullInvalid;
    // Views and generated columns over it may be NULL now; they are not re-derived.
    const key = `${rel.schema}.${rel.name}`;
    for (const v of cat.relations.values()) {
        if (v.dependsOn.includes(key)) {
            for (const vc of v.columns) {
                vc.notNull = false;
            }
        }
    }
    for (const g of rel.columns) {
        if (g.generated != null) {
            g.notNull = false;
        }
    }
}

/**
 * The views that read a relation and no longer come out as they were recorded: those that use
 * what has just been changed in it.
 */
function affectedViews(cat: StaticCatalog, rel: Relation): Relation[] {
    const key = `${rel.schema}.${rel.name}`;
    const out: Relation[] = [];
    for (const v of cat.relations.values()) {
        if (!v.dependsOn.includes(key) || v.definition == null) {
            continue;
        }
        const { query, searchPath } = v.definition;
        if (
            !cat.withSearchPath(searchPath, () =>
                comesOutAs(cat, query as Node, v)
            )
        ) {
            out.push(v);
        }
    }
    return out;
}

/** Whether a view's query, typed again, gives the columns' types that the view has. */
function comesOutAs(cat: StaticCatalog, query: Node, view: Relation): boolean {
    try {
        const { cols } = new Inferrer(cat).query(query);
        return (
            cols.length === view.columns.length &&
            cols.every((c, i) => c.type === view.columns[i]?.type)
        );
    } catch (e) {
        if (!(e instanceof SqlError) && !(e instanceof GiveUp)) {
            throw e;
        }
        return false;
    }
}

/** Drops a column, with the views that use it under CASCADE; refused under RESTRICT if any does. */
function dropColumn(
    cat: StaticCatalog,
    rel: Relation,
    name: string,
    cascade: boolean
): void {
    const before = rel.columns;
    rel.columns = before.filter(x => x.name !== name);
    const affected = affectedViews(cat, rel);
    if (affected.length > 0 && !cascade) {
        rel.columns = before;
        throw new SqlError(
            `cannot drop column ${name} of table ${rel.name} because other objects depend on it`
        );
    }
    for (const v of affected) {
        if (cat.relations.get(`${v.schema}.${v.name}`) === v) {
            dropRelation(cat, v, true);
        }
    }
    // An index goes with any column it has, INCLUDE columns too, and the foreign keys on it with
    // it: one over the key's columns uses its index, though the column isn't among them.
    dropKeys(
        cat,
        rel,
        k => k.columns.includes(name) || (k.include ?? []).includes(name)
    );
    rel.foreignKeys = rel.foreignKeys.filter(k => !k.columns.includes(name));
    dropForeignKeysTo(cat, rel, fk => fk.refColumns.includes(name));
    rowType(cat, rel);
}

/** ALTER TABLE subcommands that change nothing the typer reads. */
const ignoredAlters = new Set([
    'AT_AddIndex',
    'AT_ValidateConstraint',
    'AT_ChangeOwner',
    // Row-level security makes a write fail rather than skip a row: see triggers.ts.
    'AT_EnableRowSecurity',
    'AT_DisableRowSecurity',
    'AT_ForceRowSecurity',
    'AT_NoForceRowSecurity',
    'AT_SetStatistics',
    'AT_SetStorage',
    'AT_SetCompression',
    'AT_ReplicaIdentity',
    'AT_ClusterOn',
    'AT_SetRelOptions',
    'AT_ResetRelOptions',
    'AT_SetLogged',
    'AT_SetUnLogged'
]);

function alterCommand(
    cat: StaticCatalog,
    rel: Relation,
    c: Body<'AlterTableCmd'>,
    recurse: boolean,
    foreign: ForeignKeyConstraint[],
    checkLater: boolean
): void {
    const col = (): Column => {
        const found = rel.columns.find(x => x.name === c.name);
        if (found == null) {
            throw new SqlError(
                `column "${c.name}" of relation "${rel.name}" does not exist`
            );
        }
        return found;
    };
    switch (c.subtype) {
        case 'AT_AddColumn': {
            const def = get(c.def, 'ColumnDef') ?? {};
            if (rel.columns.some(x => x.name === def.colname)) {
                if (c.missing_ok) {
                    return;
                }
                throw new SqlError(
                    `column "${def.colname}" of relation "${rel.name}" already exists`
                );
            }
            const definition = columnDef(cat, def);
            rel.columns.push(definition.column);
            try {
                if (!checkLater) {
                    for (const fk of definition.foreignKeys) {
                        checkForeignKey(cat, rel, fk.target, fk.refColumns);
                    }
                }
                checkExpressions(cat, rel, definition.checks);
            } catch (e) {
                rel.columns.pop();
                throw e;
            }
            inferGenerated(cat, rel);
            addCheckNames(cat, rel, definition);
            for (const k of mergeKeyConstraints(definition.keys)) {
                addKey(cat, rel, k);
            }
            foreign.push(...definition.foreignKeys);
            return;
        }
        case 'AT_DropColumn':
            if (!rel.columns.some(x => x.name === c.name)) {
                if (c.missing_ok) {
                    return;
                }
                col();
            }
            dropColumn(cat, rel, c.name ?? '', c.behavior === 'DROP_CASCADE');
            return;
        case 'AT_SetNotNull':
            validateNotNull(rel, col());
            return;
        case 'AT_DropNotNull':
            dropNotNull(cat, rel, col());
            return;
        case 'AT_AlterColumnType': {
            const x = col();
            const old = x.type;
            x.type = resolveTypeName(cat, get(c.def, 'ColumnDef')?.typeName);
            if (x.type !== old && affectedViews(cat, rel).length > 0) {
                x.type = old;
                throw new SqlError(
                    'cannot alter type of a column used by a view or rule'
                );
            }
            return;
        }
        case 'AT_ColumnDefault':
            col().hasDefault = c.def != null;
            return;
        case 'AT_AddIdentity': {
            const x = col();
            x.identity = true;
            x.identityAlways = get(c.def, 'Constraint')?.generated_when === 'a';
            x.notNull = true;
            x.hasDefault = true;
            return;
        }
        case 'AT_SetIdentity': {
            const x = col();
            for (const item of get(c.def, 'List')?.items ?? []) {
                const def = get(item, 'DefElem');
                if (def?.defname === 'generated') {
                    // 'a' for ALWAYS, 'd' for BY DEFAULT.
                    x.identityAlways = get(def.arg, 'Integer')?.ival === 97;
                }
            }
            return;
        }
        case 'AT_DropIdentity':
            col().identity = false;
            col().identityAlways = false;
            return;
        case 'AT_DropExpression': {
            const x = col();
            delete x.generated;
            if (x.derivedNotNull) {
                x.notNull = false;
                delete x.derivedNotNull;
            }
            return;
        }
        case 'AT_AddConstraint': {
            const con = get(c.def, 'Constraint') ?? {};
            if (con.contype === 'CONSTR_FOREIGN') {
                if (!checkLater) {
                    checkForeignKey(cat, rel, con.pktable, strs(con.pk_attrs));
                }
                foreign.push(foreignKeyConstraint(con));
                return;
            }
            if (rel.partition && isDeferrableKey(con)) {
                deferParentsKeys(cat, rel, con);
            }
            tableConstraint(cat, rel, con, recurse);
            if (con.contype === 'CONSTR_CHECK' && con.raw_expr != null) {
                checkExpressions(cat, rel, [con.raw_expr]);
            }
            return;
        }
        case 'AT_AlterConstraint': {
            // NO INHERIT makes a NOT NULL constraint the table's alone: a child made after has
            // none of it. INHERIT gives it to the children, which the catalog leaves nullable.
            // Nothing else that the statement changes changes a type.
            const alter = get(c.def, 'ATAlterConstraint');
            const name = alter?.conname ?? '';
            if (alter?.alterInheritability !== true) {
                return;
            }
            for (const x of rel.columns) {
                if (alter.noinherit && mayNameNotNull(x, name)) {
                    x.notNullNoInherit = true;
                } else if (
                    !alter.noinherit &&
                    x.notNullUnsure == null &&
                    x.notNullName === name
                ) {
                    delete x.notNullNoInherit;
                }
            }
            return;
        }
        case 'AT_DropConstraint': {
            // A unique index that is no constraint stays, whatever its name.
            dropKeys(cat, rel, k => !k.index && mayBeNamed(k, c.name ?? ''));
            rel.foreignKeys = rel.foreignKeys.filter(
                k => !mayBeNamed(k, c.name ?? '')
            );
            for (const x of rel.columns) {
                if (x.notNullInvalid === c.name) {
                    delete x.notNullInvalid;
                }
            }
            const constrained = rel.columns.filter(x =>
                mayNameNotNull(x, c.name ?? '')
            );
            for (const x of constrained) {
                dropNotNull(cat, rel, x);
                dropInheritedNotNull(cat, rel, x.name, recurse);
            }
            return;
        }
        case 'AT_AttachPartition': {
            const child = findRelation(cat, get(c.def, 'PartitionCmd')?.name);
            cloneTriggers(rel, child);
            adopt(rel, child);
            child.partition = true;
            // A partition's columns are all its parent's, and so are their NOT NULL constraints
            // where the parent has one, whatever their names.
            for (const x of child.columns) {
                x.inherited = true;
                if (
                    x.notNull &&
                    passesNotNull(rel.columns.find(c => c.name === x.name))
                ) {
                    x.notNullInherited = true;
                }
            }
            // The parent's keys become the partition's as well: an index of the partition's that
            // matches one is attached to it, and Postgres makes the others. Where the partition,
            // or one of its own, has a deferrable key over the same columns, that key may stand
            // in for the parent's, which then pins no row.
            copyOtherIndexes(cat, rel, child);
            for (const k of rel.keys) {
                if (
                    child.keys.some(x => defers(x) && sameKeyColumns(x, k)) ||
                    partitionDefers(child, k)
                ) {
                    deferForPartition(cat, rel, k);
                }
                if (!child.keys.some(x => attaches(x, k))) {
                    child.keys.push(copiedKey(cat, child, k));
                }
            }
            return;
        }
        case 'AT_DetachPartition': {
            const child = findRelation(cat, get(c.def, 'PartitionCmd')?.name);
            disown(cat, rel, child);
            delete child.partition;
            removeClonedTriggers(child);
            return;
        }
        // A trigger enabled ALWAYS or REPLICA may fire, as one enabled for ORIGIN does.
        case 'AT_EnableTrig':
        case 'AT_EnableAlwaysTrig':
        case 'AT_EnableReplicaTrig':
        case 'AT_DisableTrig':
            enableTriggers(
                rel,
                c.name ?? '',
                c.subtype !== 'AT_DisableTrig',
                recurse
            );
            return;
        // The triggers that ALL names and USER doesn't are Postgres' own, which skip no row.
        case 'AT_EnableTrigAll':
        case 'AT_EnableTrigUser':
        case 'AT_DisableTrigAll':
        case 'AT_DisableTrigUser':
            enableTriggers(
                rel,
                undefined,
                c.subtype === 'AT_EnableTrigAll' ||
                    c.subtype === 'AT_EnableTrigUser',
                recurse
            );
            return;
        case 'AT_EnableRule':
        case 'AT_EnableAlwaysRule':
        case 'AT_EnableReplicaRule':
        case 'AT_DisableRule':
            enableRule(rel, c.name ?? '', c.subtype !== 'AT_DisableRule');
            return;
        case 'AT_AddInherit':
            // ALTER TABLE child INHERIT parent: the table altered is the child.
            adopt(findRelation(cat, get(c.def, 'RangeVar')), rel);
            return;
        case 'AT_DropInherit':
            disown(cat, findRelation(cat, get(c.def, 'RangeVar')), rel);
            return;
        default:
            if (!ignoredAlters.has(c.subtype ?? '')) {
                cat.warnings.push({
                    message: `ALTER TABLE ${rel.name}: ${c.subtype} is not modelled`
                });
            }
    }
}

/** A table that inherits from another from now on, or is its partition: the parent's ALTERs reach it. */
/**
 * Whether ATTACH PARTITION attaches the partition's key to the parent's, rather than make one:
 * the same columns, in order, and for a constraint's index, a constraint of the same kind.
 */
function attaches(own: Key, parents: Key): boolean {
    const same = (x: string[] = [], y: string[] = []): boolean =>
        x.length === y.length && x.every((n, i) => n === y[i]);
    return (
        same(own.columns, parents.columns) &&
        same(own.include, parents.include) &&
        (parents.index === true ||
            (own.index !== true && own.primary === parents.primary))
    );
}

/**
 * Drops the keys of `rel` that `dropped` says, and with each the keys of its partitions that
 * are attached to it, which Postgres drops with it. A partition's key has a name of its own, so
 * it is found as ATTACH PARTITION finds it. Where a partition has two such keys, both go: one
 * of them Postgres keeps, and the catalog can't tell which.
 */
function dropKeys(
    cat: StaticCatalog,
    rel: Relation,
    dropped: (key: Key) => boolean
): void {
    const gone = rel.keys.filter(dropped);
    if (gone.length === 0) {
        return;
    }
    rel.keys = rel.keys.filter(k => !gone.includes(k));
    dropForeignKeysOn(cat, rel, gone);
    for (const child of rel.children ?? []) {
        if (child.partition) {
            dropKeys(cat, child, k =>
                gone.some(parents => attaches(k, parents))
            );
        }
    }
}

function adopt(parent: Relation, child: Relation): void {
    if (!parent.children?.includes(child)) {
        (parent.children ??= []).push(child);
    }
}

/** A table that no longer inherits from another, or is no longer its partition. */
function disown(cat: StaticCatalog, parent: Relation, child: Relation): void {
    if (!parent.children?.includes(child)) {
        throw new SqlError(
            child.partition
                ? `relation "${child.name}" is not a partition of relation "${parent.name}"`
                : `relation "${parent.name}" is not a parent of relation "${child.name}"`
        );
    }
    parent.children = parent.children.filter(c => c !== child);
    // What it inherited is its own now, but what another parent still gives it.
    const parents = parentsOf(cat, child);
    for (const x of child.columns) {
        const others = parents.map(p => p.columns.find(c => c.name === x.name));
        if (!others.some(c => c != null)) {
            delete x.inherited;
        }
        if (!others.some(passesNotNull)) {
            delete x.notNullInherited;
        }
    }
}

/**
 * RENAME CONSTRAINT of a NOT NULL constraint, which renames the children's of the same name with
 * it, and theirs in turn, unless ONLY. Whether one that is sure of its name was renamed.
 */
function renameNotNull(
    cat: StaticCatalog,
    rel: Relation,
    name: string,
    newname: string,
    recurse: boolean
): boolean {
    const sure = rel.columns.find(
        c => c.notNull && c.notNullUnsure == null && c.notNullName === name
    );
    const named =
        sure == null
            ? rel.columns.filter(c => mayNameNotNull(c, name))
            : [sure];
    // One that only may have the name stays unsure of it: the statement may rename another
    // constraint, and it has the new name, or one of those it could have before.
    for (const x of named) {
        x.notNullName = given(cat, newname);
    }
    // An invalid one is renamed too, but its new name stays among those the catalog doesn't
    // follow: the caller keeps it there, as no NOT NULL that it follows has it.
    for (const x of rel.columns) {
        if (x.notNullInvalid === name) {
            x.notNullInvalid = newname;
        }
    }
    // Postgres renames the children's NOT NULL constraints of the name only with the table's: a
    // child's own constraint may have the name of a key of the table.
    if (recurse && named.length > 0) {
        for (const child of rel.children ?? []) {
            renameNotNull(cat, child, name, newname, true);
        }
    }
    return sure != null;
}

function rename(cat: StaticCatalog, b: Body<'RenameStmt'>): void {
    const newname = b.newname ?? '';
    switch (b.renameType) {
        case 'OBJECT_TABLE':
        case 'OBJECT_VIEW':
        case 'OBJECT_MATVIEW': {
            const rel = b.missing_ok
                ? findRelationIfAny(cat, b.relation)
                : findRelation(cat, b.relation);
            if (rel == null) {
                return;
            }
            const old = `${rel.schema}.${rel.name}`;
            // Before the table leaves the catalog: its own foreign keys may reference it.
            for (const [, fk] of foreignKeysTo(cat, rel)) {
                fk.table = newname;
            }
            cat.relations.delete(old);
            // Views read relations by OID: renaming a table does not break them.
            for (const v of cat.relations.values()) {
                v.dependsOn = v.dependsOn.map(d =>
                    d === old ? `${rel.schema}.${newname}` : d
                );
            }
            cat.renameType(rel.schema, rel.name, newname);
            rel.name = newname;
            cat.relations.set(`${rel.schema}.${rel.name}`, rel);
            return;
        }
        case 'OBJECT_COLUMN': {
            const rel = b.missing_ok
                ? findRelationIfAny(cat, b.relation)
                : findRelation(cat, b.relation);
            if (rel == null) {
                return;
            }
            const col = rel.columns.find(c => c.name === b.subname);
            if (col == null) {
                throw new SqlError(`column "${b.subname}" does not exist`);
            }
            // A view keeps the column name it was created with; inheriting tables follow.
            const renameIn = (r: Relation): void => {
                const c = r.columns.find(x => x.name === b.subname);
                if (c == null) {
                    return;
                }
                const renamed = (names: string[]): string[] =>
                    names.map(n => (n === b.subname ? newname : n));
                for (const k of r.keys) {
                    const indexed = [...k.columns, ...(k.include ?? [])];
                    if (indexed.includes(c.name)) {
                        // The index keeps the names that its columns had.
                        k.indexColumns ??= indexed;
                    }
                    k.columns = renamed(k.columns);
                    if (k.include != null) {
                        k.include = renamed(k.include);
                    }
                }
                for (const k of r.foreignKeys) {
                    k.columns = renamed(k.columns);
                }
                for (const [, fk] of foreignKeysTo(cat, r)) {
                    fk.refColumns = renamed(fk.refColumns);
                }
                c.name = newname;
                for (const child of r.children ?? []) {
                    renameIn(child);
                }
            };
            renameIn(rel);
            return;
        }
        case 'OBJECT_ATTRIBUTE': {
            const names = [b.relation?.schemaname, b.relation?.relname].filter(
                n => n != null
            );
            const oid = cat.lookupType(names);
            const t = oid == null ? undefined : cat.type(oid);
            const attribute = t?.columns?.find(c => c.name === b.subname);
            if (t == null || attribute == null) {
                throw new SqlError(
                    t == null
                        ? `relation "${names.at(-1)}" does not exist`
                        : `column "${b.subname}" does not exist`
                );
            }
            // A new object: a table's columns may be copies that share the old one.
            const renamed = Object.assign({}, attribute, { name: newname });
            t.columns = t.columns?.map(c => (c === attribute ? renamed : c));
            return;
        }
        case 'OBJECT_TABCONSTRAINT': {
            const rel = findRelationIfAny(cat, b.relation);
            if (rel == null) {
                return;
            }
            let renamed =
                renameKey(cat, rel, b.subname ?? '', newname, 'constraint') ||
                renameForeignKey(cat, rel, b.subname ?? '', newname);
            if (
                renameNotNull(
                    cat,
                    rel,
                    b.subname ?? '',
                    newname,
                    b.relation?.inh === true
                )
            ) {
                renamed = true;
            }
            if (!renamed) {
                // An EXCLUDE constraint's index takes its new name too.
                addOtherName(othersOf(cat, rel.schema), newname);
            }
            return;
        }
        case 'OBJECT_INDEX': {
            // Renaming a constraint's index renames the constraint.
            const name = b.relation?.relname ?? '';
            const schemas = indexSchemas(cat, b.relation);
            if (schemas.length === 0) {
                // An index that the catalog has no name of: the new name may be taken all the same.
                addOtherName(othersOf(cat, cat.creationSchema), newname);
                return;
            }
            // Of several schemas, the catalog can't tell whose index Postgres renamed
            const sure = schemas.length === 1;
            for (const schema of schemas) {
                let renamed = false;
                for (const r of cat.relations.values()) {
                    if (r.schema === schema) {
                        renamed =
                            renameKey(cat, r, name, newname, 'index', sure) ||
                            renamed;
                    }
                }
                if (!renamed) {
                    // An EXCLUDE constraint takes its index's new name too.
                    addOtherName(othersOf(cat, schema), newname);
                }
            }
            return;
        }
        case 'OBJECT_SEQUENCE': {
            const { schema } = qualified(cat, b.relation);
            othersOf(cat, schema).relations.add(newname);
            return;
        }
        case 'OBJECT_TYPE':
        case 'OBJECT_DOMAIN': {
            const list =
                get(b.object, 'List')?.items ??
                get(b.object, 'TypeName')?.names;
            const { schema, name } = namesOf(cat, list);
            cat.renameType(schema, name, newname);
            return;
        }
        case 'OBJECT_DOMCONSTRAINT': {
            // A domain's constraint, which the catalog doesn't follow, has the new name.
            const oid = cat.lookupType(strs(get(b.object, 'List')?.items));
            const domain = oid == null ? undefined : cat.type(oid);
            const schema = domain?.schema ?? cat.creationSchema;
            othersOf(cat, schema).constraints.add(newname);
            return;
        }
        case 'OBJECT_TRIGGER':
            renameTrigger(
                findRelation(cat, b.relation),
                b.subname ?? '',
                newname
            );
            return;
        case 'OBJECT_RULE':
            renameRule(findRelation(cat, b.relation), b.subname ?? '', newname);
            return;
        default:
            cat.warnings.push({
                message: `RENAME ${b.renameType} is not modelled`
            });
    }
}

/**
 * The schemas that may hold the index that a statement names: the one it gives, or those of the
 * search path with an index that may have the name, up to the first that surely has it. An
 * index that only may have the name needn't, and Postgres then finds a later schema's. None
 * where no schema of the path has such an index that the catalog knows of: Postgres refuses the
 * statement, or skips it under IF EXISTS, unless the catalog never saw the index.
 */
function indexSchemas(
    cat: StaticCatalog,
    rv: Body<'RangeVar'> | undefined
): string[] {
    if (rv?.schemaname != null) {
        return [rv.schemaname];
    }
    const name = rv?.relname ?? '';
    const relations = [...cat.relations.values()];
    const schemas: string[] = [];
    for (const schema of cat.searchPath) {
        const others = cat.otherNames.get(schema);
        const keys = relations
            .filter(r => r.schema === schema)
            .flatMap(r => r.keys.filter(k => mayBeNamed(k, name)));
        if (
            keys.length === 0 &&
            !(others != null && mayBeOthers(others, name, 'relations'))
        ) {
            continue;
        }
        schemas.push(schema);
        if (
            others?.relations.has(name) === true ||
            keys.some(k => k.unsure == null)
        ) {
            break;
        }
    }
    return schemas;
}

/**
 * RENAME CONSTRAINT, or of an index, for the keys of `rel`: whether a key had the name. An
 * index's name is every key's, since a constraint's index has the constraint's name. A
 * constraint's is no unique index's that is no constraint: a foreign key of the table may have
 * that index's name, and RENAME CONSTRAINT renames the foreign key alone. A key unsure of its
 * name that may have had it no longer pins a row, as the catalog can't tell its name from here
 * on, and the new name may be another's. So does one that has the name, where the rename isn't
 * `sure` to be of `rel`'s.
 */
function renameKey(
    cat: StaticCatalog,
    rel: Relation,
    name: string,
    newname: string,
    named: 'constraint' | 'index',
    sure = true
): boolean {
    const candidates =
        named === 'index' ? rel.keys : rel.keys.filter(k => !k.index);
    const key = sure
        ? candidates.find(k => k.unsure == null && k.name === name)
        : undefined;
    if (key != null) {
        key.name = given(cat, newname);
        return true;
    }
    const unsure = candidates.filter(k => mayBeNamed(k, name));
    for (const k of unsure) {
        cat.warnings.push({
            message: `${rel.name}'s key on (${k.columns.join(', ')}) may be ${name}, which is renamed: the typer can't tell its name, and it pins no row`
        });
    }
    rel.keys = rel.keys.filter(k => !unsure.includes(k));
    return false;
}

/**
 * Renames the foreign key that has the name. One that may have it, where it is unsure of its
 * name, is let go, since the catalog can't tell its name from here on: it changes no type.
 */
function renameForeignKey(
    cat: StaticCatalog,
    rel: Relation,
    name: string,
    newname: string
): boolean {
    const fk = rel.foreignKeys.find(k => k.unsure == null && k.name === name);
    if (fk != null) {
        fk.name = given(cat, newname);
        return true;
    }
    rel.foreignKeys = rel.foreignKeys.filter(k => !mayBeNamed(k, name));
    return false;
}

function drop(cat: StaticCatalog, b: Body<'DropStmt'>): void {
    const cascade = b.behavior === 'DROP_CASCADE';
    for (const obj of b.objects ?? []) {
        switch (b.removeType) {
            case 'OBJECT_TABLE':
            case 'OBJECT_VIEW':
            case 'OBJECT_MATVIEW': {
                const names = strs(get(obj, 'List')?.items);
                const rel = cat.relation(
                    names.at(-1) ?? '',
                    names.length > 1 ? names.at(-2) : undefined
                );
                if (rel == null) {
                    if (b.missing_ok) {
                        continue;
                    }
                    throw new SqlError(
                        `relation "${names.join('.')}" does not exist`
                    );
                }
                dropRelation(cat, rel, cascade);
                break;
            }
            case 'OBJECT_TYPE':
            case 'OBJECT_DOMAIN': {
                const names = strs(get(obj, 'TypeName')?.names);
                const last = names.at(-1) ?? '';
                const schema =
                    names.length > 1
                        ? (names.at(-2) ?? '')
                        : (cat.searchPath.find(
                              s => cat.lookupType([s, last]) != null
                          ) ?? cat.creationSchema);
                const oid = cat.lookupType([schema, last]);
                const t = oid == null ? undefined : cat.type(oid);
                if (t == null || schema === 'pg_catalog') {
                    if (b.missing_ok) {
                        continue;
                    }
                    throw new SqlError(
                        `type "${names.join('.')}" does not exist`
                    );
                }
                dropType(cat, t, cascade);
                break;
            }
            case 'OBJECT_FUNCTION':
            case 'OBJECT_PROCEDURE': {
                const ow = get(obj, 'ObjectWithArgs') ?? {};
                const { schema, name } = namesOf(cat, ow.objname);
                const args = ow.args_unspecified
                    ? undefined
                    : (ow.objargs ?? []).map(t =>
                          resolveTypeName(cat, get(t, 'TypeName'))
                      );
                cat.dropProc(schema, name, args);
                break;
            }
            case 'OBJECT_SCHEMA': {
                const name = str(obj);
                if (!cat.schemas.has(name)) {
                    if (b.missing_ok) {
                        continue;
                    }
                    throw new SqlError(`schema "${name}" does not exist`);
                }
                const relations = [...cat.relations.values()].filter(
                    rel => rel.schema === name
                );
                const types = cat.userTypes().filter(t => t.schema === name);
                const procs = cat.userProcs().filter(p => p.schema === name);
                if (
                    !cascade &&
                    relations.length + types.length + procs.length > 0
                ) {
                    throw new SqlError(
                        `cannot drop schema ${name} because other objects depend on it`
                    );
                }
                for (const rel of relations) {
                    if (
                        cat.relations.get(`${rel.schema}.${rel.name}`) === rel
                    ) {
                        dropRelation(cat, rel, true);
                    }
                }
                for (const t of types) {
                    if (cat.type(t.oid) === t) {
                        dropType(cat, t, true);
                    }
                }
                cat.removeProcs(p => p.schema === name);
                // The search path goes on naming it, as Postgres' does: a schema of that name
                // made later is on the path again.
                cat.schemas.delete(name);
                break;
            }
            case 'OBJECT_EXTENSION':
                cat.extensions.delete(str(obj));
                break;
            case 'OBJECT_TRIGGER':
            case 'OBJECT_RULE': {
                // [schema,] table, name
                const names = strs(get(obj, 'List')?.items);
                const table = names.slice(0, -1);
                const rel = cat.relation(
                    table.at(-1) ?? '',
                    table.length > 1 ? table.at(-2) : undefined
                );
                if (rel == null) {
                    if (b.missing_ok) {
                        continue;
                    }
                    throw new SqlError(
                        `relation "${table.join('.')}" does not exist`
                    );
                }
                const name = names.at(-1) ?? '';
                if (b.removeType === 'OBJECT_TRIGGER') {
                    dropTrigger(cat, rel, name, b.missing_ok === true);
                } else {
                    dropRule(rel, name, b.missing_ok === true);
                }
                break;
            }
            case 'OBJECT_INDEX': {
                // A dropped unique index no longer makes a key. Without a schema, it is the
                // search path's: dropIndex finds it as RENAME does.
                const names = strs(get(obj, 'List')?.items);
                const schema = names.at(-2);
                dropIndex(cat, {
                    relname: names.at(-1) ?? '',
                    ...(schema != null && { schemaname: schema })
                });
                break;
            }
            default:
                break;
        }
    }
}

/**
 * DROP INDEX: the keys that may be the index go, in the schemas that may hold it. Of several
 * schemas, the catalog can't tell whose index Postgres dropped, so the name stays taken in each,
 * among those the catalog doesn't follow.
 */
function dropIndex(cat: StaticCatalog, rv: Body<'RangeVar'>): void {
    const name = rv.relname ?? '';
    const schemas = indexSchemas(cat, rv);
    for (const rel of cat.relations.values()) {
        if (schemas.includes(rel.schema)) {
            dropKeys(cat, rel, k => mayBeNamed(k, name));
        }
    }
    if (schemas.length > 1) {
        for (const schema of schemas) {
            addOtherName(othersOf(cat, schema), name);
        }
    }
}

/**
 * Drops a type and, under CASCADE, what is made of it: the columns of that type, the views that
 * show them, the domains over it, and the functions that take or return it. Under RESTRICT any
 * of those refuses the drop.
 */
function dropType(
    cat: StaticCatalog,
    t: PgType,
    cascade: boolean,
    what = `type ${t.name}`
): void {
    const oids = new Set([t.oid, t.array]);
    const multirange =
        t.kind === 'r' && t.multirange != null
            ? cat.type(t.multirange)
            : undefined;
    if (multirange != null) {
        // A range's multirange, and the constructors of both, go with it.
        cat.removeProcs(
            p =>
                (p.name === t.name && p.ret === t.oid) ||
                (p.name === multirange.name && p.ret === multirange.oid)
        );
        oids.add(multirange.oid).add(multirange.array);
    }
    const uses = (c: { type: number }): boolean => oids.has(c.type);
    const own = (r: { schema: string; name: string }): boolean =>
        r.schema === t.schema && r.name === t.name;
    const relations = [...cat.relations.values()].filter(
        r => !own(r) && r.columns.some(uses)
    );
    const types = cat
        .userTypes()
        .filter(
            u =>
                u !== t &&
                u !== multirange &&
                !cat.relations.has(`${u.schema}.${u.name}`) &&
                ((u.kind === 'd' && oids.has(u.base)) ||
                    (u.kind === 'c' && (u.columns ?? []).some(uses)) ||
                    (u.kind === 'r' && oids.has(u.subtype ?? 0)))
        );
    const usesInProc = (p: {
        args: number[];
        ret: number;
        out?: Array<{ type: number }>;
    }): boolean =>
        p.args.some(a => oids.has(a)) ||
        oids.has(p.ret) ||
        (p.out ?? []).some(uses);
    const procs = cat.userProcs().filter(usesInProc);
    if (!cascade && relations.length + types.length + procs.length > 0) {
        throw new SqlError(
            `cannot drop ${what} because other objects depend on it`
        );
    }
    for (const rel of relations) {
        if (cat.relations.get(`${rel.schema}.${rel.name}`) !== rel) {
            continue;
        }
        if (rel.kind !== 'table') {
            dropRelation(cat, rel, true);
            continue;
        }
        for (const c of rel.columns.filter(uses)) {
            dropColumn(cat, rel, c.name, true);
        }
    }
    for (const u of types) {
        if (cat.type(u.oid) !== u) {
            continue;
        }
        if (u.kind === 'c') {
            u.columns = (u.columns ?? []).filter(c => !uses(c));
        } else {
            dropType(cat, u, true);
        }
    }
    cat.removeProcs(usesInProc);
    if (multirange != null) {
        cat.dropType(multirange.schema, multirange.name);
    }
    cat.dropType(t.schema, t.name);
}

function dropRelation(
    cat: StaticCatalog,
    rel: Relation,
    cascade: boolean
): void {
    const key = `${rel.schema}.${rel.name}`;
    const what = `${rel.kind === 'table' ? 'table' : rel.kind === 'matview' ? 'materialized view' : 'view'} ${rel.name}`;
    // Partitions are part of their table and go with it. Tables that inherit from it, like the
    // views that read it, are objects of their own: they refuse the drop but under CASCADE.
    const partitions = (rel.children ?? []).filter(c => c.partition);
    const dependents = [
        ...[...cat.relations.values()].filter(v => v.dependsOn.includes(key)),
        ...(rel.children ?? []).filter(c => !c.partition)
    ];
    if (dependents.length > 0 && !cascade) {
        throw new SqlError(
            `cannot drop ${what} because other objects depend on it`
        );
    }
    for (const p of partitions) {
        if (cat.relations.get(`${p.schema}.${p.name}`) === p) {
            dropRelation(cat, p, cascade);
        }
    }
    for (const d of dependents) {
        if (cat.relations.get(`${d.schema}.${d.name}`) === d) {
            dropRelation(cat, d, true);
        }
    }
    cat.relations.delete(key);
    // The foreign keys that reference it go with it, and their names are free again.
    dropForeignKeysTo(cat, rel);
    for (const parent of cat.relations.values()) {
        if (parent.children?.includes(rel)) {
            parent.children = parent.children.filter(c => c !== rel);
        }
    }
    // The row type, and whatever is declared with it.
    const oid = cat.lookupType([rel.schema, rel.name]);
    const type = oid == null ? undefined : cat.type(oid);
    if (type != null) {
        dropType(cat, type, cascade, what);
    }
}

/** A view, materialized view or CREATE TABLE AS: columns from the query, typed now. */
function defineView(
    cat: StaticCatalog,
    schema: string,
    name: string,
    kind: Relation['kind'],
    query: Node | undefined,
    aliases: string[],
    replacing?: Relation
): Relation {
    let typed;
    try {
        typed = new Inferrer(cat).query(query);
    } catch (e) {
        if (!(e instanceof GiveUp)) {
            // An SqlError: Postgres refuses the view as well (or this is a false error, to fix).
            throw e;
        }
        // Postgres may well accept what the static typer cannot follow: the statements that read
        // the view are for Postgres to answer.
        const reason = `${kind} ${name}: ${e.message}`;
        cat.warnings.push({
            message: `${reason}; statements that read it are not typed statically`
        });
        const rel: Relation = {
            schema,
            name,
            kind,
            columns: [],
            keys: [],
            foreignKeys: [],
            dependsOn: [],
            untyped: reason
        };
        cat.relations.set(`${schema}.${name}`, rel);
        return rel;
    }
    const seen = new Set<string>();
    const columns: Column[] = typed.cols.map((c, i) => {
        const colName = aliases[i] ?? c.name;
        if (seen.has(colName)) {
            throw new SqlError(`column "${colName}" specified more than once`);
        }
        seen.add(colName);
        return {
            name: colName,
            type: c.type,
            notNull: !c.nullable,
            hasDefault: false
        };
    });
    if (replacing != null && replacing.untyped == null) {
        // CREATE OR REPLACE VIEW keeps the columns there are, and may add more after them.
        if (columns.length < replacing.columns.length) {
            throw new SqlError('cannot drop columns from view');
        }
        for (const [i, old] of replacing.columns.entries()) {
            const now = columns[i];
            if (now == null) {
                continue;
            }
            if (now.name !== old.name) {
                throw new SqlError(
                    `cannot change name of view column "${old.name}" to "${now.name}"`
                );
            }
            if (now.type !== old.type) {
                throw new SqlError(
                    `cannot change data type of view column "${old.name}" from ${displayType(cat, old.type)} to ${displayType(cat, now.type)}`
                );
            }
        }
    } else if (replacing == null) {
        newTypeName(cat, schema, name);
    }
    const rel: Relation = {
        schema,
        name,
        kind,
        columns,
        keys: [],
        foreignKeys: [],
        dependsOn: [...typed.reads].map(r => `${r.schema}.${r.name}`),
        ...(kind !== 'table' &&
            query != null && {
                definition: { query, aliases, searchPath: [...cat.searchPath] }
            })
    };
    cat.relations.set(`${schema}.${name}`, rel);
    rowType(cat, rel);
    return rel;
}

function createFunction(
    cat: StaticCatalog,
    b: Body<'CreateFunctionStmt'>
): void {
    if (b.is_procedure) {
        return;
    }
    try {
        followFunction(cat, b);
    } catch (e) {
        if (e instanceof GiveUp) {
            // A signature that isn't followed, as one with %TYPE: a call of the name gives up
            cat.skip(namesOf(cat, b.funcname).name);
        }
        throw e;
    }
}

/** CREATE FUNCTION, as the catalog records it: its arguments, defaults and result. */
function followFunction(
    cat: StaticCatalog,
    b: Body<'CreateFunctionStmt'>
): void {
    const { schema, name } = namesOf(cat, b.funcname);
    const params = (b.parameters ?? []).map(
        x => get(x, 'FunctionParameter') ?? {}
    );
    const args: number[] = [];
    const argnames: string[] = [];
    const out: Array<{ name: string; type: number }> = [];
    let variadic = 0;
    let ndefaults = 0;
    let returnsTable = false;
    for (const p of params) {
        const type = resolveTypeName(cat, p.argType);
        const mode = p.mode ?? 'FUNC_PARAM_IN';
        if (mode === 'FUNC_PARAM_OUT' || mode === 'FUNC_PARAM_TABLE') {
            out.push({ name: p.name ?? '', type });
            returnsTable ||= mode === 'FUNC_PARAM_TABLE';
            continue;
        }
        args.push(type);
        argnames.push(p.name ?? '');
        if (mode === 'FUNC_PARAM_INOUT') {
            out.push({ name: p.name ?? '', type });
        }
        if (mode === 'FUNC_PARAM_VARIADIC') {
            variadic = cat.elementOf(type);
        }
        if (p.defexpr != null) {
            ndefaults++;
        }
    }
    const options = new Map(
        (b.options ?? []).map(o => {
            const def = get(o, 'DefElem');
            return [def?.defname ?? '', def?.arg] as const;
        })
    );
    const strict = get(options.get('strict'), 'Boolean')?.boolval === true;
    const window = options.has('window');
    let ret = b.returnType
        ? resolveTypeName(cat, b.returnType)
        : out.length === 1
          ? (out[0]?.type ?? 0)
          : (cat.lookupType(['record']) ?? 0);
    if (out.length === 1 && !returnsTable) {
        ret = out[0]?.type ?? ret;
    }
    const retset = b.returnType?.setof === true || returnsTable;
    const existing = cat.findProc(schema, name, args);
    if (existing != null) {
        if (!b.replace) {
            throw new SqlError(
                `function "${name}" already exists with same argument types`
            );
        }
        if (existing.ret !== ret || existing.retset !== retset) {
            throw new SqlError(
                'cannot change return type of existing function'
            );
        }
    }
    cat.addProc(
        {
            name,
            schema,
            args,
            ret,
            retset,
            strict,
            kind: window ? 'w' : 'f',
            variadic,
            ndefaults,
            ndirect: 0,
            ...(argnames.some(n => n !== '') && { argnames }),
            ...((out.length > 1 || returnsTable) && { out }),
            ...(out.length === 1 &&
                !returnsTable &&
                out[0]?.name !== '' && { outName: out[0]?.name })
        },
        b.replace === true
    );
}
