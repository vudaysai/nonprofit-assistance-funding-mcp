import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    // stdout is reserved for MCP protocol messages; server code must log via the stderr logger.
    files: ['src/**/*.ts'],
    rules: { 'no-console': 'error' },
  },
);
