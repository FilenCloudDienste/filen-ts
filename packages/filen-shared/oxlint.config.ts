import { defineConfig } from "oxlint"

// @filen/shared must compile on Hermes and in the browser, so nothing platform-bound may enter it.
const parentEscapePattern = {
	regex: "^\\.\\.",
	message: 'Parent-escaping relative imports leave the package; import siblings with "./".'
}

const platformImportPattern = {
	group: ["node:*", "react", "react-dom", "react-native", "react-native/*", "expo", "expo-*", "@expo/*"],
	message: "@filen/shared is platform-free: no Node, React, React Native or Expo imports."
}

const platformFreeImportPatterns = [parentEscapePattern, platformImportPattern]

// Reaching the barrel from inside the package routes every value import through index.ts,
// which is an initialisation-order hazard on Metro/Hermes.
const selfImportPattern = {
	group: ["@filen/shared", "@filen/shared/*"],
	message: "Import the sibling module directly instead of the package barrel."
}

// @eslint/js recommended and typescript-eslint recommended plus the package's own rules. ESLint core rules oxlint
// has no port of run as the original rule ("eslint-js/<rule>", see oxlint.eslint-rules.mjs).
export default defineConfig({
	options: { reportUnusedDisableDirectives: "warn" },
	plugins: ["typescript"],
	jsPlugins: [{ name: "eslint-js", specifier: "./oxlint.eslint-rules.mjs" }],
	categories: { correctness: "off" },
	rules: {
		eqeqeq: "error",
		"eslint-js/no-restricted-imports": ["error", { patterns: [...platformFreeImportPatterns, selfImportPattern] }],
		"eslint-js/no-unsafe-optional-chaining": "error",
		"eslint-js/no-useless-assignment": "error",
		"eslint-js/quotes": ["error", "double", { avoidEscape: true }],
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
		"no-unexpected-multiline": "error",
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
			// Subpaths that read modules of src/ directly: reachability the verified kind allowlist in
			// src/sdkRetryPolicy.ts, the assistant the file type and icon tables, videos the Chinese script rule, dom the symbol
			// font tables. They may step up into src/ but never out of it, and never into the root barrel ("..", "../", "../index").
			files: ["src/reachability/**", "src/assistant/**", "src/videos/**", "src/dom/**"],
			rules: {
				"eslint-js/no-restricted-imports": [
					"error",
					{
						patterns: [
							{
								regex: "^\\.\\.(/\\.\\.|/index(\\.[jt]s)?$|/?$)",
								message: "Import a sibling module of src/ directly; never leave the package or reach the barrel."
							},
							platformImportPattern,
							selfImportPattern
						]
					}
				]
			}
		},
		{
			// Tests reach the package by self-reference as "@filen/shared"
			files: ["src/tests/**"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { patterns: platformFreeImportPatterns }]
			}
		},
		{
			// Node-only build tooling behind the "@filen/shared/tooling" subpath; never re-exported from index.ts.
			files: ["src/tooling/**"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { patterns: [parentEscapePattern, selfImportPattern] }]
			}
		},
		{
			files: ["src/tests/tooling/**"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { patterns: [parentEscapePattern] }]
			}
		}
	]
})
