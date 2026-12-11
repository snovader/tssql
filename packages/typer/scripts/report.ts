// Runs the static typer and PGlite over the corpus and prints every disagreement, then the
// agreement counts by kind, as markdown.
//
//   node packages/typer/scripts/report.ts [--all] [suite...]
import { pendingSuites, suites } from '../test/corpus/index.ts';
import { runSuite, short } from '../test/oracle.ts';

const args = process.argv.slice(2);
const all = args.includes('--all');
const only = args.filter(a => !a.startsWith('--'));
const totals = {
    statements: 0,
    agree: 0,
    'false-error': 0,
    'missed-error': 0,
    'wrong-type': 0,
    'gave-up': 0,
    'error-message': 0,
    nullJudged: 0,
    nullWrong: 0
};
for (const suite of [...suites, ...pendingSuites]) {
    if (only.length > 0 && !only.includes(suite.name)) {
        continue;
    }
    const { schema, outcomes } = await runSuite(suite);
    console.log(`\n## ${suite.name} (${outcomes.length})\n`);
    for (const w of schema.warnings) {
        console.log(
            `- schema warning: ${w.file === undefined ? '' : `${w.file}: `}${w.message}`
        );
    }
    for (const o of outcomes) {
        totals.statements++;
        const d = o.difference;
        if (d === undefined) {
            totals.agree++;
        } else {
            totals[d.kind]++;
        }
        if (o.case.nullable !== undefined && o.static.kind === 'typed') {
            totals.nullJudged++;
            if (o.wrongNulls.length > 0) {
                totals.nullWrong++;
            }
        }
        if (!all && d === undefined && o.wrongNulls.length === 0) {
            continue;
        }
        console.log(`- \`${o.case.sql}\`${d ? ` **${d.kind}**` : ''}`);
        console.log(`  - static: ${short(o.static)}`);
        console.log(`  - postgres: ${short(o.postgres)}`);
        if (d) {
            console.log(`  - ${d.detail}`);
        }
        if (o.wrongNulls.length > 0) {
            console.log(
                `  - nullability wrong for: ${o.wrongNulls.join(', ')}`
            );
        }
    }
}
console.log(`\n${JSON.stringify(totals)}`);
