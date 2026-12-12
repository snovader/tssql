import oxlint from '@snovader/oxc-config/oxlint';
import hypotes from '@snovader/oxc-config/oxlint/hypotes';
import { defineConfig } from 'oxlint';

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
        // Projects that the tests build and run, outside the TypeScript
        // project that gives the type-aware rules their types: some have
        // errors on purpose, and the rules can't run their content mappers
        'packages/*/test/fixtures',
        // A project that types its .tssql files with the content mapper:
        // its tsconfig.json names the mapper, which the type-aware rules
        // refuse, since they can't pass --runExternalCode
        'examples/*'
    ]
});
