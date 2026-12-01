import { defineConfig } from "oxlint"

// @eslint/js recommended and typescript-eslint recommended plus the package's own rules. ESLint core rules oxlint
// has no port of run as the original rule ("eslint-js/<rule>", see oxlint.eslint-rules.mjs;
// "no-restricted-imports-ts" is the typed-import ban, an override chain of its own).
export default defineConfig({
	options: { reportUnusedDisableDirectives: "warn" },
	plugins: ["typescript"],
	jsPlugins: [{ name: "eslint-js", specifier: "./oxlint.eslint-rules.mjs" }],
	categories: { correctness: "off" },
	ignorePatterns: [
		"dist/**",
		"release/**",
		"docs/**",
		"filen-ios-file-provider/**",
		"filen-rs/**",
		"build/assistant-bench/**",
		"build/assistant-engine/**",
		"build/native/**"
	],
	rules: {
		eqeqeq: "error",
		// Only the addon loaded at runtime supplies sdk-rs values; the package itself is never bundled.
		"eslint-js/no-restricted-imports-ts": [
			"error",
			{
				paths: [
					{
						name: "@filen/sdk-rs",
						message: "Import @filen/sdk-rs types only; runtime values come from the loaded addon.",
						allowTypeImports: true
					}
				]
			}
		],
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
			// The sandboxed preload can only require "electron"; anything else must be bundled from src/shared.
			files: ["src/preload/**"],
			rules: {
				"eslint-js/no-restricted-imports": [
					"error",
					{
						patterns: [
							{ group: ["node:*", "../main/*"], message: "The sandboxed preload has no Node and never imports main code." }
						]
					}
				]
			}
		},
		{
			// The native host and the assistant's engine run in processes of their own and talk to main only through the
			// validated protocols in src/shared.
			files: ["src/native/**", "src/assistant/**"],
			rules: {
				"eslint-js/no-restricted-imports": [
					"error",
					{
						patterns: [
							{ group: ["../main/*"], message: "The native host never imports main code; share it through src/shared." }
						]
					}
				]
			}
		}
	]
})
