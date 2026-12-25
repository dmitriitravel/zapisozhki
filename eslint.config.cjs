const nx = require('@nx/eslint-plugin');

module.exports = [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/.nx/**', '**/coverage/**', '.yarn/**'] },
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  ...nx.configs['flat/angular'].map((rule) => ({
    ...rule,
    files: ['apps/mini-app/**/*.ts', 'libs/shared/telegram/**/*.ts'],
  })),
  ...nx.configs['flat/angular-template'].map((rule) => ({
    ...rule,
    files: ['apps/mini-app/**/*.html', 'libs/shared/telegram/**/*.html'],
  })),
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: [],
          depConstraints: [{ sourceTag: '*', onlyDependOnLibsWithTags: ['*'] }],
        },
      ],
    },
  },
  {
    files: ['apps/mini-app/**/*.ts', 'libs/shared/telegram/**/*.ts'],
    rules: {
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: 'memo', style: 'camelCase' },
      ],
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: 'memo', style: 'kebab-case' },
      ],
    },
  },
];
