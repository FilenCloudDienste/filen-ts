import { defineConfig } from "oxlint"

// The core runs in a worker on web, inside a WebView on mobile and next to the file in Hermes, so it may
// not reach any platform: no Node, React, React Native, Expo, or the package's own React layer.
const coreImportPatterns = [
	{
		group: ["node:*", "react", "react-dom", "react-dom/*", "react-native", "react-native/*", "expo", "expo-*", "@expo/*"],
		message: "The office core is platform-free: no Node, React, React Native or Expo imports."
	},
	{
		group: ["**/react/**"],
		message: "The core may not import the React layer."
	},
	{
		group: ["**/dom/**"],
		message: "The core may not import the realm layer."
	}
]

// Builtins Hermes (React Native's engine, which may run core modules next to the file) lacks or only partly
// implements, measured on the RN 0.86 Hermes. The core reaches them only behind a guard: read through
// globalThis (Reflect.get, or a cast to an optional member) and handle their absence, or construct them
// inside try. A typeof check of the member also counts.
const hermesGuard = ":not(TryStatement > BlockStatement.block *, UnaryExpression[operator='typeof'] > *)"
const hermesMessage = "Hermes lacks this builtin: reach it through globalThis with a fallback, or inside try."
const hermesGlobals = [
	"TextDecoder",
	"CompressionStream",
	"DecompressionStream",
	"Response",
	"Blob",
	"structuredClone",
	"FinalizationRegistry",
	"Atomics",
	"SharedArrayBuffer",
	"Float16Array",
	"Iterator",
	"queueMicrotask",
	"MessageChannel",
	"performance",
	"crypto",
	"fetch",
	"window",
	"document",
	"self",
	"navigator"
].map(name => ({ name, message: hermesMessage }))
const hermesMembers = {
	Intl: ["Segmenter", "Locale", "PluralRules", "ListFormat", "DisplayNames", "RelativeTimeFormat", "DurationFormat", "supportedValuesOf"],
	Object: ["groupBy"],
	Map: ["groupBy"],
	Array: ["fromAsync"],
	Math: ["sumPrecise"],
	RegExp: ["escape"],
	Uint8Array: ["fromBase64", "fromHex"]
}
// Prototype methods by name (no type information): unique enough not to hit the package's own methods.
const hermesMethods = ["toSorted", "toBase64", "toHex", "setFromBase64", "setFromHex", "transferToFixedLength", "getFloat16", "setFloat16"]
const hermesSyntax = [
	...Object.entries(hermesMembers).map(([object, names]) => ({
		selector: `MemberExpression[object.type='Identifier'][object.name='${object}'][property.name=/^(${names.join("|")})$/]${hermesGuard}`,
		message: hermesMessage
	})),
	{
		selector: `MemberExpression[property.name=/^(${hermesMethods.join("|")})$/]${hermesGuard}`,
		message: hermesMessage
	},
	{
		selector: "Literal[regex.flags=/v/]",
		message: "Hermes has no RegExp v flag: use u."
	},
	{
		selector: "NewExpression[callee.name='RegExp'] > Literal.arguments:nth-child(2)[value=/v/]",
		message: "Hermes has no RegExp v flag: use u."
	}
]

// The macro interpreter, its object models, bridge and sandbox driver run attacker code: nothing there may compile a
// string, reflect, build a RegExp from data, load a module by name, or reach an object's prototype machinery through
// a member, so no VBA name can become a path to JS internals. The lockdown (lang/globals.ts) and the Hermes-guarded
// global lookups of the sandbox entry (sandbox/worker.ts) and the inspection's digest (locate.ts) are exempt; they
// reflect on the realm, never on macro data.
const prototypeMembers = "__proto__|constructor|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__"
const dataKeyStatics = "assign|fromEntries|defineProperty|defineProperties|setPrototypeOf"
const macroSyntax = [
	{ selector: "CallExpression[callee.name='eval']", message: "No eval in the macro engine." },
	{
		selector: ":matches(NewExpression, CallExpression)[callee.name=/^(Function|RegExp|Proxy)$/]",
		message: "No Function, RegExp or Proxy built at run time in the macro engine."
	},
	{ selector: "Identifier[name=/^(Reflect|Proxy)$/]", message: "No reflection in the macro engine." },
	{ selector: "ImportExpression", message: "No dynamic import in the macro engine." },
	{
		selector: `MemberExpression[property.name=/^(${prototypeMembers})$/]`,
		message: "No prototype machinery in the macro engine: keep names in Maps."
	},
	// A string-literal key naming one of these is never an array index.
	{
		selector: `MemberExpression[computed=true][property.value=/^(${prototypeMembers}|prototype)$/]`,
		message: "No prototype machinery in the macro engine: keep names in Maps."
	},
	{
		selector: `MemberExpression[object.name=/^(Object|Reflect)$/][property.name=/^(${dataKeyStatics})$/]`,
		message: "No objects built from data keys in the macro engine: keep names in Maps."
	},
	{
		selector: `MemberExpression[object.name=/^(Object|Reflect)$/][computed=true][property.value=/^(${dataKeyStatics})$/]`,
		message: "No objects built from data keys in the macro engine: keep names in Maps."
	},
	{
		selector: "MemberExpression[computed=true][property.type='TemplateLiteral']",
		message: "No computed member keys built from text in the macro engine."
	},
	{ selector: "Property[key.name='__proto__'], Property[key.value='__proto__']", message: "No __proto__ keys in the macro engine." }
]

// Nothing in the package may depend on a host app.
const appImportPatterns = [
	{
		group: ["@filen/web", "@filen/web/*", "@filen/mobile", "@filen/mobile/*", "@filen/desktop", "@filen/desktop/*"],
		message: "@filen/office is used by the apps, never the other way round."
	}
]

// @eslint/js recommended and typescript-eslint recommended plus the package's own rules. ESLint core rules oxlint
// has no port of run as the original rule ("eslint-js/<rule>", see oxlint.eslint-rules.mjs).
export default defineConfig({
	options: { reportUnusedDisableDirectives: "warn" },
	plugins: ["typescript"],
	jsPlugins: [{ name: "eslint-js", specifier: "./oxlint.eslint-rules.mjs" }],
	categories: { correctness: "off" },
	rules: {
		eqeqeq: "error",
		"eslint-js/no-restricted-imports": ["error", { patterns: appImportPatterns }],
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
			files: ["src/core/**"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { patterns: [...coreImportPatterns, ...appImportPatterns] }],
				"no-restricted-globals": ["error", ...hermesGlobals],
				"eslint-js/no-restricted-syntax": ["error", ...hermesSyntax]
			}
		},
		{
			files: ["src/core/macros/**"],
			rules: {
				"eslint-js/no-restricted-syntax": ["error", ...hermesSyntax, ...macroSyntax]
			}
		},
		{
			files: ["src/core/macros/lang/globals.ts", "src/core/macros/sandbox/worker.ts", "src/core/macros/locate.ts"],
			rules: {
				"eslint-js/no-restricted-syntax": ["error", ...hermesSyntax]
			}
		}
	]
})
