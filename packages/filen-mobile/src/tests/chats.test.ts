import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const {
	mockGetSdkClients,
	mockChatsQueryUpdate,
	mockReplaceChatInCache,
	mockChatMessagesQueryUpdate,
	mockChatsQueryGet,
	mockChatsQueryFetch,
	mockChatMessagesQueryFetch,
	mockChatMessagesQueryGet,
	mockChatMessagesQueryIsActive,
	mockSdkClient,
	mockPurgeChatInflightState
} = vi.hoisted(() => {
	const mockSdkClient = {
		editMessage: vi.fn(),
		muteChat: vi.fn(),
		disableMessageEmbed: vi.fn(),
		addChatParticipant: vi.fn(),
		removeChatParticipant: vi.fn(),
		deleteMessage: vi.fn(),
		renameChat: vi.fn(),
		leaveChat: vi.fn(),
		deleteChat: vi.fn(),
		sendChatMessage: vi.fn(),
		sendTypingSignal: vi.fn(),
		markChatRead: vi.fn(),
		updateLastChatFocusTimesNow: vi.fn(),
		listMessagesBefore: vi.fn(),
		createChat: vi.fn(),
		listDir: vi.fn(),
		createDir: vi.fn(),
		root: vi.fn().mockReturnValue({ uuid: "root-uuid" })
	}

	return {
		mockSdkClient,
		mockGetSdkClients: vi.fn().mockResolvedValue({ authedSdkClient: mockSdkClient }),
		mockChatsQueryUpdate: vi.fn(),
		mockReplaceChatInCache: vi.fn(),
		mockChatsQueryGet: vi.fn().mockReturnValue([]),
		mockChatsQueryFetch: vi.fn().mockResolvedValue([]),
		mockChatMessagesQueryFetch: vi.fn().mockResolvedValue([]),
		mockChatMessagesQueryGet: vi.fn().mockReturnValue(undefined),
		mockChatMessagesQueryIsActive: vi.fn().mockReturnValue(false),
		mockChatMessagesQueryUpdate: vi.fn(),
		mockPurgeChatInflightState: vi.fn().mockResolvedValue(undefined)
	}
})

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: mockGetSdkClients
	}
}))

vi.mock("@/features/chats/queries/useChats.query", () => ({
	chatsQueryUpdate: mockChatsQueryUpdate,
	chatsQueryGet: mockChatsQueryGet,
	chatsQueryFetch: mockChatsQueryFetch,
	replaceChatInCache: mockReplaceChatInCache,
	chatsQueryPatch: (uuid: string, patch: (live: Chat) => Partial<Chat>) => {
		mockChatsQueryUpdate({
			updater: (prev: Chat[]) => prev.map(c => (c.uuid === uuid ? { ...c, ...patch(c) } : c))
		})
	}
}))

vi.mock("@/features/chats/queries/useChatMessages.query", () => ({
	chatMessagesQueryUpdate: mockChatMessagesQueryUpdate,
	chatMessagesQueryPatchReads: vi.fn(),
	chatMessagesQueryFetch: mockChatMessagesQueryFetch,
	chatMessagesQueryGet: mockChatMessagesQueryGet,
	chatMessagesQueryIsActive: mockChatMessagesQueryIsActive
}))

vi.mock("@filen/sdk-rs", async () => ({
	...(await import("@/tests/mocks/sdkName")),
	ChatTypingType: { Up: 0, Down: 1 },
	AnyNormalDir: {
		Dir: class {
			constructor(v: unknown) {
				Object.assign(this, { tag: "Dir", inner: [v] })
			}
		},
		Root: class {
			constructor(v: unknown) {
				Object.assign(this, { tag: "Root", inner: [v] })
			}
		}
	},
	DirMeta_Tags: { Decoded: "Decoded" }
}))

// Upload-and-link helper deps, exercised only by the uploadAssetsAndGenerateLinks block.
vi.mock("@/features/transfers/transfers", () => ({ default: { upload: vi.fn() } }))
vi.mock("@/features/transfers/quota", () => ({ uploadQuotaRefusal: vi.fn(async () => null) }))
vi.mock("@/features/drive/drive", () => ({ default: { enablePublicLink: vi.fn() } }))
vi.mock("@/lib/utils", () => ({}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapFileMeta: vi.fn(),
	unwrappedFileIntoDriveItem: vi.fn(),
	makeDriveItemPublicLink: vi.fn()
}))

// chats.ts purges the removed chat's inflight queue/errors/drafts on delete + leave —
// the purge itself is covered by chatsInflight.test.ts; here we only assert the wiring.
vi.mock("@/features/chats/chatsInflight", () => ({
	purgeChatInflightState: mockPurgeChatInflightState
}))

import chats from "@/features/chats/chats"
import type { Chat, DriveItem } from "@/types"
import type { Contact } from "@filen/sdk-rs"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import parkedOwnMessages from "@/features/chats/parkedOwnMessages"
import { makeChat, makeChatMessage, makeParticipant } from "@/tests/fixtures/chats"
import transfers from "@/features/transfers/transfers"
import drive from "@/features/drive/drive"
import { makeDriveItemPublicLink, unwrapFileMeta, unwrappedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import { fs, Paths } from "@/tests/mocks/expoFileSystem"

// `inner` overrides REPLACE the inner object here (callers pass `{ inner: { uuid } }` and rely on it).
function makeMessage(messageText: string | undefined, overrides: Partial<ChatMessageWithInflightId> = {}): ChatMessageWithInflightId {
	return {
		...makeChatMessage({ inner: { message: messageText }, undecryptable: messageText === undefined }),
		inflightId: "",
		...overrides
	} as ChatMessageWithInflightId
}

// Extract the updater function from mockChatsQueryUpdate's last call
function getLastChatsUpdater(): (prev: Chat[]) => Chat[] {
	const calls = mockChatsQueryUpdate.mock.calls
	const lastCall = calls[calls.length - 1]

	return lastCall![0].updater
}

// Extract the updater function from mockChatMessagesQueryUpdate's last call
function getLastMessagesUpdater(): (prev: ChatMessageWithInflightId[]) => ChatMessageWithInflightId[] {
	const calls = mockChatMessagesQueryUpdate.mock.calls
	const lastCall = calls[calls.length - 1]

	return lastCall![0].updater
}

// What the cached list holds once every chats-list write of the test ran on it, in order.
function chatsAfterWrites(cached: Chat[]): Chat[] {
	return mockChatsQueryUpdate.mock.calls.reduce<Chat[]>((prev, [{ updater }]) => updater(prev), cached)
}

describe("chats.editMessage", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
		mockSdkClient.editMessage.mockClear()
	})

	it("returns the original message without calling SDK when content is unchanged", async () => {
		const message = makeMessage("hello")
		const chat = makeChat()

		const result = await chats.editMessage({ chat, message, newMessage: "hello" })

		expect(result).toBe(message)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
		expect(mockChatMessagesQueryUpdate).not.toHaveBeenCalled()
	})

	it("calls SDK editMessage and returns the wrapped result when content changed", async () => {
		const chat = makeChat()
		const message = makeMessage("hello")
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-1", message: "world", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 100n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		const result = await chats.editMessage({ chat, message, newMessage: "world" })

		expect(mockSdkClient.editMessage).toHaveBeenCalledWith(chat, message, "world", undefined)
		// wrapMessage sets undecryptable based on inner.message presence
		expect(result.undecryptable).toBe(false)
		expect(result.inner.message).toBe("world")
	})

	it("invokes chatsQueryUpdate and chatMessagesQueryUpdate after a successful edit", async () => {
		const chat = makeChat()
		const message = makeMessage("hello")
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-1", message: "world", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 100n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		await chats.editMessage({ chat, message, newMessage: "world" })

		expect(mockChatsQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockChatMessagesQueryUpdate).toHaveBeenCalledTimes(1)
	})

	it("chatMessagesQueryUpdate updater maps matching message uuid to updated message with empty inflightId", async () => {
		const chat = makeChat()
		const originalMessage = makeMessage("hello", { inner: { uuid: "msg-xyz" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-xyz", message: "updated", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 200n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		await chats.editMessage({ chat, message: originalMessage, newMessage: "updated" })

		// Simulate what the updater does against a messages list
		const otherMessage = makeMessage("other", { inner: { uuid: "msg-other" } } as Partial<ChatMessageWithInflightId>)
		const updater = getLastMessagesUpdater()
		const updated = updater([originalMessage, otherMessage])

		const editedMsg = updated.find(m => m.inner.uuid === "msg-xyz")

		expect(editedMsg).toBeDefined()
		expect(editedMsg?.inflightId).toBe("")
		expect(editedMsg?.inner.message).toBe("updated")
		// Other message should be unchanged
		expect(updated.find(m => m.inner.uuid === "msg-other")).toBeDefined()
	})

	it("chatsQueryUpdate skips lastMessage replacement when lastMessage uuid does not match edited message uuid", async () => {
		const lastMessage = makeMessage("last msg", { inner: { uuid: "last-msg-uuid" } } as Partial<ChatMessageWithInflightId>)
		const chat = makeChat({ lastMessage: lastMessage as any })
		const message = makeMessage("edit me", { inner: { uuid: "edit-uuid" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "edit-uuid", message: "edited", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 100n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		await chats.editMessage({ chat, message, newMessage: "edited" })

		const updater = getLastChatsUpdater()
		const updated = updater([chat])

		// lastMessage uuid does not match edited message uuid, so lastMessage should remain original
		expect((updated[0] as any).lastMessage?.inner.uuid).toBe("last-msg-uuid")
	})

	it("chatsQueryUpdate replaces lastMessage when its uuid matches edited message uuid", async () => {
		const originalLast = makeMessage("original last", { inner: { uuid: "shared-uuid" } } as Partial<ChatMessageWithInflightId>)
		const chat = makeChat({ lastMessage: originalLast as any })
		const message = makeMessage("to edit", { inner: { uuid: "shared-uuid" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "shared-uuid", message: "edited last", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 300n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		await chats.editMessage({ chat, message, newMessage: "edited last" })

		const updater = getLastChatsUpdater()
		const updated = updater([chat])

		expect((updated[0] as any).lastMessage?.inner.message).toBe("edited last")
	})

	it("chatsQueryUpdate uses live cache entry fields, not stale snapshot (concurrent update preserved)", async () => {
		// Stale snapshot passed in as `chat` — simulates caller capturing chat before a concurrent write
		const staleChat = makeChat({ uuid: "chat-live", lastFocus: 100n, muted: false })
		const message = makeMessage("to edit", { inner: { uuid: "edit-live-uuid" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = {
			chat: "chat-live",
			inner: { uuid: "edit-live-uuid", message: "edited", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 500n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		await chats.editMessage({ chat: staleChat, message, newMessage: "edited" })

		const updater = getLastChatsUpdater()

		// liveEntry represents the cache state AFTER a concurrent write — its lastFocus differs from stale snapshot
		const liveEntry = makeChat({ uuid: "chat-live", lastFocus: 999n, muted: true })
		const updated = updater([liveEntry])

		// The updater must spread `c` (liveEntry), not `chat` (staleChat).
		// Concurrent lastFocus bump (999n) must be preserved.
		expect((updated[0] as any).lastFocus).toBe(999n)
		// Concurrent mute toggle must be preserved.
		expect(updated[0]!.muted).toBe(true)
	})

	it("wrapMessage marks message as undecryptable when SDK returns undefined inner.message", async () => {
		const chat = makeChat()
		const message = makeMessage("some text")
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-1", message: undefined, senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.editMessage.mockResolvedValueOnce(sdkResult)

		const result = await chats.editMessage({ chat, message, newMessage: "something" })

		expect(result.undecryptable).toBe(true)
	})
})

describe("chats.editMessage (older pages)", () => {
	it("replaces the message on an open screen's older page too", async () => {
		const chat = makeChat()
		const original = makeMessage("hello", { inner: { uuid: "msg-older-edit" } } as Partial<ChatMessageWithInflightId>)
		const untouched = makeMessage("other", { inner: { uuid: "msg-older-other" } } as Partial<ChatMessageWithInflightId>)

		useChatsStore.getState().appendOlderMessages("screen-edit", chat.uuid, [original, untouched])
		mockSdkClient.editMessage.mockResolvedValueOnce({
			chat: chat.uuid,
			inner: { uuid: "msg-older-edit", message: "edited", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: true,
			editedTimestamp: 300n,
			sentTimestamp: 0n,
			replyTo: undefined
		})

		await chats.editMessage({ chat, message: original, newMessage: "edited" })

		const messages = useChatsStore.getState().olderMessages["screen-edit"]?.messages

		expect(messages?.[0]?.inner.message).toBe("edited")
		expect(messages?.[0]?.inflightId).toBe("")
		expect(messages?.[1]).toBe(untouched)

		useChatsStore.getState().clearOlderMessages("screen-edit")
	})
})

describe("chats.mute", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.muteChat.mockClear()
	})

	it("returns the original chat without calling SDK when mute state is already correct (muted=true)", async () => {
		const chat = makeChat({ muted: true })

		const result = await chats.mute({ chat, mute: true })

		expect(result).toBe(chat)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
	})

	it("returns the original chat without SDK call when unmuting an already-unmuted chat", async () => {
		const chat = makeChat({ muted: false })

		const result = await chats.mute({ chat, mute: false })

		expect(result).toBe(chat)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK muteChat and returns wrapped result when muting a non-muted chat", async () => {
		const chat = makeChat({ muted: false, uuid: "chat-mute-1" })
		const sdkResult = { ...chat, muted: true, key: "some-key", undecryptable: false }

		mockSdkClient.muteChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.mute({ chat, mute: true })

		expect(mockSdkClient.muteChat).toHaveBeenCalledWith(chat, true, undefined)
		expect(result.muted).toBe(true)
		expect(result.undecryptable).toBe(false)
	})

	it("calls SDK muteChat and returns wrapped result when unmuting a muted chat", async () => {
		const chat = makeChat({ muted: true, uuid: "chat-mute-2" })
		const sdkResult = { ...chat, muted: false, key: "some-key" }

		mockSdkClient.muteChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.mute({ chat, mute: false })

		expect(mockSdkClient.muteChat).toHaveBeenCalledWith(chat, false, undefined)
		expect(result.muted).toBe(false)
	})

	it("changes only the cached chat's mute state", async () => {
		const chat = makeChat({ muted: false, uuid: "chat-mute-3", name: "old" })
		const live = { ...chat, name: "new", lastFocus: 9n }
		const sdkResult = { ...chat, muted: true, key: "some-key" }

		mockSdkClient.muteChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.mute({ chat, mute: true })

		expect(chatsAfterWrites([live])).toEqual([{ ...live, muted: true }])
		expect(result.muted).toBe(true)
	})

	it("wrapChat marks chat as undecryptable when SDK returns undefined key", async () => {
		const chat = makeChat({ muted: false })
		const sdkResult = { ...chat, muted: true, key: undefined }

		mockSdkClient.muteChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.mute({ chat, mute: true })

		expect(result.undecryptable).toBe(true)
	})
})

describe("chats.disableMessageEmbed", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
		mockSdkClient.disableMessageEmbed.mockClear()
	})

	it("returns the original message without calling SDK when embed is already disabled", async () => {
		const message = makeMessage("hello", { embedDisabled: true })

		const result = await chats.disableMessageEmbed({ message })

		expect(result).toBe(message)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockChatMessagesQueryUpdate).not.toHaveBeenCalled()
	})

	it("calls SDK disableMessageEmbed and returns wrapped result when embed is enabled", async () => {
		const message = makeMessage("hello", { embedDisabled: false, inner: { uuid: "msg-embed-1" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-embed-1", message: "hello", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: true,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.disableMessageEmbed.mockResolvedValueOnce(sdkResult)

		const result = await chats.disableMessageEmbed({ message })

		expect(mockSdkClient.disableMessageEmbed).toHaveBeenCalledWith(message, undefined)
		expect(result.embedDisabled).toBe(true)
		expect(result.undecryptable).toBe(false)
	})

	it("invokes chatMessagesQueryUpdate after disabling embed", async () => {
		const message = makeMessage("hello", { embedDisabled: false })
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-1", message: "hello", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: true,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.disableMessageEmbed.mockResolvedValueOnce(sdkResult)

		await chats.disableMessageEmbed({ message })

		expect(mockChatMessagesQueryUpdate).toHaveBeenCalledTimes(1)
		// Params should use the message.chat uuid
		expect(mockChatMessagesQueryUpdate).toHaveBeenCalledWith(expect.objectContaining({ params: { uuid: "chat-1" } }))
	})

	it("chatMessagesQueryUpdate updater sets inflightId to empty string on the updated message", async () => {
		const message = makeMessage("hello", { embedDisabled: false, inner: { uuid: "msg-embed-2" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-embed-2", message: "hello", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: true,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.disableMessageEmbed.mockResolvedValueOnce(sdkResult)

		await chats.disableMessageEmbed({ message })

		const other = makeMessage("other", { inner: { uuid: "other-msg" } } as Partial<ChatMessageWithInflightId>)
		const updater = getLastMessagesUpdater()
		const updated = updater([message, other])

		const disabledMsg = updated.find(m => m.inner.uuid === "msg-embed-2")

		expect(disabledMsg).toBeDefined()
		expect(disabledMsg?.inflightId).toBe("")
		expect(disabledMsg?.embedDisabled).toBe(true)
		// Other message should remain unchanged
		expect(updated.find(m => m.inner.uuid === "other-msg")).toBeDefined()
	})

	it("disables the embed on an open screen's older page too", async () => {
		const message = makeMessage("hello", { embedDisabled: false, inner: { uuid: "msg-embed-older" } } as Partial<ChatMessageWithInflightId>)

		useChatsStore.getState().appendOlderMessages("screen-embed", "chat-1", [message])
		mockSdkClient.disableMessageEmbed.mockResolvedValueOnce({
			chat: "chat-1",
			inner: { uuid: "msg-embed-older", message: "hello", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: true,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		})

		await chats.disableMessageEmbed({ message })

		expect(useChatsStore.getState().olderMessages["screen-embed"]?.messages[0]?.embedDisabled).toBe(true)

		useChatsStore.getState().clearOlderMessages("screen-embed")
	})
})

describe("chats.addParticipants (single contact)", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.addChatParticipant.mockClear()
	})

	it("calls SDK addChatParticipant and returns wrapped result when participant is new", async () => {
		const chat = makeChat({ participants: [] })
		const contact = { userId: 99n, email: "new@test.com" } as unknown as Contact
		const sdkResult = { ...chat, key: "some-key", participants: [makeParticipant(99n, "new@test.com")] }

		mockSdkClient.addChatParticipant.mockResolvedValueOnce(sdkResult)

		const result = await chats.addParticipants({ chat, contacts: [contact] })

		expect(mockSdkClient.addChatParticipant).toHaveBeenCalledWith(chat, contact, undefined)
		expect(result.participants).toHaveLength(1)
		expect(result.undecryptable).toBe(false)
	})

	it("adds only the new member to the cached chat", async () => {
		const left = makeParticipant(1n, "left@test.com")
		const joined = makeParticipant(2n, "joined@test.com")
		const newParticipant = makeParticipant(55n, "p@test.com")
		const chat = makeChat({ participants: [left], uuid: "chat-add-p", name: "old" })
		const live = { ...chat, participants: [joined], name: "new" }
		const contact = { userId: 55n, email: "p@test.com" } as unknown as Contact
		const sdkResult = { ...chat, key: "some-key", participants: [left, newParticipant] }

		mockSdkClient.addChatParticipant.mockResolvedValueOnce(sdkResult)

		const result = await chats.addParticipants({ chat, contacts: [contact] })

		expect(chatsAfterWrites([live])).toEqual([{ ...live, participants: [joined, newParticipant] }])
		expect(result.participants).toHaveLength(2)
	})

	it("adds no second entry for a member its socket event already added", async () => {
		const newParticipant = makeParticipant(55n, "p@test.com")
		const chat = makeChat({ participants: [], uuid: "chat-add-p2" })
		const live = { ...chat, participants: [newParticipant] }
		const contact = { userId: 55n, email: "p@test.com" } as unknown as Contact

		mockSdkClient.addChatParticipant.mockResolvedValueOnce({ ...chat, participants: [newParticipant] })

		await chats.addParticipants({ chat, contacts: [contact] })

		expect(chatsAfterWrites([live])).toEqual([live])
	})
})

describe("chats.addParticipants (bulk)", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.addChatParticipant.mockReset()
	})

	it("threads each add through the previous result so the cache keeps every new participant", async () => {
		const chat = makeChat({ participants: [], uuid: "chat-bulk" })
		const contactA = { userId: 55n, email: "a@test.com" } as unknown as Contact
		const contactB = { userId: 66n, email: "b@test.com" } as unknown as Contact

		// SDK add-one appends the contact to whatever chat it receives (mirrors real behavior), so a
		// sequential threaded loop accumulates while the old parallel one (same stale base) would not.
		mockSdkClient.addChatParticipant.mockImplementation((c: Chat, contact: Contact) =>
			Promise.resolve({
				...c,
				participants: [...c.participants, makeParticipant(contact.userId, contact.email)]
			})
		)

		const result = await chats.addParticipants({ chat, contacts: [contactA, contactB] })

		// The second SDK call must receive the chat returned by the first (1 participant), not the
		// original empty chat — this is the sequential threading that fixes the last-write-wins race.
		expect(mockSdkClient.addChatParticipant).toHaveBeenCalledTimes(2)
		expect(mockSdkClient.addChatParticipant.mock.calls[1]?.[0].participants).toHaveLength(1)

		// A single cache write, carrying BOTH new participants.
		expect(mockChatsQueryUpdate).toHaveBeenCalledOnce()
		expect(chatsAfterWrites([chat])[0]?.participants.map(p => p.userId)).toEqual([55n, 66n])
		expect(result.uuid).toBe("chat-bulk")
		expect(result.participants).toHaveLength(2)
	})

	it("keeps the members already added when a later one fails", async () => {
		const chat = makeChat({ participants: [], uuid: "chat-bulk-partial" })
		const contactA = { userId: 55n, email: "a@test.com" } as unknown as Contact
		const contactB = { userId: 66n, email: "b@test.com" } as unknown as Contact

		mockSdkClient.addChatParticipant
			.mockResolvedValueOnce({ ...chat, participants: [makeParticipant(55n, "a@test.com")] })
			.mockRejectedValueOnce(new Error("offline"))

		await expect(chats.addParticipants({ chat, contacts: [contactA, contactB] })).rejects.toThrow("offline")

		expect(chatsAfterWrites([chat])[0]?.participants.map(p => p.userId)).toEqual([55n])
	})

	it("returns the original chat without touching SDK or cache when all contacts already exist", async () => {
		const existing = makeParticipant(42n, "existing@test.com")
		const chat = makeChat({ participants: [existing] })
		const contact = { userId: 42n, email: "existing@test.com" } as unknown as Contact

		const result = await chats.addParticipants({ chat, contacts: [contact] })

		expect(result).toBe(chat)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockSdkClient.addChatParticipant).not.toHaveBeenCalled()
		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
	})
})

describe("chats.removeParticipant", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.removeChatParticipant.mockClear()
	})

	it("returns the original chat without calling SDK when participant does not exist", async () => {
		const chat = makeChat({ participants: [] })
		const participant = makeParticipant(10n, "nothere@test.com")

		const result = await chats.removeParticipant({ chat, participant })

		expect(result).toBe(chat)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
	})

	it("calls SDK removeChatParticipant and returns wrapped result when participant exists", async () => {
		const participant = makeParticipant(10n, "p@test.com")
		const chat = makeChat({ participants: [participant], uuid: "chat-remove-p" })
		const sdkResult = { ...chat, key: "some-key", participants: [] }

		mockSdkClient.removeChatParticipant.mockResolvedValueOnce(sdkResult)

		const result = await chats.removeParticipant({ chat, participant })

		expect(mockSdkClient.removeChatParticipant).toHaveBeenCalledWith(chat, participant.userId, undefined)
		expect(result.participants).toHaveLength(0)
		expect(result.undecryptable).toBe(false)
	})

	it("removes every member of a bulk removal that shares one chat object", async () => {
		const owner = makeParticipant(1n, "o@test.com")
		const removed = [makeParticipant(22n, "r@test.com"), makeParticipant(33n, "s@test.com"), makeParticipant(44n, "t@test.com")]
		const chat = makeChat({ participants: [owner, ...removed], uuid: "chat-remove-p2" })

		mockSdkClient.removeChatParticipant.mockImplementation((c: Chat, userId: bigint) =>
			Promise.resolve({ ...c, participants: c.participants.filter(p => p.userId !== userId) })
		)

		await Promise.all(removed.map(participant => chats.removeParticipant({ chat, participant })))

		expect(chatsAfterWrites([{ ...chat, name: "new" }])).toEqual([{ ...chat, name: "new", participants: [owner] }])
	})
})

describe("chats.deleteMessage", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
		mockSdkClient.deleteMessage.mockClear()
	})

	it("calls SDK deleteMessage and returns wrapped chat", async () => {
		const chat = makeChat({ uuid: "chat-del-msg" })
		const message = makeMessage("to delete", { inner: { uuid: "del-msg-1" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = { ...chat, key: "some-key" }

		mockSdkClient.deleteMessage.mockResolvedValueOnce(sdkResult)

		const result = await chats.deleteMessage({ chat, message })

		expect(mockSdkClient.deleteMessage).toHaveBeenCalledWith(chat, message, undefined)
		expect(result.uuid).toBe("chat-del-msg")
		expect(result.undecryptable).toBe(false)
	})

	it("takes the SDK's recomputed last message when the deleted one was the last", async () => {
		const message = makeMessage("bye", { inner: { uuid: "del-msg-2" } } as Partial<ChatMessageWithInflightId>)
		const before = makeChatMessage({ inner: { uuid: "before" } })
		const chat = makeChat({ uuid: "chat-del-msg2", lastMessage: message, name: "old" })
		const live = { ...chat, name: "new" }

		mockSdkClient.deleteMessage.mockResolvedValueOnce({ ...chat, key: "some-key", lastMessage: before })

		await chats.deleteMessage({ chat, message })

		expect(chatsAfterWrites([live])).toEqual([{ ...live, lastMessage: before }])
		expect(mockChatMessagesQueryUpdate).toHaveBeenCalledTimes(1)
	})

	it("keeps a last message that is not the deleted one", async () => {
		const message = makeMessage("bye", { inner: { uuid: "del-msg-5" } } as Partial<ChatMessageWithInflightId>)
		const chat = makeChat({ uuid: "chat-del-msg5", lastMessage: message })
		const live = { ...chat, lastMessage: makeChatMessage({ inner: { uuid: "newer" } }) }

		mockSdkClient.deleteMessage.mockResolvedValueOnce({ ...chat, key: "some-key", lastMessage: undefined })

		await chats.deleteMessage({ chat, message })

		expect(chatsAfterWrites([live])).toEqual([live])
	})

	it("derives the last message from the cached ones when the caller's chat ended at another", async () => {
		const message = makeMessage("bye", { inner: { uuid: "del-msg-6" } } as Partial<ChatMessageWithInflightId>)
		const stale = makeChatMessage({ inner: { uuid: "stale" }, sentTimestamp: 1n })
		const remaining = { ...makeChatMessage({ inner: { uuid: "remaining" }, sentTimestamp: 5n }), inflightId: "" }
		const chat = makeChat({ uuid: "chat-del-msg6", lastMessage: stale })
		const live = { ...chat, lastMessage: message }

		mockSdkClient.deleteMessage.mockResolvedValue({ ...chat, key: "some-key" })
		mockChatMessagesQueryGet.mockReturnValueOnce([{ ...stale, inflightId: "" }, remaining])

		await chats.deleteMessage({ chat, message })

		expect(chatsAfterWrites([live])[0]?.lastMessage?.inner.uuid).toBe("remaining")

		mockChatsQueryUpdate.mockClear()
		mockChatMessagesQueryGet.mockReturnValueOnce([])

		await chats.deleteMessage({ chat, message })

		expect(chatsAfterWrites([live])[0]?.lastMessage).toBeUndefined()
	})

	it("chatMessagesQueryUpdate updater filters out the deleted message by uuid", async () => {
		const chat = makeChat({ uuid: "chat-del-msg3" })
		const messageToDelete = makeMessage("delete me", { inner: { uuid: "del-msg-3" } } as Partial<ChatMessageWithInflightId>)
		const keeper = makeMessage("keep me", { inner: { uuid: "keep-msg" } } as Partial<ChatMessageWithInflightId>)
		const sdkResult = { ...chat, key: "some-key" }

		mockSdkClient.deleteMessage.mockResolvedValueOnce(sdkResult)

		await chats.deleteMessage({ chat, message: messageToDelete })

		const updater = getLastMessagesUpdater()
		const updated = updater([messageToDelete, keeper])

		expect(updated).toHaveLength(1)
		expect(updated[0]!.inner.uuid).toBe("keep-msg")
	})

	it("drops the deleted message's held-back socket echo", async () => {
		const chat = makeChat({ uuid: "chat-del-echo" })
		const message = makeMessage("bye", { inner: { uuid: "del-msg-echo" } } as Partial<ChatMessageWithInflightId>)

		parkedOwnMessages.park(message, setTimeout(() => undefined, 3000))
		mockSdkClient.deleteMessage.mockResolvedValueOnce({ ...chat, key: "some-key" })

		await chats.deleteMessage({ chat, message })

		expect(parkedOwnMessages.cancel("del-msg-echo")).toBe(false)
	})

	it("removes the message from an open screen's older pages too", async () => {
		const chat = makeChat({ uuid: "chat-del-older" })
		const older = makeMessage("old", { inner: { uuid: "older-msg" } } as Partial<ChatMessageWithInflightId>)
		const keeper = makeMessage("keep", { inner: { uuid: "older-keep" } } as Partial<ChatMessageWithInflightId>)

		useChatsStore.getState().appendOlderMessages("screen-del", chat.uuid, [older, keeper])
		mockSdkClient.deleteMessage.mockResolvedValueOnce({ ...chat, key: "some-key" })

		await chats.deleteMessage({ chat, message: older })

		expect(useChatsStore.getState().olderMessages["screen-del"]?.messages.map(m => m.inner.uuid)).toEqual(["older-keep"])

		useChatsStore.getState().clearOlderMessages("screen-del")
	})
})

describe("chats.rename", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.renameChat.mockClear()
	})

	it("returns original chat when name is unchanged", async () => {
		const chat = makeChat({ name: "My Chat" } as Partial<Chat>)

		const result = await chats.rename({ chat, newName: "My Chat" })

		expect(result).toBe(chat)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("returns original chat when newName trims to empty string", async () => {
		const chat = makeChat()

		const result = await chats.rename({ chat, newName: "   " })

		expect(result).toBe(chat)
		expect(mockGetSdkClients).not.toHaveBeenCalled()
	})

	it("calls SDK renameChat and returns wrapped result when name changes", async () => {
		const chat = makeChat({ uuid: "chat-rename" })
		const sdkResult = { ...chat, name: "New Name", key: "some-key" }

		mockSdkClient.renameChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.rename({ chat, newName: "New Name" })

		expect(mockSdkClient.renameChat).toHaveBeenCalledWith(chat, "New Name", undefined)
		expect((result as any).name).toBe("New Name")
	})

	it("changes only the cached chat's name", async () => {
		const chat = makeChat({ uuid: "chat-rename2" })
		const live = { ...chat, muted: true, lastMessage: makeChatMessage({ inner: { uuid: "newer" } }) }
		const sdkResult = { ...chat, name: "Renamed", key: "some-key" }

		mockSdkClient.renameChat.mockResolvedValueOnce(sdkResult)

		await chats.rename({ chat, newName: "Renamed" })

		expect(chatsAfterWrites([live])).toEqual([{ ...live, name: "Renamed" }])
	})
})

describe("chats.leave", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
		mockSdkClient.leaveChat.mockClear()
		mockPurgeChatInflightState.mockClear()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("calls SDK leaveChat", async () => {
		const chat = makeChat({ uuid: "chat-leave" })

		mockSdkClient.leaveChat.mockResolvedValueOnce(undefined)

		await chats.leave({ chat })

		expect(mockSdkClient.leaveChat).toHaveBeenCalledWith(chat, undefined)
	})

	it("does not invoke query updaters immediately after leaveChat returns", async () => {
		const chat = makeChat({ uuid: "chat-leave2" })

		mockSdkClient.leaveChat.mockResolvedValueOnce(undefined)

		await chats.leave({ chat })

		// Query updates are deferred via setTimeout(3000), not immediate
		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
		expect(mockChatMessagesQueryUpdate).not.toHaveBeenCalled()
	})

	it("invokes chatsQueryUpdate and chatMessagesQueryUpdate after the deferred timeout", async () => {
		const chat = makeChat({ uuid: "chat-leave3" })

		mockSdkClient.leaveChat.mockResolvedValueOnce(undefined)

		await chats.leave({ chat })

		vi.runAllTimers()

		expect(mockChatsQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockChatMessagesQueryUpdate).toHaveBeenCalledTimes(1)
	})

	it("chatsQueryUpdate updater filters out the left chat by uuid", async () => {
		const chat = makeChat({ uuid: "chat-leave4" })
		const other = makeChat({ uuid: "other" })

		mockSdkClient.leaveChat.mockResolvedValueOnce(undefined)

		await chats.leave({ chat })

		vi.runAllTimers()

		const updater = getLastChatsUpdater()
		const updated = updater([chat, other])

		expect(updated).toHaveLength(1)
		expect(updated[0]!.uuid).toBe("other")
	})

	// Leaving a chat must purge its inflight queue, send errors and input drafts —
	// IMMEDIATELY, not behind the deferred (3s) query-cache removal.
	it("purges the chat's inflight state immediately after leaving (before the deferred cache removal)", async () => {
		const chat = makeChat({ uuid: "chat-leave-purge" })

		mockSdkClient.leaveChat.mockResolvedValueOnce(undefined)

		await chats.leave({ chat })

		// Purged before any timer ran.
		expect(mockPurgeChatInflightState).toHaveBeenCalledTimes(1)
		expect(mockPurgeChatInflightState).toHaveBeenCalledWith("chat-leave-purge")
	})

	it("does not purge inflight state when leaveChat rejects", async () => {
		const chat = makeChat({ uuid: "chat-leave-fail" })

		mockSdkClient.leaveChat.mockRejectedValueOnce(new Error("network"))

		await expect(chats.leave({ chat })).rejects.toThrow("network")

		expect(mockPurgeChatInflightState).not.toHaveBeenCalled()
	})
})

describe("chats.delete", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
		mockSdkClient.deleteChat.mockClear()
		mockPurgeChatInflightState.mockClear()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("calls SDK deleteChat", async () => {
		const chat = makeChat({ uuid: "chat-del" })

		mockSdkClient.deleteChat.mockResolvedValueOnce(undefined)

		await chats.delete({ chat })

		expect(mockSdkClient.deleteChat).toHaveBeenCalledWith(chat, undefined)
	})

	it("does not invoke query updaters immediately after deleteChat returns", async () => {
		const chat = makeChat({ uuid: "chat-del2" })

		mockSdkClient.deleteChat.mockResolvedValueOnce(undefined)

		await chats.delete({ chat })

		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
		expect(mockChatMessagesQueryUpdate).not.toHaveBeenCalled()
	})

	it("invokes both query updaters after the deferred timeout", async () => {
		const chat = makeChat({ uuid: "chat-del3" })

		mockSdkClient.deleteChat.mockResolvedValueOnce(undefined)

		await chats.delete({ chat })

		vi.runAllTimers()

		expect(mockChatsQueryUpdate).toHaveBeenCalledTimes(1)
		expect(mockChatMessagesQueryUpdate).toHaveBeenCalledTimes(1)
	})

	it("chatMessagesQueryUpdate updater returns empty array after delete", async () => {
		const chat = makeChat({ uuid: "chat-del4" })
		const msg = makeMessage("a message")

		mockSdkClient.deleteChat.mockResolvedValueOnce(undefined)

		await chats.delete({ chat })

		vi.runAllTimers()

		const msgUpdater = getLastMessagesUpdater()
		const updated = msgUpdater([msg])

		expect(updated).toHaveLength(0)
	})

	// Deleting a chat must purge its inflight queue, send errors and input drafts —
	// IMMEDIATELY, not behind the deferred (3s) query-cache removal.
	it("purges the chat's inflight state immediately after deletion (before the deferred cache removal)", async () => {
		const chat = makeChat({ uuid: "chat-del-purge" })

		mockSdkClient.deleteChat.mockResolvedValueOnce(undefined)

		await chats.delete({ chat })

		// Purged before any timer ran.
		expect(mockPurgeChatInflightState).toHaveBeenCalledTimes(1)
		expect(mockPurgeChatInflightState).toHaveBeenCalledWith("chat-del-purge")
	})

	it("does not purge inflight state when deleteChat rejects", async () => {
		const chat = makeChat({ uuid: "chat-del-fail" })

		mockSdkClient.deleteChat.mockRejectedValueOnce(new Error("network"))

		await expect(chats.delete({ chat })).rejects.toThrow("network")

		expect(mockPurgeChatInflightState).not.toHaveBeenCalled()
	})
})

describe("chats.sendMessage", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
		mockSdkClient.sendChatMessage.mockClear()
		mockSdkClient.sendTypingSignal.mockClear()
		mockSdkClient.markChatRead.mockClear()
		mockSdkClient.updateLastChatFocusTimesNow.mockClear()
	})

	// The composer's typing sender already sent the Up for any outstanding Down, and MessageNew clears the
	// sender's indicator on every receiver, so sending (outbox resends included) costs no typing request.
	it("sends no typing signal during sendMessage", async () => {
		const chat = makeChat({ uuid: "chat-send" })
		const sdkLastMessage = {
			chat: "chat-send",
			inner: { uuid: "new-msg", message: "hi", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}
		const updatedChat = { ...chat, key: "some-key", lastMessage: sdkLastMessage }

		mockSdkClient.sendChatMessage.mockResolvedValueOnce(updatedChat)

		await chats.sendMessage({ chat, message: "hi", inflightId: "inflight-1" })

		expect(mockSdkClient.sendTypingSignal).not.toHaveBeenCalled()
		expect(mockSdkClient.sendChatMessage).toHaveBeenCalledTimes(1)
	})

	it("calls sendChatMessage with the correct args and returns chat + message", async () => {
		const chat = makeChat({ uuid: "chat-send2" })
		const sdkLastMessage = {
			chat: "chat-send2",
			inner: { uuid: "msg-send-1", message: "hello world", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}
		const sdkChat = { ...chat, key: "some-key", lastMessage: sdkLastMessage }

		mockSdkClient.sendChatMessage.mockResolvedValueOnce(sdkChat)

		const result = await chats.sendMessage({ chat, message: "hello world", inflightId: "inflight-2" })

		expect(mockSdkClient.sendChatMessage).toHaveBeenCalledWith(chat, "hello world", undefined, undefined)
		expect(result.message).not.toBeNull()
		expect(result.message?.inner.message).toBe("hello world")
		expect(result.message?.undecryptable).toBe(false)
	})

	// The sync dequeues a committed message before it marks the chat read, so the send itself must not wait on either call.
	it("makes no mark-read request of its own", async () => {
		const chat = makeChat({ uuid: "chat-send3" })

		mockSdkClient.sendChatMessage.mockResolvedValueOnce({ ...chat, key: "some-key", lastMessage: undefined })

		await chats.sendMessage({ chat, message: "committed", inflightId: "inf-3" })

		expect(mockSdkClient.updateLastChatFocusTimesNow).not.toHaveBeenCalled()
		expect(mockSdkClient.markChatRead).not.toHaveBeenCalled()
	})

	it("reconciles the messages cache off the committed chat", async () => {
		// Drop the optimistic inflight copy + append the committed message.
		const chat = makeChat({ uuid: "chat-send-reconcile" })
		const sdkLastMessage = {
			chat: "chat-send-reconcile",
			inner: { uuid: "committed-uuid", message: "reconcile", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}
		const sdkChat = { ...chat, key: "some-key", lastMessage: sdkLastMessage }

		mockSdkClient.sendChatMessage.mockResolvedValueOnce(sdkChat)

		await chats.sendMessage({ chat, message: "reconcile", inflightId: "inf-reconcile" })

		const allMsgUpdaterCalls = mockChatMessagesQueryUpdate.mock.calls
		const lastMsgCall = allMsgUpdaterCalls[allMsgUpdaterCalls.length - 1]

		expect(lastMsgCall).toBeDefined()
		expect(lastMsgCall![0].params.uuid).toBe("chat-send-reconcile")

		// The updater drops the optimistic inflight copy (by inflightId) and appends the committed message.
		const optimistic = makeMessage("optimistic", {
			inner: { uuid: "optimistic-uuid" },
			inflightId: "inf-reconcile"
		} as Partial<ChatMessageWithInflightId>)
		const updater = lastMsgCall![0].updater
		const updated = updater([optimistic])

		expect(updated.some((m: ChatMessageWithInflightId) => m.inflightId === "inf-reconcile" && m.inner.uuid !== "committed-uuid")).toBe(
			false
		)
		expect(updated.some((m: ChatMessageWithInflightId) => m.inner.uuid === "committed-uuid")).toBe(true)
	})

	it("changes only the cached chat's last message, and never to an older one", async () => {
		const sent = makeChatMessage({ inner: { uuid: "sent" }, sentTimestamp: 5n })
		const chat = makeChat({ uuid: "chat-send-stale", name: "old", participants: [makeParticipant(2n, "left@test.com")] })
		const live = { ...chat, name: "new", participants: [], muted: true }
		const older = { ...live, lastMessage: makeChatMessage({ inner: { uuid: "older" }, sentTimestamp: 4n }) }
		const newer = { ...live, lastMessage: makeChatMessage({ inner: { uuid: "newer" }, sentTimestamp: 6n }) }

		mockSdkClient.sendChatMessage.mockResolvedValueOnce({ ...chat, key: "some-key", lastMessage: sent })

		await chats.sendMessage({ chat, message: "hi", inflightId: "inf-stale" })

		expect(chatsAfterWrites([live])).toEqual([{ ...live, lastMessage: sent }])
		expect(chatsAfterWrites([older])).toEqual([{ ...older, lastMessage: sent }])
		expect(chatsAfterWrites([newer])).toEqual([newer])
	})

	it("leaves the cached chat alone when the answer carries no last message", async () => {
		const chat = makeChat({ uuid: "chat-send-none" })

		mockSdkClient.sendChatMessage.mockResolvedValueOnce({ ...chat, key: "some-key", lastMessage: undefined })

		await chats.sendMessage({ chat, message: "hi", inflightId: "inf-none" })

		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
	})

	it("chatMessagesQueryUpdate deduplicates by uuid and inflightId", async () => {
		const chat = makeChat({ uuid: "chat-send5" })
		const inflightId = "inflight-dedup"
		const sdkLastMessage = {
			chat: "chat-send5",
			inner: { uuid: "final-uuid", message: "text", senderId: 1n, senderEmail: "test@test.com", senderNickName: undefined },
			embedDisabled: false,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}
		const sdkChat = { ...chat, key: "some-key", lastMessage: sdkLastMessage }

		mockSdkClient.sendChatMessage.mockResolvedValueOnce(sdkChat)

		await chats.sendMessage({ chat, message: "text", inflightId })

		// The chatMessagesQueryUpdate call includes a dedup updater
		const allMsgUpdaterCalls = mockChatMessagesQueryUpdate.mock.calls
		const lastMsgCall = allMsgUpdaterCalls[allMsgUpdaterCalls.length - 1]

		expect(lastMsgCall).toBeDefined()
		expect(lastMsgCall![0].params.uuid).toBe("chat-send5")

		// The updater should filter out duplicates by uuid AND inflightId and add the final message
		const inflight = makeMessage("in-flight", { inner: { uuid: "other-uuid" }, inflightId } as Partial<ChatMessageWithInflightId>)
		const duplicate = makeMessage("dupe", { inner: { uuid: "final-uuid" } } as Partial<ChatMessageWithInflightId>)

		const updater = lastMsgCall![0].updater
		const updated = updater([inflight, duplicate])

		// inflight with matching inflightId should be removed
		// duplicate with matching uuid should be removed
		// final message added at end
		expect(updated.some((m: ChatMessageWithInflightId) => m.inflightId === inflightId && m.inner.uuid !== "final-uuid")).toBe(false)
		expect(updated.some((m: ChatMessageWithInflightId) => m.inner.uuid === "final-uuid")).toBe(true)
	})
})

describe("chats.sendTyping", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockSdkClient.sendTypingSignal.mockClear()
	})

	it("calls SDK sendTypingSignal with the correct args", async () => {
		const chat = makeChat({ uuid: "chat-typing" })

		mockSdkClient.sendTypingSignal.mockResolvedValueOnce(undefined)

		await chats.sendTyping({ chat, type: 0 as any })

		expect(mockSdkClient.sendTypingSignal).toHaveBeenCalledWith(chat, 0, undefined)
	})
})

describe("chats.markRead", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockSdkClient.markChatRead.mockClear()
	})

	it("calls SDK markChatRead with the correct chat", async () => {
		const chat = makeChat({ uuid: "chat-markread" })

		mockSdkClient.markChatRead.mockResolvedValueOnce(undefined)

		await chats.markRead({ chat })

		expect(mockSdkClient.markChatRead).toHaveBeenCalledWith(chat, undefined)
	})
})

describe("chats.markAsRead", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockSdkClient.markChatRead.mockClear()
		mockSdkClient.updateLastChatFocusTimesNow.mockClear()
	})

	it("moves both the read marker and the focus time", async () => {
		const chat = makeChat({ uuid: "chat-markasread" })

		mockSdkClient.markChatRead.mockResolvedValueOnce(undefined)
		mockSdkClient.updateLastChatFocusTimesNow.mockResolvedValueOnce([{ ...chat, key: "some-key" }])

		await chats.markAsRead({ chat })

		expect(mockSdkClient.markChatRead).toHaveBeenCalledWith(chat, undefined)
		expect(mockSdkClient.updateLastChatFocusTimesNow).toHaveBeenCalledWith([chat], undefined)
	})

	it("rejects when either call fails", async () => {
		const chat = makeChat({ uuid: "chat-markasread-fail" })

		mockSdkClient.markChatRead.mockRejectedValueOnce(new Error("mark-read failed"))
		mockSdkClient.updateLastChatFocusTimesNow.mockResolvedValueOnce([{ ...chat, key: "some-key" }])

		await expect(chats.markAsRead({ chat })).rejects.toThrow("mark-read failed")
	})
})

describe("chats.updateLastFocusTimesNow", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.updateLastChatFocusTimesNow.mockClear()
	})

	it("calls SDK updateLastChatFocusTimesNow and returns wrapped chats", async () => {
		const chat1 = makeChat({ uuid: "focus-1" })
		const chat2 = makeChat({ uuid: "focus-2" })
		const sdkResult = [
			{ ...chat1, key: "some-key" },
			{ ...chat2, key: "some-key" }
		]

		mockSdkClient.updateLastChatFocusTimesNow.mockResolvedValueOnce(sdkResult)

		const result = await chats.updateLastFocusTimesNow({ chats: [chat1, chat2] })

		expect(result).toHaveLength(2)
		expect(result[0]!.uuid).toBe("focus-1")
		expect(result[1]!.uuid).toBe("focus-2")
		result.forEach(c => expect(c.undecryptable).toBe(false))
	})

	it("moves the focus time of every returned chat in one write", async () => {
		const chat1 = makeChat({ uuid: "focus-3" })
		const chat2 = makeChat({ uuid: "focus-4", lastFocus: undefined })
		const other = makeChat({ uuid: "focus-5" })

		mockSdkClient.updateLastChatFocusTimesNow.mockResolvedValueOnce([
			{ ...chat1, key: "some-key", lastFocus: 7n },
			{ ...chat2, key: "some-key", lastFocus: 7n }
		])

		await chats.updateLastFocusTimesNow({ chats: [chat1, chat2] })

		expect(mockChatsQueryUpdate).toHaveBeenCalledOnce()
		expect(chatsAfterWrites([chat1, other, chat2]).map(c => c.lastFocus)).toEqual([7n, 1n, 7n])
	})

	it("a late answer moves only the focus time, and only forward", async () => {
		const sent = makeChat({ uuid: "focus-late", lastMessage: makeChatMessage({ inner: { uuid: "older" } }) })
		const live = { ...sent, lastMessage: makeChatMessage({ inner: { uuid: "newer" } }), muted: true }
		const readLater = { ...live, lastFocus: 9000n }

		mockSdkClient.updateLastChatFocusTimesNow.mockResolvedValueOnce([{ ...sent, key: "some-key", lastFocus: 5000n }])

		await chats.updateLastFocusTimesNow({ chats: [sent] })

		expect(chatsAfterWrites([live])).toEqual([{ ...live, lastFocus: 5000n }])
		expect(chatsAfterWrites([readLater])).toEqual([readLater])
		expect(chatsAfterWrites([])).toEqual([])
	})
})

describe("chats.listBefore", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockSdkClient.listMessagesBefore.mockClear()
	})

	it("calls SDK listMessagesBefore and returns wrapped messages", async () => {
		const chat = makeChat({ uuid: "chat-list" })
		const sdkMessages = [
			{
				chat: "chat-list",
				inner: { uuid: "m1", message: "a", senderId: 1n, senderEmail: "e@e.com", senderNickName: undefined },
				embedDisabled: false,
				edited: false,
				editedTimestamp: 0n,
				sentTimestamp: 0n,
				replyTo: undefined
			},
			{
				chat: "chat-list",
				inner: { uuid: "m2", message: undefined, senderId: 2n, senderEmail: "f@f.com", senderNickName: undefined },
				embedDisabled: false,
				edited: false,
				editedTimestamp: 0n,
				sentTimestamp: 0n,
				replyTo: undefined
			}
		]

		mockSdkClient.listMessagesBefore.mockResolvedValueOnce(sdkMessages)

		const result = await chats.listBefore({ chat, before: 999n })

		expect(mockSdkClient.listMessagesBefore).toHaveBeenCalledWith(chat, 999n, undefined)
		expect(result).toHaveLength(2)
		// wrapMessage sets undecryptable based on inner.message
		expect(result[0]!.undecryptable).toBe(false)
		expect(result[1]!.undecryptable).toBe(true)
	})
})

describe("chats.create", () => {
	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.createChat.mockClear()
	})

	it("calls SDK createChat and returns wrapped chat", async () => {
		const contact = { userId: 1n, email: "c@test.com" } as unknown as Contact
		const sdkResult = makeChat({ uuid: "new-chat", key: "some-key" })

		mockSdkClient.createChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.create({ contacts: [contact] })

		expect(mockSdkClient.createChat).toHaveBeenCalledWith([contact], undefined)
		expect(result.uuid).toBe("new-chat")
		expect(result.undecryptable).toBe(false)
	})

	it("invokes chatsQueryUpdate after creating chat, prepending it if not duplicate", async () => {
		const contact = { userId: 2n, email: "d@test.com" } as unknown as Contact
		const newChat = makeChat({ uuid: "created-chat", key: "some-key" })
		const existing = makeChat({ uuid: "existing-chat" })

		mockSdkClient.createChat.mockResolvedValueOnce(newChat)

		await chats.create({ contacts: [contact] })

		const updater = getLastChatsUpdater()
		const updated = updater([existing])

		// Created chat appended (deduped), existing preserved
		expect(updated.some(c => c.uuid === "created-chat")).toBe(true)
		expect(updated.some(c => c.uuid === "existing-chat")).toBe(true)
	})

	it("chatsQueryUpdate deduplicates if chat uuid already exists", async () => {
		const contact = { userId: 3n, email: "e@test.com" } as unknown as Contact
		const newChat = makeChat({ uuid: "dup-chat", key: "some-key" })
		const duplicate = makeChat({ uuid: "dup-chat" })

		mockSdkClient.createChat.mockResolvedValueOnce(newChat)

		await chats.create({ contacts: [contact] })

		const updater = getLastChatsUpdater()
		const updated = updater([duplicate])

		// filter(c.uuid !== chat.uuid) removes duplicate, then appends new
		expect(updated.filter(c => c.uuid === "dup-chat")).toHaveLength(1)
	})
})

describe("chats.refetchChatsAndMessages", () => {
	const cachedMessages = new Map<string, ChatMessageWithInflightId[]>()

	beforeEach(() => {
		cachedMessages.clear()
		mockChatsQueryFetch.mockReset()
		mockChatsQueryFetch.mockResolvedValue([])
		mockChatMessagesQueryFetch.mockReset()
		mockChatMessagesQueryFetch.mockResolvedValue([])
		mockChatMessagesQueryGet.mockImplementation(({ uuid }: { uuid: string }) => cachedMessages.get(uuid))
		mockChatMessagesQueryIsActive.mockReset()
		mockChatMessagesQueryIsActive.mockReturnValue(false)
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockChatMessagesQueryUpdate.mockClear()
	})

	it("reads the listing and nothing else when there are no chats", async () => {
		await chats.refetchChatsAndMessages()

		expect(mockChatsQueryFetch).toHaveBeenCalledTimes(1)
		expect(mockChatMessagesQueryFetch).not.toHaveBeenCalled()
	})

	it("fetches only the chats whose cached page does not end at lastMessage, passing the fresh chat by value", async () => {
		const unchangedLast = makeMessage("same", { inner: { uuid: "m-same" } as ChatMessageWithInflightId["inner"] })
		const movedLast = makeMessage("new", { inner: { uuid: "m-new" } as ChatMessageWithInflightId["inner"], sentTimestamp: 5n })
		const unchanged = makeChat({ uuid: "rf-1", lastMessage: unchangedLast })
		const moved = makeChat({ uuid: "rf-2", lastMessage: movedLast })
		const uncached = makeChat({ uuid: "rf-3", lastMessage: movedLast })

		cachedMessages.set("rf-1", [unchangedLast])
		cachedMessages.set("rf-2", [makeMessage("old", { inner: { uuid: "m-old" } as ChatMessageWithInflightId["inner"] })])
		mockChatsQueryFetch.mockResolvedValueOnce([unchanged, moved, uncached])

		await chats.refetchChatsAndMessages()

		expect(mockChatMessagesQueryFetch).toHaveBeenCalledTimes(2)
		expect(mockChatMessagesQueryFetch).toHaveBeenCalledWith({ uuid: "rf-2", chat: moved })
		expect(mockChatMessagesQueryFetch).toHaveBeenCalledWith({ uuid: "rf-3", chat: uncached })
		// fetchQuery commits both caches itself — no manual writes on top.
		expect(mockChatsQueryUpdate).not.toHaveBeenCalled()
		expect(mockChatMessagesQueryUpdate).not.toHaveBeenCalled()
	})

	it("also fetches the open chat whose page already ends at lastMessage (an older message may have changed)", async () => {
		const last = makeMessage("same", { inner: { uuid: "m-same" } as ChatMessageWithInflightId["inner"] })
		const open = makeChat({ uuid: "rf-open", lastMessage: last })
		const closed = makeChat({ uuid: "rf-closed", lastMessage: last })

		cachedMessages.set("rf-open", [last])
		cachedMessages.set("rf-closed", [last])
		mockChatMessagesQueryIsActive.mockImplementation(({ uuid }: { uuid: string }) => uuid === "rf-open")
		mockChatsQueryFetch.mockResolvedValueOnce([open, closed])

		await chats.refetchChatsAndMessages()

		expect(mockChatMessagesQueryFetch).toHaveBeenCalledExactlyOnceWith({ uuid: "rf-open", chat: open })
	})

	it("rejects when the listing read fails", async () => {
		mockChatsQueryFetch.mockRejectedValueOnce(new Error("offline"))

		await expect(chats.refetchChatsAndMessages()).rejects.toThrow("offline")
		expect(mockChatMessagesQueryFetch).not.toHaveBeenCalled()
	})
})

describe("chats.fetchMissingMessages", () => {
	beforeEach(() => {
		mockChatsQueryFetch.mockReset()
		mockChatMessagesQueryFetch.mockReset()
		mockChatMessagesQueryFetch.mockResolvedValue([])
	})

	it("fetches only the listed chats with no cached page, without re-reading the listing", async () => {
		const cached = makeChat({ uuid: "fm-1" })
		const missing = makeChat({ uuid: "fm-2" })

		mockChatsQueryGet.mockReturnValueOnce([cached, missing])
		mockChatMessagesQueryGet.mockImplementation(({ uuid }: { uuid: string }) => (uuid === "fm-1" ? [] : undefined))

		await chats.fetchMissingMessages()

		expect(mockChatsQueryFetch).not.toHaveBeenCalled()
		expect(mockChatMessagesQueryFetch).toHaveBeenCalledTimes(1)
		expect(mockChatMessagesQueryFetch).toHaveBeenCalledWith({ uuid: "fm-2", chat: missing })
	})
})

describe("wrapChat / wrapMessage (undecryptable derivation)", () => {
	// These are exercised indirectly through the public methods above.
	// This describe block focuses specifically on edge cases.

	beforeEach(() => {
		mockGetSdkClients.mockClear()
		mockChatsQueryUpdate.mockClear()
		mockReplaceChatInCache.mockClear()
		mockSdkClient.muteChat.mockClear()
		mockSdkClient.disableMessageEmbed.mockClear()
	})

	it("wrapChat: undecryptable is false when key is a string", async () => {
		const chat = makeChat({ muted: false })
		const sdkResult = { ...chat, key: "real-key", muted: true }

		mockSdkClient.muteChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.mute({ chat, mute: true })

		expect(result.undecryptable).toBe(false)
	})

	it("wrapChat: undecryptable is true when key is undefined", async () => {
		const chat = makeChat({ muted: false })
		const sdkResult = { ...chat, key: undefined, muted: true }

		mockSdkClient.muteChat.mockResolvedValueOnce(sdkResult)

		const result = await chats.mute({ chat, mute: true })

		expect(result.undecryptable).toBe(true)
	})

	it("wrapMessage: undecryptable is false when inner.message is a string", async () => {
		const message = makeMessage("original")
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-1", message: "new text", senderId: 1n, senderEmail: "a@a.com", senderNickName: undefined },
			embedDisabled: true,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.disableMessageEmbed.mockResolvedValueOnce(sdkResult)

		const result = await chats.disableMessageEmbed({ message })

		expect(result.undecryptable).toBe(false)
	})

	it("wrapMessage: undecryptable is true when inner.message is undefined", async () => {
		const message = makeMessage("original")
		const sdkResult = {
			chat: "chat-1",
			inner: { uuid: "msg-1", message: undefined, senderId: 1n, senderEmail: "a@a.com", senderNickName: undefined },
			embedDisabled: true,
			edited: false,
			editedTimestamp: 0n,
			sentTimestamp: 0n,
			replyTo: undefined
		}

		mockSdkClient.disableMessageEmbed.mockResolvedValueOnce(sdkResult)

		const result = await chats.disableMessageEmbed({ message })

		expect(result.undecryptable).toBe(true)
	})
})

describe("chats.uploadAssetsAndGenerateLinks", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		fs.clear()
	})

	it("links each freshly uploaded file without a prior link-status read", async () => {
		const assetUri = "file:///cache/photo.jpg"
		const item = { type: "file", data: { uuid: "file-uuid" } }

		fs.set(assetUri, new Uint8Array([1, 2, 3]))
		vi.spyOn(chats, "getChatUploadsDirectory").mockResolvedValueOnce({ uuid: "uploads-uuid" } as never)
		vi.mocked(transfers.upload).mockResolvedValueOnce({ files: [{}] } as never)
		vi.mocked(unwrappedFileIntoDriveItem).mockReturnValueOnce(item as never)
		vi.mocked(drive.enablePublicLink).mockResolvedValueOnce({ type: "file", link: { linkUuid: "link-uuid" } } as never)
		vi.mocked(makeDriveItemPublicLink).mockReturnValueOnce("https://link")

		const result = await chats.uploadAssetsAndGenerateLinks([{ uri: assetUri, name: "photo.jpg" }])

		expect(result).toEqual({ links: ["https://link"], errors: [] })
		expect(drive.enablePublicLink).toHaveBeenCalledExactlyOnceWith({ item, knownAbsent: true })
		expect(makeDriveItemPublicLink).toHaveBeenCalledWith({ item, linkUuid: "link-uuid" })
		expect(fs.has(assetUri)).toBe(false)
	})

	it("uploads a name the SDK refuses under its encoding and leaves Icon\\r out", async () => {
		const junkUri = "file:///cache/icon"
		const assetUri = "file:///cache/a.txt"

		fs.set(junkUri, new Uint8Array([1]))
		fs.set(assetUri, new Uint8Array([1, 2, 3]))
		vi.spyOn(chats, "getChatUploadsDirectory").mockResolvedValueOnce({ uuid: "uploads-uuid" } as never)
		vi.mocked(transfers.upload).mockResolvedValueOnce({ files: [] } as never)

		const result = await chats.uploadAssetsAndGenerateLinks([
			{ uri: junkUri, name: "Icon\r" },
			{ uri: assetUri, name: "a:b.txt" }
		])

		expect(result).toEqual({ links: [], errors: [] })
		expect(transfers.upload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ name: expect.stringMatching(/^a：b\.\d+\.txt$/), thumbnailWidth: 768 })
		)
		expect(fs.has(junkUri)).toBe(false)
	})

	it("uploads a name no encoding fits under its own, colon and bare percent included", async () => {
		const assetUri = "file:///cache/a.txt"
		const stem = `Sale: 50% ${"x".repeat(250)}`
		const parseSpy = vi.spyOn(Paths, "parse")

		fs.set(assetUri, new Uint8Array([1]))
		vi.spyOn(chats, "getChatUploadsDirectory").mockResolvedValueOnce({ uuid: "uploads-uuid" } as never)
		vi.mocked(transfers.upload).mockResolvedValueOnce({ files: [] } as never)

		await chats.uploadAssetsAndGenerateLinks([{ uri: assetUri, name: `${stem}.txt` }])

		const name = vi.mocked(transfers.upload).mock.calls[0]?.[0]?.name

		// Cut to the drive's limit, its stamp included.
		expect(name).toHaveLength(255)
		expect(stem.startsWith(name?.replace(/\.\d+\.txt$/, "") ?? "none")).toBe(true)
		expect(parseSpy).not.toHaveBeenCalled()

		parseSpy.mockRestore()
	})

	it("keeps long names within the drive's 255 bytes, and distinct when they differ only where they are cut", async () => {
		// 253 bytes each.
		const names = ["1", "2"].map(part => `${"あ".repeat(82)}xx${part}.mp4`)

		for (const name of names) {
			fs.set(`file:///cache/${name}`, new Uint8Array([1]))
		}

		vi.spyOn(chats, "getChatUploadsDirectory").mockResolvedValueOnce({ uuid: "uploads-uuid" } as never)
		vi.mocked(transfers.upload)
			.mockResolvedValueOnce({ files: [] } as never)
			.mockResolvedValueOnce({ files: [] } as never)
		vi.spyOn(Date, "now").mockReturnValue(9_000_000_000_123)

		try {
			await chats.uploadAssetsAndGenerateLinks(names.map(name => ({ uri: `file:///cache/${name}`, name })))
		} finally {
			vi.mocked(Date.now).mockRestore()
		}

		const uploaded = vi.mocked(transfers.upload).mock.calls.map(([{ name }]) => name ?? "")

		expect(new Set(uploaded).size).toBe(2)

		for (const name of uploaded) {
			expect(name).toMatch(/^あ+\.\d{13}\.mp4$/)
			expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255)
		}
	})

	it("returns the links of the assets that worked, in picked order, beside the errors", async () => {
		const names = ["a", "b", "c"]
		const failure = new Error("network down")

		for (const name of names) {
			fs.set(`file:///cache/${name}.jpg`, new Uint8Array([1]))
		}

		vi.spyOn(chats, "getChatUploadsDirectory").mockResolvedValueOnce({ uuid: "uploads-uuid" } as never)
		vi.mocked(transfers.upload).mockImplementation((async ({ name }: { name: string }) => {
			if (name.startsWith("b.")) {
				throw failure
			}

			// The first pick finishes last.
			await new Promise(resolve => setTimeout(resolve, name.startsWith("a.") ? 5 : 0))

			return { files: [{ name: name.slice(0, 1) }] }
		}) as never)
		vi.mocked(unwrapFileMeta).mockImplementation(((file: unknown) => file) as never)
		vi.mocked(unwrappedFileIntoDriveItem).mockImplementation(((file: unknown) => file) as never)
		vi.mocked(drive.enablePublicLink).mockImplementation((({ item }: { item: { name: string } }) =>
			Promise.resolve({ type: "file", link: { linkUuid: item.name } })) as never)
		vi.mocked(makeDriveItemPublicLink).mockImplementation((({ linkUuid }: { linkUuid: string }) => `https://${linkUuid}`) as never)

		const result = await chats.uploadAssetsAndGenerateLinks(names.map(name => ({ uri: `file:///cache/${name}.jpg`, name: `${name}.jpg` })))

		expect(result).toEqual({ links: ["https://a", "https://c"], errors: [failure] })
		expect(names.some(name => fs.has(`file:///cache/${name}.jpg`))).toBe(false)
	})

	it("deletes every staged pick when the chat-uploads directory lookup throws", async () => {
		const assetUris = ["file:///cache/a.bin", "file:///cache/b.bin"]

		for (const uri of assetUris) {
			fs.set(uri, new Uint8Array([1, 2, 3]))
		}

		vi.spyOn(chats, "getChatUploadsDirectory").mockRejectedValueOnce(new Error("network down"))

		await expect(chats.uploadAssetsAndGenerateLinks(assetUris.map(uri => ({ uri, name: "x.bin" })))).rejects.toThrow("network down")

		expect(transfers.upload).not.toHaveBeenCalled()

		for (const uri of assetUris) {
			expect(fs.has(uri)).toBe(false)
		}
	})
})

describe("chats.generateDriveItemLinks", () => {
	it("returns the links of the items that worked, in order, beside the errors", async () => {
		const failure = new Error("network down")
		const items = ["a", "b", "c"].map(uuid => ({ type: "file", data: { uuid } }) as unknown as DriveItem)

		vi.mocked(drive.enablePublicLink).mockImplementation((({ item }: { item: DriveItem }) =>
			item.data.uuid === "b" ? Promise.reject(failure) : Promise.resolve({ type: "file", link: { linkUuid: item.data.uuid } })) as never)
		vi.mocked(makeDriveItemPublicLink).mockImplementation((({ linkUuid }: { linkUuid: string }) => `https://${linkUuid}`) as never)

		await expect(chats.generateDriveItemLinks(items)).resolves.toEqual({ links: ["https://a", "https://c"], errors: [failure] })
	})
})
