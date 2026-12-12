import oxlint from '@snovader/oxc-config/oxlint';
import hypotes from '@snovader/oxc-config/oxlint/hypotes';
import { defineConfig } from 'oxlint';

// The type-aware rules run in tsrs-lint, which runs the content mappers that
// a tsconfig.json names only with TSRS_LINT_RUN_EXTERNAL_CODE=1: oxlint passes
// it no flags. The lint scripts set it, as the type check passes tsc
// --runExternalCode, so that examples/kysely gets the types of its .tssql
// files. Neither tool lints the .tssql files themselves yet.
export default defineConfig({
    // hypotes' rules see only the tests and assertions declared through
    // hypotes, so they apply to the test files alone
    extends: [oxlint, hypotes],
    ignorePatterns: [
        '.yarn',
        'packages/*/dist',
        // Scripts that a finding ran, kept as they were run: they import
        // packages that the workspace doesn't install
        'docs/research',
        // Projects that the tests build and run, whose code is the input that
        // a test needs: some have errors on purpose
        'packages/*/test/fixtures'
    ]
});
