import { vi, describe, it, expect, beforeEach } from "vitest"
import { type Chat } from "@/types"

const { mockQueryUpdaterSet } = vi.hoisted(() => ({
	// Mirror queryUpdater.set closely enough for the test: invoke the passed updater with no prior
	// data and expose its return value (the list the real updater would persist) via the mock result.
	mockQueryUpdaterSet: vi.fn((_key: unknown, updater: unknown) =>
		typeof updater === "function" ? (updater as (prev: unknown) => unknown)(undefined) : updater
	)
}))

vi.mock("@/lib/signals", () => ({
	toSignalOpts: (signal?: AbortSignal) => (signal ? { signal } : undefined)
}))

vi.mock("@/queries/client", () => ({
	queryUpdater: { set: mockQueryUpdaterSet }
}))

vi.mock("@/lib/auth", () => ({ default: {} }))

vi.mock("@/features/chats/chatsWrap", () => ({ wrapChat: (c: unknown) => c }))

import { chatsQueryUpdate, chatsQueryPatch, replaceChatInCache } from "@/features/chats/queries/useChats.query"

const makeChat = (uuid: string): Chat => ({ uuid, name: `chat-${uuid}` }) as unknown as Chat

// chatsQueryUpdate is the optimistic path (chats.create / socket). It commits the computed list to
// the single chats-list query verbatim — that query is the sole substrate consumers resolve against.
describe("chatsQueryUpdate", () => {
	beforeEach(() => {
		mockQueryUpdaterSet.mockClear()
	})

	it("commits a direct-array update unchanged", () => {
		const a = makeChat("a")
		const b = makeChat("b")

		chatsQueryUpdate({ updater: [a, b] })

		expect(mockQueryUpdaterSet).toHaveBeenCalledTimes(1)
		expect(mockQueryUpdaterSet.mock.results[0]?.value).toEqual([a, b])
	})

	it("applies a function updater against the prior list", () => {
		const created = makeChat("new")

		chatsQueryUpdate({ updater: prev => [...prev, created] })

		expect(mockQueryUpdaterSet.mock.results[0]?.value).toEqual([created])
	})
})

describe("replaceChatInCache", () => {
	beforeEach(() => {
		mockQueryUpdaterSet.mockClear()
	})

	it("replaces only the chat with the same uuid, keeping order", () => {
		const a = makeChat("a")
		const b = makeChat("b")
		const updatedB = { ...b, name: "renamed" } as Chat

		mockQueryUpdaterSet.mockImplementationOnce((_key: unknown, updater: unknown) => (updater as (prev: Chat[]) => Chat[])([a, b]))

		replaceChatInCache(updatedB)

		expect(mockQueryUpdaterSet).toHaveBeenCalledTimes(1)
		expect(mockQueryUpdaterSet.mock.results[0]?.value).toEqual([a, updatedB])
	})

	it("leaves the list unchanged when no chat matches", () => {
		const a = makeChat("a")

		mockQueryUpdaterSet.mockImplementationOnce((_key: unknown, updater: unknown) => (updater as (prev: Chat[]) => Chat[])([a]))

		replaceChatInCache(makeChat("missing"))

		expect(mockQueryUpdaterSet.mock.results[0]?.value).toEqual([a])
	})
})

describe("chatsQueryPatch", () => {
	beforeEach(() => {
		mockQueryUpdaterSet.mockClear()
	})

	it("applies the fields computed from the live row and keeps the rest of it", () => {
		const a = makeChat("a")
		const b = makeChat("b")

		mockQueryUpdaterSet.mockImplementationOnce((_key: unknown, updater: unknown) => (updater as (prev: Chat[]) => Chat[])([a, b]))

		chatsQueryPatch("b", live => ({ name: `${live.name}!` }))

		const result = mockQueryUpdaterSet.mock.results[0]?.value as Chat[]

		expect(result).toEqual([a, { ...b, name: "chat-b!" }])
		expect(result[0]).toBe(a)
	})

	it("adds no row for a chat the list does not hold", () => {
		const a = makeChat("a")

		mockQueryUpdaterSet.mockImplementationOnce((_key: unknown, updater: unknown) => (updater as (prev: Chat[]) => Chat[])([a]))

		chatsQueryPatch("missing", () => ({ name: "x" }))

		expect(mockQueryUpdaterSet.mock.results[0]?.value).toEqual([a])
	})
})
