import { defineConfig } from "oxlint"

// @eslint/js recommended and typescript-eslint recommended plus the package's own rules. ESLint core rules oxlint
// has no port of run as the original rule ("eslint-js/<rule>", see oxlint.eslint-rules.mjs).
export default defineConfig({
	options: { reportUnusedDisableDirectives: "warn" },
	plugins: ["typescript"],
	jsPlugins: [{ name: "eslint-js", specifier: "./oxlint.eslint-rules.mjs" }],
	categories: { correctness: "off" },
	ignorePatterns: [".wrangler/**"],
	rules: {
		eqeqeq: "error",
		"eslint-js/no-unsafe-optional-chaining": "error",
		"eslint-js/no-useless-assignment": "error",
		"for-direction": "error",
		"no-array-constructor": "error",
		"no-async-promise-executor": "error",
		"no-case-declarations": "error",
		"no-compare-neg-zero": "error",
		"no-cond-assign": "error",
		"no-constant-binary-expression": "error",
		"no-constant-condition": "error",
		"no-control-regex": "error",
		"no-debugger": "error",
		"no-delete-var": "error",
		"no-dupe-else-if": "error",
		"no-duplicate-case": "error",
		"no-duplicate-imports": "error",
		"no-empty": "error",
		"no-empty-character-class": "error",
		"no-empty-pattern": "error",
		"no-empty-static-block": "error",
		"no-ex-assign": "error",
		"no-extra-boolean-cast": "error",
		"no-fallthrough": "error",
		"no-global-assign": "error",
		"no-invalid-regexp": "error",
		"no-irregular-whitespace": "error",
		"no-loss-of-precision": "error",
		"no-misleading-character-class": "error",
		"no-nonoctal-decimal-escape": "error",
		"no-prototype-builtins": "error",
		"no-regex-spaces": "error",
		"no-self-assign": "error",
		"no-shadow-restricted-names": "error",
		"no-sparse-arrays": "error",
		"no-unassigned-vars": "error",
		"no-unsafe-finally": "error",
		"no-unused-expressions": "error",
		"no-unused-labels": "error",
		"no-unused-private-class-members": "error",
		"no-unused-vars": [
			"error",
			{
				argsIgnorePattern: "^_",
				varsIgnorePattern: "^_",
				caughtErrorsIgnorePattern: "^_",
				destructuredArrayIgnorePattern: "^_"
			}
		],
		"no-useless-backreference": "error",
		"no-useless-catch": "error",
		"no-useless-escape": "error",
		"no-var": "error",
		"prefer-const": "error",
		"prefer-rest-params": "error",
		"prefer-spread": "error",
		"preserve-caught-error": "error",
		"require-yield": "error",
		"typescript/ban-ts-comment": "error",
		"typescript/no-duplicate-enum-values": "error",
		"typescript/no-empty-object-type": "error",
		"typescript/no-explicit-any": "error",
		"typescript/no-extra-non-null-assertion": "error",
		"typescript/no-misused-new": "error",
		"typescript/no-namespace": "error",
		"typescript/no-non-null-asserted-optional-chain": "error",
		"typescript/no-require-imports": "error",
		"typescript/no-this-alias": "error",
		"typescript/no-unnecessary-type-constraint": "error",
		"typescript/no-unsafe-declaration-merging": "error",
		"typescript/no-unsafe-function-type": "error",
		"typescript/no-wrapper-object-types": "error",
		"typescript/prefer-as-const": "error",
		"typescript/prefer-namespace-keyword": "error",
		"typescript/triple-slash-reference": "error",
		"use-isnan": "error",
		"valid-typeof": "error"
	},
	overrides: [
		{
			// src/ is the Worker, bundled for the Workers runtime; tests and scripts/ run in Node.
			files: ["src/**"],
			excludeFiles: ["src/tests/**"],
			rules: {
				"eslint-js/no-restricted-imports": [
					"error",
					{ patterns: [{ group: ["node:*"], message: "The Workers runtime has no Node." }] }
				]
			}
		}
	]
})
