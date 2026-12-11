import oxfmt from '@snovader/oxc-config/oxfmt';
import { defineConfig } from 'oxfmt';

export default defineConfig({
    ...oxfmt,
    ignorePatterns: [
        '.yarn',
        'packages/*/dist',
        // Yarn writes these in a format of its own
        '**/package.json'
    ],
    // The project's packages by the names that they export, after other
    // packages
    sortImports: { ...oxfmt.sortImports, internalPattern: ['tssql'] }
});
