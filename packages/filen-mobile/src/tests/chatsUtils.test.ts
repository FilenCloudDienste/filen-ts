import { vi, describe, it, expect } from "vitest"

// ─── Module boundary mocks (top-level, hoisted by Vitest) ───────────────────────

// utils.ts imports AnyFile (runtime class) + MaybeEncryptedUniffi_Tags (runtime enum) from
// @filen/sdk-rs. AnyFile.Linked mirrors the real SDK shape: inner is a frozen 1-tuple [LinkedFile]
// (see sdk-rs generated/filen_sdk_rs.ts — constructor does `this.inner = Object.freeze([v0])`).
// Keeping the tuple shape means a future SDK change to the accessor would surface here.
vi.mock("@filen/sdk-rs", () => {
	class Linked {
		public readonly inner: Readonly<[unknown]>

		public constructor(file: unknown) {
			this.inner = Object.freeze([file]) as Readonly<[unknown]>
		}
	}

	return {
		AnyFile: { Linked },
		MaybeEncryptedUniffi_Tags: { Decrypted: 1, Encrypted: 0 }
	}
})

// The rest are only needed so utils.ts (which also exports the effectful openAttachmentPreview)
// loads cleanly in the node env — resolveLinkMedia itself touches none of them.
vi.mock("@/lib/sdkUnwrap", () => ({
	linkedFileIntoDriveItem: vi.fn()
}))
vi.mock("@/stores/useDrivePreview.store", () => ({
	default: { getState: vi.fn(() => ({ open: vi.fn() })) }
}))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

// ─── Actual imports ─────────────────────────────────────────────────────────────

import { MaybeEncryptedUniffi_Tags } from "@filen/sdk-rs"
import { EMPTY_BLOCKED_USERS } from "@filen/shared"
import {
	rendersLinkMedia,
	resolveLinkMedia,
	resolveReplySenderDisplayName,
	messageSenderName,
	messageSenderLabel,
	composeMessageList,
	shouldSuppressKeyboardSuggestions,
	attachmentMaxWidth,
	isTimestampSameMinute,
	typingNames,
	typingLabel,
	type SuccessfulLink
} from "@/features/chats/utils"
import type { ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { type Chat, type ChatMessage } from "@/types"

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function externalLink(previewType: string, overrides: Record<string, unknown> = {}): SuccessfulLink {
	return {
		type: "external",
		success: true,
		data: {
			previewType,
			url: "https://example.com/file.bin",
			name: "file.bin",
			contentType: "application/octet-stream",
			size: 1,
			...overrides
		}
	} as unknown as SuccessfulLink
}

function internalFileLink(previewType: string, name: string | null, size = 10n): SuccessfulLink {
	return {
		type: "internal",
		success: true,
		data: {
			type: "file",
			previewType,
			linkUuid: "link-uuid",
			fileKey: "file-key",
			file: {
				uuid: "file-uuid",
				size,
				mime: { tag: MaybeEncryptedUniffi_Tags.Decrypted, inner: ["video/mp4"] },
				name:
					name === null
						? { tag: MaybeEncryptedUniffi_Tags.Encrypted, inner: [] }
						: { tag: MaybeEncryptedUniffi_Tags.Decrypted, inner: [name] }
			}
		}
	} as unknown as SuccessfulLink
}

function internalDirectoryLink(): SuccessfulLink {
	return {
		type: "internal",
		success: true,
		data: {
			type: "directory",
			info: {
				link: { linkUuid: "dir-link-uuid", linkKey: "dir-link-key" },
				root: { inner: { uuid: "root-uuid", timestamp: 0n, meta: { tag: MaybeEncryptedUniffi_Tags.Encrypted } } }
			}
		}
	} as unknown as SuccessfulLink
}

// Access inner[0] to match the real AnyFile.Linked tuple shape (inner: Readonly<[LinkedFile]>).
const getFileUrl = vi.fn((file: unknown) => `http://localhost/serve/${(file as { inner: [{ uuid: string }] }).inner[0].uuid}`)

// ─── rendersLinkMedia ────────────────────────────────────────────────────────────

describe("rendersLinkMedia", () => {
	it("renders every internal link and an external one only as an image or video, building no URL", () => {
		getFileUrl.mockClear()

		expect(rendersLinkMedia(internalFileLink("video", "clip.mp4"))).toBe(true)
		expect(rendersLinkMedia(internalFileLink("unknown", "notes.bin"))).toBe(true)
		expect(rendersLinkMedia(internalDirectoryLink())).toBe(true)
		expect(rendersLinkMedia(externalLink("image"))).toBe(true)
		expect(rendersLinkMedia(externalLink("video", { url: null }))).toBe(false)
		expect(rendersLinkMedia(externalLink("unknown"))).toBe(false)
		expect(getFileUrl).not.toHaveBeenCalled()
	})
})

// ─── resolveLinkMedia ────────────────────────────────────────────────────────────

describe("resolveLinkMedia", () => {
	describe("external links", () => {
		it("classifies an external image link as image with its url + name", () => {
			const media = resolveLinkMedia(externalLink("image"), getFileUrl)

			expect(media.type).toBe("image")
			expect(media.url).toBe("https://example.com/file.bin")
			expect(media.name).toBe("file.bin")
			// external links never carry internal `linked` data
			expect(media.linked).toBeNull()
		})

		it("classifies an external video link as video", () => {
			const media = resolveLinkMedia(externalLink("video"), getFileUrl)

			expect(media.type).toBe("video")
			expect(media.url).toBe("https://example.com/file.bin")
		})

		it("returns type null for a non-media external link (e.g. unknown preview type)", () => {
			const media = resolveLinkMedia(externalLink("unknown"), getFileUrl)

			expect(media.type).toBeNull()
			expect(media.url).toBeNull()
			expect(media.name).toBeNull()
			expect(media.linked).toBeNull()
		})
	})

	describe("internal file links", () => {
		it("classifies an internal image file as image, serving via getFileUrl + using decrypted name", () => {
			const link = internalFileLink("image", "photo.jpg")
			const media = resolveLinkMedia(link, getFileUrl)

			expect(media.type).toBe("image")
			expect(media.url).toBe("http://localhost/serve/file-uuid")
			expect(media.name).toBe("photo.jpg")
			// internal media exposes its underlying link data for in-app drive preview
			expect(media.linked).toBe((link as { data: unknown }).data)
		})

		it("classifies an internal video file as video", () => {
			const media = resolveLinkMedia(internalFileLink("video", "clip.mp4"), getFileUrl)

			expect(media.type).toBe("video")
			expect(media.url).toBe("http://localhost/serve/file-uuid")
			expect(media.name).toBe("clip.mp4")
		})

		it("falls back to the file uuid as name when the file name is not decrypted", () => {
			const media = resolveLinkMedia(internalFileLink("image", null), getFileUrl)

			expect(media.type).toBe("image")
			expect(media.name).toBe("file-uuid")
		})

		it("falls through to internal when getFileUrl is unavailable for an internal image", () => {
			const link = internalFileLink("image", "photo.jpg")
			const media = resolveLinkMedia(link, null)

			// no way to serve the bytes → it degrades to the generic internal attachment
			expect(media.type).toBe("internal")
			expect(media.url).toBeNull()
			expect(media.name).toBeNull()
			expect(media.linked).toBe((link as { data: unknown }).data)
		})

		it("does NOT inline a RAW camera file (rawImage) — the raw bytes are not expo-image displayable, same rule as svg", () => {
			getFileUrl.mockClear()

			const media = resolveLinkMedia(internalFileLink("rawImage", "shot.cr2"), getFileUrl)

			expect(media.type).not.toBe("image")
			expect(media.type).not.toBe("video")
			expect(getFileUrl).not.toHaveBeenCalled()
		})

		it("follows a content verdict a player left for the linked file", () => {
			const verdictOf = (uuid: string) => (uuid === "file-uuid" ? ("audio" as const) : undefined)
			const audio = resolveLinkMedia(internalFileLink("video", "voice.mp4"), getFileUrl, verdictOf)

			expect(audio.type).toBe("internal")
			expect(resolveLinkMedia(internalFileLink("video", "clip.mp4"), getFileUrl, () => undefined).type).toBe("video")
			// A name that did not decrypt keeps what the link resolved to.
			expect(resolveLinkMedia(internalFileLink("image", null), getFileUrl, verdictOf).type).toBe("image")
		})

		it("shows an image over 32 MiB as the generic attachment and builds no url for it", () => {
			const limit = 32n * 1024n * 1024n

			expect(resolveLinkMedia(internalFileLink("image", "photo.jpg", limit), getFileUrl).type).toBe("image")
			expect(resolveLinkMedia(internalFileLink("video", "clip.mp4", limit + 1n), getFileUrl).type).toBe("video")
			getFileUrl.mockClear()

			const link = internalFileLink("image", "photo.jpg", limit + 1n)
			const media = resolveLinkMedia(link, getFileUrl)

			expect(media.type).toBe("internal")
			expect(media.linked).toBe((link as { data: unknown }).data)
			expect(getFileUrl).not.toHaveBeenCalled()
		})

		it("classifies a non-previewable internal file (unknown) as internal", () => {
			const link = internalFileLink("unknown", "archive.zip")
			const media = resolveLinkMedia(link, getFileUrl)

			expect(media.type).toBe("internal")
			expect(media.linked).toBe((link as { data: unknown }).data)
		})
	})

	describe("internal directory links", () => {
		it("classifies an internal directory as internal", () => {
			const link = internalDirectoryLink()
			const media = resolveLinkMedia(link, getFileUrl)

			expect(media.type).toBe("internal")
			expect(media.url).toBeNull()
			expect(media.name).toBeNull()
			expect(media.linked).toBe((link as { data: unknown }).data)
		})
	})
})

// ─── resolveReplySenderDisplayName ──────────────────────────────────────────────

describe("resolveReplySenderDisplayName", () => {
	it("returns the nickName when it is non-empty", () => {
		expect(resolveReplySenderDisplayName("Alice", "alice@example.com", "Unknown")).toBe("Alice")
	})

	it("falls back to the email when nickName is empty string", () => {
		expect(resolveReplySenderDisplayName("", "alice@example.com", "Unknown")).toBe("alice@example.com")
	})

	it("falls back to the email when nickName is undefined", () => {
		expect(resolveReplySenderDisplayName(undefined, "alice@example.com", "Unknown")).toBe("alice@example.com")
	})

	it("falls back to the fallback string when both nickName and email are empty strings", () => {
		expect(resolveReplySenderDisplayName("", "", "Unknown")).toBe("Unknown")
	})

	it("falls back to the fallback string when both nickName and email are undefined", () => {
		expect(resolveReplySenderDisplayName(undefined, undefined, "Unknown")).toBe("Unknown")
	})

	it("prefers nickName over email even when both are non-empty", () => {
		expect(resolveReplySenderDisplayName("Bob", "bob@example.com", "Unknown")).toBe("Bob")
	})
})

describe("messageSenderName", () => {
	const chat = { participants: [{ userId: 2n, email: "now@example.com", nickName: "Ann" }] } as unknown as Chat
	const sender = (senderId: bigint) => ({ uuid: "m", senderId, senderEmail: "then@example.com", senderNickName: "", senderAvatar: undefined, message: undefined })

	it("prefers what the participant is called now, and falls back to the message for one who left", () => {
		expect(messageSenderName(chat, sender(2n), "Unknown")).toBe("Ann")
		expect(messageSenderName(chat, sender(9n), "Unknown")).toBe("then@example.com")
		expect(messageSenderName(chat, { ...sender(9n), senderEmail: "" }, "Unknown")).toBe("Unknown")
	})
})

// ─── messageSenderLabel ─────────────────────────────────────────────────────────

const SELF_ID = 1n
const OTHER_ID = 2n
const THIRD_ID = 3n
const DEPARTED_ID = 9n

function labelChat(participants: Array<{ userId: bigint; email: string; nickName?: string }>): Chat {
	return {
		uuid: "chat-1",
		participants
	} as unknown as Chat
}

function labelMessage(senderId: bigint, senderEmail = "sender@example.com", senderNickName?: string): ChatMessage {
	return {
		inner: {
			uuid: "msg-1",
			senderId,
			senderEmail,
			senderNickName
		}
	} as unknown as ChatMessage
}

describe("messageSenderLabel", () => {
	const self = { userId: SELF_ID, email: "me@example.com" }
	const other = { userId: OTHER_ID, email: "other@example.com", nickName: "Ann" }
	const third = { userId: THIRD_ID, email: "third@example.com" }

	it("returns null for the current user's own messages", () => {
		expect(messageSenderLabel(labelChat([self, other, third]), labelMessage(SELF_ID), SELF_ID, "Unknown")).toBeNull()
	})

	it("returns null when the current user id is unknown", () => {
		expect(messageSenderLabel(labelChat([self, other, third]), labelMessage(OTHER_ID), undefined, "Unknown")).toBeNull()
	})

	it("returns null in a 1:1 for the current counterpart", () => {
		expect(messageSenderLabel(labelChat([self, other]), labelMessage(OTHER_ID), SELF_ID, "Unknown")).toBeNull()
	})

	it("labels current participants in a group chat (3+ participants), preferring nickName", () => {
		expect(messageSenderLabel(labelChat([self, other, third]), labelMessage(OTHER_ID), SELF_ID, "Unknown")).toBe("Ann")
	})

	it("labels current participants without a nickName by email in a group chat", () => {
		expect(messageSenderLabel(labelChat([self, other, third]), labelMessage(THIRD_ID), SELF_ID, "Unknown")).toBe("third@example.com")
	})

	it("labels a departed sender in a solo chat via the message-embedded nickName", () => {
		expect(messageSenderLabel(labelChat([self]), labelMessage(DEPARTED_ID, "gone@example.com", "Bob"), SELF_ID, "Unknown")).toBe("Bob")
	})

	it("labels a departed sender via the message-embedded email when no nickName", () => {
		expect(messageSenderLabel(labelChat([self]), labelMessage(DEPARTED_ID, "gone@example.com"), SELF_ID, "Unknown")).toBe(
			"gone@example.com"
		)
	})

	it("labels a departed sender even when the chat still has two current participants (shrunk group)", () => {
		expect(messageSenderLabel(labelChat([self, other]), labelMessage(DEPARTED_ID, "gone@example.com"), SELF_ID, "Unknown")).toBe(
			"gone@example.com"
		)
	})

	it("falls back to the provided string when a departed sender carries no usable fields", () => {
		expect(messageSenderLabel(labelChat([self]), labelMessage(DEPARTED_ID, "", undefined), SELF_ID, "Unknown")).toBe("Unknown")
	})
})

describe("typingNames", () => {
	const participants = labelChat([
		{ userId: SELF_ID, email: "me@example.com" },
		{ userId: OTHER_ID, email: "other@example.com", nickName: "Ann" },
		{ userId: THIRD_ID, email: "third@example.com" }
	]).participants

	it("maps typists to display names in typing order", () => {
		expect(typingNames([{ senderId: THIRD_ID }, { senderId: OTHER_ID }] as never, participants, EMPTY_BLOCKED_USERS)).toEqual(["third@example.com", "Ann"])
	})

	it("drops typists who are no longer participants", () => {
		expect(typingNames([{ senderId: DEPARTED_ID }, { senderId: OTHER_ID }] as never, participants, EMPTY_BLOCKED_USERS)).toEqual(["Ann"])
	})

	it("skips blocked typists, matched by id or email", () => {
		const typing = [{ senderId: THIRD_ID }, { senderId: OTHER_ID }] as never

		expect(typingNames(typing, participants, { userIds: new Set([OTHER_ID]), emails: new Set() })).toEqual(["third@example.com"])
		expect(typingNames(typing, participants, { userIds: new Set([OTHER_ID]), emails: new Set(["third@example.com"]) })).toEqual([])
	})
})

describe("typingLabel", () => {
	const t = ((key: string, options?: { names?: string }) => (options?.names ? `${key}:${options.names}` : key)) as never

	it("leaves a single typist unnamed", () => {
		expect(typingLabel(["Ann"], t)).toBe("typing")
	})

	it("names every typist when more than one is typing", () => {
		expect(typingLabel(["Ann", "Bob"], t)).toBe("typing_with_names:Ann, Bob")
	})
})

// ─── composeMessageList ───────────────────────────────────────────────────

// Server messages carry a server uuid and an empty inflightId; optimistic/inflight messages use
// their inflightId as inner.uuid (see input/index.tsx send()).
function serverMessage(uuid: string, sentTimestamp: number, inflightId = ""): ChatMessageWithInflightId {
	return {
		inflightId,
		chat: "chat-1",
		inner: { uuid, message: `server ${uuid}` },
		sentTimestamp: BigInt(sentTimestamp)
	} as unknown as ChatMessageWithInflightId
}

function inflightMessage(inflightId: string, sentTimestamp: number): ChatMessageWithInflightId {
	return {
		inflightId,
		chat: "chat-1",
		inner: { uuid: inflightId, message: `inflight ${inflightId}` },
		sentTimestamp: BigInt(sentTimestamp)
	} as unknown as ChatMessageWithInflightId
}

describe("composeMessageList", () => {
	it("keeps the pre-overlay behavior: dedupes query data and paginated pages by inner.uuid, newest first", () => {
		const shared = serverMessage("msg-2", 2000)
		const result = composeMessageList({
			queryMessages: [serverMessage("msg-1", 1000), shared],
			fetchedMessages: [serverMessage("msg-2", 2000), serverMessage("msg-0", 500)],
			inflightMessages: [],
			failedMessages: []
		})

		expect(result.map(m => m.inner.uuid)).toEqual(["msg-2", "msg-1", "msg-0"])
		// The query copy wins over the paginated copy of the same uuid.
		expect(result[0]).toBe(shared)
	})

	it("a pending bubble survives a refetch that replaced the query data (no optimistic copy in it)", () => {
		// The refetch replaced the cache wholesale with server truth — the optimistic copy is
		// gone from query data but still queued in the inflight store.
		const pending = inflightMessage("ifl-1", 3000)
		const result = composeMessageList({
			queryMessages: [serverMessage("msg-1", 1000), serverMessage("msg-2", 2000)],
			fetchedMessages: [],
			inflightMessages: [pending],
			failedMessages: []
		})

		expect(result).toHaveLength(3)
		expect(result.some(m => m.inflightId === "ifl-1")).toBe(true)
		// Newest message → first in the inverted list (correct chronological position).
		expect(result[0]).toBe(pending)
	})

	it("a failed send dropped from the queue stays visible via its error snapshot", () => {
		const failed = inflightMessage("ifl-failed", 4000)
		const result = composeMessageList({
			queryMessages: [serverMessage("msg-1", 1000)],
			fetchedMessages: [],
			inflightMessages: [],
			failedMessages: [failed]
		})

		expect(result).toHaveLength(2)
		expect(result[0]).toBe(failed)
	})

	it("does NOT duplicate a committed message still present in the queue (deduped by inflightId)", () => {
		// chats.sendMessage reconciled the optimistic copy into the cache under the server uuid
		// (keeping its inflightId) — the queue still briefly holds the optimistic twin.
		const committed = serverMessage("server-uuid-1", 3000, "ifl-1")
		const queuedTwin = inflightMessage("ifl-1", 3000)
		const result = composeMessageList({
			queryMessages: [committed],
			fetchedMessages: [],
			inflightMessages: [queuedTwin],
			failedMessages: []
		})

		expect(result).toHaveLength(1)
		expect(result[0]).toBe(committed)
	})

	it("does NOT duplicate a failed message present in both the queue and the error snapshots", () => {
		// A failed-but-not-yet-dropped message lives in the queue AND in the error state.
		const queued = inflightMessage("ifl-1", 3000)
		const result = composeMessageList({
			queryMessages: [],
			fetchedMessages: [],
			inflightMessages: [queued],
			failedMessages: [inflightMessage("ifl-1", 3000)]
		})

		expect(result).toHaveLength(1)
		// The queue copy wins (listed before the failed snapshots).
		expect(result[0]).toBe(queued)
	})

	it("slots multiple pending messages into chronological (sent) order among server messages", () => {
		const result = composeMessageList({
			queryMessages: [serverMessage("msg-1", 1000), serverMessage("msg-3", 3000)],
			fetchedMessages: [],
			inflightMessages: [inflightMessage("ifl-2", 2000), inflightMessage("ifl-4", 4000)],
			failedMessages: []
		})

		expect(result.map(m => Number(m.sentTimestamp))).toEqual([4000, 3000, 2000, 1000])
	})

	it("renders pending and failed messages even when the query data is empty", () => {
		const result = composeMessageList({
			queryMessages: [],
			fetchedMessages: [],
			inflightMessages: [inflightMessage("ifl-1", 1000)],
			failedMessages: [inflightMessage("ifl-2", 2000)]
		})

		expect(result.map(m => m.inflightId)).toEqual(["ifl-2", "ifl-1"])
	})
})

describe("shouldSuppressKeyboardSuggestions", () => {
	it("suppresses while the mention picker is open — it competes with the keyboard's own list", () => {
		expect(shouldSuppressKeyboardSuggestions(["mentions"])).toBe(true)
	})

	it("suppresses while the emoji picker is open", () => {
		expect(shouldSuppressKeyboardSuggestions(["emojis"])).toBe(true)
	})

	// Regression: "reply" shares the suggestions list but is a banner, not a list to pick from.
	// Treating it as one disabled autocorrect and spellcheck for the whole of every reply.
	it("does not suppress for a reply banner", () => {
		expect(shouldSuppressKeyboardSuggestions(["reply"])).toBe(false)
	})

	it("still suppresses when a picker is open alongside a reply banner", () => {
		expect(shouldSuppressKeyboardSuggestions(["reply", "mentions"])).toBe(true)
	})

	// Regression: an empty input used to suppress too, which is precisely when the first character
	// of a message is typed — so no message could ever start with a capital letter.
	it("does not suppress when nothing is open", () => {
		expect(shouldSuppressKeyboardSuggestions([])).toBe(false)
	})
})

describe("attachmentMaxWidth", () => {
	it("is the 3/4 bubble width minus the wrapper and bubble paddings", () => {
		expect(attachmentMaxWidth(400)).toBe(244)
	})
})

describe("isTimestampSameMinute", () => {
	it("returns true for the same timestamp", () => {
		const ts = Date.now()

		expect(isTimestampSameMinute(ts, ts)).toBe(true)
	})

	it("returns true for timestamps within 2 minutes", () => {
		const date1 = new Date(2024, 0, 15, 10, 30, 0)
		const date2 = new Date(2024, 0, 15, 10, 31, 0)

		expect(isTimestampSameMinute(date1.getTime(), date2.getTime())).toBe(true)
	})

	it("returns false for timestamps more than 2 minutes apart", () => {
		const date1 = new Date(2024, 0, 15, 10, 30, 0)
		const date2 = new Date(2024, 0, 15, 10, 35, 0)

		expect(isTimestampSameMinute(date1.getTime(), date2.getTime())).toBe(false)
	})

	it("returns false across an hour boundary even within 2 minutes", () => {
		const date1 = new Date(2024, 0, 15, 10, 59, 30)
		const date2 = new Date(2024, 0, 15, 11, 0, 30)

		expect(isTimestampSameMinute(date1.getTime(), date2.getTime())).toBe(false)
	})

	it("returns false for timestamps on different days", () => {
		const date1 = new Date(2024, 0, 15, 10, 30, 0)
		const date2 = new Date(2024, 0, 16, 10, 30, 0)

		expect(isTimestampSameMinute(date1.getTime(), date2.getTime())).toBe(false)
	})

	it("returns false when diff > 120000ms", () => {
		expect(isTimestampSameMinute(1000000, 1200001)).toBe(false)
	})
})
