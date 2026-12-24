import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { QueryClient, onlineManager, type Query } from "@tanstack/react-query"
import { type } from "arktype"
import type { Note } from "@filen/sdk-rs"
import { mockNote } from "@/tests/fixtures/notes"

// The real sdk client imports a Vite `?worker`, unresolvable under node vitest — mock it to the two
// note ops the outbox calls (setNoteContent push + getNoteContent conflict peek / reconcile).
const { setNoteContent, getNoteContent, listNotes } = vi.hoisted(() => ({
	setNoteContent: vi.fn<(note: Note, content: string, preview: string) => Promise<Note>>(),
	getNoteContent: vi.fn<(note: Note) => Promise<string | undefined>>(),
	listNotes: vi.fn<() => Promise<Note[]>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { setNoteContent, getNoteContent, listNotes } }))

// Durable outbox backend — a plain Map standing in for the kv adapter, same boundary preferences.test
// uses. The envelope+schema contract is covered by adapter.test / the schema test below; here we only
// need get/set/delete mechanics, and to spy that the immediate-persist fires.
const { kvStore, kvGetJson, kvSetJson, kvDelete } = vi.hoisted(() => {
	const store = new Map<string, unknown>()

	return {
		kvStore: store,
		kvGetJson: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
		kvSetJson: vi.fn((key: string, value: unknown) => {
			store.set(key, value)

			return Promise.resolve()
		}),
		kvDelete: vi.fn((key: string) => {
			store.delete(key)

			return Promise.resolve()
		})
	}
})

vi.mock("@/lib/storage/adapter", () => ({ kvGetJson, kvSetJson, kvDelete }))

// A bare QueryClient stands in for the real persisted singleton (which pulls the storage worker) —
// same rationale as contacts.test. The outbox reads/writes the note-content cache and the notes list
// through it, so it must be a genuine client, shared by every importer via this one mocked object.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { toast } = vi.hoisted(() => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

vi.mock("sonner", () => ({ toast }))

vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key } }))

const { indexRecord } = vi.hoisted(() => ({ indexRecord: vi.fn() }))

vi.mock("@/features/notes/lib/searchIndex", () => ({ noteSearchIndex: { record: indexRecord, remove: vi.fn() } }))

import { queryClient as testQueryClient } from "@/queries/client"
import { Sync } from "@/features/notes/lib/sync"
import { NOTES_QUERY_KEY, notesQueryUpdate } from "@/features/notes/queries/notes"
import { noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { useNotesInflightStore, type InflightContent } from "@/features/notes/store/useNotesInflight"
import { Semaphore, hashNoteContent } from "@filen/shared"
import { inflightContentSchema, noteKindForPreview } from "@/features/notes/lib/sync.logic"
import { deriveSessionBaseHash } from "@/features/notes/hooks/useNoteEditor.logic"
import { holdNoteForRemoteEdit, releaseAllNoteHolds } from "@/features/notes/lib/remoteEditHolds"
import { isOwnNotePush } from "@/features/notes/lib/pushEchoes"
import { log } from "@/lib/log"
import {
	forgetTabEditor,
	forgetTabEditors,
	seedTabEditor,
	tabEditorBaseHash,
	tabEditorChanged,
	tabEditorDirty
} from "@/features/notes/lib/tabEditors"

function makeNote(uuid: string, overrides: Partial<Note> = {}): Note {
	return mockNote({ uuid: uuid as Note["uuid"], title: `note-${uuid}`, ...overrides })
}

function sdkError(kind: string): { species: "sdk"; kind: string; label: string; message: string } {
	return { species: "sdk", kind, label: kind, message: kind }
}

function setStore(content: InflightContent): void {
	useNotesInflightStore.setState({ inflightContent: content })
}

function getStore(): InflightContent {
	return useNotesInflightStore.getState().inflightContent
}

// The QUEUE alone — what the push loop drains — not the broader "is the user editing this note" test
// (noteIsEditing), which also counts a live editor session. No test in this file opens one.
function queued(uuid: string): boolean {
	return (getStore()[uuid] ?? []).length > 0
}

// The editor's seed gate: false means "this tab's outbox has not spoken yet", never "clean".
function hydrated(): boolean {
	return useNotesInflightStore.getState().outboxHydrated
}

function firstCallOrder(spy: { mock: { invocationCallOrder: number[] } }): number {
	const order = spy.mock.invocationCallOrder[0]

	if (order === undefined) {
		throw new Error("spy was never called")
	}

	return order
}

// The outcome a step waits for, checked every turn: a loaded runner can outlast any fixed time budget.
async function until(outcome: () => unknown): Promise<void> {
	await vi.waitFor(outcome, { interval: 1, timeout: 5000 })
}

let mutexes: MockInstance<Semaphore["acquire"]>

// Every outbox is quiet: each restore and push pass started ran to its end (each holds its outbox's
// mutex), and every lock asked for was granted, or waits on one held.
async function settled(): Promise<void> {
	await until(async () => {
		const { held = [], pending = [] } = await navigator.locks.query()
		const heldNames = new Set(held.map(lock => lock.name))

		expect(pending.filter(lock => !heldNames.has(lock.name))).toEqual([])
		expect(mutexes.mock.contexts.filter(mutex => mutex instanceof Semaphore && mutex.count() > 0)).toHaveLength(0)
	})
}

// A content read still running, as the editor's mount read would be; `seed` makes it a refetch over data.
function startNeverSettlingContentRead(uuid: string, seed?: string): Query<string> {
	const queryKey = noteContentQueryKey(uuid)

	if (seed !== undefined) {
		testQueryClient.setQueryData(queryKey, seed)
	}

	testQueryClient.query({ queryKey, queryFn: () => new Promise<string>(() => undefined) }).catch(() => undefined)

	const query = testQueryClient.getQueryCache().find<string>({ queryKey, exact: true })

	if (query?.state.fetchStatus !== "fetching") {
		throw new Error("content read not started")
	}

	return query
}

// Build + start a fresh Sync whose init has settled (empty disk unless a test pre-seeds kvStore).
async function startedSync(): Promise<Sync> {
	const s = new Sync()
	s.start()
	// restoreFromDisk (empty disk here) resolves initPromise; let the microtask chain land.
	await settled()

	return s
}

beforeEach(() => {
	mutexes = vi.spyOn(Semaphore.prototype, "acquire")
	kvStore.clear()
	kvGetJson.mockClear()
	kvSetJson.mockClear()
	kvDelete.mockClear()
	setNoteContent.mockReset()
	getNoteContent.mockReset()
	listNotes.mockReset()
	toast.mockClear()
	toast.error.mockClear()
	setStore({})
	useNotesInflightStore.setState({ outboxHydrated: false, failedNotes: {} })
	testQueryClient.clear()
	onlineManager.setOnline(true)
})

afterEach(() => {
	vi.useRealTimers()
	releaseAllNoteHolds()
})

// ── Pure helpers ────────────────────────────────────────────────────────────

describe("inflightContentSchema — corrupt persisted outbox dropped (adaptation A)", () => {
	const note = makeNote("a")

	it("accepts a well-formed record of entry arrays", () => {
		const out = inflightContentSchema({ a: [{ timestamp: 1, content: "x", note }] })

		expect(out instanceof type.errors).toBe(false)
		expect(out).toMatchObject({ a: [{ content: "x" }] })
	})

	it("rejects a corrupt entry (missing content)", () => {
		const out = inflightContentSchema({ a: [{ timestamp: 1, note }] })

		expect(out instanceof type.errors).toBe(true)

		if (out instanceof type.errors) {
			expect(out.summary).toContain("content")
		}
	})

	it("rejects a non-object note snapshot", () => {
		const out = inflightContentSchema({ a: [{ timestamp: 1, content: "x", note: "not-an-object" }] })

		expect(out instanceof type.errors).toBe(true)

		if (out instanceof type.errors) {
			expect(out.summary).toContain("note")
		}
	})
})

describe("noteKindForPreview", () => {
	it("maps checklist/rich to themselves and everything else to other", () => {
		expect(noteKindForPreview("checklist")).toBe("checklist")
		expect(noteKindForPreview("rich")).toBe("rich")
		expect(noteKindForPreview("text")).toBe("other")
		expect(noteKindForPreview("md")).toBe("other")
		expect(noteKindForPreview("code")).toBe("other")
	})
})

// ── Sync class: intake, persistence, push loop ──────────────────────────────

describe("enqueue — immediate-persist BEFORE the debounce (survives-window-close guarantee)", () => {
	it("persists the whole outbox to disk immediately, before the 3s push fires", async () => {
		vi.useFakeTimers()

		const s = new Sync()
		s.start()
		await vi.advanceTimersByTimeAsync(0)

		const note = makeNote("a")
		setNoteContent.mockResolvedValue(note)
		kvSetJson.mockClear()

		await s.enqueue(note, "hello")

		// Disk write already happened; the debounced push has NOT.
		expect(kvSetJson).toHaveBeenCalledWith("inflightNoteContent", expect.any(Object))
		expect(setNoteContent).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(3000)

		expect(setNoteContent).toHaveBeenCalledTimes(1)
	})
})

describe("push loop — prune by LOCAL author-time during the round trip", () => {
	it("keeps an entry typed mid-push and drops the one it actually sent", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 100, content: "first", note }] })

		// Simulate the user typing again WHILE the push is in flight.
		setNoteContent.mockImplementation(() => {
			setStore({
				a: [
					{ timestamp: 100, content: "first", note },
					{ timestamp: 200, content: "typed-during-push", note }
				]
			})

			return Promise.resolve(note)
		})

		s.executeNow()
		await settled()

		// The pass started with only t=100, so syncedUpTo = 100 — it sends t=100's content. The prune
		// keeps strictly-newer entries, so the t=200 keystroke typed mid-push survives.
		const remaining = getStore()["a"]

		expect(remaining).toHaveLength(1)
		expect(remaining?.[0]?.content).toBe("typed-during-push")
	})
})

describe("push loop — search index", () => {
	it("indexes the pushed content at the edited time the push returned", async () => {
		const s = await startedSync()
		const note = makeNote("a")
		const pushed = { ...note, editedTimestamp: 50n }

		indexRecord.mockClear()
		setNoteContent.mockResolvedValue(pushed)
		setStore({ a: [{ timestamp: 100, content: "pushed text", note }] })

		s.executeNow()
		await settled()

		expect(indexRecord).toHaveBeenCalledWith(pushed, "pushed text")
	})

	it("indexes nothing for a push that failed", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		indexRecord.mockClear()
		setNoteContent.mockRejectedValue(new Error("network"))
		setStore({ a: [{ timestamp: 100, content: "unsent", note }] })

		s.executeNow()
		await settled()

		expect(indexRecord).not.toHaveBeenCalled()
	})
})

describe("push loop — offline-keep-forever on a network-class rejection", () => {
	it("never drops the entry across repeated passes", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "offline-edit", note }] })
		setNoteContent.mockRejectedValue(sdkError("Reqwest"))

		for (let i = 0; i < 4; i++) {
			s.executeNow()
			await settled()
		}

		expect(getStore()["a"]?.[0]?.content).toBe("offline-edit")
	})
})

describe("push loop — bounded drop at 3 non-retryable SDK rejections + reset on success", () => {
	it("keeps for two strikes then drops on the third", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "readonly-edit", note }] })
		setNoteContent.mockRejectedValue(sdkError("Server"))

		s.executeNow()
		await settled()
		expect(queued("a")).toBe(true)

		s.executeNow()
		await settled()
		expect(queued("a")).toBe(true)

		s.executeNow()
		await settled()
		expect(queued("a")).toBe(false)
		await until(() => {
			expect(toast.error).toHaveBeenCalledExactlyOnceWith("notes:noteSaveGaveUp")
		})
		s.cancel()
	})

	it("resets the strike count after a successful push", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		// Two strikes.
		setStore({ a: [{ timestamp: 1, content: "e1", note }] })
		setNoteContent.mockRejectedValue(sdkError("Server"))
		s.executeNow()
		await settled()
		s.executeNow()
		await settled()
		expect(queued("a")).toBe(true)

		// A success drains the note and clears its counter.
		setNoteContent.mockResolvedValue(note)
		s.executeNow()
		await settled()
		expect(queued("a")).toBe(false)

		// A brand-new edit that fails ONCE must NOT drop — the counter restarted from zero.
		setStore({ a: [{ timestamp: 2, content: "e2", note }] })
		setNoteContent.mockRejectedValue(sdkError("Server"))
		s.executeNow()
		await settled()
		expect(queued("a")).toBe(true)
		s.cancel()
	})
})

describe("push loop — a server fault or rate limit is keep-for-retry, never counted toward the drop", () => {
	it.each(["internal_error", "rate_limited"])(
		"survives more than three %s answers and leaves the strike count alone",
		async serverCode => {
			const s = await startedSync()
			const note = makeNote("a")
			const pass = async () => {
				s.executeNow()
				await settled()
			}

			setStore({ a: [{ timestamp: 1, content: "edit", note }] })
			setNoteContent.mockRejectedValue(sdkError("Server"))
			await pass()
			await pass()

			setNoteContent.mockRejectedValue({ ...sdkError("Server"), serverCode })

			for (let i = 0; i < 4; i += 1) {
				await pass()
			}

			expect(queued("a")).toBe(true)
			expect(toast.error).not.toHaveBeenCalled()

			setNoteContent.mockRejectedValue(sdkError("Server"))
			await pass()

			expect(queued("a")).toBe(false)
			s.cancel()
		}
	)
})

describe("push loop — Unauthenticated is keep-for-retry, never counted toward the drop", () => {
	it("survives more than three Unauthenticated rejections", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "reauth-edit", note }] })
		setNoteContent.mockRejectedValue(sdkError("Unauthenticated"))

		for (let i = 0; i < 5; i++) {
			s.executeNow()
			await settled()
		}

		expect(queued("a")).toBe(true)
	})
})

describe("push loop — conflict DETECTION: local wins, one toast per note per pass", () => {
	it("pushes local content and toasts once when the cloud moved past our base", async () => {
		const s = await startedSync()
		const note = makeNote("a", { title: "My Note" })
		const base = hashNoteContent("original")

		setStore({ a: [{ timestamp: 1, content: "my local text", note, baseContentHash: base }] })
		getNoteContent.mockResolvedValue("changed-on-another-device")
		setNoteContent.mockResolvedValue(note)

		s.executeNow()
		await settled()

		// Local wins: the push carries our text, unconditionally.
		expect(setNoteContent).toHaveBeenCalledWith(note, "my local text", expect.any(String))
		// Exactly one overwrite toast.
		expect(toast).toHaveBeenCalledTimes(1)
		expect(toast).toHaveBeenCalledWith("notes:noteOverwroteNewerRemoteChanges")
	})

	it("does not toast when the cloud still matches our session base", async () => {
		const s = await startedSync()
		const note = makeNote("a")
		const base = hashNoteContent("original")

		setStore({ a: [{ timestamp: 1, content: "my edit", note, baseContentHash: base }] })
		getNoteContent.mockResolvedValue("original")
		setNoteContent.mockResolvedValue(note)

		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenCalledTimes(1)
		expect(toast).not.toHaveBeenCalled()
	})
})

describe("push loop — remote-edit dialog and a cloud already holding the content", () => {
	it("skips a note whose remote-edit dialog is open, keeping its entries, and pushes it once released", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "mine", note }], b: [{ timestamp: 1, content: "other", note: makeNote("b") }] })
		setNoteContent.mockImplementation(n => Promise.resolve(n))
		holdNoteForRemoteEdit("a")

		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenCalledTimes(1)
		expect(setNoteContent).toHaveBeenCalledWith(expect.objectContaining({ uuid: "b" }), "other", expect.any(String))
		expect(queued("a")).toBe(true)

		// Releasing the hold runs the pass on its own: no keystroke or other trigger needed.
		releaseAllNoteHolds()
		await until(() => {
			expect(queued("a")).toBe(false)
		})
		await settled()

		expect(setNoteContent).toHaveBeenCalledWith(note, "mine", expect.any(String))
		s.cancel()
	})

	it("pushes a held note once a hold taken in another tab goes away (dismissed, or its tab closed)", async () => {
		const s = await startedSync()
		const note = makeNote("a")
		let releaseOther = (): void => undefined
		const otherTabHold = new Promise<void>(resolve => {
			releaseOther = resolve
		})

		// Another tab's dialog: the shared lock alone, not this tab's own hold.
		void navigator.locks.request("filen-web-notes-remote-edit:a", { mode: "shared" }, () => otherTabHold)
		setStore({ a: [{ timestamp: 1, content: "mine", note }] })
		setNoteContent.mockImplementation(n => Promise.resolve(n))

		s.executeNow()
		await settled()

		expect(setNoteContent).not.toHaveBeenCalled()

		releaseOther()
		await until(() => {
			expect(queued("a")).toBe(false)
		})
		await settled()

		expect(setNoteContent).toHaveBeenCalledExactlyOnceWith(note, "mine", expect.any(String))
		s.cancel()
	})

	it("sends nothing when the peek finds the content already in the cloud, and drains the entry", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "theirs", note, baseContentHash: hashNoteContent("theirs") }] })
		getNoteContent.mockResolvedValue("theirs")

		s.executeNow()
		await settled()

		expect(setNoteContent).not.toHaveBeenCalled()
		expect(queued("a")).toBe(false)
		expect(testQueryClient.getQueryData(noteContentQueryKey("a"))).toBe("theirs")
		expect(isOwnNotePush("a", hashNoteContent("theirs"))).toBe(false)
		expect(toast).not.toHaveBeenCalled()
	})

	it("puts their content back over this tab's own push that landed after it, without an overwrite warning", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "mine", note }] })
		setNoteContent.mockResolvedValue(note)

		s.executeNow()
		await settled()

		// "Load theirs" queued their content; the cloud holds this tab's push of "mine".
		s.dropEntry("a")
		await s.enqueueAnswer(note, "theirs", hashNoteContent("theirs"))
		getNoteContent.mockResolvedValue("mine")

		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenLastCalledWith(note, "theirs", expect.any(String))
		expect(toast).not.toHaveBeenCalled()
	})

	it("reports an edit typed on the version before this browser's last push as burying it", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "tab 2 text", note, baseContentHash: hashNoteContent("old") }] })
		setNoteContent.mockResolvedValue(note)
		getNoteContent.mockResolvedValue("old")

		s.executeNow()
		await settled()

		// Another tab typed on "old" too, never having seen tab 2's text.
		await s.enqueue(note, "tab 1 text", hashNoteContent("old"))
		getNoteContent.mockResolvedValue("tab 2 text")

		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenLastCalledWith(note, "tab 1 text", expect.any(String))
		expect(toast).toHaveBeenCalledExactlyOnceWith("notes:noteOverwroteNewerRemoteChanges")
	})

	it("the tab that typed the pushed text builds on it: clean once drained, and its next session is based on it", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		forgetTabEditors()
		seedTabEditor("a", "a:1", "old", "old")
		tabEditorChanged("a", "mine")
		await s.enqueue(note, "mine", hashNoteContent("old"))
		getNoteContent.mockResolvedValue("old")
		setNoteContent.mockResolvedValue(note)

		expect(tabEditorDirty("a")).toBe(true)

		s.executeNow()
		await settled()

		expect(queued("a")).toBe(false)
		expect(tabEditorDirty("a")).toBe(false)
		expect(tabEditorBaseHash("a")).toBe(hashNoteContent("mine"))
		forgetTabEditors()
	})
})

describe("push loop — session-base renewal across a full drain (no false overwrite alarm)", () => {
	// Reproduces the editor↔outbox loop the false-alarm bug lived in: an edit, an autosave that FULLY
	// drains the outbox (writing the pushed content back into the cache), then another edit of the same
	// session. The base the editor stamps must track the just-synced content, or the second push mistakes
	// the note's own prior push for a divergent remote edit and cries wolf.
	it("does not toast on the edit that follows an autosave drain of the same session", async () => {
		const s = await startedSync()
		const note = makeNote("a", { title: "My Note" })

		// Mount: seed is the cloud content ("A"), no session yet.
		let base = deriveSessionBaseHash({ seed: "A", hasInflight: false, current: null })

		// Cloud is still "A" when the first push peeks it; the push makes "v1" the cloud content.
		getNoteContent.mockResolvedValue("A")
		setNoteContent.mockResolvedValue(note)

		// Type "v1" and let the autosave drain the outbox fully.
		await s.enqueue(note, "v1", base)
		s.executeNow()
		await settled()

		expect(queued("a")).toBe(false)

		// The drain wrote "v1" back into the content cache — the seed the editor recomputes is byte-equal
		// to what it read mid-session, yet the base MUST renew to hash("v1") on the drain edge.
		const seedAfterDrain = testQueryClient.getQueryData<string>(noteContentQueryKey("a")) ?? ""

		expect(seedAfterDrain).toBe("v1")

		base = deriveSessionBaseHash({ seed: seedAfterDrain, hasInflight: false, current: base })

		// Type "v2". Cloud is now "v1" — our OWN prior push, not a remote edit.
		getNoteContent.mockResolvedValue("v1")
		await s.enqueue(note, "v2", base)
		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenLastCalledWith(note, "v2", expect.any(String))
		// The renewed base equals the cloud content, so no false overwrite alarm fires.
		expect(toast).not.toHaveBeenCalled()
	})

	it("still toasts when a genuine remote edit diverged from the session base", async () => {
		const s = await startedSync()
		const note = makeNote("a", { title: "My Note" })
		const base = deriveSessionBaseHash({ seed: "A", hasInflight: false, current: null })

		// A real concurrent edit on another device moved the cloud past our base.
		getNoteContent.mockResolvedValue("changed-on-another-device")
		setNoteContent.mockResolvedValue(note)

		await s.enqueue(note, "v2", base)
		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenCalledWith(note, "v2", expect.any(String))
		expect(toast).toHaveBeenCalledTimes(1)
		expect(toast).toHaveBeenCalledWith("notes:noteOverwroteNewerRemoteChanges")
	})
})

describe("cancel() — suppresses the disk flush of an in-flight pass", () => {
	it("writes nothing to disk after the pass is aborted", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "edit", note }] })

		const gate = Promise.withResolvers<Note>()
		setNoteContent.mockReturnValue(gate.promise)

		s.executeNow()
		await vi.waitFor(() => {
			expect(setNoteContent).toHaveBeenCalledTimes(1)
		})

		// The push is in flight; clear the persistence spies, cancel, then let the push resolve.
		kvSetJson.mockClear()
		kvDelete.mockClear()
		s.cancel()
		gate.resolve(note)
		await settled()

		expect(kvSetJson).not.toHaveBeenCalled()
		expect(kvDelete).not.toHaveBeenCalled()
	})
})

describe("flushToDisk — a snapshot keeps the session it was taken in", () => {
	it("never writes a pre-shutdown snapshot once a fresh start() replaced the session during init", async () => {
		const s = new Sync()
		const note = makeNote("a")

		// Init is still pending (no start yet), so the flush parks on it.
		const flushed = s.flushToDisk({ a: [{ timestamp: 1, content: "previous-account", note }] })

		s.cancel()
		s.start()

		await expect(flushed).resolves.toBe(false)
		await settled()

		expect(kvSetJson).not.toHaveBeenCalled()
		expect(kvStore.has("inflightNoteContent")).toBe(false)
	})
})

describe("restoreFromDisk — replay-on-launch hydrates before any network, drops synced/gone (adaptation C)", () => {
	it("hydrates the store from disk and drops an entry whose content equals the cloud", async () => {
		const noteA = makeNote("a")
		const noteB = makeNote("b")

		// Disk holds two pending notes: A's content is already the cloud value (synced), B still differs.
		kvStore.set("inflightNoteContent", {
			a: [{ timestamp: 1, content: "already-synced", note: noteA }],
			b: [{ timestamp: 1, content: "still-pending", note: noteB }]
		})

		listNotes.mockResolvedValue([noteA, noteB])
		getNoteContent.mockImplementation((n: Note) => Promise.resolve(n.uuid === noteA.uuid ? "already-synced" : "cloud-old"))
		setNoteContent.mockResolvedValue(noteB)

		const s = new Sync()
		s.start()
		await settled()

		// A was reconciled away (matched cloud); B survives as genuine pending work and then gets pushed.
		expect(queued("a")).toBe(false)
		await vi.waitFor(() => {
			expect(queued("b")).toBe(false)
		})
		expect(setNoteContent).toHaveBeenCalledWith(noteB, "still-pending", expect.any(String))
	})

	it("drops entries for notes no longer present in the cloud", async () => {
		const gone = makeNote("gone")

		kvStore.set("inflightNoteContent", { gone: [{ timestamp: 1, content: "orphan", note: gone }] })
		listNotes.mockResolvedValue([])

		const s = new Sync()
		s.start()
		await settled()

		expect(queued("gone")).toBe(false)
	})

	it("hydrates unconditionally when offline (no reconcile, entry kept for reconnect)", async () => {
		onlineManager.setOnline(false)

		const note = makeNote("a")
		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "offline-boot", note }] })

		const s = new Sync()
		s.start()
		await settled()

		expect(queued("a")).toBe(true)
		expect(listNotes).not.toHaveBeenCalled()

		onlineManager.setOnline(true)
	})

	it("writes the pushed content forward into the note-content query cache", async () => {
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "pushed-text", note }] })
		setNoteContent.mockResolvedValue(note)

		const s = await startedSync()
		s.executeNow()
		await settled()

		expect(testQueryClient.getQueryData(noteContentQueryKey("a"))).toBe("pushed-text")
	})

	// A read snapshotted before the push resolves after it, overwriting the pushed content with pre-edit
	// bytes AND advancing dataUpdatedAt — which remounts the editor onto the stale text.
	it("aborts an in-flight content read BEFORE writing the pushed content forward", async () => {
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "pushed-text", note }] })
		setNoteContent.mockResolvedValue(note)

		const s = await startedSync()
		const read = startNeverSettlingContentRead("a", "pre-edit")
		const cancelSpy = vi.spyOn(read, "cancel")
		const setSpy = vi.spyOn(testQueryClient, "setQueryData")

		s.executeNow()
		await settled()

		expect(cancelSpy).toHaveBeenCalledWith({ revert: true })
		expect(firstCallOrder(cancelSpy)).toBeLessThan(firstCallOrder(setSpy))
		expect(read.state.fetchStatus).toBe("idle")
		expect(testQueryClient.getQueryData(noteContentQueryKey("a"))).toBe("pushed-text")
	})
})

describe("restoreFromDisk — undecryptable cloud content never prunes a persisted draft", () => {
	it("keeps a disk-restored empty draft when the cloud content could not be decrypted", async () => {
		const note = makeNote("a")

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "", note }] })
		listNotes.mockResolvedValue([note])
		// The old `?? ""` read this as "cloud is empty too" and pruned a real draft.
		getNoteContent.mockResolvedValue(undefined)
		setNoteContent.mockResolvedValue(note)

		const s = new Sync()
		s.start()
		await settled()

		expect(setNoteContent).toHaveBeenCalledWith(note, "", expect.any(String))
	})

	it("still prunes the genuine already-synced case: cloud resolves the same empty string", async () => {
		const note = makeNote("a")

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "", note }] })
		listNotes.mockResolvedValue([note])
		getNoteContent.mockResolvedValue("")

		const s = new Sync()
		s.start()
		await settled()

		expect(queued("a")).toBe(false)
		expect(setNoteContent).not.toHaveBeenCalled()
	})
})

describe("conflict peek — an undecryptable peek pushes unchecked", () => {
	it("pushes and stays silent when the cloud content cannot be decrypted", async () => {
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "local", note, baseContentHash: hashNoteContent("base") }] })
		getNoteContent.mockResolvedValue(undefined)
		setNoteContent.mockResolvedValue(note)

		const s = await startedSync()
		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenCalledWith(note, "local", expect.any(String))
		expect(toast).not.toHaveBeenCalled()
	})
})

// The editor freezes its seed at its first ready render and only re-derives it on a remount-key
// change, so a seed taken while the store was still empty-because-unloaded paints the server's
// pre-edit content over a queued edit and never corrects itself. The gate below is what the editor
// waits on; these pin that it always opens, and opens EARLY (a network reconcile must not delay it).
describe("outbox hydration gate — the editor's seed may never precede the restored queue", () => {
	it("starts closed and opens once the disk restore has merged into the store", async () => {
		const note = makeNote("a")

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "draft", note }] })
		listNotes.mockResolvedValue([note])
		getNoteContent.mockResolvedValue("cloud-old")
		setNoteContent.mockResolvedValue(note)

		expect(hydrated()).toBe(false)

		const s = new Sync()
		s.start()
		await settled()

		expect(hydrated()).toBe(true)
		expect(s.outboxRole).toBe("leader")
	})

	it("opens BEFORE the cloud reconcile — a network round trip must not hold the editor's first paint", async () => {
		const note = makeNote("a")

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "draft", note }] })

		const cloud = Promise.withResolvers<Note[]>()

		listNotes.mockReturnValue(cloud.promise)
		setNoteContent.mockResolvedValue(note)

		const s = new Sync()

		s.start()
		await until(() => {
			expect(hydrated()).toBe(true)
		})

		// The reconcile is still in flight, yet the store already holds the restored draft and the gate is
		// open — an editor mounting now seeds from the draft, not from the server.
		expect(queued("a")).toBe(true)
		expect(hydrated()).toBe(true)

		cloud.resolve([note])
		getNoteContent.mockResolvedValue("cloud-old")
		await settled()
	})

	it("cancels a content read issued before hydration for a note the disk still owes", async () => {
		const note = makeNote("a")

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "draft", note }] })
		listNotes.mockResolvedValue([note])
		getNoteContent.mockResolvedValue("cloud-old")
		setNoteContent.mockResolvedValue(note)

		const read = startNeverSettlingContentRead("a")
		const s = new Sync()

		s.start()
		await settled()

		expect(read.state.fetchStatus).toBe("idle")
		expect(s.outboxRole).toBe("leader")
	})

	it("opens on an EMPTY disk and on a failed disk read — neither may wedge the editor", async () => {
		const empty = new Sync()

		empty.start()
		await settled()

		expect(hydrated()).toBe(true)

		useNotesInflightStore.setState({ outboxHydrated: false })
		kvGetJson.mockRejectedValueOnce(new Error("kv unavailable"))

		const failed = new Sync()

		failed.start()
		await settled()

		expect(hydrated()).toBe(true)
	})

	it("closes again on the terminal shutdown — the store no longer reflects any account's outbox", async () => {
		const s = await startedSync()

		expect(hydrated()).toBe(true)

		s.cancel()

		expect(hydrated()).toBe(false)
	})
})

describe("cancel() — TERMINAL shutdown", () => {
	it("leaves the signal aborted so a later executeNow() writes nothing to disk", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		s.cancel()
		setStore({ a: [{ timestamp: 1, content: "edit", note }] })
		setNoteContent.mockResolvedValue(note)
		kvSetJson.mockClear()
		kvDelete.mockClear()

		s.executeNow()
		await settled()

		expect(kvSetJson).not.toHaveBeenCalled()
		expect(kvDelete).not.toHaveBeenCalled()
	})

	it("flushToDisk called directly after cancel() resolves false and writes nothing", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		s.cancel()
		kvSetJson.mockClear()
		kvDelete.mockClear()

		await expect(s.flushToDisk({ a: [{ timestamp: 1, content: "edit", note }] })).resolves.toBe(false)
		expect(kvSetJson).not.toHaveBeenCalled()
		expect(kvDelete).not.toHaveBeenCalled()
	})

	it("start() re-arms after a cancel so a re-entered shell flushes normally again", async () => {
		const s = await startedSync()
		const note = makeNote("a")

		s.cancel()
		s.start()
		await settled()

		setStore({ a: [{ timestamp: 1, content: "edit", note }] })
		setNoteContent.mockResolvedValue(note)
		kvSetJson.mockClear()
		kvDelete.mockClear()

		s.executeNow()
		await settled()

		expect(setNoteContent).toHaveBeenCalledWith(note, "edit", expect.any(String))
		expect(kvSetJson.mock.calls.length + kvDelete.mock.calls.length).toBeGreaterThan(0)
	})
})

// A failed push waits for no keystroke: one timer sends it again, 30 s, 2 min, 10 min, then every 10 min.
describe("push loop — failed pushes are sent again on a slow timer", () => {
	async function failingNote(): Promise<Sync> {
		vi.useFakeTimers()

		const s = new Sync()

		s.start()
		await vi.advanceTimersByTimeAsync(0)
		setNoteContent.mockRejectedValue(new Error("fetch failed"))
		await s.enqueue(makeNote("a"), "typed")
		// The debounce fires; the push fails.
		await vi.advanceTimersByTimeAsync(3000)

		expect(setNoteContent).toHaveBeenCalledTimes(1)

		return s
	}

	// Attempts after `ms` more of fake time.
	async function after(ms: number): Promise<number> {
		await vi.advanceTimersByTimeAsync(ms)

		return setNoteContent.mock.calls.length
	}

	it("backs off 30 s, 2 min, 10 min, then every 10 min", async () => {
		const s = await failingNote()

		expect(await after(29_999)).toBe(1)
		expect(await after(1)).toBe(2)
		expect(await after(119_999)).toBe(2)
		expect(await after(1)).toBe(3)
		expect(await after(599_999)).toBe(3)
		expect(await after(1)).toBe(4)
		expect(await after(600_000)).toBe(5)
		s.cancel()
	})

	it("starts over at 30 s once a push lands", async () => {
		const s = await failingNote()

		expect(await after(30_000)).toBe(2)
		expect(await after(120_000)).toBe(3)

		// This attempt lands; the next failure waits 30 s again.
		setNoteContent.mockResolvedValueOnce(makeNote("a"))

		expect(await after(600_000)).toBe(4)
		expect(queued("a")).toBe(false)

		await s.enqueue(makeNote("a"), "typed again")

		expect(await after(3000)).toBe(5)
		expect(await after(30_000)).toBe(6)
		s.cancel()
	})

	it("sets no timer while nothing failed", async () => {
		vi.useFakeTimers()

		const s = new Sync()

		s.start()
		await vi.advanceTimersByTimeAsync(0)
		setNoteContent.mockResolvedValue(makeNote("a"))
		await s.enqueue(makeNote("a"), "typed")
		await vi.advanceTimersByTimeAsync(3000)

		expect(vi.getTimerCount()).toBe(0)
		s.cancel()
	})

	it("sends a rejected push again on the timer until its rejection count gives up, then says so", async () => {
		vi.useFakeTimers()

		const s = new Sync()

		s.start()
		await vi.advanceTimersByTimeAsync(0)
		setNoteContent.mockRejectedValue(sdkError("Server"))
		await s.enqueue(makeNote("a"), "typed")
		await vi.advanceTimersByTimeAsync(3000)

		expect(queued("a")).toBe(true)
		expect(useNotesInflightStore.getState().failedNotes).toEqual({ a: true })
		expect(vi.getTimerCount()).toBe(1)

		expect(await after(30_000)).toBe(2)
		expect(queued("a")).toBe(true)
		expect(toast.error).not.toHaveBeenCalled()

		// The third rejection drops the edit: never silently.
		expect(await after(120_000)).toBe(3)
		expect(queued("a")).toBe(false)
		expect(toast.error).toHaveBeenCalledExactlyOnceWith("notes:noteSaveGaveUp")
		expect(useNotesInflightStore.getState().failedNotes).toEqual({})
		expect(vi.getTimerCount()).toBe(0)
		s.cancel()
	})

	it("a hidden leader waits a moment before telling of an edit it gave up on", async () => {
		vi.useFakeTimers()
		vi.stubGlobal("document", { visibilityState: "hidden" })

		const s = new Sync()

		s.start()
		await vi.advanceTimersByTimeAsync(0)
		setNoteContent.mockRejectedValue(sdkError("Server"))
		await s.enqueue(makeNote("a"), "typed")
		await vi.advanceTimersByTimeAsync(3000)
		await after(30_000)
		await after(120_000)

		expect(queued("a")).toBe(false)
		expect(toast.error).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1000)
		expect(toast.error).toHaveBeenCalledExactlyOnceWith("notes:noteSaveGaveUp")
		s.cancel()
		vi.unstubAllGlobals()
	})

	it("marks the note failed while it waits, and clears it once the push lands", async () => {
		const s = await failingNote()

		expect(useNotesInflightStore.getState().failedNotes).toEqual({ a: true })

		setNoteContent.mockResolvedValueOnce(makeNote("a"))

		expect(await after(30_000)).toBe(2)
		expect(queued("a")).toBe(false)
		expect(useNotesInflightStore.getState().failedNotes).toEqual({})
		s.cancel()
	})

	it("retries at once on executeNow (the header's Retry now)", async () => {
		const s = await failingNote()

		setNoteContent.mockResolvedValueOnce(makeNote("a"))
		s.executeNow()

		expect(await after(0)).toBe(2)
		expect(useNotesInflightStore.getState().failedNotes).toEqual({})
		s.cancel()
	})

	it("waits while offline, and the reconnect sends it", async () => {
		const s = await failingNote()

		onlineManager.setOnline(false)
		s.pauseResend()

		expect(await after(3_600_000)).toBe(1)

		onlineManager.setOnline(true)
		s.executeNow()

		expect(await after(0)).toBe(2)
		expect(await after(120_000)).toBe(3)
		s.cancel()
	})

	// The leader is often the hidden tab while the user types in a visible follower.
	it("keeps sending while the tab is hidden: the hide trigger's flush carries the schedule on", async () => {
		const s = await failingNote()

		vi.stubGlobal("document", { visibilityState: "hidden" })
		// SyncHost's hidden trigger.
		s.executeNow()

		expect(await after(0)).toBe(2)
		expect(await after(120_000)).toBe(3)
		vi.unstubAllGlobals()
		s.cancel()
	})

	it("a timer that comes due in a hidden tab still sends", async () => {
		const s = await failingNote()

		vi.stubGlobal("document", { visibilityState: "hidden" })

		expect(await after(30_000)).toBe(2)
		vi.unstubAllGlobals()
		s.cancel()
	})

	it("is cleared on cancel (logout)", async () => {
		const s = await failingNote()

		expect(vi.getTimerCount()).toBe(1)

		s.cancel()

		expect(vi.getTimerCount()).toBe(0)
		expect(await after(3_600_000)).toBe(1)
	})
})

describe("push loop — the pushed note's sidebar row", () => {
	it("takes the preview and edited time the push returns, keeping its other fields", async () => {
		const note = makeNote("a", { preview: "old", editedTimestamp: 10n })

		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		setStore({ a: [{ timestamp: 1, content: "new text", note }] })
		// A socket patch moved the row on while the push was out.
		setNoteContent.mockImplementation(() => {
			testQueryClient.setQueryData(NOTES_QUERY_KEY, [{ ...note, favorite: true }])

			return Promise.resolve({ ...note, preview: "new text", editedTimestamp: 20n })
		})

		const s = await startedSync()
		s.executeNow()
		await settled()

		expect(testQueryClient.getQueryData(NOTES_QUERY_KEY)).toEqual([
			{ ...note, favorite: true, preview: "new text", editedTimestamp: 20n }
		])
	})

	it("never rolls a row back past a newer edit it already shows", async () => {
		const note = makeNote("a", { preview: "newer", editedTimestamp: 30n })

		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		setStore({ a: [{ timestamp: 1, content: "older", note }] })
		setNoteContent.mockResolvedValue({ ...note, preview: "older", editedTimestamp: 20n })

		const s = await startedSync()
		s.executeNow()
		await settled()

		expect(testQueryClient.getQueryData(NOTES_QUERY_KEY)).toEqual([note])
	})

	it("seeds no list that was never read", async () => {
		const note = makeNote("a")

		setStore({ a: [{ timestamp: 1, content: "text", note }] })
		setNoteContent.mockResolvedValue({ ...note, editedTimestamp: 20n })

		const s = await startedSync()
		s.executeNow()
		await settled()

		expect(testQueryClient.getQueryData(NOTES_QUERY_KEY)).toBeUndefined()
	})
})

describe("flushToDisk — one write at a time", () => {
	it("coalesces the flushes asked for during a write into one write of the newest snapshot", async () => {
		const s = await startedSync()
		const note = makeNote("a")
		const first = Promise.withResolvers<undefined>()

		kvSetJson.mockClear()
		kvSetJson.mockImplementationOnce((key: string, value: unknown) => {
			kvStore.set(key, value)

			return first.promise
		})

		const flushes = [s.enqueue(note, "a"), s.enqueue(note, "ab"), s.enqueue(note, "abc"), s.enqueue(note, "abcd")]

		await until(() => {
			expect(kvSetJson).toHaveBeenCalledTimes(1)
		})
		expect(kvSetJson).toHaveBeenCalledTimes(1)

		first.resolve(undefined)

		await expect(Promise.all(flushes)).resolves.toEqual([true, true, true, true])
		expect(kvSetJson).toHaveBeenCalledTimes(2)
		expect((kvStore.get("inflightNoteContent") as InflightContent)["a"]?.at(-1)?.content).toBe("abcd")
		s.cancel()
	})

	it("drops a write queued behind one in flight when the shutdown lands first", async () => {
		const s = await startedSync()
		const note = makeNote("a")
		const first = Promise.withResolvers<undefined>()

		kvSetJson.mockClear()
		kvSetJson.mockImplementationOnce(() => first.promise)

		void s.enqueue(note, "a")
		await until(() => {
			expect(kvSetJson).toHaveBeenCalledTimes(1)
		})

		const queuedFlush = s.enqueue(note, "ab")

		s.cancel()
		first.resolve(undefined)

		await expect(queuedFlush).resolves.toBe(false)
		expect(kvSetJson).toHaveBeenCalledTimes(1)
	})
})

describe("restoreFromDisk — the reconcile's own reads", () => {
	it("reads the pending notes' contents concurrently", async () => {
		const noteA = makeNote("a")
		const noteB = makeNote("b")
		const contents = { a: Promise.withResolvers<string>(), b: Promise.withResolvers<string>() }

		kvStore.set("inflightNoteContent", {
			a: [{ timestamp: 1, content: "a-draft", note: noteA }],
			b: [{ timestamp: 1, content: "b-draft", note: noteB }]
		})
		listNotes.mockResolvedValue([noteA, noteB])
		getNoteContent.mockImplementation((n: Note) => (n.uuid === noteA.uuid ? contents.a.promise : contents.b.promise))
		setNoteContent.mockImplementation((n: Note) => Promise.resolve(n))

		const s = new Sync()
		s.start()
		await until(() => {
			expect(getNoteContent).toHaveBeenCalledTimes(2)
		})

		expect(getNoteContent).toHaveBeenCalledTimes(2)

		contents.a.resolve("a-draft")
		contents.b.resolve("b-cloud")

		await vi.waitFor(() => {
			expect(queued("b")).toBe(false)
		})
		expect(setNoteContent).toHaveBeenCalledTimes(1)
		s.cancel()
	})

	// A socket patch cancels a list query read in flight and reverts it to the older list the cache held,
	// which lacks a note created since: the reconcile must not take that list as the cloud's and drop the
	// draft as orphaned.
	it("never reconciles against a list the query reverted to", async () => {
		const note = makeNote("a")
		const cloud = Promise.withResolvers<Note[]>()

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "draft", note }] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [])
		listNotes.mockReturnValue(cloud.promise)
		getNoteContent.mockResolvedValue("cloud")
		setNoteContent.mockImplementation((n: Note) => Promise.resolve(n))

		const s = new Sync()
		s.start()
		await until(() => {
			expect(listNotes).toHaveBeenCalledTimes(1)
		})
		notesQueryUpdate(prev => prev)
		cloud.resolve([note])

		await vi.waitFor(() => {
			expect(setNoteContent).toHaveBeenCalledWith(note, "draft", expect.any(String))
		})
		s.cancel()
	})
})

// A push the SDK worker never settles holds the pass and its mutex: reported once, never aborted.
describe("push loop — a push outstanding too long", () => {
	it("warns once after 30 s and leaves the push running", async () => {
		vi.useFakeTimers()

		const warn = vi.spyOn(log, "warn")
		const s = new Sync()

		s.start()
		await vi.advanceTimersByTimeAsync(0)
		setNoteContent.mockReturnValue(new Promise<Note>(() => undefined))
		await s.enqueue(makeNote("a"), "typed")
		await vi.advanceTimersByTimeAsync(3000)

		expect(setNoteContent).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(29_999)
		expect(warn.mock.calls.filter(call => call[1] === "setNoteContent still outstanding")).toEqual([])

		await vi.advanceTimersByTimeAsync(600_001)

		expect(warn.mock.calls.filter(call => call[1] === "setNoteContent still outstanding")).toEqual([
			["notes-sync", "setNoteContent still outstanding", "a", "30000ms"]
		])
		expect(queued("a")).toBe(true)
		warn.mockRestore()
		s.cancel()
	})

	it("sets no warning timer past a push that settles", async () => {
		vi.useFakeTimers()

		const s = new Sync()

		s.start()
		await vi.advanceTimersByTimeAsync(0)
		setNoteContent.mockResolvedValue(makeNote("a"))
		await s.enqueue(makeNote("a"), "typed")
		await vi.advanceTimersByTimeAsync(3000)

		expect(queued("a")).toBe(false)
		expect(vi.getTimerCount()).toBe(0)
		s.cancel()
	})
})

function onDisk(): Record<string, string[]> {
	const content = (kvStore.get("inflightNoteContent") ?? {}) as InflightContent

	return Object.fromEntries(Object.entries(content).map(([uuid, entries]) => [uuid, entries.map(entry => entry.content)]))
}

describe("restoreFromDisk — edits made while the reconcile still reads the cloud", () => {
	it("writes them to disk before the reads settle, and pushes only after", async () => {
		const noteA = makeNote("a")
		const noteB = makeNote("b")
		const cloud = Promise.withResolvers<Note[]>()

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "draft", note: noteA }] })
		listNotes.mockReturnValue(cloud.promise)
		getNoteContent.mockResolvedValue("cloud-old")
		setNoteContent.mockImplementation(n => Promise.resolve(n))

		const s = new Sync()

		s.start()
		await until(() => {
			expect(listNotes).toHaveBeenCalled()
		})

		await expect(s.enqueue(noteA, "draft, typed on")).resolves.toBe(true)
		await expect(s.enqueue(noteB, "typed")).resolves.toBe(true)
		s.executeNow()

		expect(onDisk()).toEqual({ a: ["draft, typed on"], b: ["typed"] })
		expect(setNoteContent).not.toHaveBeenCalled()

		cloud.resolve([noteA, noteB])
		await settled()
		await until(() => {
			expect(setNoteContent.mock.calls.map(([, content]) => content).sort()).toEqual(["draft, typed on", "typed"])
		})
		s.cancel()
	})

	it("an edit queued before the disk was read never overwrites the restored drafts", async () => {
		const noteA = makeNote("a")
		const noteB = makeNote("b")
		const read = Promise.withResolvers<undefined>()

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "draft", note: noteA }] })
		kvGetJson.mockImplementationOnce(key => read.promise.then(() => kvStore.get(key) ?? null))
		listNotes.mockReturnValue(new Promise<Note[]>(() => undefined))

		const s = new Sync()

		s.start()

		const flushed = s.enqueue(noteB, "typed early")

		read.resolve(undefined)
		await expect(flushed).resolves.toBe(true)
		await until(() => {
			expect(onDisk()).toEqual({ a: ["draft"], b: ["typed early"] })
		})
		expect(listNotes).toHaveBeenCalled()
		s.cancel()
	})
})

describe("restoreFromDisk — what the reconcile settled is persisted", () => {
	it("a synced draft leaves the disk, so a later start never pushes it over newer content", async () => {
		const note = makeNote("a")

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "synced", note }] })
		listNotes.mockResolvedValue([note])
		getNoteContent.mockResolvedValue("synced")
		setNoteContent.mockResolvedValue(note)

		const first = new Sync()

		first.start()
		await settled()
		await until(() => {
			expect(kvStore.has("inflightNoteContent")).toBe(false)
		})
		first.cancel()

		getNoteContent.mockResolvedValue("edited elsewhere")
		setStore({})

		const second = new Sync()

		second.start()
		await settled()

		expect(queued("a")).toBe(false)
		expect(setNoteContent).not.toHaveBeenCalled()
		second.cancel()
	})

	it("a deleted note's draft leaves the disk, a pending one stays", async () => {
		const pending = makeNote("pending")

		kvStore.set("inflightNoteContent", {
			gone: [{ timestamp: 1, content: "x", note: makeNote("gone") }],
			pending: [{ timestamp: 1, content: "typed", note: pending }]
		})
		listNotes.mockResolvedValue([pending])
		getNoteContent.mockResolvedValue("cloud-old")
		// The pass that follows stays open, so its own write cannot stand in.
		const response = Promise.withResolvers<Note>()

		setNoteContent.mockReturnValue(response.promise)

		const s = new Sync()

		s.start()
		await until(() => {
			expect(setNoteContent).toHaveBeenCalledTimes(1)
			expect(onDisk()).toEqual({ pending: ["typed"] })
		})
		s.cancel()
		response.resolve(pending)
		await settled()
	})

	it("a failed reconcile, an offline start and an unreadable disk keep the row", async () => {
		const row = { a: [{ timestamp: 1, content: "draft", note: makeNote("a") }] }

		kvStore.set("inflightNoteContent", row)
		listNotes.mockRejectedValue(new Error("fetch failed"))
		setNoteContent.mockRejectedValue(new Error("fetch failed"))

		const failed = new Sync()

		failed.start()
		await until(() => {
			expect(setNoteContent).toHaveBeenCalledTimes(1)
		})
		await settled()
		expect(onDisk()).toEqual({ a: ["draft"] })
		failed.cancel()

		setStore({})
		onlineManager.setOnline(false)

		const offline = new Sync()

		offline.start()
		await settled()
		expect(onDisk()).toEqual({ a: ["draft"] })
		offline.cancel()

		setStore({})
		onlineManager.setOnline(true)
		kvGetJson.mockRejectedValueOnce(new Error("kv unavailable"))
		kvDelete.mockClear()

		const unreadable = new Sync()

		unreadable.start()
		await until(() => {
			expect(hydrated()).toBe(true)
		})
		await settled()
		expect(onDisk()).toEqual({ a: ["draft"] })
		expect(kvDelete).not.toHaveBeenCalled()
		unreadable.cancel()
	})

	it("a shutdown and a fresh start during the reconcile: the old session writes nothing", async () => {
		const note = makeNote("a")
		const cloud = Promise.withResolvers<Note[]>()

		kvStore.set("inflightNoteContent", { a: [{ timestamp: 1, content: "synced", note }] })
		listNotes.mockReturnValueOnce(cloud.promise)
		getNoteContent.mockResolvedValue("synced")

		const s = new Sync()

		s.start()
		await until(() => {
			expect(listNotes).toHaveBeenCalled()
			expect(kvSetJson).toHaveBeenCalled()
		})
		s.cancel()
		setStore({})
		kvStore.clear()
		kvSetJson.mockClear()
		kvDelete.mockClear()
		s.start()
		testQueryClient.setQueryData(noteContentQueryKey("a"), "next session")
		cloud.resolve([note])
		await settled()
		await until(() => {
			expect(hydrated()).toBe(true)
		})

		expect(kvSetJson).not.toHaveBeenCalled()
		expect(kvDelete).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(noteContentQueryKey("a"))).toBe("next session")
		s.cancel()
	})
})

// The editor of note "a" shows the draft an earlier page load left on disk, and the cloud already holds it.
describe("restored draft the cloud already holds — the text on screen builds on it", () => {
	const note = makeNote("a")
	let cloud = ""

	beforeEach(() => {
		cloud = "D"
		forgetTabEditors()
		getNoteContent.mockImplementation(() => Promise.resolve(cloud))
		setNoteContent.mockImplementation((n, content) => {
			cloud = content

			return Promise.resolve(n)
		})
		kvStore.set("inflightNoteContent", {
			a: [{ timestamp: 1, content: "D", note, baseContentHash: hashNoteContent("C0"), origin: "old-page" }]
		})
		testQueryClient.setQueryData(noteContentQueryKey("a"), "C0", { updatedAt: 1 })
	})

	afterEach(() => {
		forgetTabEditors()
	})

	function typeInto(s: Sync, value: string): void {
		tabEditorChanged("a", value)
		void s.enqueue(note, value, tabEditorBaseHash("a") ?? hashNoteContent("C0"))
	}

	// Restored and on screen (`seed`), the reconcile's list read not answered yet.
	async function restored(seed: string): Promise<{ s: Sync; reconcile: () => Promise<void> }> {
		const list = Promise.withResolvers<Note[]>()

		listNotes.mockReturnValue(list.promise)

		const s = new Sync()

		s.start()
		await until(() => {
			expect(listNotes).toHaveBeenCalled()
		})
		seedTabEditor("a", "a:1", seed, "C0")

		return {
			s,
			reconcile: async () => {
				list.resolve([note])
				await settled()
			}
		}
	}

	async function push(s: Sync): Promise<void> {
		s.executeNow()
		await settled()
	}

	it("typing after the reconcile overwrites nothing newer", async () => {
		const { s, reconcile } = await restored("D")

		await reconcile()
		expect(tabEditorBaseHash("a")).toBe(hashNoteContent("D"))
		expect(testQueryClient.getQueryState(noteContentQueryKey("a"))).toMatchObject({ data: "D", dataUpdatedAt: 1 })

		typeInto(s, "D1")
		await push(s)

		expect(cloud).toBe("D1")
		expect(toast).not.toHaveBeenCalled()
		s.cancel()
	})

	it.each([[["D1"]], [["D1", "D12", "D123"]]])("typing %j during the reconcile overwrites nothing newer", async keystrokes => {
		const { s, reconcile } = await restored("D")

		for (const value of keystrokes) {
			typeInto(s, value)
		}

		await reconcile()
		await push(s)

		expect(cloud).toBe(keystrokes.at(-1))
		expect(toast).not.toHaveBeenCalled()
		s.cancel()
	})

	it("several keystrokes during the draft's push overwrite nothing newer", async () => {
		cloud = "C0"

		const response = Promise.withResolvers<Note>()

		setNoteContent.mockImplementationOnce((_n, content) => {
			cloud = content

			return response.promise
		})

		const { s, reconcile } = await restored("D")
		const reconciled = reconcile()

		await until(() => {
			expect(cloud).toBe("D")
		})
		typeInto(s, "D1")
		typeInto(s, "D12")
		response.resolve(note)
		await reconciled
		await push(s)

		expect(cloud).toBe("D12")
		expect(toast).not.toHaveBeenCalled()
		s.cancel()
	})

	it.each([
		["left", undefined],
		["left and opened again", "D12"]
	])("keystrokes typed during the reconcile, the note %s before it ends, overwrite nothing newer", async (_, reopened) => {
		const { s, reconcile } = await restored("D")

		typeInto(s, "D1")
		typeInto(s, "D12")
		forgetTabEditor("a")

		if (reopened !== undefined) {
			seedTabEditor("a", "a:2", reopened, "C0")
		}

		await reconcile()
		await push(s)

		expect(cloud).toBe("D12")
		expect(toast).not.toHaveBeenCalled()
		s.cancel()
	})

	it("keystrokes typed during the draft's push, the note left before it lands, overwrite nothing newer", async () => {
		cloud = "C0"

		const response = Promise.withResolvers<Note>()

		setNoteContent.mockImplementationOnce((_n, content) => {
			cloud = content

			return response.promise
		})

		const { s, reconcile } = await restored("D")
		const reconciled = reconcile()

		await until(() => {
			expect(cloud).toBe("D")
		})
		typeInto(s, "D1")
		typeInto(s, "D12")
		forgetTabEditor("a")
		response.resolve(note)
		await reconciled
		await push(s)

		expect(cloud).toBe("D12")
		expect(toast).not.toHaveBeenCalled()
		s.cancel()
	})

	it("a save made elsewhere after the reconcile is still told", async () => {
		const { s, reconcile } = await restored("D")

		await reconcile()
		cloud = "theirs"
		typeInto(s, "D1")
		await push(s)

		expect(toast).toHaveBeenCalledExactlyOnceWith("notes:noteOverwroteNewerRemoteChanges")
		s.cancel()
	})

	it("an editor that never showed the draft does not build on it", async () => {
		const { s, reconcile } = await restored("C0")

		await reconcile()
		expect(tabEditorBaseHash("a")).toBeUndefined()
		expect(testQueryClient.getQueryData(noteContentQueryKey("a"))).toBe("C0")

		typeInto(s, "mine")
		await push(s)

		expect(toast).toHaveBeenCalledExactlyOnceWith("notes:noteOverwroteNewerRemoteChanges")
		s.cancel()
	})
})
