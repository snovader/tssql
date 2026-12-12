// Runs the static typer and PGlite over the corpus and prints every disagreement, then the
// agreement counts by kind, as markdown.
//
//   node packages/typer/scripts/report.ts [--all] [suite... | ddl]
import { scenarios } from '../test/corpus/ddl/scenarios.ts';
import { suites } from '../test/corpus/index.ts';
import { runScenario } from '../test/ddl.ts';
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
    nullWrong: 0,
    ran: 0,
    unsound: 0,
    jsonValues: 0
};
for (const suite of suites) {
    if (only.length > 0 && !only.includes(suite.name)) {
        continue;
    }
    const { schema, outcomes } = await runSuite(suite);
    console.log(`\n## ${suite.name} (${outcomes.length})\n`);
    for (const w of schema.warnings) {
        console.log(
            `- schema warning: ${w.file == null ? '' : `${w.file}: `}${w.message}`
        );
    }
    for (const o of outcomes) {
        totals.statements++;
        const d = o.difference;
        if (d == null) {
            totals.agree++;
        } else {
            totals[d.kind]++;
        }
        if (o.case.nullable != null && o.static.kind === 'typed') {
            totals.nullJudged++;
            if (o.wrongNulls.length > 0) {
                totals.nullWrong++;
            }
        }
        totals.jsonValues += o.jsonChecked;
        if (o.ran) {
            totals.ran++;
            if (o.unsound.length > 0) {
                totals.unsound++;
            }
        }
        if (
            !all &&
            d == null &&
            o.wrongNulls.length === 0 &&
            o.unsound.length === 0
        ) {
            continue;
        }
        console.log(`- \`${o.case.sql}\`${d ? ` **${d.kind}**` : ''}`);
        console.log(`  - static: ${short(o.static)}`);
        console.log(`  - postgres: ${short(o.postgres)}`);
        if (d) {
            console.log(`  - ${d.detail}`);
        }
        for (const u of o.unsound) {
            console.log(`  - UNSOUND when run: ${u}`);
        }
        if (o.wrongNulls.length > 0) {
            console.log(
                `  - nullability wrong for: ${o.wrongNulls.join(', ')}`
            );
        }
    }
}
console.log(`\n${JSON.stringify(totals)}`);

if (only.length === 0 || only.includes('ddl')) {
    const ddl: Record<string, number> = { scenarios: 0, checks: 0, agree: 0 };
    console.log(`\n## DDL scenarios (${scenarios.length})\n`);
    for (const scenario of scenarios) {
        const run = await runScenario(scenario);
        ddl.scenarios = (ddl.scenarios ?? 0) + 1;
        ddl.checks = (ddl.checks ?? 0) + run.checks;
        ddl.agree = (ddl.agree ?? 0) + (run.differences.length === 0 ? 1 : 0);
        for (const d of run.differences) {
            ddl[d.kind] = (ddl[d.kind] ?? 0) + 1;
            console.log(
                `- ${scenario.name}: **${d.kind}**${d.sql == null ? '' : ` \`${d.sql}\``}: ${d.detail}`
            );
        }
    }
    console.log(`\n${JSON.stringify(ddl)}`);
}
