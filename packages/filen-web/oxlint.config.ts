import { defineConfig } from "oxlint"

const ALIAS_ONLY = {
	group: ["./*", "../*"],
	message: 'Use the "@/..." alias instead of a relative import.'
}

// Mediabunny demuxes and muxes on whichever thread imports it, and it is large: only the remux worker, the video
// editor's workers (export, preview) and the slide-show video export worker run it, so the main thread and the other
// workers neither parse it nor block on its work.
const MEDIABUNNY_REMUX_ONLY = {
	group: ["mediabunny", "mediabunny/**", "@mediabunny/*", "@mediabunny/**"],
	message:
		"Mediabunny runs only in workers (the remux worker, src/workers/remux/**, the video editor's export and preview workers, src/features/preview/videoEdit/worker/**, and the slide-show video encoder, src/features/presentation/workers/slideVideo.ts); talk to one instead."
}

// Everything ships in one bundle (codeSplitting: false). Shared by the app-wide block and the assistant's, which
// replaces the rule: an eager import.meta.glob would otherwise reach past the assistant's import restrictions.
const NO_LAZY_LOADING = [
	{
		selector: "CallExpression[callee.name='lazy'], CallExpression[callee.property.name='lazy']",
		message: "No lazy-loaded components; import statically."
	},
	{
		selector: "ImportSpecifier[imported.name=/^(lazyRouteComponent|createLazyRoute|createLazyFileRoute)$/]",
		message: "No lazy routes; define the route component statically."
	},
	{
		selector: "MemberExpression[object.meta.name='import'][property.name='glob']",
		message: "import.meta.glob defaults to lazy imports; import statically."
	}
]

// useVirtualList's handle is one mutable engine for the list's life: a compiled component memoizes on it and keeps
// the state it read first. Render reads the snapshot (virtualItems, totalSize; range, scrollOffset, isScrolling and
// measurements with scrollState); an event handler, effect or engine callback may read the handle. Caught: a read of
// `x.handle.<state>` or of a local named `handle`, in the render body itself, in an array method's callback or in a
// function called on the spot. A handle under another name, or a render-time call of a named function, is not.
const HANDLE_STATE =
	"/^(range|scrollOffset|scrollDirection|isScrolling|measurementsCache|scrollRect|scrollElement|options|getVirtualItems|getVirtualIndexes|getTotalSize|getMeasurements|indexFromElement)$/"
const HANDLE_READS = [
	`MemberExpression[object.type='MemberExpression'][object.property.name='handle'][property.name=${HANDLE_STATE}]`,
	`MemberExpression[object.type='Identifier'][object.name='handle'][property.name=${HANDLE_STATE}]`
]
const RENDER_TIME_CALLBACKS = [
	"CallExpression[callee.property.name=/^(map|flatMap|filter|forEach|some|every|find|findIndex|findLast|reduce|toSorted)$/] > ArrowFunctionExpression",
	"CallExpression[callee.type='ArrowFunctionExpression']",
	"CallExpression[callee.type='FunctionExpression']"
]
const VIRTUAL_LIST_HANDLE_RENDER_READS = [
	...HANDLE_READS.map(read => `${read}:not(ArrowFunctionExpression ${read}, FunctionExpression ${read})`),
	...HANDLE_READS.flatMap(read => RENDER_TIME_CALLBACKS.map(callback => `${callback} ${read}`))
].map(selector => ({
	selector,
	message:
		"Don't read useVirtualList's handle state while rendering; read the snapshot (pass scrollState: true for range, scrollOffset, isScrolling and measurements)."
}))

const ASSISTANT_FORBIDDEN =
	"The assistant acts on model output that text other people wrote can steer, so it never reaches irreversible or security-critical operations."

const ASSISTANT_RAW_SDK = "The assistant goes through the feature modules the user's own actions use, never the raw SDK."

// The assistant's dispatcher runs calls a model produced, and a shared note or chat message can
// steer that model. What the assistant can import it may one day call, so permanent deletion,
// restoring a version, sending, sharing, public links, adding participants, every contact action, leaving,
// unsharing, account security, the session, logout, the desktop bridge and stopping or pausing transfers are kept
// out of its reach at the import level, whatever the guard decides at runtime. Chats are draft-only: nothing that
// sends, queues or drops a message. Restoring from the trash is reachable: it only undoes a trash, behind a card
// naming every item. Transfers and settings it only reads or opens.
const ASSISTANT_RESTRICTED_PATHS = [
	{
		name: "@/features/drive/lib/actions",
		importNames: [
			"deleteItemsPermanently",
			"emptyTrash",
			"restoreVersion",
			"deleteVersion",
			"deleteVersions",
			"createLink",
			"updateLink",
			"disableLink",
			"disableLinks"
		],
		message: ASSISTANT_FORBIDDEN
	},
	{ name: "@/features/drive/lib/share/actions", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/notes/lib/actions", importNames: ["deleteNote", "leaveNote"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/notes/lib/bulk", importNames: ["deleteNotesPermanently", "leaveNotes"], message: ASSISTANT_FORBIDDEN },
	// Restoring a note's older version overwrites its current text.
	{ name: "@/features/notes/lib/history", importNames: ["restoreNoteFromHistory"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/notes/lib/tags", importNames: ["deleteNoteTag"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/notes/lib/participants", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/actions", importNames: ["deleteChat", "leaveChat"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/bulk", importNames: ["deleteChatsPermanently", "leaveChats"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/sync", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/messageActions", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/drafts", importNames: ["deleteDraft"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/participants", message: ASSISTANT_FORBIDDEN },
	// The outbox sends what is queued (a retry, an enqueued message), purging drops unsent messages for good,
	// and a trusted domain silences the link warning in every chat.
	{ name: "@/features/chats/lib/inflight", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/outboxCoordinator", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/trustedDomains", message: ASSISTANT_FORBIDDEN },
	{ name: "@/lib/trustedLinks/trustedDomains", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/lib/attachments", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/chats/store/useChatsInflight", allowTypeImports: true, message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/audio/lib/playlists", importNames: ["deletePlaylistAction"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/contacts/lib/actions", message: ASSISTANT_FORBIDDEN },
	// requestJobCancel's "trash" mode deletes what a job already wrote; a stopped transfer loses its progress.
	{ name: "@/features/transfers/lib/control", message: ASSISTANT_FORBIDDEN },
	{
		name: "@/lib/sdk/session",
		importNames: ["persistSession", "clearSession", "resumeSession", "broadcastAuth"],
		message: ASSISTANT_FORBIDDEN
	},
	// The desktop bridge holds the session vault and every sync, mount, transfer, lock and app control; the
	// assistant asks isDesktopApp() and reads the held sync and mount stores instead.
	{ name: "@/lib/desktop", importNames: ["desktopBridge"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/sync/lib/syncStore", importNames: ["syncApi", "openAddPair", "closeAddPair"], message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/mounts/lib/mountsStore", importNames: ["mountsApi", "confirmMountsSignOut"], message: ASSISTANT_FORBIDDEN },
	// app_help reads the keymap for a shortcut's keys; rebinding them is the user's, in Settings.
	{
		name: "@/lib/keymap/registry",
		importNames: [
			"registerAction",
			"updateOverrides",
			"setUserCombo",
			"clearUserCombo",
			"unbindAction",
			"resetOverrides",
			"setCharacterKeys",
			"bindKeymapAccount",
			"beginRecording",
			"endRecording"
		],
		message: ASSISTANT_FORBIDDEN
	},
	{ name: "@/lib/keymap/recording", message: ASSISTANT_FORBIDDEN },
	{ name: "@/lib/logout", message: ASSISTANT_FORBIDDEN },
	{ name: "@/features/shell/lib/performLogout", message: ASSISTANT_FORBIDDEN },
	{ name: "@/lib/sdk/client", message: ASSISTANT_RAW_SDK },
	{ name: "@/workers/sdk.worker", allowTypeImports: true, message: ASSISTANT_RAW_SDK },
	{ name: "@filen/sdk-rs", allowTypeImports: true, message: ASSISTANT_RAW_SDK }
]

// The preload's global is the bridge desktopBridge() returns, reachable without an import.
const DESKTOP_GLOBAL_MESSAGE = `The desktop bridge is out of the assistant's reach. ${ASSISTANT_FORBIDDEN}`
const ASSISTANT_NO_DESKTOP_GLOBAL = [
	{
		selector: "MemberExpression[object.name=/^(window|globalThis|self)$/][property.name='desktop']",
		message: DESKTOP_GLOBAL_MESSAGE
	},
	{
		selector: "MemberExpression[object.name=/^(window|globalThis|self)$/][property.value='desktop']",
		message: DESKTOP_GLOBAL_MESSAGE
	},
	{
		selector: "VariableDeclarator[init.name=/^(window|globalThis|self)$/] > ObjectPattern > Property[key.name='desktop']",
		message: DESKTOP_GLOBAL_MESSAGE
	}
]

const ASSISTANT_RESTRICTED_PATTERNS = [
	ALIAS_ONLY,
	MEDIABUNNY_REMUX_ONLY,
	{
		// Settings are opened, never changed.
		group: ["@/features/settings/**", "@/features/auth/**", "@/e2e-hooks", "@/e2e-hooks/**"],
		message: ASSISTANT_FORBIDDEN
	}
]

// The TypeScript files get @eslint/js recommended, typescript-eslint strictTypeChecked and stylisticTypeChecked
// (type-aware, through oxlint-tsgolint), react-hooks recommended (React Compiler rules included) and react-refresh's
// Vite preset; plain JS files get no rules. react-hooks runs as the original ESLint plugin ("react-hooks-js/<rule>"),
// and so do the ESLint core rules oxlint has no port of ("eslint-js/<rule>", see oxlint.eslint-rules.mjs;
// "no-restricted-imports-ts" is the assistant's typed-import ban).
export default defineConfig({
	plugins: ["react", "typescript"],
	jsPlugins: [
		{ name: "eslint-js", specifier: "./oxlint.eslint-rules.mjs" },
		{ name: "react-hooks-js", specifier: "eslint-plugin-react-hooks" }
	],
	categories: { correctness: "off" },
	options: { typeAware: true, reportUnusedDisableDirectives: "warn" },
	env: { browser: true },
	ignorePatterns: [
		"dist/**",
		"docs/**",
		"src/routeTree.gen.ts",
		"src/lib/sdk/errorKinds.gen.ts",
		"src/features/settings/thirdPartyNotices.gen.ts"
	],
	overrides: [
		{
			files: ["**/*.{ts,tsx}"],
			rules: {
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
				"no-empty": "error",
				"no-empty-character-class": "error",
				"no-empty-function": "error",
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
				"no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
				"no-useless-backreference": "error",
				"no-useless-catch": "error",
				"no-useless-constructor": "error",
				"no-useless-escape": "error",
				"no-var": "error",
				"prefer-const": "error",
				"prefer-rest-params": "error",
				"prefer-spread": "error",
				"preserve-caught-error": "error",
				"react-hooks-js/error-boundaries": "error",
				"react-hooks-js/exhaustive-deps": "warn",
				"react-hooks-js/globals": "error",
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
				"react-hooks-js/void-use-memo": "error",
				"react/only-export-components": ["error", { allowConstantExport: true, allowCompoundComponents: true }],
				"require-yield": "error",
				"typescript/adjacent-overload-signatures": "error",
				"typescript/array-type": "error",
				"typescript/await-thenable": "error",
				"typescript/ban-ts-comment": ["error", { minimumDescriptionLength: 10 }],
				"typescript/ban-tslint-comment": "error",
				"typescript/class-literal-property-style": "error",
				"typescript/consistent-generic-constructors": "error",
				"typescript/consistent-indexed-object-style": "error",
				"typescript/consistent-type-assertions": "error",
				"typescript/consistent-type-definitions": "error",
				"typescript/dot-notation": "error",
				"typescript/no-array-delete": "error",
				"typescript/no-base-to-string": "error",
				"typescript/no-confusing-non-null-assertion": "error",
				"typescript/no-confusing-void-expression": "error",
				"typescript/no-deprecated": "error",
				"typescript/no-duplicate-enum-values": "error",
				"typescript/no-duplicate-type-constituents": "error",
				"typescript/no-dynamic-delete": "error",
				"typescript/no-empty-object-type": "error",
				"typescript/no-explicit-any": "error",
				"typescript/no-extra-non-null-assertion": "error",
				"typescript/no-extraneous-class": "error",
				"typescript/no-floating-promises": "error",
				"typescript/no-for-in-array": "error",
				"typescript/no-generated-empty-object-type": "error",
				"typescript/no-implied-eval": "error",
				"typescript/no-inferrable-types": "error",
				"typescript/no-invalid-void-type": "error",
				"typescript/no-meaningless-void-operator": "error",
				"typescript/no-misused-new": "error",
				"typescript/no-misused-promises": "error",
				"typescript/no-misused-spread": "error",
				"typescript/no-mixed-enums": "error",
				"typescript/no-namespace": "error",
				"typescript/no-non-null-asserted-nullish-coalescing": "error",
				"typescript/no-non-null-asserted-optional-chain": "error",
				"typescript/no-non-null-assertion": "error",
				"typescript/no-redundant-type-constituents": "error",
				"typescript/no-require-imports": "error",
				"typescript/no-this-alias": "error",
				"typescript/no-unnecessary-boolean-literal-compare": "error",
				"typescript/no-unnecessary-condition": "error",
				"typescript/no-unnecessary-template-expression": "error",
				"typescript/no-unnecessary-type-arguments": "error",
				"typescript/no-unnecessary-type-assertion": "error",
				"typescript/no-unnecessary-type-constraint": "error",
				"typescript/no-unnecessary-type-conversion": "error",
				"typescript/no-unnecessary-type-parameters": "error",
				"typescript/no-unsafe-argument": "error",
				"typescript/no-unsafe-assignment": "error",
				"typescript/no-unsafe-call": "error",
				"typescript/no-unsafe-class-instance-assignment": "error",
				"typescript/no-unsafe-declaration-merging": "error",
				"typescript/no-unsafe-enum-assignment": "error",
				"typescript/no-unsafe-enum-comparison": "error",
				"typescript/no-unsafe-function-type": "error",
				"typescript/no-unsafe-member-access": "error",
				"typescript/no-unsafe-return": "error",
				"typescript/no-unsafe-unary-minus": "error",
				"typescript/no-useless-default-assignment": "error",
				"typescript/no-wrapper-object-types": "error",
				"typescript/non-nullable-type-assertion-style": "error",
				"typescript/only-throw-error": "error",
				"typescript/prefer-as-const": "error",
				"typescript/prefer-find": "error",
				"typescript/prefer-for-of": "error",
				"typescript/prefer-function-type": "error",
				"typescript/prefer-includes": "error",
				"typescript/prefer-literal-enum-member": "error",
				"typescript/prefer-namespace-keyword": "error",
				"typescript/prefer-nullish-coalescing": "error",
				"typescript/prefer-optional-chain": "error",
				"typescript/prefer-promise-reject-errors": "error",
				"typescript/prefer-reduce-type-parameter": "error",
				"typescript/prefer-regexp-exec": "error",
				"typescript/prefer-return-this-type": "error",
				"typescript/prefer-string-starts-ends-with": "error",
				"typescript/related-getter-setter-pairs": "error",
				"typescript/require-await": "error",
				"typescript/restrict-plus-operands": [
					"error",
					{
						allowAny: false,
						allowBoolean: false,
						allowNullish: false,
						allowNumberAndString: false,
						allowRegExp: false
					}
				],
				"typescript/restrict-template-expressions": [
					"error",
					{
						allowAny: false,
						allowBoolean: false,
						allowNever: false,
						allowNullish: false,
						allowNumber: false,
						allowRegExp: false
					}
				],
				"typescript/return-await": ["error", "error-handling-correctness-only"],
				"typescript/triple-slash-reference": "error",
				"typescript/unbound-method": "error",
				"typescript/unified-signatures": "error",
				"typescript/use-unknown-in-catch-callback-variable": "error",
				"use-isnan": "error",
				"valid-typeof": "error"
			}
		},
		{
			// shadcn registry output: primitives export a `cva` variants helper
			// alongside the component, which react-refresh can't fast-refresh.
			// Keep these files registry-verbatim instead of splitting them.
			files: ["src/components/ui/**/*.{ts,tsx}"],
			// Also relaxed: some registry files use `Array<T>` / defensive optional chains that our strict
			// config would flag. Scoped to the vendored ui/ dir so app code stays fully strict.
			rules: {
				"react/only-export-components": "off",
				"typescript/array-type": "off",
				"typescript/no-unnecessary-condition": "off"
			}
		},
		{
			// TanStack Router file routes export a `Route` constant (not a component) by convention and use
			// `throw redirect()` / `throw notFound()` as the framework's control-flow idiom — neither is a
			// code smell here, so the two rules that would flag them are scoped off for route files.
			files: ["src/routes/**/*.{ts,tsx}"],
			rules: {
				"react/only-export-components": "off",
				"typescript/only-throw-error": "off"
			}
		},
		{
			// The shared unauthed-page guard throws the router's `redirect()` — the same framework
			// control-flow idiom the route files use, extracted so /login and /register share one guard.
			// rootRedirect.ts is the same shape for "/": its beforeLoad body is split out so the redirect
			// switch itself is unit-testable without a router instance (see rootRedirect.test.ts).
			files: ["src/features/auth/lib/guard.ts", "src/features/shell/lib/rootRedirect.ts"],
			rules: {
				"typescript/only-throw-error": "off"
			}
		},
		{
			// `@/*` maps to `./src/*` (tsconfig + vite alias + shadcn components.json all agree),
			// so every file under src can reach every other file under src through it — no
			// legitimate relative import can exist here. Scoped to src/ only: vite.config.ts,
			// scripts/*, and vite/* live outside the alias's mapped root and need relative imports.
			files: ["src/**/*.{ts,tsx}"],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { patterns: [ALIAS_ONLY, MEDIABUNNY_REMUX_ONLY] }]
			}
		},
		{
			// The remux worker and its modules run Mediabunny, as do the worker-only input opener the media workers share,
			// the app's own demuxers it reads through, the video editor's workers and the slide-show video encoder;
			// tests exercise them directly.
			files: [
				"src/workers/remux.worker.ts",
				"src/workers/remux/**/*.{ts,tsx}",
				"src/lib/media/blockInput.ts",
				"src/lib/media/demux/**/*.{ts,tsx}",
				"src/features/preview/videoEdit/worker/**/*.{ts,tsx}",
				"src/features/presentation/workers/slideVideo.ts",
				"src/tests/**/*.{ts,tsx}"
			],
			rules: {
				"eslint-js/no-restricted-imports": ["error", { patterns: [ALIAS_ONLY] }]
			}
		},
		{
			// Everything ships in one bundle (codeSplitting: false), so a dynamic import only adds an async
			// hop and hides import cycles. The env-gated e2e hooks are dead-code-eliminated from normal builds.
			files: ["src/**/*.{ts,tsx}"],
			excludeFiles: ["src/tests/**"],
			rules: {
				"eslint-js/no-restricted-syntax": [
					"error",
					{
						selector: "ImportExpression:not([source.value='@/e2e-hooks'])",
						message: "No dynamic imports in app code; import statically."
					},
					...VIRTUAL_LIST_HANDLE_RENDER_READS,
					...NO_LAZY_LOADING
				]
			}
		},
		{
			// The typed-import variant, because types from the SDK are fine and its values are not. An
			// import() expression is invisible to both import rules, so it is refused outright.
			files: ["src/features/assistant/**/*.{ts,tsx}", "src/workers/assistant.worker.ts"],
			rules: {
				"eslint-js/no-restricted-imports": "off",
				"eslint-js/no-restricted-imports-ts": [
					"error",
					{ paths: ASSISTANT_RESTRICTED_PATHS, patterns: ASSISTANT_RESTRICTED_PATTERNS }
				],
				"eslint-js/no-restricted-syntax": [
					"error",
					{ selector: "ImportExpression", message: "A dynamic import would slip past the assistant's import restrictions." },
					...ASSISTANT_NO_DESKTOP_GLOBAL,
					...VIRTUAL_LIST_HANDLE_RENDER_READS,
					...NO_LAZY_LOADING
				]
			}
		},
		{
			// e2e specs are Playwright/Node, not React — the react plugins don't apply, and Playwright's
			// fixture `use` callback trips rules-of-hooks (it reads `use` as the React hook).
			files: ["e2e/**/*.ts"],
			rules: {
				"react-hooks-js/rules-of-hooks": "off",
				"react/only-export-components": "off"
			}
		},
		{
			// Ribbon group files export their `<tab>Groups` function (the tabs.ts registry contract) beside the
			// components it renders.
			files: ["src/features/presentation/components/ribbon/*.tsx"],
			rules: {
				"react/only-export-components": "off"
			}
		}
	]
})
