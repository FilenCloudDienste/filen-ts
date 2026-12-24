import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query"
import type { ContactRequestIn, ContactRequestOut, Note, SocketEvent } from "@filen/sdk-rs"
import { mockNote } from "@/tests/fixtures/notes"

// What a socket drop may have hidden, read again over the real bridge, handlers and outbox. Only the SDK,
// the disk and the toasts are mocked.
const { sdk } = vi.hoisted(() => ({
	sdk: {
		setNoteContent: vi.fn<(note: Note, content: string, preview: string) => Promise<Note>>(),
		getNoteContent: vi.fn<(note: Note) => Promise<string | undefined>>(),
		listNotes: vi.fn<() => Promise<Note[]>>(),
		listIncomingContactRequests: vi.fn<() => Promise<ContactRequestIn[]>>(() => Promise.resolve([])),
		listOutgoingContactRequests: vi.fn<() => Promise<ContactRequestOut[]>>(() => Promise.resolve([])),
		subscribeToSocket: vi.fn<(callback: (event: SocketEvent) => void) => Promise<void>>(() => Promise.resolve()),
		unsubscribeFromSocket: vi.fn()
	}
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))

vi.mock("sonner", () => ({ toast }))
vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key } }))

import { hashNoteContent } from "@filen/shared"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { socketBridge } from "@/lib/sdk/socket"
import { CONTACT_REQUESTS_QUERY_KEY, fetchContactRequests } from "@/features/contacts/queries/contacts"
import { registerContactSocketHandlers } from "@/features/contacts/lib/socketHandlers"
import { fetchNotes, NOTES_QUERY_KEY } from "@/features/notes/queries/notes"
import { noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { sync } from "@/features/notes/lib/sync"
import { MAX_NOTE_SIZE } from "@/features/notes/hooks/useNoteEditor.logic"
import { beginEditingSession, useNotesInflightStore } from "@/features/notes/store/useNotesInflight"
import { useNotesRemoteEditStore } from "@/features/notes/store/useNoteRemoteEdit"
import { keepMineOverRemoteEdit, registerNoteSocketHandlers, reloadRemoteEdit } from "@/features/notes/lib/socketHandlers"
import { holdShownNoteForDrop } from "@/features/notes/lib/dropHolds"
import { heldNotes, releaseAllNoteHolds } from "@/features/notes/lib/remoteEditHolds"
import {
	forgetTabEditor,
	seedTabEditor,
	tabEditorBaseHash,
	tabEditorBuffer,
	tabEditorChanged,
	tabEditorDirty,
	tabEditorSynced
} from "@/features/notes/lib/tabEditors"
import { rememberNotePush } from "@/features/notes/lib/pushEchoes"

const ME = 7
const note = mockNote({ uuid: "a" as Note["uuid"], editedTimestamp: 0n })

function emit(event: SocketEvent): void {
	sdk.subscribeToSocket.mock.calls.at(-1)?.[0](event)
}

const drop = (): void => {
	emit({ type: "reconnecting" })
}
const recover = (): void => {
	emit({ type: "authSuccess" })
}

function ownEcho(content: string): SocketEvent {
	return contentEdited(content, ME)
}

function theirEdit(content: string): SocketEvent {
	return contentEdited(content, 99)
}

function contentEdited(content: string, editorId: number): SocketEvent {
	return {
		type: "note",
		noteMessageId: 0n,
		inner: {
			type: "contentEdited",
			note: note.uuid,
			content: { Decrypted: content },
			noteType: "text",
			editorId,
			editedTimestamp: 5n
		}
	}
}

function type(value: string): void {
	beginEditingSession(note.uuid)
	tabEditorChanged(note.uuid, value)
	void sync.enqueue(note, value, tabEditorBaseHash(note.uuid) ?? hashNoteContent("old"))
}

function question(): { theirs: string | undefined } | undefined {
	return useNotesRemoteEditStore.getState().remoteEdited[note.uuid]
}

function remountKey(): number | undefined {
	return queryClient.getQueryState(noteContentQueryKey(note.uuid))?.dataUpdatedAt
}

// After a turn: the lock of a hold just released is still listed until then.
async function held(): Promise<boolean> {
	await turns()

	return (await heldNotes()).has(note.uuid)
}

async function until(outcome: () => unknown): Promise<void> {
	await vi.waitFor(outcome, { interval: 1, timeout: 5000 })
}

async function released(): Promise<void> {
	await until(async () => {
		expect(await held()).toBe(false)
	})
}

async function turns(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await new Promise(resolve => setImmediate(resolve))
	}
}

const teardowns: (() => void)[] = []

function mount<T>(queryKey: readonly string[], queryFn: () => Promise<T>): void {
	const observer = new QueryObserver<T>(queryClient, { queryKey, queryFn, staleTime: Infinity, retry: false })

	teardowns.push(observer.subscribe(() => undefined))
}

beforeEach(async () => {
	vi.stubGlobal("document", { visibilityState: "visible" })
	sync.cancel()
	queryClient.clear()
	useNotesInflightStore.setState({ inflightContent: {}, editingSessions: {}, editorReseeds: {} })
	vi.clearAllMocks()
	sdk.listNotes.mockResolvedValue([note])
	sdk.setNoteContent.mockImplementation(n => Promise.resolve(n))
	sdk.getNoteContent.mockResolvedValue("old")
	onlineManager.setOnline(true)
	queryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: BigInt(ME) })
	queryClient.setQueryData(NOTES_QUERY_KEY, [note])
	queryClient.setQueryData(noteContentQueryKey(note.uuid), "old", { updatedAt: 1 })
	useNotesRemoteEditStore.setState({ remoteEdited: {}, openNote: note.uuid })
	sync.start()
	seedTabEditor(note.uuid, "a:1", "old", "old")
	teardowns.push(registerNoteSocketHandlers(), registerContactSocketHandlers())
	await socketBridge.start()
	recover()
	await turns()
})

afterEach(async () => {
	for (const teardown of teardowns.splice(0)) {
		teardown()
	}

	await socketBridge.stop()
	releaseAllNoteHolds()
	vi.useRealTimers()
})

describe("notes — the socket comes back after a drop", () => {
	it("the first authSuccess of a session, and one with no drop before it, read nothing", async () => {
		recover()
		await turns()

		expect(sdk.getNoteContent).not.toHaveBeenCalled()
	})

	it("a clean editor takes the version saved meanwhile, and says so", async () => {
		drop()
		sdk.getNoteContent.mockResolvedValue("theirs")
		recover()

		await until(() => {
			expect(queryClient.getQueryData(noteContentQueryKey(note.uuid))).toBe("theirs")
		})
		expect(remountKey()).toBeGreaterThan(1)
		expect(toast).toHaveBeenCalledExactlyOnceWith("notes:noteUpdatedElsewhere")
		expect(sdk.getNoteContent).toHaveBeenCalledTimes(1)
		await until(async () => {
			expect(await held()).toBe(false)
		})
	})

	it("an unchanged note stays as it is", async () => {
		drop()
		recover()

		await until(async () => {
			expect(sdk.getNoteContent).toHaveBeenCalledTimes(1)
			expect(await held()).toBe(false)
		})
		expect(remountKey()).toBe(1)
		expect(toast).not.toHaveBeenCalled()
		expect(question()).toBeUndefined()
	})

	it("typing done meanwhile is asked about before any push, though the network is back first", async () => {
		drop()
		onlineManager.setOnline(false)
		type("old, mine")
		sdk.getNoteContent.mockResolvedValue("theirs")
		onlineManager.setOnline(true)
		sync.executeNow()
		await turns()

		expect(sdk.setNoteContent).not.toHaveBeenCalled()

		recover()
		await until(() => {
			expect(question()).toEqual({ theirs: "theirs" })
		})
		await turns()

		expect(await held()).toBe(true)
		expect(sdk.setNoteContent).not.toHaveBeenCalled()
		expect(remountKey()).toBe(1)
	})

	it("typing on a version still in the cloud is pushed once that is known, and when the read fails", async () => {
		for (const text of ["old, mine", "old, mine, more"]) {
			drop()
			type(text)
			sync.executeNow()
			await turns()

			expect(sdk.setNoteContent).not.toHaveBeenCalledWith(expect.anything(), text, expect.anything())

			if (text === "old, mine, more") {
				sdk.getNoteContent.mockRejectedValueOnce(new Error("offline"))
			}

			recover()
			await until(() => {
				expect(sdk.setNoteContent).toHaveBeenCalledWith(expect.anything(), text, expect.anything())
			})
			sdk.getNoteContent.mockResolvedValue(text)
			await turns()
		}

		expect(question()).toBeUndefined()
	})

	// The push of "v1" reaches the cloud, and its answer never comes.
	async function pushWithoutAnswer(): Promise<void> {
		type("v1")
		sdk.setNoteContent.mockRejectedValueOnce({ species: "sdk", kind: "Reqwest", label: "x", message: "x" })
		sync.executeNow()
		await until(() => {
			expect(sdk.setNoteContent).toHaveBeenCalledTimes(1)
		})
		await turns()
		sdk.getNoteContent.mockResolvedValue("v1")
	}

	async function pushed(content: string): Promise<void> {
		sync.executeNow()
		await until(() => {
			expect(sdk.setNoteContent).toHaveBeenLastCalledWith(expect.anything(), content, expect.anything())
			expect(useNotesInflightStore.getState().inflightContent[note.uuid]).toBeUndefined()
		})
		await turns()
	}

	it.each([
		["typed on", "v1, more"],
		["undone", "old"]
	])("this tab's own push, whose answer the drop lost, %s since: no news to the read or to the next push", async (_, text) => {
		await pushWithoutAnswer()

		// The second drop comes before that next push.
		for (const reads of [1, 2]) {
			drop()
			type(text)
			sdk.getNoteContent.mockClear()
			onlineManager.setOnline(false)
			recover()
			await until(async () => {
				expect(sdk.getNoteContent).toHaveBeenCalled()
				expect(await held()).toBe(false)
			})

			expect(question(), `read ${String(reads)}`).toBeUndefined()
			expect(tabEditorBuffer(note.uuid)).toBe(text)
			// The cloud holds "v1": this text is still to be saved over it, also when it is the one from before.
			expect(tabEditorDirty(note.uuid)).toBe(true)
			expect(remountKey()).toBe(1)
		}

		onlineManager.setOnline(true)
		await pushed(text)

		expect(toast).not.toHaveBeenCalled()
		expect(tabEditorBuffer(note.uuid)).toBe(text)
		expect(remountKey()).toBe(1)
	})

	it("a push that lost its answer while the socket stayed: the next one buries nobody's edit, unless there was one", async () => {
		await pushWithoutAnswer()
		emit(ownEcho("v1"))
		type("v1, more")
		await pushed("v1, more")

		expect(question()).toBeUndefined()
		expect(toast).not.toHaveBeenCalled()

		sdk.setNoteContent.mockClear()
		sdk.getNoteContent.mockResolvedValue("v1, more")
		await pushWithoutAnswer()
		type("v1, again")
		// Saved elsewhere since, its event not here yet.
		sdk.getNoteContent.mockResolvedValue("theirs")
		await pushed("v1, again")

		expect(toast).toHaveBeenCalledExactlyOnceWith("notes:noteOverwroteNewerRemoteChanges")
	})

	it.each([
		["typed on since", "v1, more", "v1"],
		["not typed on: found in the cloud already", "v1", "v1"],
		["typed on since, the check before the next push failing", "v1, more", undefined]
	])("a push that buried somebody's edit and lost its answer, %s: told once that one lands", async (_, text, cloud) => {
		sdk.getNoteContent.mockResolvedValue("theirs")
		await pushWithoutAnswer()

		expect(toast).not.toHaveBeenCalled()

		if (cloud === undefined) {
			sdk.getNoteContent.mockRejectedValue(new Error("offline"))
		} else {
			sdk.getNoteContent.mockResolvedValue(cloud)
		}

		if (text !== "v1") {
			type(text)
		}

		sync.executeNow()
		await until(() => {
			expect(useNotesInflightStore.getState().inflightContent[note.uuid]).toBeUndefined()
		})
		await turns()

		expect(toast).toHaveBeenCalledExactlyOnceWith("notes:noteOverwroteNewerRemoteChanges")

		// Told: the next push says nothing any more.
		sdk.getNoteContent.mockResolvedValue(text)
		sdk.setNoteContent.mockClear()
		type("v2")
		await pushed("v2")

		expect(toast).toHaveBeenCalledTimes(1)
	})

	it("this tab's own push, still in flight, is no news to the read, nor to its echo before the answer", async () => {
		const push = Promise.withResolvers<Note>()

		type("v1")
		sdk.setNoteContent.mockReturnValueOnce(push.promise)
		sync.executeNow()
		await until(() => {
			expect(sdk.setNoteContent).toHaveBeenCalledTimes(1)
		})
		drop()
		type("v1, more")
		sdk.getNoteContent.mockResolvedValue("v1")
		recover()
		await turns()

		expect(question()).toBeUndefined()

		emit(ownEcho("v1"))

		expect(question()).toBeUndefined()

		push.resolve(note)
		await released()

		expect(question()).toBeUndefined()
		expect(tabEditorBuffer(note.uuid)).toBe("v1, more")
		expect(remountKey()).toBe(1)
	})

	it.each(["landed before the drop", "landed before the drop, the read after it failing", "lost its answer to the drop"])(
		"this tab's push that %s, its echo lost: the same text saved again elsewhere later is taken",
		async how => {
			const answered = how !== "lost its answer to the drop"

			type("v1")

			if (!answered) {
				sdk.setNoteContent.mockRejectedValueOnce({ species: "sdk", kind: "Reqwest", label: "x", message: "x" })
			}

			sync.executeNow()
			await until(() => {
				expect(sdk.setNoteContent).toHaveBeenCalledTimes(1)
			})
			await turns()
			drop()
			sdk.getNoteContent.mockResolvedValue("v1")

			if (how.endsWith("failing")) {
				sdk.getNoteContent.mockRejectedValueOnce(new Error("offline"))
			}

			recover()
			await released()
			sync.executeNow()
			await until(() => {
				expect(useNotesInflightStore.getState().inflightContent[note.uuid]).toBeUndefined()
			})
			await turns()

			expect(question()).toBeUndefined()
			expect(toast).not.toHaveBeenCalled()

			// Another device of this account edits the note, then undoes that.
			for (const content of ["v2", "v1"]) {
				const before = remountKey() ?? 0

				await until(() => {
					expect(Date.now()).toBeGreaterThan(before)
				})
				emit(ownEcho(content))

				expect(queryClient.getQueryData(noteContentQueryKey(note.uuid))).toBe(content)
				// A new key: the editor on screen seeds again.
				expect(remountKey()).toBeGreaterThan(before)

				seedTabEditor(note.uuid, `a:${String(remountKey())}`, content, content)
			}

			expect(question()).toBeUndefined()
			expect(sdk.setNoteContent).toHaveBeenCalledTimes(1)
		}
	)

	it("another tab's push is taken silently", async () => {
		drop()
		rememberNotePush(note.uuid, hashNoteContent("tab 2"))
		sdk.getNoteContent.mockResolvedValue("tab 2")
		recover()
		await until(() => {
			expect(queryClient.getQueryData(noteContentQueryKey(note.uuid))).toBe("tab 2")
		})

		expect(toast).not.toHaveBeenCalled()
	})

	it("a read outrun by an edit's event, this tab's own push, another drop or a sign-out changes nothing", async () => {
		const outruns: (() => void)[] = [
			() => {
				emit(theirEdit("newer"))
			},
			() => {
				tabEditorSynced(note.uuid, "newer", hashNoteContent("newer"))
			},
			drop,
			() => {
				void socketBridge.stop()
			}
		]

		for (const outrun of outruns) {
			const read = Promise.withResolvers<string>()

			sdk.getNoteContent.mockReturnValueOnce(read.promise)
			drop()
			recover()
			outrun()
			read.resolve("stale")
			await turns()

			expect(queryClient.getQueryData(noteContentQueryKey(note.uuid))).not.toBe("stale")
			expect(question()).toBeUndefined()

			recover()
			await turns()
		}
	})

	it("reads nothing for a note left meanwhile, and content it cannot decrypt changes nothing", async () => {
		drop()
		sdk.getNoteContent.mockResolvedValue(undefined)
		recover()
		await turns()

		expect(remountKey()).toBe(1)
		expect(question()).toBeUndefined()
		await released()

		sdk.getNoteContent.mockClear()
		drop()
		forgetTabEditor(note.uuid)
		recover()
		await turns()

		expect(sdk.getNoteContent).not.toHaveBeenCalled()
		expect(await held()).toBe(false)
	})

	it("a socket that stays away while the network is there holds the pushes only so long", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		onlineManager.setOnline(false)
		drop()
		vi.advanceTimersByTime(60_000)

		expect(await held()).toBe(true)

		onlineManager.setOnline(true)
		vi.advanceTimersByTime(14_000)

		expect(await held()).toBe(true)

		vi.advanceTimersByTime(2_000)
		vi.useRealTimers()
		await until(async () => {
			expect(await held()).toBe(false)
		})
	})

	it("going offline again after that holds them once more", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		drop()
		vi.advanceTimersByTime(16_000)

		await released()

		onlineManager.setOnline(false)

		expect(await held()).toBe(true)

		onlineManager.setOnline(true)
		vi.advanceTimersByTime(14_000)

		expect(await held()).toBe(true)

		vi.advanceTimersByTime(2_000)
		await released()
	})

	it("the read that ends the drop gets its own time before the pushes go", async () => {
		const read = Promise.withResolvers<string>()

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		sdk.getNoteContent.mockReturnValue(read.promise)
		drop()
		vi.advanceTimersByTime(14_900)
		recover()
		vi.advanceTimersByTime(14_000)

		expect(await held()).toBe(true)

		// A read that stalls keeps them no longer than that, also when the drop's own time was already up.
		vi.advanceTimersByTime(2_000)

		await released()

		drop()
		vi.advanceTimersByTime(16_000)
		recover()

		expect(await held()).toBe(true)

		vi.advanceTimersByTime(16_000)

		await released()

		read.resolve("old")
		await turns()
	})

	it("a note opened, or left and opened again, during the drop is asked about before any push", async () => {
		forgetTabEditor(note.uuid)
		drop()
		onlineManager.setOnline(false)
		seedTabEditor(note.uuid, "a:1", "old", "old")
		holdShownNoteForDrop(note.uuid)
		type("old, mine")
		sdk.getNoteContent.mockResolvedValue("theirs")
		onlineManager.setOnline(true)
		sync.executeNow()
		await turns()

		expect(sdk.setNoteContent).not.toHaveBeenCalled()

		recover()
		await until(() => {
			expect(question()).toEqual({ theirs: "theirs" })
		})
		await turns()

		expect(sdk.setNoteContent).not.toHaveBeenCalled()
	})

	it("a version answered with Keep mine is not asked about again, whichever came first, the drop or the answer", async () => {
		for (const [mine, theirs, answeredFirst] of [
			["mine 1", "theirs 1", true],
			["mine 2", "theirs 2", false]
		] as const) {
			type(mine)
			emit(theirEdit(theirs))

			expect(question()).toEqual({ theirs })

			sdk.getNoteContent.mockResolvedValue(theirs)
			sdk.setNoteContent.mockClear()
			onlineManager.setOnline(false)

			if (answeredFirst) {
				await keepMineOverRemoteEdit(note)
				drop()
			} else {
				drop()
				await keepMineOverRemoteEdit(note)
			}

			onlineManager.setOnline(true)
			sync.executeNow()
			await turns()

			// The answer waits too: a version newer than the one asked about may have been missed.
			expect(sdk.setNoteContent).not.toHaveBeenCalled()

			recover()
			await until(() => {
				expect(sdk.setNoteContent).toHaveBeenCalledExactlyOnceWith(expect.anything(), mine, expect.anything())
			})
			await turns()

			expect(question()).toBeUndefined()
			expect(toast).not.toHaveBeenCalled()
		}
	})

	it("nor once the kept text was typed on past the size cap", async () => {
		type("mine")
		emit(theirEdit("theirs"))
		onlineManager.setOnline(false)
		await keepMineOverRemoteEdit(note)
		// Over the cap: on screen only, the queue keeps the text before it.
		tabEditorChanged(note.uuid, "mine and far too much")
		drop()
		sdk.getNoteContent.mockResolvedValue("theirs")
		onlineManager.setOnline(true)
		sync.executeNow()
		recover()
		await until(() => {
			expect(sdk.setNoteContent).toHaveBeenCalledExactlyOnceWith(expect.anything(), "mine", expect.anything())
		})

		expect(question()).toBeUndefined()
	})

	describe("a closed tab's draft asked about", () => {
		const base = hashNoteContent("old")

		beforeEach(() => {
			onlineManager.setOnline(false)
			type("old, mine")
			useNotesInflightStore.setState({
				inflightContent: {
					a: [{ timestamp: Date.now() + 1000, content: "draft", note, baseContentHash: base, origin: "gone", orphan: true }]
				}
			})

			expect(question()).toEqual({ theirs: "draft", base })
		})

		it("stays asked about when the note is unchanged", async () => {
			drop()
			onlineManager.setOnline(true)
			recover()
			await until(() => {
				expect(sdk.getNoteContent).toHaveBeenCalledTimes(1)
			})
			await turns()

			expect(question()).toEqual({ theirs: "draft", base })
			expect(await held()).toBe(true)
			expect(sdk.setNoteContent).not.toHaveBeenCalled()
		})

		it("loaded and typed on, asks nothing more when the note is unchanged", async () => {
			await reloadRemoteEdit(note)
			seedTabEditor(note.uuid, "a:2", "draft", "draft")
			type("draft, more")
			drop()
			onlineManager.setOnline(true)
			sync.executeNow()
			recover()
			await until(() => {
				expect(sdk.setNoteContent).toHaveBeenCalledExactlyOnceWith(expect.anything(), "draft, more", expect.anything())
			})

			expect(question()).toBeUndefined()
		})

		it("left to be pushed under text over the size cap, asks nothing more when the note is unchanged", async () => {
			const overCap = "x".repeat(MAX_NOTE_SIZE + 1)

			tabEditorChanged(note.uuid, overCap)
			await keepMineOverRemoteEdit(note)
			drop()
			onlineManager.setOnline(true)
			sync.executeNow()
			recover()
			await until(() => {
				expect(sdk.setNoteContent).toHaveBeenCalledExactlyOnceWith(expect.anything(), "draft", expect.anything())
			})

			expect(question()).toBeUndefined()
			expect(tabEditorBuffer(note.uuid)).toBe(overCap)
		})
	})

	it("signing out forgets the drop and its hold", async () => {
		drop()

		for (const teardown of teardowns.splice(0)) {
			teardown()
		}

		await until(async () => {
			expect(await held()).toBe(false)
		})
		teardowns.push(registerNoteSocketHandlers())
		recover()
		await turns()

		expect(sdk.getNoteContent).not.toHaveBeenCalled()
	})
})

describe("notes list and contact requests — the socket comes back after a drop", () => {
	beforeEach(() => {
		queryClient.setQueryData(CONTACT_REQUESTS_QUERY_KEY, { incoming: [], outgoing: [] })
	})

	it("mounted, each is read once per drop", async () => {
		mount(NOTES_QUERY_KEY, fetchNotes)
		mount(CONTACT_REQUESTS_QUERY_KEY, fetchContactRequests)
		drop()
		recover()
		recover()
		await turns()

		expect(sdk.listNotes).toHaveBeenCalledTimes(1)
		expect(sdk.listIncomingContactRequests).toHaveBeenCalledTimes(1)
	})

	it("neither is read again when the network came back too: their queries read on that", async () => {
		mount(NOTES_QUERY_KEY, fetchNotes)
		mount(CONTACT_REQUESTS_QUERY_KEY, fetchContactRequests)
		drop()
		onlineManager.setOnline(false)
		onlineManager.setOnline(true)
		await turns()
		sdk.listNotes.mockClear()
		sdk.listIncomingContactRequests.mockClear()
		recover()
		await turns()

		expect(sdk.listNotes).not.toHaveBeenCalled()
		expect(sdk.listIncomingContactRequests).not.toHaveBeenCalled()
	})

	it("each is read again when the socket stayed away long after the network came back", async () => {
		mount(NOTES_QUERY_KEY, fetchNotes)
		mount(CONTACT_REQUESTS_QUERY_KEY, fetchContactRequests)
		drop()
		onlineManager.setOnline(false)
		vi.useFakeTimers({ toFake: ["Date"] })
		onlineManager.setOnline(true)
		await turns()
		sdk.listNotes.mockClear()
		sdk.listIncomingContactRequests.mockClear()
		vi.setSystemTime(Date.now() + 30_000)
		recover()
		await turns()

		expect(sdk.listNotes).toHaveBeenCalledTimes(1)
		expect(sdk.listIncomingContactRequests).toHaveBeenCalledTimes(1)
	})

	it("neither is read while not mounted", async () => {
		drop()
		recover()
		await turns()

		expect(sdk.listNotes).not.toHaveBeenCalled()
		expect(sdk.listIncomingContactRequests).not.toHaveBeenCalled()
	})
})
