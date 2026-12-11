import { describe, expect, it } from 'hypotes';
import { scan, type Scan, type Slot } from '../source/scan.ts';
import { render, variants } from '../source/variants.ts';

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

describe('scan', () => {
    it('finds nothing without an import of the tag', () => {
        expect(scanned('const q = sql`select 1`;').roots).toEqual([]);
        expect(
            scanned('import type { sql } from "tssql";\nconst q = sql`select 1`;').roots
        ).toEqual([]);
    });

    it("follows the tag's local name and the configured modules", () => {
        const { roots } = scanned('import { sql as q } from "my-db";\nq`select 1`;', ['my-db']);
        expect(roots).toHaveLength(1);
        expect(roots[0]?.local).toBe('q');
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
        expect(roots[1]?.slots[0]?.kind).toBe('fragment');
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
        expect(
            kinds(src(fragment + 'export const f = (id: number) => sql`select ${where}`;'))
        ).toEqual(['fragment']);
        expect(
            kinds(
                src(
                    'const where = 1;\nfunction f() { const where = sql.fragment`id = 1`; return sql`select ${where}`; }'
                )
            )
        ).toEqual(['fragment']);
    });

    it("doesn't take a parameter or a variable that shadows the tag for the tag", () => {
        expect(scanned(src('export const f = (sql: Function) => sql`select 1`;')).roots).toEqual(
            []
        );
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
        expect([...variants(root, source)].map(v => v.text)).toEqual([
            'select id from users where exists (select 1 from posts p where p.author_id = users.id)'
        ]);
    });

    it('notes explicit type arguments', () => {
        expect(scanned(src('sql<{ a: 1 }>`select 1 as a`;')).roots[0]?.typed).toBe(true);
    });

    it('renders every combination of choices, with a map back to the file', () => {
        const source = src(
            'sql`select * from t where a = ${x} ${c ? sql`and b = ${y}` : sql``} order by \\`id\\``;'
        );
        const root = scanned(source).roots.at(0);
        if (!root) {
            throw new Error('no statement');
        }
        const all = [...variants(root, source)];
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
});
