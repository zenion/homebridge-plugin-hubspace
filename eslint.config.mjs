import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettierRecommended from 'eslint-plugin-prettier/recommended'
import unusedImports from 'eslint-plugin-unused-imports'
import globals from 'globals'

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettierRecommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: { globals: globals.node },
    plugins: { 'unused-imports': unusedImports },
    rules: {
      'no-console': 'warn',
      'unused-imports/no-unused-imports': 'error',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
)
