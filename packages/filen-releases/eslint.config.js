import js from "@eslint/js"
import tseslint from "typescript-eslint"
import { defineConfig, globalIgnores } from "eslint/config"
import eslintConfigPrettier from "eslint-config-prettier/flat"

export default defineConfig(
	globalIgnores([".wrangler", "node_modules"]),
	js.configs.recommended,
	...tseslint.configs.recommended,
	{
		files: ["**/*.ts"],
		rules: {
			eqeqeq: 2,
			"no-duplicate-imports": "error",
			"@typescript-eslint/no-unused-vars": [
				"error",
				{
					argsIgnorePattern: "^_",
					varsIgnorePattern: "^_",
					caughtErrorsIgnorePattern: "^_",
					destructuredArrayIgnorePattern: "^_"
				}
			]
		}
	},
	{
		// src/ is the Worker, bundled for the Workers runtime; tests and scripts/ run in Node.
		files: ["src/**"],
		ignores: ["src/tests/**"],
		rules: {
			"no-restricted-imports": ["error", { patterns: [{ group: ["node:*"], message: "The Workers runtime has no Node." }] }]
		}
	},
	eslintConfigPrettier
)
