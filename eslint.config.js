// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/.drizzle/**',
      // üretilen dosyalar (anchored pattern yerine `**/` — Windows'ta non-ASCII kök yolunda anchored eşleşme başarısız oluyor)
      '**/next-env.d.ts',
      '**/pnpm-lock.yaml',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2022 },
    },
    rules: {
      // CLAUDE.md "Kod stili": `any` yasak, `import type` kullan
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // ADR-0001: modüller yalnızca public API (index.ts) üzerinden konuşur
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@orbit/*/src/*', '@orbit/*/dist/*', '**/packages/modules/*/src/*'],
              message:
                'Modüllere yalnızca public API üzerinden erişilir: `@orbit/<paket>` (src/index.ts). Derin import yasak (ADR-0001).',
            },
          ],
        },
      ],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },
  {
    // Test yardımcıları (sabit cursor anahtarı, sahte port'lar, in-memory repo) üretim koduna giremez.
    // Yalnızca `**/…/**` desenleri: anchored ya da tek `*` segmentli desenler (`apps/*/src/**`) Windows'ta
    // non-ASCII kök yolunda eşleşmiyor (yukarıdaki ignores notu; `--print-config` ile doğrulandı).
    files: ['**/src/**/*.ts'],
    ignores: ['**/src/testing/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@orbit/*/src/*', '@orbit/*/dist/*', '**/packages/modules/*/src/*'],
              message:
                'Modüllere yalnızca public API üzerinden erişilir: `@orbit/<paket>` (src/index.ts). Derin import yasak (ADR-0001).',
            },
            {
              // `../testing/factory.js` gibi göreli yollar da (A2 review: test fabrikası Drizzle+yayıncı bağlar)
              group: ['@orbit/*/testing', '@orbit/*/testing/*', '**/testing/*'],
              message:
                'Test yardımcıları (`@orbit/<paket>/testing`: sabit anahtar, sahte port) üretim koduna giremez.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // CLI ve giriş noktaları console kullanabilir
    files: ['**/src/cli/**', '**/src/server.ts', '**/src/main.ts', '**/*.config.{js,ts}'],
    rules: { 'no-console': 'off' },
  },
  prettier,
];
