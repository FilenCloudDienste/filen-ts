// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Query } from "@tanstack/react-query"
import { cachedQuery } from "@/queries/patch"

// What the socket, or the user, changed in a chat, a note or a contact since it was last read must be there after a
// restart without a connection: the persister itself writes a query only after a read.

const hooks = vi.hoisted(() => ({ persisted: [] as { key: unknown; data: unknown }[] }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({
	noDiskPersister: () => undefined,
	persister: {
		persistQuery: (query: Query) => {
			hooks.persisted.push({ key: query.queryKey, data: query.state.data })

			return Promise.resolve()
		}
	}
}))

const { queryClient } = await import("@/queries/client")
const { keepPatchesOnDisk } = await import("@/queries/persistPatched")
const { signOutWritesHeld, writeSignOutPending } = await import("@/lib/signOutPending")
const { ACCOUNT_QUERY_KEY } = await import("@/queries/account")
const { PLAYLISTS_QUERY_KEY } = await import("@/features/audio/queries/playlists")
const { chatMessagesQueryKey } = await import("@/features/chats/queries/chatMessages")
const { CHATS_QUERY_KEY } = await import("@/features/chats/queries/chats")
const { CONTACT_REQUESTS_QUERY_KEY, CONTACTS_QUERY_KEY } = await import("@/features/contacts/queries/contacts")
const { noteContentQueryKey } = await import("@/features/notes/queries/noteContent")
const { NOTE_TAGS_QUERY_KEY } = await import("@/features/notes/queries/noteTags")
const { NOTES_QUERY_KEY } = await import("@/features/notes/queries/notes")

const MESSAGES = chatMessagesQueryKey("chat")
const RESTORED = chatMessagesQueryKey("restored")
const PAUSE_MS = 10_000

beforeAll(() => {
	vi.useFakeTimers()
	queryClient.setQueryData(RESTORED, ["as on disk"])
	keepPatchesOnDisk()
	// A second boot of the page (an unreadable session read again) adds nothing.
	keepPatchesOnDisk()
})

beforeEach(() => {
	vi.useFakeTimers()
	hooks.persisted = []
})

afterEach(() => {
	vi.runOnlyPendingTimers()
	vi.useRealTimers()
})

describe("keepPatchesOnDisk", () => {
	it.each([
		["a chat's messages", MESSAGES],
		["the chats", CHATS_QUERY_KEY],
		["a note's text", noteContentQueryKey("note")],
		["the notes", NOTES_QUERY_KEY],
		["the note tags", NOTE_TAGS_QUERY_KEY],
		["the contacts", CONTACTS_QUERY_KEY],
		["the contact requests", CONTACT_REQUESTS_QUERY_KEY],
		["the playlists", PLAYLISTS_QUERY_KEY],
		["the account", ACCOUNT_QUERY_KEY]
	])("writes %s once its patches pause", (_name, key) => {
		queryClient.setQueryData(key, ["a"])
		queryClient.setQueryData(key, ["a", "b"])
		expect(hooks.persisted).toEqual([])

		vi.advanceTimersByTime(PAUSE_MS)
		expect(hooks.persisted).toEqual([{ key, data: ["a", "b"] }])
	})

	it("writes nothing for a patch that changed nothing, restored data included", () => {
		queryClient.setQueryData(MESSAGES, ["same"])
		vi.advanceTimersByTime(PAUSE_MS)
		hooks.persisted = []

		queryClient.setQueryData(MESSAGES, ["same"])
		queryClient.setQueryData(RESTORED, ["as on disk"])
		vi.advanceTimersByTime(PAUSE_MS)

		expect(hooks.persisted).toEqual([])
	})

	it("leaves a read to the persister", async () => {
		const key = chatMessagesQueryKey("only read")

		await queryClient.query({ queryKey: key, queryFn: () => ["read"] })
		vi.advanceTimersByTime(PAUSE_MS)

		expect(cachedQuery(key)?.state.data).toEqual(["read"])
		expect(hooks.persisted).toEqual([])
	})

	// A public link's listing, for one, must leave nothing on this device.
	it("writes no other query", () => {
		queryClient.setQueryData(["publicLinks", "listing"], ["secret"])
		queryClient.setQueryData(["notes", "history", { uuid: "note" }], ["every version"])
		vi.advanceTimersByTime(PAUSE_MS)

		expect(hooks.persisted).toEqual([])
	})

	// Last: a page that saw a sign-out writes nothing until it reloads.
	it("writes nothing once a sign-out started, its wipe finished and its flag cleared included", () => {
		queryClient.setQueryData(MESSAGES, ["late"])
		writeSignOutPending(true)
		expect(signOutWritesHeld()).toBe(true)
		writeSignOutPending(false)
		vi.advanceTimersByTime(PAUSE_MS)
		queryClient.setQueryData(MESSAGES, ["later"])
		window.dispatchEvent(new Event("pagehide"))

		expect(hooks.persisted).toEqual([])
	})
})
