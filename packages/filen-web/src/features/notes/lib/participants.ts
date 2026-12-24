import type { Contact, Note, NoteParticipant } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { replaceOrAppend } from "@/queries/patch"
import { notesQueryMerge, notesQueryUpdate, notesQueryFind } from "@/features/notes/queries/notes"
import { attemptOp, type ActionOutcome } from "@/lib/actions/outcome"
import { contactsNotIn } from "@/features/contacts/components/contactsList.logic"

export type { ActionOutcome }

// Note-participant actions — the participants panel's counterpart to lib/tags.ts, same confirm-then-
// patch shape. Mirrors filen-mobile's notesParticipants.ts semantics exactly (this file's own doc
// comments name the mobile call each function ports).

// Idempotent, sequential add (mobile's addParticipants): every already-present contact is skipped
// up front; the remaining adds thread the PREVIOUS call's result note into the next, so the one cache
// write at the end keeps every new participant. A parallel Promise.all would each compute "base note +
// their own contact" off the same stale note and the last write would clobber the rest. Every add
// grants write, matching mobile's call site; permission changes go through setNoteParticipantPermission.
export async function addNoteParticipants(note: Note, contacts: readonly Contact[]): Promise<ActionOutcome<Note>> {
	const toAdd = contactsNotIn(contacts, note.participants)

	if (toAdd.length === 0) {
		return { status: "success", item: note }
	}

	let updated = note

	for (const contact of toAdd) {
		const outcome = await attemptOp(sdkApi.addNoteParticipant(updated, contact, true))

		if (outcome.status === "error") {
			// Keep the participants already added; a retry then skips them.
			if (updated !== note) {
				mergeAddedParticipants(note, updated)
			}

			return outcome
		}

		updated = outcome.item
	}

	return { status: "success", item: mergeAddedParticipants(note, updated) }
}

// Only the participants `updated` has over the caller's `note`: the live row may have gained or lost others since.
function mergeAddedParticipants(note: Note, updated: Note): Note {
	const added = updated.participants.filter(p => !note.participants.some(before => before.userId === p.userId))

	return notesQueryMerge(updated, current => ({
		...current,
		participants: added.reduce<NoteParticipant[]>(
			(participants, participant) => replaceOrAppend(participants, participant, p => p.userId === participant.userId),
			current.participants
		)
	}))
}

// Mobile's removeParticipant (owner removing someone else — self-removal stays the separate leaveNote
// flow in lib/actions.ts, never routed through here).
export async function removeNoteParticipant(note: Note, participant: NoteParticipant): Promise<ActionOutcome<Note>> {
	if (!note.participants.some(p => p.userId === participant.userId)) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.removeNoteParticipant(note, participant.userId))

	if (outcome.status === "error") {
		return outcome
	}

	return {
		status: "success",
		item: notesQueryMerge(outcome.item, current => ({
			...current,
			participants: current.participants.filter(p => p.userId !== participant.userId)
		}))
	}
}

// Mobile's setParticipantPermission. The SDK returns only the updated NoteParticipant (not the whole
// Note, unlike every other note-participant op) — patched onto the LIVE cache row's own participants
// array, never the closure-captured `note` argument (mobile's own comment on this exact call: rebuilding
// from a stale snapshot under concurrent toggles would have the last write revert every other
// in-flight change until the next full refetch).
export async function setNoteParticipantPermission(note: Note, participant: NoteParticipant, write: boolean): Promise<ActionOutcome<Note>> {
	if (participant.permissionsWrite === write) {
		return { status: "success", item: note }
	}

	const outcome = await attemptOp(sdkApi.setNoteParticipantPermission(note.uuid, participant, write))

	if (outcome.status === "error") {
		return outcome
	}

	const updatedParticipant = outcome.item

	notesQueryUpdate(prev =>
		prev.map(n =>
			n.uuid === note.uuid
				? { ...n, participants: n.participants.map(p => (p.userId === updatedParticipant.userId ? updatedParticipant : p)) }
				: n
		)
	)

	const patched = notesQueryFind(note.uuid)

	return {
		status: "success",
		item: patched ?? {
			...note,
			participants: note.participants.map(p => (p.userId === updatedParticipant.userId ? updatedParticipant : p))
		}
	}
}
