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
