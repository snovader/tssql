// The answers a typer keeps, by the statement's text: the mapper types a file again with every
// keystroke in an editor, and all but the statement being edited are texts it has seen. Each
// text typed along the way is a new one, so the cache is bounded, and drops the oldest. Every
// typer that asks a Postgres keeps its answers here, so that they keep as many, and forget alike
// what was no answer.
import type { Typing } from './typer.ts';

/** How many statements' answers a typer keeps. */
const cacheSize = 1000;

export class StatementCache {
    readonly #answers = new Map<string, Promise<Typing>>();

    /**
     * The answer kept for the statement, or else `type`'s, which is kept unless it rejects: a
     * failure to reach Postgres is not an answer about the statement. Each call gets its own
     * copy of the answer, which it may change.
     */
    async get(sql: string, type: () => Promise<Typing>): Promise<Typing> {
        let cached = this.#answers.get(sql);
        if (cached == null) {
            cached = type();
            this.#answers.set(sql, cached);
            if (this.#answers.size > cacheSize) {
                const oldest = this.#answers.keys().next().value;
                if (oldest != null) {
                    this.#answers.delete(oldest);
                }
            }
            cached.catch(() => this.#answers.delete(sql));
        }
        return structuredClone(await cached);
    }
}
