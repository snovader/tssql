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
        // Projects of their own, with errors on purpose, whose content mappers
        // the type-aware rules can't run
        'packages/*/test/fixtures'
    ]
});
