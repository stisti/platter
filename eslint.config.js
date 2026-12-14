// ESLint (`npm run lint`; PR CI too). It looks for likely mistakes, using
// ESLint's recommended rules: unused variables, undefined names,
// unreachable code and so on. It does not check formatting.
//
// Each group of files gets the globals of the place it runs: the app's
// modules in a browser window, sw.js in a service worker, the tests and
// scripts in Node.
import js from '@eslint/js';
import globals from 'globals';

export default [
  // Generated code and other people's code.
  { ignores: ['app/vendor/**', 'scripts/rip/.venv/**'] },

  js.configs.recommended,

  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },

  {
    files: ['app/js/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['app/sw.js'],
    languageOptions: { sourceType: 'script', globals: globals.serviceworker },
  },
  {
    // The e2e tests also pass functions to page.evaluate(), which run in the
    // page, so they see browser globals too.
    files: ['test/**/*.mjs', 'scripts/**/*.mjs', 'server.mjs', 'eslint.config.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
