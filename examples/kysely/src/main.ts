import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PGliteDialect } from "kysely";
import { execute } from "tssql/kysely";
import * as q from "./queries.tssql";

const pglite = new PGlite();
await pglite.exec(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
const db = new Kysely<Record<string, never>>({ dialect: new PGliteDialect({ pglite }) });

const [ada] = await execute(db, q.createUser("Ada", "ada@example.com"));
const [linus] = await execute(db, q.createUser("Linus", null));
await execute(db, q.createPost({ authorId: ada!.id, title: "Typed SQL in TypeScript", body: "Content mappers!", status: "published" }));
await execute(db, q.createPost({ authorId: ada!.id, title: "A draft", status: "draft" }));
await execute(db, q.createPost({ authorId: linus!.id, title: "SQL all the way down", status: "published" }));

for (const post of await execute(db, q.listPosts({ search: "sql", includeBody: true }))) {
  // `body` exists only on the variant that selects it.
  console.log(`${post.title} by ${post.author}`, "body" in post ? `: ${post.body ?? "(no body)"}` : "");
}

for (const author of await execute(db, q.authorsWithPostCounts())) {
  console.log(`${author.name}: ${author.posts} published, latest ${author.latest?.toISOString() ?? "never"}`);
}

const [found] = await execute(db, q.findUser({ email: "ada@example.com" }));
console.log("found", found?.name);

await db.destroy();
