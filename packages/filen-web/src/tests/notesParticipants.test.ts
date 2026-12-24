import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import { mockNote, mockNoteParticipant } from "@/tests/fixtures/notes"

const { addNoteParticipantOp, removeNoteParticipantOp, setNoteParticipantPermissionOp } = vi.hoisted(() => ({
	addNoteParticipantOp: vi.fn(),
	removeNoteParticipantOp: vi.fn(),
	setNoteParticipantPermissionOp: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		addNoteParticipant: addNoteParticipantOp,
		removeNoteParticipant: removeNoteParticipantOp,
		setNoteParticipantPermission: setNoteParticipantPermissionOp
	}
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { NOTES_QUERY_KEY, notesQueryGet } from "@/features/notes/queries/notes"
import { addNoteParticipants, removeNoteParticipant, setNoteParticipantPermission } from "@/features/notes/lib/participants"
import { participantRows } from "@/features/notes/components/noteParticipantsPanel.logic"
import { deriveBlockedUsers } from "@filen/shared"
import { mockPlainContact } from "@/tests/support/contactFixtures"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
})

describe("addNoteParticipants — sequential ordering", () => {
	it("is a no-op (no worker call) when every contact is already a participant", async () => {
		const existing = mockNoteParticipant({ userId: 5n })
		const note = mockNote({ participants: [existing] })
		const contact = mockPlainContact({ userId: 5n })

		const outcome = await addNoteParticipants(note, [contact])

		expect(outcome).toEqual({ status: "success", item: note })
		expect(addNoteParticipantOp).not.toHaveBeenCalled()
	})

	it("threads each add through the PREVIOUS call's returned note, in list order", async () => {
		const note = mockNote({ participants: [] })
		const contactA = mockPlainContact({ userId: 10n, email: "a@x.io" })
		const contactB = mockPlainContact({ userId: 20n, email: "b@x.io" })

		const afterA = mockNote({ participants: [mockNoteParticipant({ userId: 10n, email: "a@x.io" })] })
		const afterB = mockNote({
			participants: [mockNoteParticipant({ userId: 10n, email: "a@x.io" }), mockNoteParticipant({ userId: 20n, email: "b@x.io" })]
		})

		addNoteParticipantOp.mockResolvedValueOnce(afterA)
		addNoteParticipantOp.mockResolvedValueOnce(afterB)

		const outcome = await addNoteParticipants(note, [contactA, contactB])

		// Call 1: the ORIGINAL note. Call 2: call 1's OWN result, not the original — proves the loop
		// threads state forward instead of each add starting from the same stale base (mobile's own
		// addParticipants rationale: a parallel Promise.all would have the last write clobber the rest).
		expect(addNoteParticipantOp).toHaveBeenNthCalledWith(1, note, contactA, true)
		expect(addNoteParticipantOp).toHaveBeenNthCalledWith(2, afterA, contactB, true)
		expect(outcome).toEqual({ status: "success", item: afterB })
		expect(notesQueryGet()).toEqual([afterB])
	})

	it("skips only the already-present contacts, still adding the rest", async () => {
		const existing = mockNoteParticipant({ userId: 5n })
		const note = mockNote({ participants: [existing] })
		const already = mockPlainContact({ userId: 5n })
		const fresh = mockPlainContact({ userId: 6n })
		const afterFresh = mockNote({ participants: [existing, mockNoteParticipant({ userId: 6n })] })

		addNoteParticipantOp.mockResolvedValueOnce(afterFresh)

		const outcome = await addNoteParticipants(note, [already, fresh])

		expect(addNoteParticipantOp).toHaveBeenCalledExactlyOnceWith(note, fresh, true)
		expect(outcome).toEqual({ status: "success", item: afterFresh })
	})

	it("returns an error outcome on rejection, without patching the cache", async () => {
		const note = mockNote({ participants: [] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		addNoteParticipantOp.mockRejectedValueOnce(new Error("fail"))

		const outcome = await addNoteParticipants(note, [mockPlainContact()])

		expect(outcome.status).toBe("error")
		expect(notesQueryGet()).toEqual([note])
	})
})

describe("addNoteParticipants — partial failure", () => {
	it("upserts the participants added before the failure, then returns the error", async () => {
		const note = mockNote({ participants: [] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [note])
		const afterA = mockNote({ participants: [mockNoteParticipant({ userId: 10n })] })
		addNoteParticipantOp.mockResolvedValueOnce(afterA)
		addNoteParticipantOp.mockRejectedValueOnce(new Error("fail"))

		const outcome = await addNoteParticipants(note, [mockPlainContact({ userId: 10n }), mockPlainContact({ userId: 20n })])

		expect(outcome.status).toBe("error")
		expect(notesQueryGet()).toEqual([afterA])
	})
})

describe("removeNoteParticipant", () => {
	it("is a no-op (no worker call) when the participant isn't on the note", async () => {
		const note = mockNote({ participants: [] })

		const outcome = await removeNoteParticipant(note, mockNoteParticipant({ userId: 2n }))

		expect(outcome).toEqual({ status: "success", item: note })
		expect(removeNoteParticipantOp).not.toHaveBeenCalled()
	})

	it("removes and upserts the resulting note", async () => {
		const participant = mockNoteParticipant({ userId: 5n })
		const note = mockNote({ participants: [participant] })
		const updated = mockNote({ participants: [] })
		removeNoteParticipantOp.mockResolvedValueOnce(updated)

		const outcome = await removeNoteParticipant(note, participant)

		expect(removeNoteParticipantOp).toHaveBeenCalledExactlyOnceWith(note, 5n)
		expect(outcome).toEqual({ status: "success", item: updated })
		expect(notesQueryGet()).toEqual([updated])
	})
})

describe("add / remove — a row that changed while the request ran", () => {
	const present = mockNoteParticipant({ userId: 5n })
	const added = mockNoteParticipant({ userId: 10n })
	const elsewhere = mockNoteParticipant({ userId: 7n })

	it("adds only the new participant, on success and on a partial failure", async () => {
		const note = mockNote({ participants: [present] })
		const live = { ...note, pinned: true, participants: [present, elsewhere] }
		const expected = [{ ...live, participants: [present, elsewhere, added] }]
		const contact = mockPlainContact({ userId: 10n })
		addNoteParticipantOp.mockResolvedValueOnce({ ...note, participants: [present, added] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [live])

		await expect(addNoteParticipants(note, [contact])).resolves.toEqual({ status: "success", item: expected[0] })
		expect(notesQueryGet()).toEqual(expected)

		addNoteParticipantOp.mockResolvedValueOnce({ ...note, participants: [present, added] })
		addNoteParticipantOp.mockRejectedValueOnce(new Error("fail"))
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [live])

		expect((await addNoteParticipants(note, [contact, mockPlainContact({ userId: 20n })])).status).toBe("error")
		expect(notesQueryGet()).toEqual(expected)
	})

	it("removes only the one participant", async () => {
		const note = mockNote({ participants: [present, added] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [{ ...note, pinned: true, participants: [present, added, elsewhere] }])
		removeNoteParticipantOp.mockResolvedValueOnce({ ...note, participants: [present] })

		await removeNoteParticipant(note, added)

		expect(notesQueryGet()).toEqual([{ ...note, pinned: true, participants: [present, elsewhere] }])
	})
})

describe("setNoteParticipantPermission — patches the LIVE cache row, not a stale snapshot", () => {
	it("no-ops when the requested permission already matches", async () => {
		const participant = mockNoteParticipant({ userId: 2n, permissionsWrite: true })
		const note = mockNote({ participants: [participant] })

		const outcome = await setNoteParticipantPermission(note, participant, true)

		expect(outcome).toEqual({ status: "success", item: note })
		expect(setNoteParticipantPermissionOp).not.toHaveBeenCalled()
	})

	it("patches onto whatever the cache holds NOW, even if it moved since the caller's own snapshot", async () => {
		const participant = mockNoteParticipant({ userId: 5n, permissionsWrite: false })
		const staleNote = mockNote({ participants: [participant] })
		// The cache has since gained an UNRELATED second participant this caller's own `note` argument
		// doesn't know about — a naive patch built off the stale argument would silently drop them.
		const otherParticipant = mockNoteParticipant({ userId: 6n })
		const liveNote = mockNote({ participants: [participant, otherParticipant] })
		testQueryClient.setQueryData(NOTES_QUERY_KEY, [liveNote])

		const updatedParticipant = { ...participant, permissionsWrite: true }
		setNoteParticipantPermissionOp.mockResolvedValueOnce(updatedParticipant)

		const outcome = await setNoteParticipantPermission(staleNote, participant, true)

		expect(setNoteParticipantPermissionOp).toHaveBeenCalledExactlyOnceWith(staleNote.uuid, participant, true)
		expect(outcome.status).toBe("success")
		expect(notesQueryGet()).toEqual([{ ...liveNote, participants: [updatedParticipant, otherParticipant] }])
	})
})

describe("participantRows — self row, ordering, and owner/participant view gating", () => {
	const owner = mockNoteParticipant({ userId: 1n, isOwner: true })
	const participantA = mockNoteParticipant({ userId: 2n, isOwner: false })
	const participantB = mockNoteParticipant({ userId: 3n, isOwner: false })
	const note = mockNote({ ownerId: 1n, participants: [participantA, owner, participantB] })

	it("lists the viewer's own row first, flagged as theirs", () => {
		const rows = participantRows(note, 2n, false)

		expect(rows.map(r => r.participant.userId)).toEqual([2n, 1n, 3n])
		expect(rows.map(r => r.isSelf)).toEqual([true, false, false])
	})

	it("a solo-owner note lists the owner's own row alone", () => {
		const rows = participantRows(mockNote({ ownerId: 1n, participants: [owner] }), 1n, true)

		expect(rows.map(r => [r.participant.userId, r.isSelf, r.canManage])).toEqual([[1n, true, false]])
	})

	it("sorts the owner's row right after the viewer's", () => {
		expect(participantRows(note, 3n, false).map(r => r.participant.userId)).toEqual([3n, 1n, 2n])
	})

	it("owner viewer: canManage on every other row, never on their own", () => {
		const rows = participantRows(note, 1n, true)

		expect(rows.map(r => r.participant.userId)).toEqual([1n, 2n, 3n])
		expect(rows.map(r => r.canManage)).toEqual([false, true, true])
	})

	it("participant viewer: canManage is false on every row, including the owner's", () => {
		const rows = participantRows(note, 2n, false)

		expect(rows.every(r => !r.canManage)).toBe(true)
	})

	it("blocked defaults to false when no blocked-users set is passed", () => {
		const rows = participantRows(note, 1n, true)

		expect(rows.every(r => !r.blocked)).toBe(true)
	})
})

describe("participantRows — blocked cross-reference", () => {
	const owner = mockNoteParticipant({ userId: 1n, isOwner: true })
	const blockedParticipant = mockNoteParticipant({ userId: 2n, isOwner: false, email: "blocked@x.io" })
	const regularParticipant = mockNoteParticipant({ userId: 3n, isOwner: false, email: "regular@x.io" })
	const note = mockNote({ ownerId: 1n, participants: [owner, blockedParticipant, regularParticipant] })

	it("flags only the row whose identity is in the blocked set — NOT gated by canManage/ownership", () => {
		const blocked = deriveBlockedUsers([{ userId: 2n, email: "blocked@x.io" }])

		// Non-owner viewer (canManage is false on every row here) still sees the correct blocked flags —
		// mobile parity: block/unblock is never gated on ownership.
		const rows = participantRows(note, 3n, false, blocked)

		expect(rows.find(r => r.participant.userId === 2n)?.blocked).toBe(true)
		expect(rows.find(r => r.participant.userId === 1n)?.blocked).toBe(false)
	})

	it("never flags the viewer's own row, even when their identity is in the set", () => {
		const blocked = deriveBlockedUsers([{ userId: 3n, email: "regular@x.io" }])

		expect(participantRows(note, 3n, false, blocked).find(r => r.isSelf)?.blocked).toBe(false)
	})
})
