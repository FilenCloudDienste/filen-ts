import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { Chat, Note } from "@filen/sdk-rs"
import { mockNote } from "@/tests/fixtures/notes"
import { testUuid } from "@/tests/support/uuid"
import { SENDER, confirmedMessage, group, mockTransport, optimistic, outboxChat } from "@/tests/support/chatsOutbox"

// A sign-out in another tab wipes the storage while this page still pushes notes and sends messages. The queues, the
// drafts and the note index hold decrypted text, so nothing of them may be written back meanwhile.
const { rows, sdkApi, noteIndexPut, handle } = vi.hoisted(() => ({
	rows: new Map<string, unknown>(),
	sdkApi: {
		setNoteContent: vi.fn<(note: Note, content: string, preview: string) => Promise<Note>>(),
		getNoteContent: vi.fn<(note: Note) => Promise<string | undefined>>(),
		listNotes: vi.fn<() => Promise<Note[]>>(),
		videoIndexAccount: vi.fn(() => Promise.resolve("account")),
		sendChatMessage: vi.fn<(chat: Chat) => Promise<Chat>>(),
		markChatRead: vi.fn(() => Promise.resolve()),
		updateLastChatFocusTimesNow: vi.fn(() => Promise.resolve([])),
		listChats: vi.fn<() => Promise<Chat[]>>(),
		getChat: vi.fn<(uuid: string) => Promise<Chat | undefined>>()
	},
	noteIndexPut: vi.fn<(account: string, notes: { uuid: string; text: string }[]) => Promise<void>>(() => Promise.resolve()),
	handle: { ready: Promise.resolve(null) }
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/lib/storage/adapter", () => ({
	storage: async () => {
		await handle.ready

		return { api: { noteIndexPut } }
	},
	isMissingStorageMethod: () => false,
	kvGetJson: (key: string) => Promise.resolve(rows.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		rows.set(key, value)

		return Promise.resolve()
	},
	kvDelete: (key: string) => {
		rows.delete(key)

		return Promise.resolve()
	}
}))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock("@/lib/i18n", () => ({ i18n: { t: (key: string) => key } }))

const PENDING_KEY = "filen.signOutPending"
const NOTES_ROW = "inflightNoteContent"
const CHATS_ROW = "inflightChatMessages"
const CHAT = "chat-a-a-a"

const shared = new Map<string, string>()

// Another tab confirmed a sign-out: its flag is set, and the wipe of the rows lands.
function signOutElsewhere(): void {
	shared.set(PENDING_KEY, "1")
	rows.clear()
}

function turns(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 15))
}

// A page of its own per test: a held page stays held until it reloads.
async function page() {
	vi.resetModules()

	const notes = await import("@/features/notes/lib/sync")
	const { noteSearchIndex } = await import("@/features/notes/lib/searchIndex")
	const chats = await import("@/features/chats/lib/sync")
	const drafts = await import("@/features/chats/lib/drafts")
	const notesSync = new notes.Sync()
	const chatsSync = new chats.Sync()

	return { notesSync, noteSearchIndex, chatsSync, drafts }
}

const note = mockNote({ uuid: testUuid("note"), title: "note", noteType: "text", editedTimestamp: 1n })
const other = mockNote({ uuid: testUuid("other"), title: "other", noteType: "text", editedTimestamp: 1n })

beforeEach(() => {
	rows.clear()
	shared.clear()
	handle.ready = Promise.resolve(null)
	vi.clearAllMocks()
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => shared.get(key) ?? null,
		setItem: (key: string, value: string) => shared.set(key, value),
		removeItem: (key: string) => shared.delete(key)
	})
	onlineManager.setOnline(true)
	sdkApi.getNoteContent.mockResolvedValue(undefined)
	sdkApi.listNotes.mockResolvedValue([note, other])
	sdkApi.listChats.mockResolvedValue([outboxChat(CHAT)])
	sdkApi.getChat.mockImplementation(uuid => Promise.resolve(outboxChat(uuid)))
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe.each([false, true])("another tab signing out: %s", signOut => {
	it("the text of a finished note push and the edits still queued", async () => {
		const { notesSync } = await page()
		const pushed = Promise.withResolvers<Note>()

		sdkApi.setNoteContent.mockImplementation(target =>
			target.uuid === note.uuid ? pushed.promise : Promise.reject(new Error("offline"))
		)
		notesSync.start()
		await turns()
		await notesSync.enqueue(note, "pushed text")
		await notesSync.enqueue(other, "unsent text")
		notesSync.executeNow()
		await vi.waitFor(() => {
			expect(sdkApi.setNoteContent).toHaveBeenCalledTimes(2)
		})

		if (signOut) {
			signOutElsewhere()
		} else {
			rows.clear()
		}

		pushed.resolve({ ...note, editedTimestamp: 2n })
		await turns()

		expect(noteIndexPut.mock.calls.flatMap(([, put]) => put.map(row => row.text))).toEqual(signOut ? [] : ["pushed text"])
		expect([...rows.keys()]).toEqual(signOut ? [] : [NOTES_ROW])
		notesSync.cancel()
	})

	it("a note edit waiting for the restore", async () => {
		const { notesSync } = await page()

		notesSync.start()

		const flushed = notesSync.enqueue(note, "typed text")

		if (signOut) {
			signOutElsewhere()
		}

		await expect(flushed).resolves.toBe(!signOut)
		expect([...rows.keys()]).toEqual(signOut ? [] : [NOTES_ROW])
		notesSync.cancel()
	})

	it("note text recorded before the storage handle resolved, and after", async () => {
		const { noteSearchIndex } = await page()
		const ready = Promise.withResolvers<null>()

		handle.ready = ready.promise
		noteSearchIndex.record(note, "early")

		if (signOut) {
			signOutElsewhere()
		}

		ready.resolve(null)
		await turns()
		noteSearchIndex.record(other, "late")
		await turns()

		expect(noteIndexPut.mock.calls.flatMap(([, put]) => put.map(row => row.text))).toEqual(signOut ? [] : ["early", "late"])
	})

	it("the messages behind one that was sent", async () => {
		const { chatsSync } = await page()
		const sent = Promise.withResolvers<Chat>()

		sdkApi.sendChatMessage.mockReturnValueOnce(sent.promise).mockRejectedValue(new Error("offline"))
		rows.set(CHATS_ROW, group(CHAT, optimistic(CHAT, "inf-1-1-1", 1n), optimistic(CHAT, "inf-2-2-2", 2n)))
		chatsSync.start()
		await vi.waitFor(() => {
			expect(sdkApi.sendChatMessage).toHaveBeenCalledOnce()
		})
		await turns()

		if (signOut) {
			signOutElsewhere()
		} else {
			rows.clear()
		}

		sent.resolve({ ...outboxChat(CHAT), lastMessage: confirmedMessage(CHAT, "srv") })
		await turns()

		expect([...rows.keys()]).toEqual(signOut ? [] : [CHATS_ROW])
		chatsSync.cancel()
	})

	it("a message waiting for the restore", async () => {
		const { chatsSync } = await page()

		chatsSync.start()

		const flushed = chatsSync.flushToDisk(group(CHAT, optimistic(CHAT, "inf-1-1-1", 1n)))

		if (signOut) {
			signOutElsewhere()
		}

		await expect(flushed).resolves.toBe(!signOut)
		expect([...rows.keys()]).toEqual(signOut ? [] : [CHATS_ROW])
		chatsSync.cancel()
	})

	it("a draft still waiting out its delay", async () => {
		const { drafts } = await page()

		vi.useFakeTimers()
		drafts.saveDraftDebounced(CHAT, "half a message")

		if (signOut) {
			signOutElsewhere()
		}

		await vi.advanceTimersByTimeAsync(1_000)

		expect([...rows.keys()]).toEqual(signOut ? [] : [`chatDraft:${CHAT}`])
	})
})

describe("deletes in a page held by a sign-out", () => {
	it("still land", async () => {
		const { notesSync, chatsSync, drafts } = await page()

		notesSync.start()
		chatsSync.start()
		await turns()
		shared.set(PENDING_KEY, "1")
		rows.set(NOTES_ROW, {})
		rows.set(CHATS_ROW, {})
		rows.set(`chatDraft:${CHAT}`, "sent")

		await expect(notesSync.flushToDisk({})).resolves.toBe(true)
		await expect(chatsSync.flushToDisk({})).resolves.toBe(true)
		await drafts.deleteDraft(CHAT)

		expect([...rows.keys()]).toEqual([])
		notesSync.cancel()
		chatsSync.cancel()
	})
})

// A follower keeps every send the leader has not confirmed and sends it itself once it leads; the server has no way to
// tell the second one apart.
describe.each([false, true])("a send another tab forwarded to the leader, held by a sign-out: %s", held => {
	it("goes out once, although the leader closes", async () => {
		const leader = await page()
		const follower = await page()
		const leaderTransport = mockTransport()
		const followerTransport = mockTransport()

		leaderTransport.broadcastState.mockImplementation(state => {
			follower.chatsSync.applyLeaderState(structuredClone(state))
		})
		followerTransport.sendEnqueue.mockImplementation(msg => {
			leader.chatsSync.ingestRemoteEnqueue(structuredClone(msg))
		})
		leader.chatsSync.attachTransport(leaderTransport)
		follower.chatsSync.attachTransport(followerTransport)
		sdkApi.sendChatMessage.mockImplementation(chat => Promise.resolve({ ...chat, lastMessage: confirmedMessage(chat.uuid, "srv") }))
		leader.chatsSync.start()
		follower.chatsSync.startAsFollower()
		await turns()

		if (held) {
			signOutElsewhere()
		}

		await follower.chatsSync.enqueue({ chat: outboxChat(CHAT), content: "hello", sender: SENDER })
		await turns()
		leader.chatsSync.cancel()
		follower.chatsSync.promoteToLeader()
		await turns()

		expect(sdkApi.sendChatMessage).toHaveBeenCalledOnce()
		expect([...rows.keys()]).toEqual([])
		follower.chatsSync.cancel()
	})
})
