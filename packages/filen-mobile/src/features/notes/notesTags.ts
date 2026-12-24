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

	patchCachedTag(tag.uuid, {
		name: tag.name,
		undecryptable: tag.undecryptable,
		editedTimestamp: tag.editedTimestamp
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

// Notes carry their own copy of each tag. A note without this one keeps its reference, so its row does not re-render.
export function patchTagInNotes<T extends { tags: { uuid: string }[] }>(
	notes: T[],
	tagUuid: string,
	patch: Partial<T["tags"][number]>
): T[] {
	return notes.map(n =>
		n.tags.some(t => t.uuid === tagUuid)
			? {
					...n,
					tags: patchTag(n.tags, tagUuid, patch)
				}
			: n
	)
}

function patchTag<T extends { uuid: string }>(tags: T[], tagUuid: string, patch: Partial<T>): T[] {
	return tags.map(t =>
		t.uuid === tagUuid
			? {
					...t,
					...patch
				}
			: t
	)
}

// Only the written fields: the SDK answers with the tag it was given, which may be older than the cached one.
function patchCachedTag(tagUuid: string, patch: Partial<NoteTag>): void {
	notesTagsQueryUpdate({
		updater: prev => patchTag(prev, tagUuid, patch)
	})

	notesQueryUpdate({
		updater: prev => patchTagInNotes(prev, tagUuid, patch),
		onlyCached: true
	})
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
		updater: prev => stripTagFromNotes(prev, tag.uuid),
		onlyCached: true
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

	patchCachedTag(tag.uuid, {
		favorite: tag.favorite,
		editedTimestamp: tag.editedTimestamp
	})

	return tag
}
