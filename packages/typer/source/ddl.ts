// Schema files as a StaticCatalog: each DDL statement is applied in order, as Postgres would run
// them. Files are applied in the order given (a migrations directory sorted by name is a list of
// files in order).
//
// Views and materialized views are typed when they are created, by inferring their query against
// the catalog as it stands at that point: that is Postgres' own semantics (a view's `*` is
// expanded at CREATE VIEW, later ALTER TABLE ADD COLUMN does not reach it), and because Postgres
// refuses a view over something that does not exist yet, statement order is dependency order.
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
    type Relation,
    type StaticCatalog
} from './catalog.ts';
import { resolveTypeName, Inferrer } from './infer.ts';

/** A schema file Postgres would refuse, or one the static catalog cannot follow. */
export class SchemaError extends Error {
    /** The file, as the caller named it. */
    readonly file: string | undefined;
    /** Where in the file: 1-based, in characters. */
    readonly position: number | undefined;

    constructor(message: string, file?: string, position?: number) {
        super(file === undefined ? message : `${file}: ${message}`);
        this.file = file;
        this.position = position;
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
            at === undefined ? undefined : at + 1
        );
    }
    for (const s of stmts) {
        try {
            apply(cat, s.stmt);
        } catch (e) {
            if (e instanceof GiveUp) {
                cat.warnings.push({
                    ...(file !== undefined && { file }),
                    message: e.message
                });
            } else if (e instanceof SqlError) {
                // The parser's locations are offsets in the whole file.
                const at = e.location ?? s.stmt_location ?? 0;
                throw new SchemaError(e.message, file, charPosition(sql, at));
            } else {
                throw e;
            }
        }
    }
}

function charPosition(text: string, byteOffset: number): number {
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
        schema: rv?.schemaname ?? cat.creationSchema,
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
    if (rel === undefined) {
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
    'CreatePolicyStmt',
    'AlterPolicyStmt',
    'CreateTrigStmt',
    'CreateEventTrigStmt',
    'CreateSeqStmt',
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
    'CreatePublicationStmt',
    'AlterDomainStmt'
]);

/** SET search_path: a session's for good, a SET LOCAL's until the transaction ends. */
function setSearchPath(
    cat: StaticCatalog,
    names: string[],
    local: boolean
): void {
    const path = names
        .map(n => n.trim().replace(/^"(.*)"$/su, '$1'))
        .filter(n => n !== '' && n !== 'pg_catalog' && n !== '$user');
    if (local) {
        if (!cat.inTransaction) {
            // Outside a transaction block, SET LOCAL does nothing.
            return;
        }
        cat.sessionPath ??= cat.searchPath;
    } else if (cat.sessionPath !== undefined) {
        cat.sessionPath = path;
    }
    cat.searchPath = path;
}

/** `SELECT set_config('search_path', value, is_local)` alone: the path it sets. */
function setConfigPath(s: Body<'SelectStmt'>): [string[], boolean] | undefined {
    const targets = s.targetList ?? [];
    const call = get(get(targets[0], 'ResTarget')?.val, 'FuncCall');
    if (
        targets.length !== 1 ||
        s.fromClause !== undefined ||
        call === undefined ||
        strs(call.funcname).at(-1) !== 'set_config'
    ) {
        return undefined;
    }
    const [name, value, local] = (call.args ?? []).map(a => get(a, 'A_Const'));
    if (name?.sval?.sval !== 'search_path' || value?.sval === undefined) {
        return undefined;
    }
    return [
        (value.sval.sval ?? '').split(','),
        local?.boolval?.boolval === true
    ];
}

function apply(cat: StaticCatalog, stmt: Node | undefined): void {
    const config = get(stmt, 'SelectStmt');
    const set = config === undefined ? undefined : setConfigPath(config);
    if (set !== undefined) {
        // pg_dump's SELECT pg_catalog.set_config('search_path', '', false);
        setSearchPath(cat, set[0], set[1]);
        return;
    }
    const kind = kindOf(stmt);
    if (kind !== undefined && ignored.has(kind)) {
        return;
    }
    const b = stmt;
    if (b === undefined) {
        return;
    }
    if ('CreateSchemaStmt' in b) {
        cat.schemas.add(b.CreateSchemaStmt.schemaname ?? '');
        for (const e of b.CreateSchemaStmt.schemaElts ?? []) {
            apply(cat, e);
        }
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
            cat.inTransaction = true;
        } else if (
            kind === 'TRANS_STMT_COMMIT' ||
            kind === 'TRANS_STMT_ROLLBACK'
        ) {
            cat.inTransaction = false;
            if (cat.sessionPath !== undefined) {
                cat.searchPath = cat.sessionPath;
                cat.sessionPath = undefined;
            }
        }
    } else if ('CreateExtensionStmt' in b) {
        const name = b.CreateExtensionStmt.extname ?? '';
        cat.extensions.add(name);
        cat.warnings.push({
            message: `extension "${name}": its types, functions and operators are unknown to the static catalog`
        });
    } else if ('CreateEnumStmt' in b) {
        const { schema, name } = namesOf(cat, b.CreateEnumStmt.typeName);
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
    } else if ('IndexStmt' in b) {
        uniqueIndex(cat, b.IndexStmt);
    } else if ('ViewStmt' in b) {
        const v = b.ViewStmt;
        const { schema, name } = qualified(cat, v.view);
        if (cat.relations.has(`${schema}.${name}`) && v.replace !== true) {
            throw new SqlError(`relation "${name}" already exists`);
        }
        if (kindOf(v.query) !== 'SelectStmt') {
            throw new GiveUp(`view ${name}: not a SELECT`);
        }
        defineView(cat, schema, name, 'view', v.query, strs(v.aliases));
    } else if ('CreateTableAsStmt' in b) {
        createTableAs(cat, b.CreateTableAsStmt);
    } else if ('CreateFunctionStmt' in b) {
        createFunction(cat, b.CreateFunctionStmt);
    } else if ('DoStmt' in b) {
        cat.warnings.push({
            message:
                'a DO block: whatever DDL it runs is invisible to the static catalog'
        });
    } else {
        cat.warnings.push({ message: `${kind} is not modelled` });
    }
}

function alterEnum(cat: StaticCatalog, a: Body<'AlterEnumStmt'>): void {
    const names = strs(a.typeName);
    const oid = cat.lookupType(names);
    const t = oid === undefined ? undefined : cat.type(oid);
    if (t === undefined) {
        throw new SqlError(`type "${names.join('.')}" does not exist`);
    }
    const newVal = a.newVal ?? '';
    if (a.oldVal !== undefined) {
        t.labels = t.labels.map(l => (l === a.oldVal ? newVal : l));
    } else if (!(a.skipIfNewValExists === true && t.labels.includes(newVal))) {
        const at =
            a.newValNeighbor === undefined
                ? t.labels.length
                : t.labels.indexOf(a.newValNeighbor) +
                  (a.newValIsAfter === true ? 1 : 0);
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
    if (subtype === undefined) {
        throw new SqlError('type attribute "subtype" is required');
    }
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

function uniqueIndex(cat: StaticCatalog, ix: Body<'IndexStmt'>): void {
    if (ix.unique !== true || ix.whereClause !== undefined) {
        return;
    }
    const rel = findRelationIfAny(cat, ix.relation);
    const cols = (ix.indexParams ?? []).map(p => get(p, 'IndexElem')?.name);
    if (rel !== undefined && cols.every(c => c !== undefined)) {
        rel.keys.push({
            name: ix.idxname ?? `${rel.name}_${cols.join('_')}_idx`,
            columns: cols,
            primary: false
        });
    }
}

function createTableAs(cat: StaticCatalog, c: Body<'CreateTableAsStmt'>): void {
    const { schema, name } = qualified(cat, c.into?.rel);
    if (cat.relations.has(`${schema}.${name}`)) {
        if (c.if_not_exists === true) {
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
        if (expr === undefined || c.notNull) {
            continue;
        }
        try {
            if (!new Inferrer(cat).rowExpression(rel, expr).nullable) {
                c.notNull = true;
            }
        } catch {
            // Not followed: the column stays nullable.
        }
    }
}

interface ColumnDefinition {
    column: Column;
    primary: boolean;
    unique: boolean;
    fk?: { table: string; refColumns: string[] };
}

function columnDef(cat: StaticCatalog, d: Body<'ColumnDef'>): ColumnDefinition {
    const type = resolveTypeName(cat, d.typeName);
    const typeNames = strs(d.typeName?.names);
    const isSerial =
        typeNames.length === 1 &&
        /^(small|big)?serial[248]?$/u.test(typeNames[0] ?? '');
    const column: Column = {
        name: d.colname ?? '',
        type,
        notNull: d.is_not_null === true || isSerial,
        hasDefault: isSerial || d.raw_default !== undefined
    };
    let primary = false;
    let unique = false;
    let fk: { table: string; refColumns: string[] } | undefined;
    for (const c of d.constraints ?? []) {
        const con = get(c, 'Constraint');
        switch (con?.contype) {
            case 'CONSTR_NOTNULL':
                column.notNull = true;
                break;
            case 'CONSTR_NULL':
                column.notNull = false;
                break;
            case 'CONSTR_PRIMARY':
                primary = true;
                column.notNull = true;
                break;
            case 'CONSTR_UNIQUE':
                unique = true;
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
                if (con.raw_expr !== undefined) {
                    generatedExprs.set(column, con.raw_expr);
                }
                break;
            case 'CONSTR_FOREIGN':
                fk = {
                    table: con.pktable?.relname ?? '',
                    refColumns: strs(con.pk_attrs)
                };
                break;
            default:
                break;
        }
    }
    return { column, primary, unique, ...(fk && { fk }) };
}

function addColumnKeys(rel: Relation, def: ColumnDefinition): void {
    const { column, primary, unique, fk } = def;
    if (primary) {
        rel.keys.unshift({
            name: `${rel.name}_pkey`,
            columns: [column.name],
            primary: true
        });
    }
    if (unique) {
        rel.keys.push({
            name: `${rel.name}_${column.name}_key`,
            columns: [column.name],
            primary: false
        });
    }
    if (fk) {
        rel.foreignKeys.push({
            name: `${rel.name}_${column.name}_fkey`,
            columns: [column.name],
            ...fk
        });
    }
}

function createTable(cat: StaticCatalog, b: Body<'CreateStmt'>): void {
    const { schema, name } = qualified(cat, b.relation);
    const key = `${schema}.${name}`;
    if (cat.relations.has(key)) {
        if (b.if_not_exists === true) {
            return;
        }
        throw new SqlError(`relation "${name}" already exists`);
    }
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
    for (const parent of b.inhRelations ?? []) {
        const p = findRelation(cat, get(parent, 'RangeVar'));
        for (const c of p.columns) {
            rel.columns.push({ ...c });
        }
        if (b.partbound !== undefined) {
            rel.keys.push(...structuredClone(p.keys));
        }
    }
    if (b.ofTypename !== undefined) {
        const t = cat.type(resolveTypeName(cat, b.ofTypename));
        for (const c of t?.columns ?? []) {
            rel.columns.push({ ...c, notNull: false });
        }
    }
    for (const elt of b.tableElts ?? []) {
        if ('ColumnDef' in elt) {
            const def = columnDef(cat, elt.ColumnDef);
            const existing = rel.columns.find(c => c.name === def.column.name);
            if (existing === undefined) {
                rel.columns.push(def.column);
            } else if (def.column.notNull) {
                // In a partition, a column entry only adds constraints.
                existing.notNull = true;
            }
            addColumnKeys(rel, def);
        } else if ('Constraint' in elt) {
            tableConstraint(rel, elt.Constraint);
        } else if ('TableLikeClause' in elt) {
            const src = findRelation(cat, elt.TableLikeClause.relation);
            for (const c of src.columns) {
                const copy: Column = { ...c, identity: false };
                delete copy.generated;
                rel.columns.push(copy);
            }
        } else {
            throw new GiveUp(`table element ${kindOf(elt)}`);
        }
    }
    inferGenerated(cat, rel);
    cat.relations.set(key, rel);
    rowType(cat, rel);
}

/** Every table, view and materialized view is also a composite type of its row. */
function rowType(cat: StaticCatalog, rel: Relation): void {
    cat.dropType(rel.schema, rel.name);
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

function tableConstraint(rel: Relation, c: Body<'Constraint'>): void {
    const cols = strs(c.keys);
    switch (c.contype) {
        case 'CONSTR_PRIMARY':
            for (const n of cols) {
                const col = rel.columns.find(x => x.name === n);
                if (col === undefined) {
                    throw new SqlError(
                        `column "${n}" named in key does not exist`,
                        c.location
                    );
                }
                col.notNull = true;
            }
            rel.keys.unshift({
                name: c.conname ?? `${rel.name}_pkey`,
                columns: cols,
                primary: true
            });
            return;
        case 'CONSTR_UNIQUE':
            rel.keys.push({
                name: c.conname ?? `${rel.name}_${cols.join('_')}_key`,
                columns: cols,
                primary: false
            });
            return;
        case 'CONSTR_FOREIGN': {
            const fkCols = strs(c.fk_attrs);
            rel.foreignKeys.push({
                name: c.conname ?? `${rel.name}_${fkCols.join('_')}_fkey`,
                columns: fkCols,
                table: c.pktable?.relname ?? '',
                refColumns: strs(c.pk_attrs)
            });
            return;
        }
        case 'CONSTR_NOTNULL':
            // Postgres 18: ALTER TABLE ... ADD CONSTRAINT name NOT NULL col.
            for (const n of cols) {
                const col = rel.columns.find(x => x.name === n);
                if (col !== undefined) {
                    col.notNull = true;
                }
            }
            break;
        default:
            break;
    }
}

function alterTable(cat: StaticCatalog, b: Body<'AlterTableStmt'>): void {
    const rel =
        b.missing_ok === true
            ? findRelationIfAny(cat, b.relation)
            : findRelation(cat, b.relation);
    if (rel === undefined) {
        return;
    }
    try {
        for (const cmd of b.cmds ?? []) {
            alterCommand(cat, rel, get(cmd, 'AlterTableCmd') ?? {});
        }
    } finally {
        rowType(cat, rel);
    }
}

/** ALTER TABLE subcommands that change nothing the typer reads. */
const ignoredAlters = new Set([
    'AT_AddIndex',
    'AT_ValidateConstraint',
    'AT_ChangeOwner',
    'AT_EnableRowSecurity',
    'AT_DisableRowSecurity',
    'AT_ForceRowSecurity',
    'AT_NoForceRowSecurity',
    'AT_SetStatistics',
    'AT_SetStorage',
    'AT_SetCompression',
    'AT_EnableTrig',
    'AT_DisableTrig',
    'AT_EnableTrigAll',
    'AT_DisableTrigAll',
    'AT_ReplicaIdentity',
    'AT_ClusterOn',
    'AT_SetRelOptions',
    'AT_ResetRelOptions',
    'AT_AttachPartition',
    'AT_DetachPartition',
    'AT_SetLogged',
    'AT_SetUnLogged',
    'AT_SetIdentity',
    'AT_AlterConstraint'
]);

function alterCommand(
    cat: StaticCatalog,
    rel: Relation,
    c: Body<'AlterTableCmd'>
): void {
    const col = (): Column => {
        const found = rel.columns.find(x => x.name === c.name);
        if (found === undefined) {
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
                if (c.missing_ok === true) {
                    return;
                }
                throw new SqlError(
                    `column "${def.colname}" of relation "${rel.name}" already exists`
                );
            }
            const definition = columnDef(cat, def);
            rel.columns.push(definition.column);
            inferGenerated(cat, rel);
            addColumnKeys(rel, definition);
            return;
        }
        case 'AT_DropColumn':
            if (!rel.columns.some(x => x.name === c.name)) {
                if (c.missing_ok === true) {
                    return;
                }
                col();
            }
            // Postgres refuses only if a view uses this column; the static catalog does not track
            // columns, so it allows the drop and keeps the views' recorded columns.
            rel.columns = rel.columns.filter(x => x.name !== c.name);
            rel.keys = rel.keys.filter(k => !k.columns.includes(c.name ?? ''));
            return;
        case 'AT_SetNotNull':
            col().notNull = true;
            return;
        case 'AT_DropNotNull': {
            const x = col();
            x.notNull = false;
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
                if (g.generated !== undefined) {
                    g.notNull = false;
                }
            }
            return;
        }
        case 'AT_AlterColumnType':
            col().type = resolveTypeName(
                cat,
                get(c.def, 'ColumnDef')?.typeName
            );
            return;
        case 'AT_ColumnDefault':
            col().hasDefault = c.def !== undefined;
            return;
        case 'AT_AddIdentity': {
            const x = col();
            x.identity = true;
            x.notNull = true;
            return;
        }
        case 'AT_DropIdentity':
            col().identity = false;
            col().identityAlways = false;
            return;
        case 'AT_DropExpression':
            delete col().generated;
            return;
        case 'AT_AddConstraint':
            tableConstraint(rel, get(c.def, 'Constraint') ?? {});
            return;
        case 'AT_DropConstraint':
            rel.keys = rel.keys.filter(k => k.name !== c.name);
            rel.foreignKeys = rel.foreignKeys.filter(k => k.name !== c.name);
            return;
        default:
            if (!ignoredAlters.has(c.subtype ?? '')) {
                cat.warnings.push({
                    message: `ALTER TABLE ${rel.name}: ${c.subtype} is not modelled`
                });
            }
    }
}

function rename(cat: StaticCatalog, b: Body<'RenameStmt'>): void {
    const newname = b.newname ?? '';
    switch (b.renameType) {
        case 'OBJECT_TABLE':
        case 'OBJECT_VIEW':
        case 'OBJECT_MATVIEW': {
            const rel =
                b.missing_ok === true
                    ? findRelationIfAny(cat, b.relation)
                    : findRelation(cat, b.relation);
            if (rel === undefined) {
                return;
            }
            const old = `${rel.schema}.${rel.name}`;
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
            const rel =
                b.missing_ok === true
                    ? findRelationIfAny(cat, b.relation)
                    : findRelation(cat, b.relation);
            if (rel === undefined) {
                return;
            }
            const col = rel.columns.find(c => c.name === b.subname);
            if (col === undefined) {
                throw new SqlError(`column "${b.subname}" does not exist`);
            }
            col.name = newname;
            for (const k of [...rel.keys, ...rel.foreignKeys]) {
                k.columns = k.columns.map(n => (n === b.subname ? newname : n));
            }
            // A view keeps the column name it was created with.
            return;
        }
        case 'OBJECT_TABCONSTRAINT': {
            const rel = findRelationIfAny(cat, b.relation);
            for (const k of [
                ...(rel?.keys ?? []),
                ...(rel?.foreignKeys ?? [])
            ]) {
                if (k.name === b.subname) {
                    k.name = newname;
                }
            }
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
        default:
            cat.warnings.push({
                message: `RENAME ${b.renameType} is not modelled`
            });
    }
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
                if (rel === undefined) {
                    if (b.missing_ok === true) {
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
                              s => cat.lookupType([s, last]) !== undefined
                          ) ?? cat.creationSchema);
                if (!cat.dropType(schema, last) && b.missing_ok !== true) {
                    throw new SqlError(
                        `type "${names.join('.')}" does not exist`
                    );
                }
                break;
            }
            case 'OBJECT_FUNCTION':
            case 'OBJECT_PROCEDURE': {
                const ow = get(obj, 'ObjectWithArgs') ?? {};
                const { schema, name } = namesOf(cat, ow.objname);
                const args =
                    ow.args_unspecified === true
                        ? undefined
                        : (ow.objargs ?? []).map(t =>
                              resolveTypeName(cat, get(t, 'TypeName'))
                          );
                cat.dropProc(schema, name, args);
                break;
            }
            case 'OBJECT_SCHEMA': {
                const name = str(obj);
                for (const rel of cat.relations.values()) {
                    if (rel.schema === name) {
                        cat.relations.delete(`${rel.schema}.${rel.name}`);
                    }
                }
                cat.schemas.delete(name);
                break;
            }
            case 'OBJECT_EXTENSION':
                cat.extensions.delete(str(obj));
                break;
            case 'OBJECT_INDEX': {
                // A dropped unique index no longer makes a key.
                const names = strs(get(obj, 'List')?.items);
                const name = names.at(-1) ?? '';
                for (const rel of cat.relations.values()) {
                    if (names.length > 1 && rel.schema !== names.at(-2)) {
                        continue;
                    }
                    rel.keys = rel.keys.filter(k => k.name !== name);
                }
                break;
            }
            default:
                break;
        }
    }
}

function dropRelation(
    cat: StaticCatalog,
    rel: Relation,
    cascade: boolean
): void {
    const key = `${rel.schema}.${rel.name}`;
    const dependents = [...cat.relations.values()].filter(v =>
        v.dependsOn.includes(key)
    );
    if (dependents.length > 0 && !cascade) {
        throw new SqlError(
            `cannot drop ${rel.kind === 'table' ? 'table' : 'view'} ${rel.name} because other objects depend on it`
        );
    }
    for (const d of dependents) {
        dropRelation(cat, d, true);
    }
    cat.relations.delete(key);
    cat.dropType(rel.schema, rel.name);
}

/** A view, materialized view or CREATE TABLE AS: columns from the query, typed now. */
function defineView(
    cat: StaticCatalog,
    schema: string,
    name: string,
    kind: Relation['kind'],
    query: Node | undefined,
    aliases: string[]
): Relation {
    let typed;
    try {
        typed = new Inferrer(cat).query(query);
    } catch (e) {
        if (e instanceof SqlError) {
            // Postgres refuses the view as well (or this is a false error, to fix).
            throw new SqlError(`${kind} ${name}: ${e.message}`, e.location);
        }
        if (!(e instanceof GiveUp)) {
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
    const rel: Relation = {
        schema,
        name,
        kind,
        columns,
        keys: [],
        foreignKeys: [],
        dependsOn: [...typed.reads].map(r => `${r.schema}.${r.name}`)
    };
    cat.relations.set(`${schema}.${name}`, rel);
    rowType(cat, rel);
    return rel;
}

function createFunction(
    cat: StaticCatalog,
    b: Body<'CreateFunctionStmt'>
): void {
    if (b.is_procedure === true) {
        return;
    }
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
        if (p.defexpr !== undefined) {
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
    cat.addProc(
        {
            name,
            schema,
            args,
            ret,
            retset: b.returnType?.setof === true || returnsTable,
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
