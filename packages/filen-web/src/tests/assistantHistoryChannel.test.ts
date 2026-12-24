import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Counts index reads and prefix deletes; the rows themselves do not matter here.
const { indexReads, prefixDeletes } = vi.hoisted(() => ({
	indexReads: { count: 0, next: null as Promise<never[]> | null },
	prefixDeletes: [] as string[]
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvEntriesJson: () => {
		indexReads.count++

		const next = indexReads.next ?? Promise.resolve([])

		indexReads.next = null

		return next
	},
	kvKeys: () => Promise.resolve([]),
	kvDelete: () => Promise.resolve(),
	kvDeletePrefix: (prefix: string) => {
		prefixDeletes.push(prefix)

		return Promise.resolve()
	}
}))

vi.mock("@/lib/signOutPending", () => ({ readSignOutPending: () => false }))

vi.mock("@/lib/sdk/session", () => ({
	hasPersistedSession: () => Promise.resolve(true),
	onAuthBroadcast: () => () => undefined
}))

type ConversationHistory = typeof import("@/features/assistant/store/conversationHistory")

const CHANNEL = "filen-web-assistant-history"

// Another tab's broadcast ("changed" by default), settled: a probe channel has seen it, and any reload it
// started has had time to read.
async function broadcastFromOtherTab(message: unknown = { kind: "changed" }): Promise<void> {
	const other = new BroadcastChannel(CHANNEL)
	const probe = new BroadcastChannel(CHANNEL)
	const seen = new Promise<void>(resolve => {
		probe.onmessage = () => {
			resolve()
		}
	})

	other.postMessage(message)
	await seen
	await new Promise(resolve => setTimeout(resolve, 20))
	other.close()
	probe.close()
}

// A fresh module per test: the reset after each closes that copy and its channel for good.
let history: ConversationHistory
let retention: typeof import("@/features/assistant/store/historyRetention")

beforeEach(async () => {
	vi.resetModules()
	history = await import("@/features/assistant/store/conversationHistory")
	retention = await import("@/features/assistant/store/historyRetention")
	indexReads.count = 0
	indexReads.next = null
	prefixDeletes.length = 0
})

afterEach(() => {
	history.resetConversationHistory()
})

describe("history list across tabs", () => {
	it("reloads the index on another tab's change only while the list is open", async () => {
		history.setHistoryOpen(true)
		await vi.waitFor(() => {
			expect(history.useAssistantHistoryStore.getState().conversations).toEqual([])
		})
		history.setHistoryOpen(false)
		indexReads.count = 0

		await broadcastFromOtherTab()

		expect(indexReads.count).toBe(0)

		history.setHistoryOpen(true)
		await vi.waitFor(() => {
			expect(indexReads.count).toBe(1)
		})

		await broadcastFromOtherTab()

		expect(indexReads.count).toBe(2)
	})

	it("drops the held list on another tab's change while closed, and a read still in flight cannot bring it back", async () => {
		const { useAssistantHistoryStore } = history

		history.setHistoryOpen(true)
		await vi.waitFor(() => {
			expect(useAssistantHistoryStore.getState().conversations).toEqual([])
		})

		const read = Promise.withResolvers<never[]>()

		indexReads.next = read.promise
		history.setHistoryOpen(true)
		await vi.waitFor(() => {
			expect(indexReads.count).toBe(2)
		})
		history.setHistoryOpen(false)

		await broadcastFromOtherTab()

		expect(useAssistantHistoryStore.getState().conversations).toBeNull()

		read.resolve([])
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(useAssistantHistoryStore.getState().conversations).toBeNull()

		history.setHistoryOpen(true)
		await vi.waitFor(() => {
			expect(useAssistantHistoryStore.getState().conversations).toEqual([])
		})
	})

	it("marks the list as unknown after a failed read until a read or a clear settles what is saved", async () => {
		const { useAssistantHistoryStore } = history

		indexReads.next = Promise.reject(new Error("unreadable"))
		await history.loadConversationIndex()

		expect(useAssistantHistoryStore.getState()).toMatchObject({ conversations: [], listUnknown: true })

		await history.loadConversationIndex()

		expect(useAssistantHistoryStore.getState()).toMatchObject({ conversations: [], listUnknown: false })

		indexReads.next = Promise.reject(new Error("unreadable"))
		await history.loadConversationIndex()
		await history.clearConversations()

		expect(useAssistantHistoryStore.getState()).toMatchObject({ conversations: [], listUnknown: false })
	})
})

describe("retention across tabs", () => {
	it("adopts a retention another tab set, clearing this tab's saved conversations again on Off", async () => {
		await history.loadHistoryRetention()

		expect(retention.historyRetention()).toBe("forever")

		await broadcastFromOtherTab({ kind: "retention", retention: "7d" })

		expect(retention.historyRetention()).toBe("7d")
		expect(prefixDeletes).toEqual([])

		await broadcastFromOtherTab({ kind: "retention", retention: "off" })
		await history.whenHistoryWritten()

		expect(retention.historyRetention()).toBe("off")
		expect(prefixDeletes).toEqual(["assistant.v1.history."])
	})

	it("ignores a malformed retention message", async () => {
		await history.loadHistoryRetention()
		await broadcastFromOtherTab({ kind: "retention", retention: "2d" })

		expect(retention.historyRetention()).toBe("forever")
		expect(prefixDeletes).toEqual([])
	})
})
