import type { DesktopBridge } from "@filen/shared/desktop"

// Types the VITE_E2E test hooks the app installs on `window` (src/e2e-hooks/index.ts) for use inside
// Playwright page.evaluate callbacks. Kept as a standalone, minimal mirror because the e2e project
// cannot import the browser module directly — it pulls in Vite-only `?worker` imports that tsc can't
// resolve. Declared non-optional: every spec waits for the hooks before touching them.
//
// rawStringifiedClient/createTestFile return real SDK records (bigint fields included)
// — safe here because these types are only ever consumed INSIDE a page.evaluate callback (structured
// clone within the browser), never returned across the Playwright<->page bridge itself (JSON-only,
// bigint-unsafe) — so `unknown` is precise enough for this mirror; sw.spec.ts never inspects their
// shape, only forwards them into a postMessage the same way the real page code would.
interface E2eHooks {
	mint: (email: string, password: string) => Promise<string>
	dumpSession: () => Promise<string>
	probeAuthedRead: () => Promise<boolean>
	kvSet: (key: string, value: string) => Promise<void>
	kvGet: (key: string) => Promise<string | null>
	kvHas: (key: string) => Promise<boolean>
	kvFindValue: (needle: string) => Promise<string[]>
	kvDigests: () => Promise<string[]>
	setUserCombo: (actionId: string, combo: string) => Promise<void>
	comboFor: (actionId: string) => string
	clearPreviews: () => void
	rawStringifiedClient: () => Promise<unknown>
	createTestFile: (name: string, content: string, parentUuid?: string | null) => Promise<unknown>
	createTestDirectories: (parentUuid: string, names: readonly string[]) => Promise<void>
	deleteTestNoteByUuid: (uuid: string) => Promise<void>
	// Return type is trimmed to the one field notes.spec.ts actually reads (`uuid`) — same "mirror only
	// what a spec needs" rule as rawStringifiedClient/createTestFile's own `unknown` above.
	createTestNoteWithContent: (
		noteType: "text" | "code" | "md" | "rich" | "checklist",
		content: string,
		title: string
	) => Promise<{ uuid: string }>
	readTestNoteContentByUuid: (uuid: string) => Promise<string | null>
	setTestNoteContentByUuid: (uuid: string, content: string) => Promise<void>
	renameTestNoteByUuid: (uuid: string, title: string) => Promise<void>
	readPersistedInflightContent: (uuid: string) => Promise<string | null>
	listTestNoteUuids: () => Promise<string[]>
	// `minAgeMs` is optional on every sweep: an in-test teardown removes whatever it matches, while the
	// pre-run cleanup passes a window wider than any run so a concurrently running suite's live items
	// can never match (src/e2e-hooks/index.ts's olderThan).
	sweepTestNotesByTitlePrefix: (prefix: string, minAgeMs?: number) => Promise<number>
	sweepTestTagsByNamePrefix: (prefix: string, minAgeMs?: number) => Promise<number>
	sweepTestDriveDebris: (
		target: "root" | "trash",
		limit: number,
		minAgeMs?: number,
		strayFileNames?: readonly string[]
	) => Promise<number>
	thumbnailFileStat: (parentUuid: string, name: string) => Promise<{ size: number; lastModified: number } | null>
	createTestSelfChat: (name?: string) => Promise<string>
	findTestChatByName: (name: string) => Promise<string | null>
	deleteTestChatByUuid: (uuid: string) => Promise<void>
	listTestChatUuids: () => Promise<string[]>
	readTestChatMessageTexts: (uuid: string) => Promise<string[]>
	enqueueTestChatMessage: (chatUuid: string, content: string) => Promise<boolean>
	readPersistedInflightChatMessages: (chatUuid: string) => Promise<string[] | null>
	sweepTestChatsByNamePrefix: (prefix: string, minAgeMs?: number) => Promise<number>
	archiveCatalogueReport: () => Promise<ArchiveCatalogueRow[]>
	pendingSdkCalls: () => { method: string; ageMs: number }[]
	pendingWorkerCalls: () => { method: string; ageMs: number }[]
	patchedListingsWritten: () => boolean
	owedLockResources: () => string[]
	videosSyncSnapshot: () => Promise<VideosSyncSnapshot>
	videosSyncRestore: (snapshot: VideosSyncSnapshot) => Promise<void>
	videosSyncFileText: (name: string) => Promise<string | null>
	pruneDeadVideoRoots: (minAgeMs: number) => Promise<number>
	clearPhotosRoots: () => Promise<number>
	nativeImageSupport: () => Promise<{ heic: boolean; jxl: boolean }>
	forceDecodedImages: () => Promise<void>
	assistantStub: (script: AssistantStubScript) => void
	assistantStubRequests: () => AssistantStubRequest[]
}

// The scripted assistant model (src/e2e-hooks/assistantStub.ts), mirrored: plain JSON across the bridge.
export interface AssistantStubScript {
	route?: string
	steps?: readonly (readonly { name: string; args: Record<string, unknown> }[])[]
	reply?: string
	draft?: string
	extract?: string
	transform?: string
	formula?: string
	notes?: string
	// A PDF form fill: each field's value by its label.
	form?: Record<string, string>
}

export interface AssistantStubRequest {
	kind: "router" | "step" | "reply" | "draft" | "extract" | "transform" | "formula" | "notes" | "form"
	tools: string[]
	last: string
}

// `.filen/videos` as a Videos spec found it (src/e2e-hooks/videosSync.ts): plain strings, so it crosses the
// Playwright bridge as it is.
export interface VideosSyncSnapshot {
	dotFilen: string | null
	dir: string | null
	files: { name: string; uuid: string; versions: string[]; text: string }[]
}

// One compress-catalogue entry as the real wasm answers it (src/e2e-hooks/index.ts). Plain numbers and
// strings only, so it crosses the Playwright bridge as it is.
export interface ArchiveCatalogueRow {
	choice: string
	method: string | null
	extension: string
	levels: { min: number; max: number; defaultLevel: number } | null
	maxLevel: number | null
	probeMemory: number | null
	levelMemory: (number | null)[]
}

declare global {
	interface Window {
		__filenE2E: E2eHooks
		readonly desktop?: DesktopBridge
	}
}

export {}
