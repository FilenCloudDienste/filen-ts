import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { BlockedContact, Contact, ContactRequestIn, ContactRequestOut } from "@filen/sdk-rs"
import type { ErrorDTO } from "@/lib/sdk/errors"

// The real sdk client module imports a Vite `?worker`, unresolvable under node vitest — mock it down
// to the ops these helpers call, mirroring driveActions.test.ts's mock boundary.
const {
	sendContactRequest,
	listOutgoingContactRequests,
	acceptContactRequest,
	denyContactRequest,
	cancelContactRequest,
	blockContact,
	unblockContact,
	getContacts,
	deleteContact,
	createChatOp,
	listChats
} = vi.hoisted(() => ({
	sendContactRequest: vi.fn(),
	listOutgoingContactRequests: vi.fn(),
	acceptContactRequest: vi.fn(),
	denyContactRequest: vi.fn(),
	cancelContactRequest: vi.fn(),
	blockContact: vi.fn(),
	unblockContact: vi.fn(),
	getContacts: vi.fn(),
	deleteContact: vi.fn(),
	// messageContact delegates to chats/lib/actions.ts's own createChat, which calls this same op.
	createChatOp: vi.fn(),
	// messageContact looks for an existing 1:1 in the chat list first.
	listChats: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		sendContactRequest,
		listOutgoingContactRequests,
		acceptContactRequest,
		denyContactRequest,
		cancelContactRequest,
		blockContact,
		unblockContact,
		getContacts,
		deleteContact,
		createChat: createChatOp,
		listChats
	}
}))

// A bare, unconfigured QueryClient stands in for the real singleton — same rationale as
// drive/actions.test.ts: these helpers only need genuine setQueryData/getQueryData cache mechanics,
// never the production client's OPFS-backed persistence pipeline. queries/contacts.ts's own patchers
// use this same mocked module, so both share one instance.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { CONTACTS_QUERY_KEY, CONTACT_REQUESTS_QUERY_KEY } from "@/features/contacts/queries/contacts"
import {
	acceptRequest,
	blockContact as blockContactAction,
	blockContactByEmail,
	cancelRequest,
	denyRequest,
	messageContact,
	removeContact,
	sendContactRequest as sendContactRequestAction,
	toggleParticipantBlocked,
	unblockContact as unblockContactAction
} from "@/features/contacts/lib/actions"
import { runBulkOutcomes } from "@/lib/actions/bulk"
import { mockBlockedContact, mockContact, mockIncoming, mockOutgoing } from "@/tests/support/contactFixtures"
import { testUuid } from "@/tests/support/uuid"
import { mockChat, mockChatParticipant } from "@/tests/fixtures/sdk"
import { CHATS_QUERY_KEY, markChatsListUnsynced } from "@/features/chats/queries/chats"
import { socketAuthenticated } from "@/lib/sdk/socketSession"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
})

function sdkDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

function seedContacts(data: { contacts?: Contact[]; blocked?: BlockedContact[] } = {}): void {
	testQueryClient.setQueryData(CONTACTS_QUERY_KEY, { contacts: data.contacts ?? [], blocked: data.blocked ?? [] })
}

function seedRequests(data: { incoming?: ContactRequestIn[]; outgoing?: ContactRequestOut[] } = {}): void {
	testQueryClient.setQueryData(CONTACT_REQUESTS_QUERY_KEY, { incoming: data.incoming ?? [], outgoing: data.outgoing ?? [] })
}

describe("sendContactRequest", () => {
	it("sends the request, discards the returned uuid, and patches outgoing from a fresh listOutgoingContactRequests", async () => {
		seedRequests({ incoming: [mockIncoming()], outgoing: [] })
		sendContactRequest.mockResolvedValueOnce(testUuid("new-request"))
		const refreshed = [mockOutgoing({ email: "new@filen.io" })]
		listOutgoingContactRequests.mockResolvedValueOnce(refreshed)

		const outcome = await sendContactRequestAction("new@filen.io")

		expect(outcome).toEqual({ status: "success" })
		expect(sendContactRequest).toHaveBeenCalledExactlyOnceWith("new@filen.io")
		expect(listOutgoingContactRequests).toHaveBeenCalledTimes(1)
		const data = testQueryClient.getQueryData<{ incoming: ContactRequestIn[]; outgoing: ContactRequestOut[] }>(
			CONTACT_REQUESTS_QUERY_KEY
		)
		expect(data?.outgoing).toEqual(refreshed)
		expect(data?.incoming).toEqual([mockIncoming()]) // untouched
	})

	it("returns an error outcome without patching when the send itself rejects", async () => {
		seedRequests({ outgoing: [mockOutgoing()] })
		const dto = sdkDto("Forbidden")
		sendContactRequest.mockRejectedValueOnce(dto)

		const outcome = await sendContactRequestAction("blocked@filen.io")

		expect(outcome).toEqual({ status: "error", dto })
		expect(listOutgoingContactRequests).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(CONTACT_REQUESTS_QUERY_KEY)).toEqual({ incoming: [], outgoing: [mockOutgoing()] })
	})

	it("still reports success when the send succeeds but the outgoing refetch rejects", async () => {
		seedRequests({ outgoing: [mockOutgoing()] })
		sendContactRequest.mockResolvedValueOnce(testUuid("new-request"))
		const dto = sdkDto("Timeout")
		listOutgoingContactRequests.mockRejectedValueOnce(dto)
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")

		const outcome = await sendContactRequestAction("new@filen.io")

		expect(outcome).toEqual({ status: "success" })
		expect(testQueryClient.getQueryData(CONTACT_REQUESTS_QUERY_KEY)).toEqual({ incoming: [], outgoing: [mockOutgoing()] })
		await vi.waitFor(() => {
			expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: CONTACT_REQUESTS_QUERY_KEY })
		})
	})
})

describe("acceptRequest", () => {
	it("accepts, removes the request from incoming immediately, and reads back only the contact list", async () => {
		const target = mockIncoming()
		const other = mockIncoming({ uuid: testUuid("other-in"), email: "other@filen.io" })
		const blocked = mockBlockedContact()
		const promoted = mockContact({ uuid: testUuid("carol"), email: "carol@filen.io" })
		seedRequests({ incoming: [target, other], outgoing: [mockOutgoing()] })
		seedContacts({ contacts: [mockContact()], blocked: [blocked] })
		acceptContactRequest.mockResolvedValueOnce(testUuid("new-contact"))
		getContacts.mockResolvedValueOnce([mockContact(), promoted])
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")

		const outcome = await acceptRequest(target.uuid)

		expect(outcome).toEqual({ status: "success" })
		expect(acceptContactRequest).toHaveBeenCalledExactlyOnceWith(target.uuid)
		expect(testQueryClient.getQueryData(CONTACT_REQUESTS_QUERY_KEY)).toEqual({ incoming: [other], outgoing: [mockOutgoing()] })

		await vi.waitFor(() => {
			expect(testQueryClient.getQueryData(CONTACTS_QUERY_KEY)).toEqual({ contacts: [mockContact(), promoted], blocked: [blocked] })
		})
		expect(getContacts).toHaveBeenCalledOnce()
		expect(invalidateSpy).not.toHaveBeenCalled()
	})

	it("falls back to invalidating the contacts query when the read-back fails", async () => {
		seedRequests({ incoming: [mockIncoming()] })
		seedContacts({ contacts: [mockContact()] })
		acceptContactRequest.mockResolvedValueOnce(testUuid("new-contact"))
		getContacts.mockRejectedValueOnce(sdkDto("Unknown"))
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")

		expect(await acceptRequest(mockIncoming().uuid)).toEqual({ status: "success" })

		await vi.waitFor(() => {
			expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: CONTACTS_QUERY_KEY })
		})
		expect(testQueryClient.getQueryData<{ contacts: Contact[] }>(CONTACTS_QUERY_KEY)?.contacts).toEqual([mockContact()])
	})

	it("returns an error outcome without removing the request or invalidating on rejection", async () => {
		const target = mockIncoming()
		seedRequests({ incoming: [target] })
		const dto = sdkDto("NotFound")
		acceptContactRequest.mockRejectedValueOnce(dto)
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")

		const outcome = await acceptRequest(target.uuid)

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData<{ incoming: ContactRequestIn[] }>(CONTACT_REQUESTS_QUERY_KEY)?.incoming).toEqual([target])
		expect(invalidateSpy).not.toHaveBeenCalled()
	})
})

describe("denyRequest", () => {
	it("denies and removes the request from incoming", async () => {
		const target = mockIncoming()
		const other = mockIncoming({ uuid: testUuid("other-in") })
		seedRequests({ incoming: [target, other] })
		denyContactRequest.mockResolvedValueOnce(undefined)

		const outcome = await denyRequest(target.uuid)

		expect(outcome).toEqual({ status: "success" })
		expect(denyContactRequest).toHaveBeenCalledExactlyOnceWith(target.uuid)
		expect(testQueryClient.getQueryData<{ incoming: ContactRequestIn[] }>(CONTACT_REQUESTS_QUERY_KEY)?.incoming).toEqual([other])
	})

	it("returns an error outcome without patching on rejection", async () => {
		const target = mockIncoming()
		seedRequests({ incoming: [target] })
		const dto = sdkDto("Forbidden")
		denyContactRequest.mockRejectedValueOnce(dto)

		const outcome = await denyRequest(target.uuid)

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData<{ incoming: ContactRequestIn[] }>(CONTACT_REQUESTS_QUERY_KEY)?.incoming).toEqual([target])
	})
})

describe("cancelRequest", () => {
	it("cancels and removes the request from outgoing", async () => {
		const target = mockOutgoing()
		const other = mockOutgoing({ uuid: testUuid("other-out") })
		seedRequests({ outgoing: [target, other] })
		cancelContactRequest.mockResolvedValueOnce(undefined)

		const outcome = await cancelRequest(target.uuid)

		expect(outcome).toEqual({ status: "success" })
		expect(cancelContactRequest).toHaveBeenCalledExactlyOnceWith(target.uuid)
		expect(testQueryClient.getQueryData<{ outgoing: ContactRequestOut[] }>(CONTACT_REQUESTS_QUERY_KEY)?.outgoing).toEqual([other])
	})

	it("returns an error outcome without patching on rejection", async () => {
		const target = mockOutgoing()
		seedRequests({ outgoing: [target] })
		const dto = sdkDto("Forbidden")
		cancelContactRequest.mockRejectedValueOnce(dto)

		const outcome = await cancelRequest(target.uuid)

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData<{ outgoing: ContactRequestOut[] }>(CONTACT_REQUESTS_QUERY_KEY)?.outgoing).toEqual([target])
	})
})

describe("blockContact", () => {
	it("blocks by email, moves the contact from contacts to blocked, and synthesizes the BlockedContact from the returned uuid", async () => {
		const contact = mockContact({ avatar: "https://example.com/a.png" })
		const other = mockContact({ uuid: testUuid("other-c"), email: "other@filen.io" })
		seedContacts({ contacts: [contact, other], blocked: [] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		const outcome = await blockContactAction(contact)

		expect(outcome).toEqual({ status: "success" })
		expect(blockContact).toHaveBeenCalledExactlyOnceWith(contact.email)
		const data = testQueryClient.getQueryData<{ contacts: Contact[]; blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.contacts).toEqual([other])
		expect(data?.blocked).toEqual([
			{
				uuid: testUuid("new-blocked"),
				userId: contact.userId,
				email: contact.email,
				nickName: contact.nickName,
				timestamp: contact.timestamp,
				avatar: contact.avatar
			}
		])
	})

	it("synthesizes an empty-string nickName when the contact's nickName is undefined (BlockedContact.nickName is non-optional)", async () => {
		const contact = mockContact({ nickName: undefined })
		seedContacts({ contacts: [contact] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		await blockContactAction(contact)

		const data = testQueryClient.getQueryData<{ blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.blocked[0]?.nickName).toBe("")
	})

	it("omits the avatar key entirely (not avatar: undefined) when the contact has no avatar", async () => {
		const contact = mockContact()
		delete (contact as { avatar?: string }).avatar
		seedContacts({ contacts: [contact] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		await blockContactAction(contact)

		const data = testQueryClient.getQueryData<{ blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.blocked[0]).toBeDefined()
		expect(Object.hasOwn(data?.blocked[0] ?? {}, "avatar")).toBe(false)
	})

	it("filters the source contact out of `contacts` BY EMAIL, not by uuid", async () => {
		// A stale cached row can share the blocked contact's email under a different uuid (e.g. an
		// uncorrected duplicate) — the block is email-keyed server-side, so the local filter must be too.
		const contact = mockContact()
		const staleSameEmail = mockContact({ uuid: testUuid("stale-dup") })
		seedContacts({ contacts: [contact, staleSameEmail] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		await blockContactAction(contact)

		const data = testQueryClient.getQueryData<{ contacts: Contact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.contacts).toEqual([])
	})

	it("returns an error outcome without moving the contact on rejection", async () => {
		const contact = mockContact()
		seedContacts({ contacts: [contact], blocked: [] })
		const dto = sdkDto("Forbidden")
		blockContact.mockRejectedValueOnce(dto)

		const outcome = await blockContactAction(contact)

		expect(outcome).toEqual({ status: "error", dto })
		const data = testQueryClient.getQueryData<{ contacts: Contact[]; blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.contacts).toEqual([contact])
		expect(data?.blocked).toEqual([])
	})
})

describe("blockContactByEmail (block from a chat message sender — no full Contact in hand)", () => {
	it("blocks by email and synthesizes a BlockedContact from the identity, defaulting timestamp to now", async () => {
		seedContacts({ contacts: [], blocked: [] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		const outcome = await blockContactByEmail({ email: "peer@x.io", userId: 7n, nickName: "Peer", avatar: "https://x/a.png" })

		expect(outcome).toEqual({ status: "success" })
		expect(blockContact).toHaveBeenCalledExactlyOnceWith("peer@x.io")
		const data = testQueryClient.getQueryData<{ blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		const entry = data?.blocked[0]
		expect(entry?.uuid).toBe(testUuid("new-blocked"))
		expect(entry?.userId).toBe(7n)
		expect(entry?.email).toBe("peer@x.io")
		expect(entry?.nickName).toBe("Peer")
		expect(entry?.avatar).toBe("https://x/a.png")
		expect(typeof entry?.timestamp).toBe("bigint")
	})

	it("synthesizes an empty-string nickName and omits an absent avatar key", async () => {
		seedContacts({ contacts: [], blocked: [] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		await blockContactByEmail({ email: "peer@x.io", userId: 7n })

		const data = testQueryClient.getQueryData<{ blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.blocked[0]?.nickName).toBe("")
		expect(Object.hasOwn(data?.blocked[0] ?? {}, "avatar")).toBe(false)
	})

	it("also drops any contact sharing the blocked email, by email", async () => {
		const sameEmail = mockContact({ email: "peer@x.io" })
		seedContacts({ contacts: [sameEmail], blocked: [] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		await blockContactByEmail({ email: "peer@x.io", userId: 7n })

		const data = testQueryClient.getQueryData<{ contacts: Contact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.contacts).toEqual([])
	})

	it("returns an error outcome (no cache write) on rejection", async () => {
		seedContacts({ contacts: [], blocked: [] })
		const dto = sdkDto("Forbidden")
		blockContact.mockRejectedValueOnce(dto)

		const outcome = await blockContactByEmail({ email: "peer@x.io", userId: 7n })

		expect(outcome).toEqual({ status: "error", dto })
		const data = testQueryClient.getQueryData<{ blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.blocked).toEqual([])
	})
})

describe("unblockContact", () => {
	it("unblocks, refetches getContacts (no reconstructable Contact from the SDK), and removes the entry from blocked", async () => {
		const blocked = mockBlockedContact()
		const otherBlocked = mockBlockedContact({ uuid: testUuid("other-blocked") })
		seedContacts({ contacts: [], blocked: [blocked, otherBlocked] })
		unblockContact.mockResolvedValueOnce(undefined)
		const refreshedContacts = [mockContact()]
		getContacts.mockResolvedValueOnce(refreshedContacts)

		const outcome = await unblockContactAction(blocked.uuid)

		expect(outcome).toEqual({ status: "success" })
		expect(unblockContact).toHaveBeenCalledExactlyOnceWith(blocked.uuid)
		expect(getContacts).toHaveBeenCalledTimes(1)
		const data = testQueryClient.getQueryData<{ contacts: Contact[]; blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.contacts).toEqual(refreshedContacts)
		expect(data?.blocked).toEqual([otherBlocked])
	})

	it("returns an error outcome without patching when the unblock op itself rejects", async () => {
		const blocked = mockBlockedContact()
		seedContacts({ blocked: [blocked] })
		const dto = sdkDto("NotFound")
		unblockContact.mockRejectedValueOnce(dto)

		const outcome = await unblockContactAction(blocked.uuid)

		expect(outcome).toEqual({ status: "error", dto })
		expect(getContacts).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData<{ blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)?.blocked).toEqual([blocked])
	})

	it("returns an error outcome without patching when unblock succeeds but the getContacts refetch rejects", async () => {
		const blocked = mockBlockedContact()
		seedContacts({ contacts: [mockContact()], blocked: [blocked] })
		unblockContact.mockResolvedValueOnce(undefined)
		const dto = sdkDto("Timeout")
		getContacts.mockRejectedValueOnce(dto)
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")

		const outcome = await unblockContactAction(blocked.uuid)

		expect(outcome).toEqual({ status: "error", dto })
		const data = testQueryClient.getQueryData<{ contacts: Contact[]; blocked: BlockedContact[] }>(CONTACTS_QUERY_KEY)
		expect(data?.blocked).toEqual([blocked]) // still blocked locally — server-side already unblocked, self-heals on refetch
		expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: CONTACTS_QUERY_KEY })
	})
})

describe("removeContact", () => {
	it("deletes the contact and filters it out of `contacts` by uuid", async () => {
		const target = mockContact()
		const other = mockContact({ uuid: testUuid("other-c"), email: "other@filen.io" })
		seedContacts({ contacts: [target, other] })
		deleteContact.mockResolvedValueOnce(undefined)

		const outcome = await removeContact(target.uuid)

		expect(outcome).toEqual({ status: "success" })
		expect(deleteContact).toHaveBeenCalledExactlyOnceWith(target.uuid)
		expect(testQueryClient.getQueryData<{ contacts: Contact[] }>(CONTACTS_QUERY_KEY)?.contacts).toEqual([other])
	})

	it("returns an error outcome without patching on rejection", async () => {
		const target = mockContact()
		seedContacts({ contacts: [target] })
		const dto = sdkDto("Forbidden")
		deleteContact.mockRejectedValueOnce(dto)

		const outcome = await removeContact(target.uuid)

		expect(outcome).toEqual({ status: "error", dto })
		expect(testQueryClient.getQueryData<{ contacts: Contact[] }>(CONTACTS_QUERY_KEY)?.contacts).toEqual([target])
	})
})

describe("messageContact", () => {
	const self = mockChatParticipant({ userId: 1n, email: "me@filen.io" })

	beforeEach(() => {
		markChatsListUnsynced()
		listChats.mockReset().mockResolvedValue([])
	})

	it("opens the existing 1:1 with the contact and creates nothing", async () => {
		const contact = mockContact({ userId: 7n })
		const existing = mockChat({ uuid: testUuid("existing"), participants: [self, mockChatParticipant({ userId: 7n })] })
		listChats.mockResolvedValueOnce([existing])
		const onChatReady = vi.fn()

		const outcome = await messageContact(contact, { onChatReady })

		expect(outcome).toEqual({ status: "success" })
		expect(createChatOp).not.toHaveBeenCalled()
		expect(onChatReady).toHaveBeenCalledExactlyOnceWith(existing)
	})

	it("opens the chat it created on the next call, from the synced cache without another read", async () => {
		socketAuthenticated()
		const contact = mockContact({ userId: 7n })
		const created = mockChat({ uuid: testUuid("created"), participants: [self, mockChatParticipant({ userId: 7n })] })
		createChatOp.mockResolvedValue(created)
		const onChatReady = vi.fn()

		await messageContact(contact, { onChatReady })
		await messageContact(contact, { onChatReady })

		expect(createChatOp).toHaveBeenCalledTimes(1)
		expect(listChats).toHaveBeenCalledTimes(1)
		expect(onChatReady.mock.calls).toEqual([[created], [created]])
	})

	it("creates a chat when the contact is only in a group chat", async () => {
		const contact = mockContact({ userId: 7n })
		const group = mockChat({
			uuid: testUuid("group"),
			participants: [self, mockChatParticipant({ userId: 7n }), mockChatParticipant({ userId: 8n })]
		})
		listChats.mockResolvedValueOnce([group])
		const created = mockChat({ uuid: testUuid("created") })
		createChatOp.mockResolvedValueOnce(created)
		const onChatReady = vi.fn()

		await messageContact(contact, { onChatReady })

		expect(createChatOp).toHaveBeenCalledExactlyOnceWith([contact])
		expect(onChatReady).toHaveBeenCalledExactlyOnceWith(created)
	})

	it("returns the error outcome and creates nothing when the chat list cannot be read", async () => {
		const dto = sdkDto("Timeout")
		listChats.mockRejectedValue(dto)
		const onChatReady = vi.fn()

		const outcome = await messageContact(mockContact(), { onChatReady })

		expect(outcome).toEqual({ status: "error", dto })
		expect(createChatOp).not.toHaveBeenCalled()
		expect(onChatReady).not.toHaveBeenCalled()
		expect(testQueryClient.getQueryData(CHATS_QUERY_KEY)).toBeUndefined()
	})

	it("creates a chat with just the target contact and reports it ready via onChatReady", async () => {
		const contact = mockContact()
		const chat = mockChat()
		createChatOp.mockResolvedValueOnce(chat)
		const onChatReady = vi.fn()

		const outcome = await messageContact(contact, { onChatReady })

		expect(outcome).toEqual({ status: "success" })
		expect(createChatOp).toHaveBeenCalledExactlyOnceWith([contact])
		expect(onChatReady).toHaveBeenCalledExactlyOnceWith(chat)
	})

	it("never calls onChatReady when the create op rejects, and returns the error outcome", async () => {
		const contact = mockContact()
		const dto = sdkDto("Forbidden")
		createChatOp.mockRejectedValueOnce(dto)
		const onChatReady = vi.fn()

		const outcome = await messageContact(contact, { onChatReady })

		expect(outcome).toEqual({ status: "error", dto })
		expect(onChatReady).not.toHaveBeenCalled()
	})

	it("works with no options passed at all (onChatReady is optional)", async () => {
		const contact = mockContact()
		createChatOp.mockResolvedValueOnce(mockChat())

		await expect(messageContact(contact)).resolves.toEqual({ status: "success" })
	})
})

describe("runBulkOutcomes over contact helpers", () => {
	it("composes with a real helper end-to-end: bulk-denying a subset removes exactly those from incoming", async () => {
		const keep = mockIncoming({ uuid: testUuid("keep") })
		const denyA = mockIncoming({ uuid: testUuid("deny-a") })
		const denyB = mockIncoming({ uuid: testUuid("deny-b") })
		seedRequests({ incoming: [keep, denyA, denyB] })
		denyContactRequest.mockResolvedValue(undefined)

		const result = await runBulkOutcomes([denyA, denyB], item => denyRequest(item.uuid))

		expect(result.succeeded).toEqual([denyA, denyB])
		expect(testQueryClient.getQueryData<{ incoming: ContactRequestIn[] }>(CONTACT_REQUESTS_QUERY_KEY)?.incoming).toEqual([keep])
	})
})

describe("toggleParticipantBlocked", () => {
	it("blocks by email when the participant is not blocked", async () => {
		seedContacts({ contacts: [], blocked: [] })
		blockContact.mockResolvedValueOnce(testUuid("new-blocked"))

		const toggled = toggleParticipantBlocked({ email: "peer@x.io", userId: 7n, nickName: undefined, avatar: undefined }, [], false)

		expect(toggled).not.toBe("stale")
		expect(await toggled).toEqual({ status: "success" })
		expect(blockContact).toHaveBeenCalledExactlyOnceWith("peer@x.io")
		expect(unblockContact).not.toHaveBeenCalled()
	})

	it("unblocks by the blocked record's uuid, matched on userId", async () => {
		const blocked = mockBlockedContact({ userId: 7n })
		seedContacts({ blocked: [blocked] })
		unblockContact.mockResolvedValueOnce(undefined)
		getContacts.mockResolvedValueOnce([])

		expect(await toggleParticipantBlocked({ email: "peer@x.io", userId: 7n }, [blocked], true)).toEqual({ status: "success" })
		expect(unblockContact).toHaveBeenCalledExactlyOnceWith(blocked.uuid)
	})

	it("returns stale synchronously, starting no op, when the blocked record is gone", () => {
		expect(toggleParticipantBlocked({ email: "peer@x.io", userId: 7n }, [mockBlockedContact({ userId: 8n })], true)).toBe("stale")
		expect(toggleParticipantBlocked({ email: "peer@x.io", userId: 7n }, undefined, true)).toBe("stale")
		expect(unblockContact).not.toHaveBeenCalled()
		expect(blockContact).not.toHaveBeenCalled()
	})
})
