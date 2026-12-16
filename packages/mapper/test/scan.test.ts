// What `scan` finds in a .tssql file: the sql`` templates, what each `${}` in
// them is, and the variants that they render to
import { describe, expect, it } from 'hypotes';
import { scan, type Scan, type Slot, type Template } from '../source/scan.ts';
import { choicesOf, paths, render, type Variant } from '../source/variants.ts';
import { independentChoices, nestedChoices } from './helpers.ts';

const src = (body: string): string => `import { sql } from "tssql";\n${body}`;

function scanned(source: string, modules = ['tssql']): Scan {
    const result = scan(source, modules);
    if (!result) {
        throw new Error('the source did not parse');
    }
    return result;
}

const kinds = (source: string, root = 0): Array<Slot['kind']> =>
    scanned(source).roots[root]?.slots.map(s => s.kind) ?? [];

/** The last statement of a source, which the examples write after their fragments */
function lastRoot(source: string): Template {
    const root = scanned(source).roots.at(-1);
    if (!root) {
        throw new Error('no statement');
    }
    return root;
}

function variantsOf(root: Template, source: string, limit = 64): Variant[] {
    const found = paths(root, limit);
    if (!found) {
        throw new Error(`more than ${limit} variants`);
    }
    return found.map(path => render(root, source, path));
}

/** The variants' texts, whitespace collapsed */
const textsOf = (source: string, limit = 64): string[] =>
    variantsOf(lastRoot(source), source, limit).map(v => v.text.replaceAll(/\s+/g, ' ').trim());

/** "a=0 b=1" for a variant that meets the choices `a`, then `b`, and takes the first arm of `a` */
const picksOf = (variant: Variant, source: string): string =>
    [...variant.picks]
        .map(([c, arm]) => `${source.slice(c.test.start, c.test.end)}=${arm}`)
        .join(' ');

it('finds nothing without an import of the tag', () => {
    expect(scanned('const q = sql`select 1`;').roots).toEqual([]);
    expect(scanned('import type { sql } from "tssql";\nconst q = sql`select 1`;').roots).toEqual(
        []
    );
});

it("follows the tag's local name and the configured modules", () => {
    const { roots } = scanned('import { sql as q } from "my-db";\nq`select 1`;', ['my-db']);
    expect(roots).toHaveLength(1);
    expect(roots.at(0)?.local).toBe('q');
});

it('classifies each interpolation', () => {
    const source = src(`
            const active = sql.fragment\`deleted_at is null\`;
            export const q = (id: number, all: boolean) => sql\`select * from users where id = \${id} and \${active} \${all ? sql\`\` : sql\`and admin\`}\`;
        `);
    expect(kinds(source)).toEqual(['value', 'fragment', 'choice']);
});

it("doesn't take inline fragments for statements, but takes a value's sql``", () => {
    const source = src('sql`select ${f(sql`select 2`)} ${sql`and x`}`;');
    const { roots } = scanned(source);
    expect(roots).toHaveLength(2);
    const second = roots.at(1);
    expect(second && source.slice(second.node.start, second.node.end)).toBe('sql`select 2`');
});

it('takes a const query interpolated as a subquery for a statement too', () => {
    const source = src(
        'const sub = sql`select author_id from posts`;\nsql`select * from users where id in (${sub})`;'
    );
    const { roots } = scanned(source);
    expect(roots).toHaveLength(2);
    expect(roots.at(1)?.slots[0]?.kind).toBe('fragment');
});

it("doesn't resolve a const declared twice", () => {
    const source = src(
        '{ const f = sql.fragment`a`; }\n{ const f = sql.fragment`b`; }\nsql`select ${f}`;'
    );
    expect(kinds(source)).toEqual(['value']);
});

it('takes a name a parameter or a closer declaration shadows for a value', () => {
    const fragment = 'const where = sql.fragment`id = 1`;\n';
    const shadowed = [
        'export const f = (where: number) => sql`select ${where}`;',
        'export function f({ where }: { where: number }) { return sql`select ${where}`; }',
        'export function f(...[where]: number[]) { return sql`select ${where}`; }',
        '{ let where = 1; sql`select ${where}`; }',
        'function f() { if (x) { var where = 1; } return sql`select ${where}`; }',
        'try {} catch (where) { sql`select ${where}`; }',
        'for (const where of xs) sql`select ${where}`;',
        '(function where() { return sql`select ${where}`; })();',
        'class C { constructor(private where: number) { sql`select ${where}`; } }'
    ];
    for (const body of shadowed) {
        expect(kinds(src(fragment + body))).toEqual(['value']);
    }
    // Still a fragment where the closest declaration is one
    expect(kinds(src(fragment + 'export const f = (id: number) => sql`select ${where}`;'))).toEqual(
        ['fragment']
    );
    expect(
        kinds(
            src(
                'const where = 1;\nfunction f() { const where = sql.fragment`id = 1`; return sql`select ${where}`; }'
            )
        )
    ).toEqual(['fragment']);
});

it("doesn't take a parameter or a variable that shadows the tag for the tag", () => {
    expect(scanned(src('export const f = (sql: Function) => sql`select 1`;')).roots).toEqual([]);
    expect(
        scanned(src('function f() { const sql = String.raw; return sql`select 1`; }')).roots
    ).toEqual([]);
    // A fragment made with the shadowing name is no fragment either
    expect(
        kinds(
            src(
                'function f(sql: any) { const w = sql.fragment`x`; return w; }\nconst w = 1;\nsql`select ${w}`;'
            )
        )
    ).toEqual(['value']);
    expect(
        kinds(
            src(
                'function f(sql: any) { const w = sql.fragment`x`; return tssql`select ${w}`; }'
            ).replace('{ sql }', '{ sql as tssql }')
        )
    ).toEqual(['value']);
});

it("doesn't take a query inline in a fragment for a statement", () => {
    const source = src(
        'const written = sql.fragment`exists (${sql`select 1 from posts p where p.author_id = users.id`})`;\n' +
            'const unused = sql.fragment`${c ? sql`and a` : sql``}`;\n' +
            'sql`select id from users where ${written}`;'
    );
    const { roots } = scanned(source);
    expect(roots).toHaveLength(1);
    const root = roots.at(0);
    if (!root) {
        throw new Error('no statement');
    }
    expect(variantsOf(root, source).map(v => v.text)).toEqual([
        'select id from users where exists (select 1 from posts p where p.author_id = users.id)'
    ]);
});

it('notes explicit type arguments', () => {
    expect(scanned(src('sql<{ a: 1 }>`select 1 as a`;')).roots.at(0)?.typed).toBe(true);
});

it('renders every combination of choices, with a map back to the file', () => {
    const source = src(
        'sql`select * from t where a = ${x} ${c ? sql`and b = ${y}` : sql``} order by \\`id\\``;'
    );
    const root = scanned(source).roots.at(0);
    if (!root) {
        throw new Error('no statement');
    }
    const all = variantsOf(root, source);
    expect(all.map(v => v.text)).toEqual([
        'select * from t where a = $1 and b = $2 order by `id`',
        'select * from t where a = $1  order by `id`'
    ]);
    const v = render(root, source, all[0]?.picks ?? new Map());
    const index = v.text.indexOf('b =');
    const segment = v.segments.find(s => index >= s.at && index < s.at + s.length);
    const orig = (segment?.orig ?? 0) + (index - (segment?.at ?? 0));
    expect(source.slice(orig, orig + 3)).toBe('b =');
    expect(v.values.map(s => source.slice(s.node.start, s.node.end)).join()).toBe('x,y');
});

/**
 * The mapper's earlier enumeration, as the oracle of the order of `paths`: every combination
 * of every choice, the first of `choicesOf` the lowest bit, and each path where it first comes up
 */
function everyCombination(root: Template, source: string): Variant[] {
    const choices = choicesOf(root);
    const seen = new Set<string>();
    const out: Variant[] = [];
    for (let n = 0; n < 2 ** choices.length; n++) {
        const variant = render(
            root,
            source,
            new Map(choices.map((c, i) => [c, ((n >> i) & 1) as 0 | 1]))
        );
        const path = picksOf(variant, source);
        if (!seen.has(path)) {
            seen.add(path);
            out.push(variant);
        }
    }
    return out;
}

describe('variants', () => {
    it('meets only the choices in the arms that a path takes', () => {
        expect(textsOf(src(nestedChoices(6)))).toEqual([
            'select 6',
            'select 0',
            'select 1',
            'select 2',
            'select 3',
            'select 4',
            'select 5'
        ]);
        // 128 combinations, but 8 paths
        expect(textsOf(src(nestedChoices(7)))).toHaveLength(8);
    });

    it('counts the combinations of choices that are all met', () => {
        expect(textsOf(src(independentChoices(6)))).toHaveLength(64);
        const seven = src(independentChoices(7));
        expect(paths(lastRoot(seven), 64)).toBeUndefined();
        expect(textsOf(seven, 128)).toHaveLength(128);
    });

    it('stops at the path after the limit', () => {
        const source = src(nestedChoices(6));
        expect(textsOf(source, 7)).toHaveLength(7);
        expect(paths(lastRoot(source), 6)).toBeUndefined();
        expect(paths(lastRoot(source), 1)).toBeUndefined();
        expect(textsOf(src('sql`select 1`;'), 1)).toEqual(['select 1']);
    });

    it('takes one arm of a choice in a fragment used twice, and either arm of two choices written alike', () => {
        const shared = src(
            'const f = sql.fragment`${c ? sql`a` : sql`b`}`;\nsql`select ${f}, ${f}`;'
        );
        expect(textsOf(shared)).toEqual(['select a, a', 'select b, b']);

        const alike = src('sql`select ${c ? sql`a` : sql`b`}, ${c ? sql`a` : sql`b`}`;');
        expect(textsOf(alike)).toEqual([
            'select a, a',
            'select b, a',
            'select a, b',
            'select b, b'
        ]);
    });

    it('counts through a fragment used many times as through one use', () => {
        // f24 uses f0, and its choice, 2 ** 24 times. A count that went through each use took 4 s
        // for the first statement's 4 paths, on Node 26.15, and would take minutes for the
        // second's. Rendering a variant still goes through every use.
        const fragments = ['const f0 = sql.fragment`${c ? sql`a` : sql`b`}`;'];
        for (let i = 1; i <= 24; i++) {
            fragments.push(`const f${i} = sql.fragment\`\${f${i - 1}} \${f${i - 1}}\`;`);
        }
        const statement = (choices: string): string =>
            src(`${fragments.join('\n')}\nsql\`select \${f24} ${choices}\`;`);

        const one = statement('${d ? sql`d1` : sql`d2`}');
        expect(paths(lastRoot(one), 64)).toHaveLength(4);
        const many = statement(independentChoices(6).slice('sql`select 1 where true '.length, -2));
        expect(paths(lastRoot(many), 64)).toBeUndefined();
        expect(paths(lastRoot(many), 128)).toHaveLength(128);
    });

    it('keeps two paths whose SQL is the same, each mapped to its own arm', () => {
        const source = src('sql`select ${c ? sql`x` : sql`x`}`;');
        const [first, second] = variantsOf(lastRoot(source), source);
        expect([first?.text, second?.text]).toEqual(['select x', 'select x']);
        const origin = (v: Variant | undefined): number => v?.segments.at(-1)?.orig ?? -1;
        expect(origin(first)).toBe(source.indexOf('x'));
        expect(origin(second)).toBe(source.lastIndexOf('x'));
    });

    it('names only the choices that a variant meets', () => {
        const source = src(nestedChoices(2));
        expect(variantsOf(lastRoot(source), source).map(v => picksOf(v, source))).toEqual([
            'c0=0 c1=0',
            'c0=1',
            'c0=0 c1=1'
        ]);
    });

    it('numbers the values of each path from $1, in the order of its text', () => {
        const source = src(
            'sql`select ${a} ${c ? sql`, ${b}` : sql``} ${d ? sql`, ${e}` : sql`, ${g}`}`;'
        );
        const written = variantsOf(lastRoot(source), source).map(v => [
            v.text.replaceAll(/\s+/g, ' ').trim(),
            v.values.map(s => source.slice(s.node.start, s.node.end)).join()
        ]);
        expect(written).toEqual([
            ['select $1 , $2 , $3', 'a,b,e'],
            ['select $1 , $2', 'a,e'],
            ['select $1 , $2 , $3', 'a,b,g'],
            ['select $1 , $2', 'a,g']
        ]);
    });

    it('comes in the order in which the earlier enumeration first reached each path', () => {
        const examples = [
            nestedChoices(3),
            independentChoices(3),
            // Reached through either of two choices, which the earlier order put the other way
            'const f = sql.fragment`v = ${v}`;\nsql`select 1 where ${a ? sql`p` : f} and ${b ? sql`q` : f}`;',
            // A choice in a fragment that a choice's arm and a later choice share
            'const g = sql.fragment`${c ? sql`c1` : sql`c2 ${d ? sql`d1` : sql`d2`}`}`;\n' +
                'sql`select ${a ? g : sql`a2`} ${e ? sql`e1 ${g}` : sql`e2`}`;',
            // Met first through a later slot than the one that choicesOf found it in
            'const h = sql.fragment`${c ? sql`c1` : sql`c2`}`;\n' +
                'sql`select ${a ? sql`a1` : h} ${h} ${b ? sql`b1 ${h}` : sql`b2`}`;'
        ];
        for (const body of examples) {
            const source = src(body);
            const root = lastRoot(source);
            const described = (vs: Variant[]): string[] =>
                vs.map(v => `${v.text} | ${picksOf(v, source)}`);
            expect(described(variantsOf(root, source))).toEqual(
                described(everyCombination(root, source))
            );
        }
    });
});
