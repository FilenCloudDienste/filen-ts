import auth from "@/lib/auth"
import { NoteType } from "@filen/sdk-rs"
import { type Note } from "@/types"
import { wrapSdkNote } from "@/features/notes/utils"
import { noteContentQueryUpdate } from "@/features/notes/queries/useNoteContent.query"
import { createNotePreviewFromContentText, hashNoteContent } from "@filen/shared"
import { rememberNotePush } from "@/features/notes/pushEchoes"
import { notesQueryPatch } from "@/features/notes/queries/useNotesQuery"
import { toSignalOpts } from "@/lib/signals"

// What a type's content is written in. Plain text moves freely between text, markdown and code, but rich text and
// checklists are each a markup no other type's editor writes.
function contentKind(type: NoteType): "checklist" | "rich" | "other" {
	return type === NoteType.Checklist ? "checklist" : type === NoteType.Rich ? "rich" : "other"
}

export function notePreviewFor(type: NoteType, content: string): string {
	return createNotePreviewFromContentText(contentKind(type), content)
}

export async function getContent({ note, signal }: { note: Note; signal?: AbortSignal }) {
	const { authedSdkClient } = await auth.getSdkClients()

	return await authedSdkClient.getNoteContent(
		note,
		toSignalOpts(signal)
	)
}

// Patches the listed note with what a write of `sent` returned, unless the event of a later write, made elsewhere,
// already did: the response can land after it, and would bring the type and the preview it replaced back.
function patchWritten(sent: Note, written: Partial<Note> & Pick<Note, "editedTimestamp">): void {
	notesQueryPatch(sent.uuid, live =>
		live.editedTimestamp !== sent.editedTimestamp && live.editedTimestamp > written.editedTimestamp ? {} : written
	)
}

export async function setContent({
	note,
	content,
	signal,
	updateQuery,
	contentHash,
	contentType = note.noteType
}: {
	note: Note
	content: string
	signal?: AbortSignal
	updateQuery?: boolean
	// hashNoteContent(content), when the caller already has it
	contentHash?: string
	// The type the content was written under, when the note may have been retyped elsewhere since
	contentType?: NoteType
}) {
	const { authedSdkClient } = await auth.getSdkClients()

	// Before the push goes out: its socket echo can beat the response back, and must never read as an
	// edit made elsewhere.
	rememberNotePush(note.uuid, contentHash ?? hashNoteContent(content))

	// Content of another kind than the note's takes its own type along, in one write: under the note's type it
	// would be unreadable. The version it replaces stays in the note's history.
	const retype = contentKind(contentType) !== contentKind(note.noteType)

	const sent = note

	note = wrapSdkNote(
		retype
			? await authedSdkClient.setNoteType(
					// The SDK sends the note's own preview with a type change.
					{
						...note,
						preview: notePreviewFor(contentType, content)
					},
					contentType,
					content,
					toSignalOpts(signal)
				)
			: await authedSdkClient.setNoteContent(note, content, notePreviewFor(note.noteType, content), toSignalOpts(signal))
	)

	const { preview, editedTimestamp, lastEditorId, noteType } = note

	patchWritten(sent, {
		preview,
		editedTimestamp,
		lastEditorId,
		...(retype
			? {
					noteType
				}
			: {})
	})

	if (updateQuery) {
		noteContentQueryUpdate({
			params: {
				uuid: note.uuid
			},
			updater: content
		})
	}

	return note
}

export async function setType({
	note,
	type,
	signal,
	knownContent,
	knownContentHash
}: {
	note: Note
	type: NoteType
	signal?: AbortSignal
	knownContent?: string
	// hashNoteContent(knownContent), when the caller already has it
	knownContentHash?: string
}) {
	if (type === note.noteType) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	// A type change re-sends the content it was given, which echoes back like any content push.
	if (knownContent !== undefined) {
		rememberNotePush(note.uuid, knownContentHash ?? hashNoteContent(knownContent))
	}

	const sent = note

	note = wrapSdkNote(
		await authedSdkClient.setNoteType(
			note,
			type,
			knownContent,
			toSignalOpts(signal)
		)
	)

	const { noteType, editedTimestamp, lastEditorId } = note

	patchWritten(sent, {
		noteType,
		editedTimestamp,
		lastEditorId
	})

	return note
}

export async function setTitle({ note, newTitle, signal }: { note: Note; newTitle: string; signal?: AbortSignal }) {
	if (newTitle === note.title || newTitle.trim().length === 0) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.setNoteTitle(
			note,
			newTitle,
			toSignalOpts(signal)
		)
	)

	const { title } = note

	notesQueryPatch(note.uuid, () => ({
		title
	}))

	return note
}
