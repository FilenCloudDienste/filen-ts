import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { Chat } from "@filen/sdk-rs"

// Worker-free seams (same as chatsOutbox.test): the sdk client, the kv adapter and the persisted query client
// are mocked so the outbox runs under node vitest. This file exercises the leader-owned MULTI-TAB layer:
// follower routing, leader ingest, reconcile-on-broadcast, and the leadership-change replay. The cross-tab
// CHANNEL + db-lock signal are mocked at the transport seam (sync.attachTransport) and by driving role methods
// directly — no real BroadcastChannel/Web Locks.
const { sendChatMessage, markChatRead, updateLastChatFocusTimesNow, listChats, getChat } = await vi.hoisted(async () =>
	(await import("@/tests/support/chatsOutbox")).chatsSdkMocks()
)

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { sendChatMessage, markChatRead, updateLastChatFocusTimesNow, listChats, getChat } }))

const { kvStore, kvGetJson, kvSetJson, kvDelete } = await vi.hoisted(async () =>
	(await import("@/tests/support/chatsOutbox")).chatsKvMocks()
)

vi.mock("@/lib/storage/adapter", () => ({ kvGetJson, kvSetJson, kvDelete }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { Sync, sync } from "@/features/chats/lib/sync"
import { removeInflightMessage } from "@/features/chats/lib/inflight"
import { reconcileChatFollower, type RemoteChatEnqueue } from "@/features/chats/lib/sync.logic"
import { useChatsInflightStore, type InflightChatMessages } from "@/features/chats/store/useChatsInflight"
import {
	SENDER,
	confirmedMessage,
	getStore,
	group,
	inflightIds,
	mockTransport,
	optimistic,
	outboxChat,
	settle
} from "@/tests/support/chatsOutbox"

// Throw-helper (project lint forbids both bare null-strip `as` and `!`): narrow the first forwarded send
// without an assertion.
function firstEnqueue(transport: ReturnType<typeof mockTransport>): RemoteChatEnqueue {
	const msg = transport.sendEnqueue.mock.calls[0]?.[0]

	if (msg === undefined) {
		throw new Error("expected a forwarded send")
	}

	return msg
}

function pushedChatUuids(): string[] {
	return sendChatMessage.mock.calls.map(call => call[0].uuid).sort()
}

beforeEach(() => {
	kvStore.clear()
	vi.clearAllMocks()
	onlineManager.setOnline(true)
	useChatsInflightStore.setState({ inflightMessages: {}, inflightErrors: {} })
	sendChatMessage.mockImplementation((chat: Chat) =>
		Promise.resolve({
			...chat,
			lastMessage: confirmedMessage(chat.uuid, `srv-${chat.uuid}`)
		})
	)
})

afterEach(() => {
	onlineManager.setOnline(true)
})

// ── reconcileChatFollower (pure) ────────────────────────────────────────────

describe("reconcileChatFollower — leader-authoritative + optimistic overlay", () => {
	it("keeps an unacked send the leader has NOT caught up to (it wins the union)", () => {
		const unacked = group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n))
		const leaderState: InflightChatMessages = {}

		const { store, unacked: remaining } = reconcileChatFollower(leaderState, unacked)

		expect(inflightIdsOf(store, "chat-a-a-a")).toEqual(["inf-1-1-1"])
		expect(remaining["chat-a-a-a"]).toBeDefined()
	})

	it("confirms (drops from unacked) once the leader's state carries our inflightId, mirroring the leader", () => {
		const unacked = group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n))
		const leaderState = group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n))

		const { store, unacked: remaining } = reconcileChatFollower(leaderState, unacked)

		expect(remaining["chat-a-a-a"]).toBeUndefined()
		expect(inflightIdsOf(store, "chat-a-a-a")).toEqual(["inf-1-1-1"])
	})

	it("drains: a confirmed send absent from a later leader state disappears from the follower", () => {
		const first = reconcileChatFollower(
			group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n)),
			group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n))
		)

		expect(first.unacked["chat-a-a-a"]).toBeUndefined()

		// Leader pushed + drained → its state omits the chat → follower store clears it.
		const second = reconcileChatFollower({}, first.unacked)

		expect(second.store["chat-a-a-a"]).toBeUndefined()
	})

	it("keeps ONLY the still-unacked send when the leader confirmed a sibling in the same chat", () => {
		const unacked = group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n), optimistic("chat-a-a-a", "inf-2-2-2", 200n))
		// Leader has the first send but not the second (in flight).
		const leaderState = group("chat-a-a-a", optimistic("chat-a-a-a", "inf-1-1-1", 100n))

		const { store, unacked: remaining } = reconcileChatFollower(leaderState, unacked)

		expect(inflightIdsOf(remaining, "chat-a-a-a")).toEqual(["inf-2-2-2"])
		// The union keeps BOTH visible (leader's confirmed one + the still-pending optimistic one).
		expect(new Set(inflightIdsOf(store, "chat-a-a-a"))).toEqual(new Set(["inf-1-1-1", "inf-2-2-2"]))
	})
})

function inflightIdsOf(state: InflightChatMessages, chatUuid: string): string[] {
	return (state[chatUuid]?.messages ?? []).map(m => m.inflightId)
}

// ── Follower routing ────────────────────────────────────────────────────────

describe("follower send — optimistic local apply + forward, no disk", () => {
	it("applies to the local store AND forwards the send; never persists, never paints its own query cache", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		const chat = outboxChat("chat-a-a-a")
		const flushed = await s.enqueue({ chat, content: "hi", sender: SENDER })

		// Optimistic: the store shows it immediately (composeMessageList re-injects it as a pending bubble).
		expect(getStore()["chat-a-a-a"]?.messages).toHaveLength(1)
		// Follower reports success without a disk write (the leader owns durability).
		expect(flushed).toBe(true)
		expect(kvSetJson).not.toHaveBeenCalled()

		// Forwarded to the leader, carrying the chat + the fully-built optimistic message.
		expect(transport.sendEnqueue).toHaveBeenCalledTimes(1)
		const forwarded = firstEnqueue(transport)

		expect(forwarded.chat.uuid).toBe("chat-a-a-a")
		expect(forwarded.message.message).toBe("hi")
		// A follower never runs the loop.
		expect(sendChatMessage).not.toHaveBeenCalled()
	})

	it("forwards a flush request on executeNow instead of running a pass", () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()
		s.executeNow()

		expect(transport.sendExecuteNow).toHaveBeenCalledTimes(1)
		expect(sendChatMessage).not.toHaveBeenCalled()
	})

	it("requests the leader's current state on start (catch up to another tab's pending send)", () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		expect(transport.requestState).toHaveBeenCalledTimes(1)
	})
})

describe("follower reconcile-on-broadcast — pending bubble clears when the leader drains", () => {
	it("drops the send from the store once the leader confirms then drains it", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		const chat = outboxChat("chat-a-a-a")

		await s.enqueue({ chat, content: "hi", sender: SENDER })
		const forwarded = firstEnqueue(transport)

		// Leader confirms receipt (its state carries our inflightId).
		s.applyLeaderState(group("chat-a-a-a", forwarded.message))
		expect(getStore()["chat-a-a-a"]?.messages).toHaveLength(1)

		// Leader committed + drained → empty state → the follower's pending bubble clears.
		s.applyLeaderState({})
		expect(getStore()["chat-a-a-a"]).toBeUndefined()
	})
})

describe("follower re-send on takeover announcement", () => {
	it("re-forwards every still-unacked send when a new leader says hello", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		await s.enqueue({ chat: outboxChat("chat-a-a-a"), content: "one", sender: SENDER })
		await s.enqueue({ chat: outboxChat("chat-b-b-b"), content: "two", sender: SENDER })
		transport.sendEnqueue.mockClear()

		// The old leader died before confirming; a new leader announces itself.
		s.resendUnacked()

		expect(transport.sendEnqueue).toHaveBeenCalledTimes(2)
		const chats = transport.sendEnqueue.mock.calls.map(c => c[0].chat.uuid).sort()

		expect(chats).toEqual(["chat-a-a-a", "chat-b-b-b"])
	})
})

// ── Leader ingest ───────────────────────────────────────────────────────────

describe("leader ingest — union a forwarded send, persist, broadcast, push", () => {
	async function startedLeader(): Promise<{ s: Sync; transport: ReturnType<typeof mockTransport> }> {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.start() // leader replay-on-launch (empty disk) resolves init
		await settle()
		transport.broadcastState.mockClear()

		return { s, transport }
	}

	it("ingests a forwarded send, persists it, then broadcasts the new queue", async () => {
		const { s, transport } = await startedLeader()
		const chat = outboxChat("chat-a-a-a")

		s.ingestRemoteEnqueue({ chat, message: optimistic("chat-a-a-a", "inf-1-1-1", 500n) })
		await settle()

		// The send was pushed to the server, persisted along the way, and the queue broadcast to followers.
		expect(sendChatMessage).toHaveBeenCalledTimes(1)
		expect(kvSetJson).toHaveBeenCalledWith("inflightChatMessages", expect.any(Object))
		expect(transport.broadcastState).toHaveBeenCalled()
	})

	it("is idempotent by inflightId — a re-forwarded send collapses to one queue entry", async () => {
		const { s } = await startedLeader()
		// Never resolve the send so the entry stays queued and the union is observable.
		sendChatMessage.mockImplementation(() => new Promise(() => undefined))

		const chat = outboxChat("chat-a-a-a")
		const message = optimistic("chat-a-a-a", "inf-dup-1-1", 500n)

		s.ingestRemoteEnqueue({ chat, message })
		s.ingestRemoteEnqueue({ chat, message })
		await settle()

		expect(inflightIds("chat-a-a-a")).toEqual(["inf-dup-1-1"])
	})
})

// ── Leadership-change replay (failover) ─────────────────────────────────────

describe("promoteToLeader — a follower wins the lock and pushes carried-over work", () => {
	it("pushes an optimistic send the follower held locally even when disk was empty", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		// Follower sent a message; it lives in the store optimistically. The dead leader never persisted it.
		await s.enqueue({ chat: outboxChat("chat-z-z-z"), content: "z", sender: SENDER })
		expect(kvStore.get("inflightChatMessages")).toBeUndefined()

		// The leader died → this follower is promoted.
		s.promoteToLeader()
		await settle()

		// The message reaches the server without any user action, and this tab announced its takeover.
		expect(sendChatMessage).toHaveBeenCalledTimes(1)
		expect(pushedChatUuids()).toEqual(["chat-z-z-z"])
		expect(transport.broadcastLeaderHello).toHaveBeenCalledTimes(1)
	})

	it("merges disk state persisted by the dead leader with the follower's local store, then pushes both", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		// The dead leader persisted D to disk; the follower still holds L optimistically.
		kvStore.set("inflightChatMessages", group("chat-d-d-d", optimistic("chat-d-d-d", "inf-d-1-1", 1n)))
		await s.enqueue({ chat: outboxChat("chat-l-l-l"), content: "l", sender: SENDER })

		// Both chats must survive the restore prune.
		listChats.mockResolvedValue([outboxChat("chat-d-d-d"), outboxChat("chat-l-l-l")])

		s.promoteToLeader()
		await settle()

		expect(pushedChatUuids()).toEqual(["chat-d-d-d", "chat-l-l-l"])
	})
})

describe("promoteToLeader — the dead leader's mirrored queue is never re-sent", () => {
	it("sends only what disk holds plus this tab's own unconfirmed sends, not the stale mirror", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()

		// The dead leader's last broadcast listed 1-3; it then committed 1 and 2 and persisted only 3.
		s.applyLeaderState(
			group(
				"chat-a-a-a",
				optimistic("chat-a-a-a", "inf-1-1-1", 1n),
				optimistic("chat-a-a-a", "inf-2-2-2", 2n),
				optimistic("chat-a-a-a", "inf-3-3-3", 3n)
			)
		)
		kvStore.set("inflightChatMessages", group("chat-a-a-a", optimistic("chat-a-a-a", "inf-3-3-3", 3n)))
		// This tab's own send, never confirmed by the dead leader.
		await s.enqueue({ chat: outboxChat("chat-b-b-b"), content: "b", sender: SENDER })
		listChats.mockResolvedValue([outboxChat("chat-a-a-a"), outboxChat("chat-b-b-b")])

		s.promoteToLeader()
		await settle()

		expect(pushedChatUuids()).toEqual(["chat-a-a-a", "chat-b-b-b"])
		expect(getStore()).toEqual({})
	})
})

describe("leader broadcasts — followers learn each commit as it lands", () => {
	async function startedLeader(): Promise<{ s: Sync; transport: ReturnType<typeof mockTransport> }> {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.start()
		await settle()
		transport.broadcastState.mockClear()

		return { s, transport }
	}

	it("broadcasts the queue after every commit, not only at the end of the pass", async () => {
		const { s, transport } = await startedLeader()
		let releaseSecond: () => void = () => undefined
		const second = new Promise<void>(resolve => {
			releaseSecond = resolve
		})

		sendChatMessage.mockImplementationOnce((chat: Chat) =>
			Promise.resolve({ ...chat, lastMessage: { ...optimistic(chat.uuid, "srv-1-1-1", 1n), uuid: "srv-1-1-1" } })
		)
		sendChatMessage.mockImplementationOnce(async (chat: Chat) => {
			await second

			return { ...chat, lastMessage: { ...optimistic(chat.uuid, "srv-2-2-2", 2n), uuid: "srv-2-2-2" } }
		})

		s.ingestRemoteEnqueue({ chat: outboxChat("chat-a-a-a"), message: optimistic("chat-a-a-a", "inf-1-1-1", 1n) })
		s.ingestRemoteEnqueue({ chat: outboxChat("chat-a-a-a"), message: optimistic("chat-a-a-a", "inf-2-2-2", 2n) })
		await settle()

		// The second send is still in flight, and a follower already knows the first one committed.
		const latest = transport.broadcastState.mock.calls.at(-1)?.[0] ?? {}

		expect(inflightIdsOf(latest, "chat-a-a-a")).toEqual(["inf-2-2-2"])

		releaseSecond()
		await settle()

		expect(transport.broadcastState.mock.calls.at(-1)?.[0]).toEqual({})
	})

	it("confirms a forwarded send even when it commits before the ingest write lands", async () => {
		const { s, transport } = await startedLeader()
		let releaseWrite: () => void = () => undefined

		kvSetJson.mockImplementationOnce((key: string, value: unknown) => {
			kvStore.set(key, value)

			return new Promise<void>(resolve => {
				releaseWrite = resolve
			})
		})

		s.ingestRemoteEnqueue({ chat: outboxChat("chat-a-a-a"), message: optimistic("chat-a-a-a", "inf-1-1-1", 1n) })
		await settle()

		// Committed and dequeued while the ingest write is still pending.
		expect(sendChatMessage).toHaveBeenCalledTimes(1)
		expect(inflightIds("chat-a-a-a")).toEqual([])

		releaseWrite()
		await settle()

		const states = transport.broadcastState.mock.calls.map(call => inflightIdsOf(call[0], "chat-a-a-a"))

		expect(states).toContainEqual(["inf-1-1-1"])
	})

	// A follower acks what a broadcast lists and a promoted leader rebuilds from disk, so a send listed before
	// its write lands would be lost with the leader.
	it("never lists a forwarded send in a broadcast before its write lands", async () => {
		const { s, transport } = await startedLeader()
		let releaseWrite: () => void = () => undefined

		onlineManager.setOnline(false)
		kvSetJson.mockImplementationOnce((key: string, value: unknown) => {
			kvStore.set(key, value)

			return new Promise<void>(resolve => {
				releaseWrite = resolve
			})
		})

		s.ingestRemoteEnqueue({ chat: outboxChat("chat-a-a-a"), message: optimistic("chat-a-a-a", "inf-1-1-1", 1n) })
		// A follower's state request, answered while the write is pending.
		s.broadcastState()
		await settle()

		expect(transport.broadcastState.mock.calls.map(call => inflightIdsOf(call[0], "chat-a-a-a"))).toEqual([[]])

		releaseWrite()
		await settle()

		expect(inflightIdsOf(transport.broadcastState.mock.calls.at(-1)?.[0] ?? {}, "chat-a-a-a")).toEqual(["inf-1-1-1"])
	})

	it("a promoted leader persists its own unconfirmed sends before it broadcasts them", async () => {
		const s = new Sync()
		const transport = mockTransport()

		s.attachTransport(transport)
		s.startAsFollower()
		onlineManager.setOnline(false)
		await s.enqueue({ chat: outboxChat("chat-a-a-a"), content: "a", sender: SENDER })

		s.promoteToLeader()
		await settle()

		const ownId = inflightIds("chat-a-a-a")

		expect(ownId).toHaveLength(1)
		expect(kvStore.get("inflightChatMessages")).toMatchObject({ "chat-a-a-a": { messages: [{ inflightId: ownId[0] }] } })
		expect(inflightIdsOf(transport.broadcastState.mock.calls.at(-1)?.[0] ?? {}, "chat-a-a-a")).toEqual(ownId)
	})
})

describe("removing a failed send — the other tabs drop it too", () => {
	const chat = outboxChat("chat-a-a-a")
	const first = optimistic("chat-a-a-a", "inf-1-1-1", 1n)
	const second = optimistic("chat-a-a-a", "inf-2-2-2", 2n)

	afterEach(() => {
		sync.cancel()
	})

	// removeInflightMessage drives the module's own outbox.
	async function failedLeader(...messages: (typeof first)[]): Promise<ReturnType<typeof mockTransport>> {
		const transport = mockTransport()

		sendChatMessage.mockRejectedValue(new Error("network"))
		sync.attachTransport(transport)
		sync.start()
		await settle()

		for (const message of messages) {
			sync.ingestRemoteEnqueue({ chat, message })
		}

		await settle()

		expect(useChatsInflightStore.getState().inflightErrors["inf-1-1-1"]).toBeDefined()
		expect(inflightIdsOf(transport.broadcastState.mock.calls.at(-1)?.[0] ?? {}, "chat-a-a-a")).toEqual(messages.map(m => m.inflightId))
		transport.broadcastState.mockClear()

		return transport
	}

	// First: the module's outbox has never led yet, so a pass run here would hold it for good.
	it("in a follower only asks the leader for a pass, and the tab still sends once promoted", async () => {
		const transport = mockTransport()

		sync.attachTransport(transport)
		sync.startAsFollower()
		sync.applyLeaderState(group("chat-a-a-a", first, second))

		await removeInflightMessage({ chat, message: first })

		expect(transport.broadcastState).not.toHaveBeenCalled()
		expect(transport.sendExecuteNow).toHaveBeenCalledTimes(1)

		await sync.enqueue({ chat: outboxChat("chat-b-b-b"), content: "b", sender: SENDER })
		sync.promoteToLeader()
		await settle()

		expect(pushedChatUuids()).toEqual(["chat-b-b-b"])
	})

	it("broadcasts the emptied queue when it was the only send", async () => {
		const transport = await failedLeader(first)

		await removeInflightMessage({ chat, message: first })
		await settle()

		expect(transport.broadcastState.mock.calls.map(call => call[0])).toEqual([{}])
		expect(kvStore.get("inflightChatMessages")).toBeUndefined()
	})

	it("broadcasts the queue without it before the sends behind it go out", async () => {
		const transport = await failedLeader(first, second)

		sendChatMessage.mockImplementation(() => new Promise(() => undefined))
		await removeInflightMessage({ chat, message: first })

		expect(transport.broadcastState.mock.calls.map(call => inflightIdsOf(call[0], "chat-a-a-a"))).toEqual([["inf-2-2-2"]])
	})
})
