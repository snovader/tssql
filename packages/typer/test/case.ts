// A statement of the corpus, and, where the answer is not obvious, the truth about which of its
// columns can be NULL, written by hand.

export interface Case {
    sql: string;
    /** Exactly these columns can be NULL. */
    nullable?: string[];
    /** Exactly these parameters (1-based) are nullable. */
    nullableParams?: number[];
    /** Where the case comes from, or what it checks. */
    note?: string;
    /**
     * Whether its author expected Postgres to refuse the statement: written with the statement,
     * before it was run, and held against what Postgres says.
     */
    invalid?: boolean;
    /**
     * Whether its author expected Postgres' parser to refuse it, a syntax error, rather than the
     * analyzer: held against Postgres, as `invalid` is.
     */
    syntax?: boolean;
    /** Values for the statement's parameters, to run it against the suite's seed data. */
    args?: unknown[];
    /**
     * Statements run before it in its transaction, which is rolled back after it: rows that the
     * seed can't hold, such as rows that break a deferred key until the commit.
     */
    setup?: string;
    /**
     * The TypeScript each json column renders as for PGlite, written by hand: what the static
     * typer is meant to work out of the statement. The seed rows check that it holds.
     */
    json?: Record<string, string>;
}

/** A case, its whitespace collapsed as the mapper sends statements. */
export function q(sql: string, nullable?: string[], note?: string): Case {
    return {
        sql: sql.replaceAll(/\s+/g, ' ').trim(),
        ...(nullable && { nullable }),
        ...(note != null && { note })
    };
}

/**
 * Every variant of a statement with optional fragments: each fragment in or out, with `$n`
 * numbered in order of appearance, as the mapper expands sql`` templates. A fragment is written
 * `[...]`, a parameter `?`.
 */
export function variants(template: string): string[] {
    const parts = template.split(/(\[[^\]]*\])/);
    const optional = parts.filter(p => p.startsWith('['));
    const out: string[] = [];
    for (let mask = 0; mask < 2 ** optional.length; mask++) {
        let k = 0;
        let n = 0;
        const text = parts
            .map(p => {
                if (!p.startsWith('[')) {
                    return p;
                }
                const on = (mask >> k++) & 1;
                return on === 1 ? p.slice(1, -1) : '';
            })
            .join('')
            .replaceAll('?', () => `$${++n}`);
        out.push(text.replaceAll(/\s+/g, ' ').trim());
    }
    return out;
}
