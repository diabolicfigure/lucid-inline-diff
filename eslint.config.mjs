// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	{ ignores: ['dist/**', 'out-test/**', 'out-e2e/**', '.vscode-test/**', 'node_modules/**', '*.vsix'] },
	js.configs.recommended,
	...tseslint.configs.recommended,
	{
		files: ['**/*.ts'],
		rules: {
			// The VS Code API and hook bodies are loosely typed JSON; `any` is used at those edges on purpose.
			'@typescript-eslint/no-explicit-any': 'off',
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
			eqeqeq: ['error', 'always'],
			curly: 'error',
			'prefer-const': 'error',
			'no-console': 'error',
		},
	},
	{
		// The end-to-end runner and suite print their report and run under Node.
		files: ['test/e2e/**'],
		languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
		rules: { 'no-console': 'off' },
	},
);
