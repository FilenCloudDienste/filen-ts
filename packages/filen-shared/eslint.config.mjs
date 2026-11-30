import js from "@eslint/js"
import { defineConfig } from "eslint/config"
import tseslint from "typescript-eslint"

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

export default defineConfig(
	js.configs.recommended,
	...tseslint.configs.recommended,
	{
		ignores: ["node_modules/**/*"]
	},
	{
		files: ["**/*.ts"],
		rules: {
			eqeqeq: 2,
			quotes: ["error", "double", { avoidEscape: true }],
			"no-mixed-spaces-and-tabs": 0,
			"no-duplicate-imports": "error",
			"no-extra-semi": 0,
			"@typescript-eslint/no-unused-vars": [
				"error",
				{
					argsIgnorePattern: "^_",
					varsIgnorePattern: "^_",
					caughtErrorsIgnorePattern: "^_",
					destructuredArrayIgnorePattern: "^_"
				}
			],
			"no-restricted-imports": [
				"error",
				{
					patterns: [...platformFreeImportPatterns, selfImportPattern]
				}
			]
		}
	},
	{
		// The reachability subpath reads the verified kind allowlist in src/sdkRetryPolicy.ts; it may step up
		// into src/ but never out of it, and never into the root barrel ("..", "../", "../index").
		files: ["src/reachability/**"],
		rules: {
			"no-restricted-imports": [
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
			"no-restricted-imports": [
				"error",
				{
					patterns: platformFreeImportPatterns
				}
			]
		}
	},
	{
		// Node-only build tooling behind the "@filen/shared/tooling" subpath; never re-exported from index.ts.
		files: ["src/tooling/**"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [parentEscapePattern, selfImportPattern]
				}
			]
		}
	},
	{
		files: ["src/tests/tooling/**"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [parentEscapePattern]
				}
			]
		}
	}
)
