import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import security from 'eslint-plugin-security'

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'banking-sidecar/**',
      'pb_migrations/**',
      '*.config.js',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  security.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Warn on existing legacy patterns outside Open Banking scope; strict on new banking/normalizer modules below
      'security/detect-object-injection': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/immutability': 'warn',
      'preserve-caught-error': 'warn',
      'no-useless-assignment': 'warn',
      'no-useless-escape': 'warn',
    },
  },
  {
    // Strict rules for new Open Banking & pure transaction normalization modules
    files: [
      'src/lib/transactionNormalizer.ts',
      'src/lib/__tests__/**/*.ts',
      'src/lib/banking/**/*.ts',
      'src/components/banking/**/*.{ts,tsx}',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'error',
      'preserve-caught-error': 'error',
      'no-useless-assignment': 'error',
      'no-useless-escape': 'error',
    },
  },
)
