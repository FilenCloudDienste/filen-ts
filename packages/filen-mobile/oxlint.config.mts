import { createRequire } from "node:module"
import { defineConfig } from "oxlint"

// --- Feature-based architecture guardrails (added after the src/features/ migration) ---
// Zustand hooks must always take a selector — a bare useXStore() subscribes to the whole
// store and re-renders on every change.
const ZUSTAND_SELECTOR_RULE = {
	selector: "CallExpression[callee.name=/^use[A-Z][a-zA-Z]*Store$/][arguments.length=0]",
	message:
		"Zustand store hooks must be called with a selector — e.g. useXStore(s => s.foo) or useXStore(useShallow(...)); never a bare useXStore()."
}
// Hermes has no crypto.randomUUID (the polyfill only adds getRandomValues); node has one, so tests don't catch it.
const NO_GLOBAL_RANDOM_UUID_RULE = {
	selector: "MemberExpression[property.name='randomUUID'][object.property.name='crypto']",
	message: "Hermes has no globalThis.crypto.randomUUID — use randomUUID from expo-crypto."
}
// No barrel re-export aggregators inside features/ (hurt Metro tree-shaking + fast refresh).
const NO_FEATURE_BARREL_RULE = {
	selector: "ExportAllDeclaration",
	message: "No barrel re-exports (export * from ...) inside src/features/ — import the specific module directly."
}
// Navigation must go through the guarded router (src/lib/router.ts), which drops a double-fired
// navigation (a double/triple-tapped row, a double-tapped back). Importing expo-router's `router`
// singleton or `useRouter` directly bypasses that guard. src/lib/router.ts itself wraps the real
// router and is exempted via a scoped override below.
const NO_EXPO_ROUTER_NAV_IMPORT = {
	name: "expo-router",
	importNames: ["router", "useRouter"],
	message:
		"Import { router } from '@/lib/router' — the guarded drop-in that dedupes double-fired navigation. Don't import router/useRouter from expo-router directly."
}

const NO_DOCUMENT_PICKER_IMPORT = {
	name: "expo-document-picker",
	message:
		"Import { pickDocuments } from '@/lib/documentPicker' — it owns the withSystemPresentation wrapping and the per-platform copyToCacheDirectory setting. Don't call expo-document-picker directly."
}

const BASE_SYNTAX_RULES = [ZUSTAND_SELECTOR_RULE, NO_GLOBAL_RANDOM_UUID_RULE]

// Overrides REPLACE rule options rather than merging, so every override builds on this base.
const BASE_RESTRICTED_IMPORTS = {
	paths: [NO_EXPO_ROUTER_NAV_IMPORT, NO_DOCUMENT_PICKER_IMPORT],
	patterns: [{ group: [".*"] }]
}

// The rule set is eslint-config-expo, typescript-eslint recommended, react-hooks (React Compiler included),
// @tanstack/query recommended and eslint-plugin-react recommended, plus the project's own rules. Rules oxlint ports
// natively run natively; the rest run as the original ESLint rule through a JS plugin ("<plugin>-js/<rule>",
// "expo/<rule>", "tanstack-query/<rule>"; ESLint core rules as "eslint-js/<rule>", see oxlint.eslint-rules.mjs).
export default defineConfig({
	plugins: ["import", "react", "typescript"],
	jsPlugins: [
		{ name: "eslint-js", specifier: "./oxlint.eslint-rules.mjs" },
		{ name: "import-js", specifier: "eslint-plugin-import" },
		{ name: "react-hooks-js", specifier: "eslint-plugin-react-hooks" },
		{ name: "react-js", specifier: "eslint-plugin-react" },
		{ name: "expo", specifier: "eslint-plugin-expo" },
		{ name: "tanstack-query", specifier: "@tanstack/eslint-plugin-query" }
	],
	categories: { correctness: "off" },
	ignorePatterns: [
		"android/**",
		"ios/**",
		".expo/**",
		"filen-rs/**",
		"filen-android-documents-provider/**",
		"filen-ios-file-provider/**",
		"metro.config.js",
		"plugins/**",
		"scripts/**",
		"src/uniwind-types.d.ts",
		"src/tests/**"
	],
	settings: {
		"import/resolver": {
			typescript: {
				alwaysTryTypes: true,
				project: "./tsconfig.json"
			}
		},
		// eslint-plugin-react's "detect", read from the installed copy.
		react: {
			version: (createRequire(import.meta.url)("react/package.json") as { version: string }).version
		}
	},
	rules: {
		eqeqeq: ["error", "smart"],
		"eslint-js/no-restricted-imports": ["error", BASE_RESTRICTED_IMPORTS],
		"eslint-js/no-restricted-syntax": ["error", ...BASE_SYNTAX_RULES],
		"eslint-js/no-unsafe-optional-chaining": "error",
		"eslint-js/quotes": ["error", "double"],
		"expo/no-dynamic-env-var": "error",
		"expo/no-env-var-destructuring": "error",
		"expo/use-dom-exports": "error",
		"for-direction": "error",
		"import-js/no-unresolved": "error",
		"import/export": "error",
		"import/first": "warn",
		"import/namespace": "error",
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
		"no-dupe-class-members": "error",
		"no-dupe-else-if": "error",
		"no-duplicate-case": "error",
		"no-duplicate-imports": "error",
		"no-empty": "error",
		"no-empty-character-class": "warn",
		"no-empty-pattern": "warn",
		"no-empty-static-block": "error",
		"no-ex-assign": "error",
		"no-extend-native": "warn",
		"no-extra-bind": "warn",
		"no-extra-boolean-cast": "error",
		"no-fallthrough": "error",
		"no-global-assign": "error",
		"no-invalid-regexp": "error",
		"no-irregular-whitespace": "error",
		"no-loss-of-precision": "error",
		"no-misleading-character-class": "error",
		"no-nonoctal-decimal-escape": "error",
		"no-prototype-builtins": "error",
		"no-redeclare": "warn",
		"no-regex-spaces": "error",
		"no-self-assign": "error",
		"no-shadow-restricted-names": "error",
		"no-sparse-arrays": "error",
		"no-unexpected-multiline": "error",
		"no-unsafe-finally": "error",
		"no-unused-expressions": "error",
		"no-unused-labels": "warn",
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
		"no-useless-constructor": "warn",
		"no-useless-escape": "error",
		"no-var": "error",
		"prefer-const": "error",
		"prefer-rest-params": "error",
		"prefer-spread": "error",
		"react-hooks-js/error-boundaries": "error",
		"react-hooks-js/exhaustive-deps": "error",
		"react-hooks-js/globals": "error",
		"react-hooks-js/hooks": "error",
		"react-hooks-js/immutability": "error",
		"react-hooks-js/incompatible-library": "warn",
		"react-hooks-js/preserve-manual-memoization": "error",
		"react-hooks-js/purity": "error",
		"react-hooks-js/refs": "error",
		"react-hooks-js/rules-of-hooks": "error",
		"react-hooks-js/set-state-in-effect": "error",
		"react-hooks-js/set-state-in-render": "error",
		"react-hooks-js/static-components": "error",
		"react-hooks-js/unsupported-syntax": "warn",
		"react-hooks-js/use-memo": "error",
		"react-js/no-deprecated": "error",
		"react/jsx-key": "error",
		"react/jsx-no-comment-textnodes": "error",
		"react/jsx-no-duplicate-props": "error",
		"react/jsx-no-target-blank": "error",
		"react/jsx-no-undef": "error",
		"react/no-children-prop": "error",
		"react/no-danger-with-children": "error",
		"react/no-direct-mutation-state": "error",
		"react/no-find-dom-node": "error",
		"react/no-is-mounted": "error",
		"react/no-render-return-value": "error",
		"react/no-string-refs": [
			"error",
			{
				noTemplateLiterals: true
			}
		],
		"react/no-this-in-sfc": "warn",
		"react/no-unescaped-entities": "error",
		"react/no-unknown-property": "error",
		"react/require-render-return": "error",
		"require-yield": "error",
		"tanstack-query/exhaustive-deps": "error",
		"tanstack-query/infinite-query-property-order": "error",
		"tanstack-query/mutation-property-order": "error",
		"tanstack-query/no-rest-destructuring": "warn",
		"tanstack-query/no-unstable-deps": "error",
		"tanstack-query/no-void-query-fn": "error",
		"tanstack-query/stable-query-client": "error",
		"typescript/array-type": "warn",
		"typescript/ban-ts-comment": "error",
		"typescript/consistent-type-assertions": [
			"warn",
			{
				assertionStyle: "as",
				objectLiteralTypeAssertions: "allow"
			}
		],
		"typescript/no-duplicate-enum-values": "error",
		"typescript/no-empty-object-type": "error",
		"typescript/no-explicit-any": "error",
		"typescript/no-extra-non-null-assertion": "error",
		"typescript/no-misused-new": "error",
		"typescript/no-namespace": "error",
		"typescript/no-non-null-asserted-optional-chain": "error",
		"typescript/no-require-imports": [
			"error",
			{
				allow: [
					"\\.(aac|aiff|avif|bmp|caf|db|gif|heic|html|jpeg|jpg|json|m4a|m4v|mov|mp3|mp4|mpeg|mpg|otf|pdf|png|psd|svg|ttf|wav|webm|webp|xml|yaml|yml|zip)$"
				]
			}
		],
		"typescript/no-this-alias": "error",
		"typescript/no-unnecessary-type-constraint": "error",
		"typescript/no-unsafe-declaration-merging": "error",
		"typescript/no-unsafe-function-type": "error",
		"typescript/no-wrapper-object-types": "error",
		"typescript/prefer-as-const": "error",
		"typescript/prefer-namespace-keyword": "error",
		"typescript/triple-slash-reference": "error",
		"unicode-bom": "warn",
		"use-isnan": "error",
		"valid-typeof": "error"
	},
	overrides: [
		{
			// The few plain JS files (babel.config.js, typecheck.mjs) get eslint-config-expo's JS rule set.
			files: ["**/*.{js,mjs,cjs}"],
			// What eslint-config-expo declares for plain JS files (CommonJS, React Native, browser-ish).
			globals: {
				__DEV__: "readonly",
				console: "readonly",
				exports: "writable",
				global: "writable",
				module: "writable",
				require: "writable",
				process: "writable",
				ErrorUtils: "writable",
				FormData: "writable",
				XMLHttpRequest: "writable",
				alert: "writable",
				cancelAnimationFrame: "writable",
				cancelIdleCallback: "writable",
				clearImmediate: "writable",
				fetch: "writable",
				navigator: "writable",
				requestAnimationFrame: "writable",
				requestIdleCallback: "writable",
				setImmediate: "writable",
				window: "writable"
			},
			rules: {
				"constructor-super": "error",
				eqeqeq: ["warn", "smart"],
				"eslint-js/no-restricted-imports": "off",
				"eslint-js/no-restricted-syntax": "off",
				"eslint-js/quotes": "off",
				"getter-return": "error",
				"import/named": "error",
				"no-class-assign": "error",
				"no-const-assign": "error",
				"no-dupe-keys": "error",
				"no-duplicate-imports": "off",
				"no-func-assign": "error",
				"no-import-assign": "error",
				"no-new-native-nonconstructor": "error",
				"no-obj-calls": "error",
				"no-setter-return": "error",
				"no-this-before-super": "error",
				"no-undef": "error",
				"no-unreachable": "warn",
				"no-unsafe-negation": "warn",
				"no-unused-vars": "error",
				"no-useless-constructor": "off",
				"no-with": "warn",
				"prefer-const": "off",
				"prefer-rest-params": "off",
				"prefer-spread": "off",
				"react-hooks-js/exhaustive-deps": "warn",
				"react-hooks-js/hooks": "off",
				"react-js/prop-types": "error",
				"react/display-name": "error",
				"react/react-in-jsx-scope": "error",
				"typescript/array-type": "off",
				"typescript/consistent-type-assertions": "off",
				"typescript/no-require-imports": "error"
			}
		},
		{
			// No barrel re-exports inside features/ (in addition to the project-wide zustand rule).
			files: ["src/features/**/*.ts", "src/features/**/*.tsx"],
			rules: {
				"eslint-js/no-restricted-syntax": ["error", ...BASE_SYNTAX_RULES, NO_FEATURE_BARREL_RULE]
			}
		},
		{
			// Routes stay thin: a route only re-exports a feature screen or renders a feature
			// component. It must not import feature stores/queries (that's logic — it belongs in
			// the feature's screen/hook). _layout.tsx (providers/registration) and +native-intent
			// (deep-link handling) are exempt.
			files: ["src/routes/**/*.ts", "src/routes/**/*.tsx"],
			excludeFiles: ["src/routes/**/_layout.tsx", "src/routes/+native-intent.ts"],
			rules: {
				"eslint-js/no-restricted-imports": [
					"error",
					{
						...BASE_RESTRICTED_IMPORTS,
						patterns: [
							...BASE_RESTRICTED_IMPORTS.patterns,
							{
								group: ["@/features/*/store", "@/features/*/store/*", "@/features/*/queries", "@/features/*/queries/*"],
								message:
									"Routes must stay thin — no feature store/query imports. Move logic into the feature's screen/hook; the route should only re-export or render a feature screen/component."
							}
						]
					}
				]
			}
		},
		{
			// The guarded router itself is the one sanctioned site that imports expo-router's navigation
			// singleton — it wraps it. Keep the project-wide relative-import ban; lift only the expo-router
			// navigation restriction here.
			files: ["src/lib/router.ts"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { ...BASE_RESTRICTED_IMPORTS, paths: [NO_DOCUMENT_PICKER_IMPORT] }]
			}
		},
		{
			// The document-picker wrapper is the one sanctioned site that imports expo-document-picker —
			// it wraps it.
			files: ["src/lib/documentPicker.ts"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { ...BASE_RESTRICTED_IMPORTS, paths: [NO_EXPO_ROUTER_NAV_IMPORT] }]
			}
		}
	]
})
