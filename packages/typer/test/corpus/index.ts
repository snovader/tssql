// The corpus the static typer is checked against Postgres (PGlite) with: suites of statements,
// each over its schema files.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, type Case } from '../case.ts';
import { cases as blog } from './blog/cases.ts';
import { cases as json } from './json/cases.ts';
import { cases as keys } from './keys/cases.ts';
import { cases as kysely } from './kysely/cases.ts';
import { cases as landscape } from './landscape/cases.ts';
import { cases as nullability } from './nullability/cases.ts';
import { cases as shop } from './shop/cases.ts';
import { cases as grouping } from './shop/grouping.ts';
import { cases as probe } from './shop/probe.ts';
import { cases as typer } from './typer/cases.ts';

export interface Suite {
    name: string;
    files: string[];
    cases: Case[];
    /**
     * Rows for the schema, loaded into Postgres only. With it, every statement both typers accept
     * is run (and rolled back), to hold the static answer against what really comes back: a
     * column called NOT NULL must hold no NULL, and the row count must fit the cardinality.
     */
    seed?: string;
}

const here = fileURLToPath(new URL('.', import.meta.url));

/** The .sql files of a directory, in name order, as migrations are applied. */
function sqlFiles(dir: string): string[] {
    return readdirSync(dir)
        .filter(f => f.endsWith('.sql'))
        .toSorted()
        .map(f => join(dir, f));
}

const shopFiles = sqlFiles(join(here, 'shop', 'migrations'));

/** Statements from a JSON file of `{ sql, category?, note?, invalid?, args? }`. */
function jsonCases(file: string): Case[] {
    return (
        JSON.parse(readFileSync(file, 'utf8')) as Array<{
            sql: string;
            category?: string;
            note?: string;
            invalid?: boolean;
            args?: unknown[];
        }>
    ).map(c => {
        const made = q(
            c.sql,
            undefined,
            [c.category, c.note].filter(Boolean).join(': ')
        );
        if (c.invalid != null) {
            made.invalid = c.invalid;
        }
        if (c.args != null) {
            made.args = c.args;
        }
        return made;
    });
}

const heldout = jsonCases(join(here, 'shop', 'heldout.json'));

export const suites: Suite[] = [
    { name: 'blog', files: [join(here, 'blog', 'schema.sql')], cases: blog },
    {
        name: 'kysely',
        files: [join(here, 'kysely', 'schema.sql')],
        cases: kysely
    },
    { name: 'typer', files: [join(here, 'typer', 'schema.sql')], cases: typer },
    { name: 'shop', files: shopFiles, cases: shop },
    // Written by a separate agent from the schema files alone, without seeing the static typer.
    { name: 'held-out', files: shopFiles, cases: heldout },
    // The independent probe's failures against the spike, and their neighbours.
    { name: 'probe', files: shopFiles, cases: probe },
    // The nullability bugs other tools have documented.
    {
        name: 'landscape',
        files: [join(here, 'landscape', 'schema.sql')],
        cases: landscape
    },
    // Written independently of the typer, over the shop migrations, in the categories where the
    // probe's failures cluster.
    {
        name: 'long-tail',
        files: shopFiles,
        cases: jsonCases(join(here, 'shop', 'longtail.json'))
    },
    // Written independently of the typer, with a schema of its own: ranges, multiranges, arrays,
    // composites and domains over them.
    {
        name: 'bookings',
        files: [join(here, 'bookings', 'schema.sql')],
        cases: jsonCases(join(here, 'bookings', 'cases.json'))
    },
    // Written blind to the typer after the fixes, with a schema of its own (parcel logistics):
    // the held-out measure of the fixed typer.
    {
        name: 'parcels',
        files: [join(here, 'parcels', 'schema.sql')],
        cases: jsonCases(join(here, 'parcels', 'cases.json'))
    },
    // GROUP BY validity: valid grouped shapes and the errors.
    { name: 'grouping', files: shopFiles, cases: grouping },
    // The probe written after the review of the typer's first pull request, blind to the typer:
    // a clinic schema with seed rows, so that its statements are also run. The review's own
    // statements were not kept, so this stands in for them.
    {
        name: 'review',
        files: [join(here, 'review', 'schema.sql')],
        cases: jsonCases(join(here, 'review', 'cases.json')),
        seed: join(here, 'review', 'seed.sql')
    },
    // Triggers and rules that skip or change the rows a write returns, with seed rows that they
    // skip, so that each cardinality is held against the rows that come back.
    {
        name: 'triggers',
        files: [join(here, 'triggers', 'schema.sql')],
        cases: jsonCases(join(here, 'triggers', 'cases.json')),
        seed: join(here, 'triggers', 'seed.sql')
    },
    {
        name: 'review-extra',
        files: [join(here, 'review', 'schema.sql')],
        cases: jsonCases(join(here, 'review', 'cases-extra.json')),
        seed: join(here, 'review', 'seed.sql')
    },
    // Functions and operators of Postgres' own that are NULL for arguments that are not, and the
    // rows a write's RETURNING shows, with seed rows.
    {
        name: 'nullability',
        files: [join(here, 'nullability', 'schema.sql')],
        cases: nullability,
        seed: join(here, 'nullability', 'seed.sql')
    },
    // JSON built in statements, with seed rows: Postgres describes the values as json only, so
    // each value that comes back is held against the shape the static typer gives it.
    {
        name: 'json',
        files: [join(here, 'json', 'schema.sql')],
        cases: json,
        seed: join(here, 'json', 'seed.sql')
    },
    // Keys that pin a row, and DEFERRABLE keys and keys dropped by name, which don't: each
    // statement over one runs after a setup that breaks it, so that its cardinality is held
    // against two rows.
    {
        name: 'keys',
        files: [join(here, 'keys', 'schema.sql')],
        cases: keys,
        seed: join(here, 'keys', 'seed.sql')
    }
];

/** The shop schema's files, for tests of their own. */
export const shopSchema = shopFiles;
