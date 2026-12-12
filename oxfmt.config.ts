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
    // A .tssql file is TypeScript under another name. oxfmt formats the
    // code around each sql`` template, and the expressions in its ${}, but
    // leaves the text of the template as it is.
    associations: [{ files: ['**/*.tssql'], language: 'typescript' }],
    // The project's packages by the names that they export, after other
    // packages
    sortImports: { ...oxfmt.sortImports, internalPattern: ['tssql'] }
});
