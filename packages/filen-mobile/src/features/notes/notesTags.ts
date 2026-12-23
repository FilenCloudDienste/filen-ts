import auth from "@/lib/auth"
import { type Note, type NoteTag } from "@/types"
import { wrapSdkNote, wrapSdkNoteTag } from "@/features/notes/utils"
import { notesTagsQueryUpdate } from "@/features/notes/queries/useNotesTags.query"
import { notesQueryUpdate, notesQueryPatch } from "@/features/notes/queries/useNotesQuery"
import { toSignalOpts } from "@/lib/signals"

export async function addTag({ note, tag, signal }: { note: Note; tag: NoteTag; signal?: AbortSignal }) {
	if (note.tags.find(t => t.uuid === tag.uuid)) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const { note: modifiedNoteSdk, tag: addedTagSdk } = await authedSdkClient.addTagToNote(
		note,
		tag,
		toSignalOpts(signal)
	)

	const modifiedNote = wrapSdkNote(modifiedNoteSdk)

	const addedTag = wrapSdkNoteTag(addedTagSdk)

	notesQueryPatch(note.uuid, live => ({
		tags: [...live.tags.filter(t => t.uuid !== addedTag.uuid), addedTag]
	}))

	return modifiedNote
}

export async function removeTag({ note, tag, signal }: { note: Note; tag: NoteTag; signal?: AbortSignal }) {
	if (!note.tags.find(t => t.uuid === tag.uuid)) {
		return note
	}

	const { authedSdkClient } = await auth.getSdkClients()

	note = wrapSdkNote(
		await authedSdkClient.removeTagFromNote(
			note,
			tag,
			toSignalOpts(signal)
		)
	)

	notesQueryPatch(note.uuid, live => ({
		tags: live.tags.filter(t => t.uuid !== tag.uuid)
	}))

	return note
}

export async function createTag({ name, signal }: { name: string; signal?: AbortSignal }) {
	const { authedSdkClient } = await auth.getSdkClients()
	const tag = wrapSdkNoteTag(
		await authedSdkClient.createNoteTag(
			name,
			toSignalOpts(signal)
		)
	)

	notesTagsQueryUpdate({
		updater: prev => [...prev.filter(t => t.uuid !== tag.uuid), tag]
	})

	return tag
}

export async function renameTag({ tag, newName, signal }: { tag: NoteTag; newName: string; signal?: AbortSignal }) {
	if (newName === tag.name || newName.trim().length === 0) {
		return tag
	}

	const { authedSdkClient } = await auth.getSdkClients()

	tag = wrapSdkNoteTag(
		await authedSdkClient.renameNoteTag(
			tag,
			newName,
			toSignalOpts(signal)
		)
	)

	notesTagsQueryUpdate({
		updater: prev => prev.map(t => (t.uuid === tag.uuid ? tag : t))
	})

	return tag
}

export function stripTagFromNotes<T extends { tags: { uuid: string }[] }>(notes: T[], tagUuid: string): T[] {
	return notes.map(n =>
		n.tags.some(t => t.uuid === tagUuid)
			? {
					...n,
					tags: n.tags.filter(t => t.uuid !== tagUuid)
				}
			: n
	)
}

export async function deleteTag({ tag, signal }: { tag: NoteTag; signal?: AbortSignal }) {
	const { authedSdkClient } = await auth.getSdkClients()

	await authedSdkClient.deleteNoteTag(
		tag,
		toSignalOpts(signal)
	)

	notesTagsQueryUpdate({
		updater: prev => prev.filter(t => t.uuid !== tag.uuid)
	})

	notesQueryUpdate({
		updater: prev => stripTagFromNotes(prev, tag.uuid)
	})
}

export async function favoriteTag({ tag, signal, favorite }: { tag: NoteTag; signal?: AbortSignal; favorite: boolean }) {
	if (tag.favorite === favorite) {
		return tag
	}

	const { authedSdkClient } = await auth.getSdkClients()

	tag = wrapSdkNoteTag(
		await authedSdkClient.setNoteTagFavorited(
			tag,
			favorite,
			toSignalOpts(signal)
		)
	)

	notesTagsQueryUpdate({
		updater: prev => prev.map(t => (t.uuid === tag.uuid ? tag : t))
	})

	return tag
}
