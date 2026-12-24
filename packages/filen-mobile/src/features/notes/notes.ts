import auth from "@/lib/auth"
import i18n from "@/lib/i18n"
import logger from "@/lib/logger"
import { NoteType } from "@filen/sdk-rs"
import { type Note, type NoteTag } from "@/types"
import { noteExportFileName, wrapSdkNote } from "@/features/notes/utils"
import { notesQueryUpdate } from "@/features/notes/queries/useNotesQuery"
import { noteContentQueryUpdate } from "@/features/notes/queries/useNoteContent.query"
import { exceedsNoteContentLimit, hashNoteContent, MAX_NOTE_CONTENT_BYTES, run, sanitizeFileName } from "@filen/shared"
import { writeTmpFile } from "@/lib/tmp"
import * as FileSystem from "expo-file-system"
import { addTag, removeTag, createTag, renameTag, deleteTag, favoriteTag } from "@/features/notes/notesTags"
import { leave, removeParticipant, addParticipant, addParticipants, setParticipantPermission } from "@/features/notes/notesParticipants"
import { getContent, setContent, setType, setTitle } from "@/features/notes/notesContent"
import { setPinned, setFavorited, archive, restore, restoreFromHistory, trash, deleteNote } from "@/features/notes/notesLifecycle"
import { toSignalOpts } from "@/lib/signals"

// Text is at least a quarter of its file's size in UTF-8 (UTF-32 ASCII, after a 4-byte mark): a file past this
// cannot fit, whatever its encoding.
const MAX_IMPORT_FILE_BYTES = MAX_NOTE_CONTENT_BYTES * 4 + 4

// Removes a note whose first writes failed. Best effort, and without the caller's signal, which may be what
// failed them. A note that cannot be deleted stays listed: it exists on the server.
async function discardPartialNote(note: Note): Promise<void> {
	const result = await run(async () => {
		await deleteNote({ note: await trash({ note }) })
	})

	if (!result.success) {
		logger.warn("notes", "could not delete a partially created note", { error: result.error, noteUuid: note.uuid })
	}
}

const notes = {
	addTag,
	removeTag,
	createTag,
	renameTag,
	deleteTag,
	favoriteTag,
	leave,
	removeParticipant,
	addParticipant,
	addParticipants,
	setParticipantPermission,
	getContent,
	setContent,
	setType,
	setTitle,
	setPinned,
	setFavorited,
	archive,
	restore,
	restoreFromHistory,
	trash,
	delete: deleteNote,

	async duplicate({ note, signal }: { note: Note; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()
		const sdkResult = await authedSdkClient.duplicateNote(
			note,
			toSignalOpts(signal)
		)

		const original = wrapSdkNote(sdkResult.original)
		const duplicated = wrapSdkNote(sdkResult.duplicated)

		notesQueryUpdate({
			updater: prev => [
				...prev.filter(n => n.uuid !== original.uuid && n.uuid !== duplicated.uuid),
				// The SDK's copy is the snapshot it was given; the listed note may be newer.
				prev.find(n => n.uuid === original.uuid) ?? original,
				duplicated
			]
		})

		return {
			original,
			duplicated
		}
	},

	async export({ note, signal }: { note: Note; signal?: AbortSignal }) {
		if (note.undecryptable) {
			throw new Error("Cannot export an undecryptable note")
		}

		const content = await this.getContent({
			note,
			signal
		})

		if (content === undefined) {
			throw new Error(i18n.t("cannot_decrypt_toast"))
		}

		const exportName = noteExportFileName(note)

		return {
			...(await writeTmpFile(sanitizeFileName(exportName.fileName), content)),
			// Share MIME matching the typed extension (#83) — callers pass it to the share sheet.
			mimeType: exportName.mimeType
		}
	},

	async exportMultiple({ signal, notes }: { signal?: AbortSignal; notes: Note[] }) {
		const exportable = notes.filter(n => !n.undecryptable)

		if (exportable.length === 0) {
			throw new Error("No exportable notes provided")
		}

		const { default: JSZip } = await import("jszip")
		const zip = new JSZip()

		await Promise.all(
			exportable.map(async note => {
				const content = await this.getContent({
					note,
					signal
				})

				if (content === undefined) {
					logger.warn("notes-export", "exportMultiple: getContent returned undefined for note; skipping", { noteUuid: note.uuid })

					return
				}

				const sanitizedFileName = sanitizeFileName(
					noteExportFileName(note, {
						includeUuidSuffix: true
					}).fileName
				)

				zip.file(sanitizedFileName, content)
			})
		)

		if (Object.keys(zip.files).length === 0) {
			throw new Error(i18n.t("cannot_decrypt_toast"))
		}

		const buffer = await zip.generateAsync({ type: "uint8array" })

		return {
			...(await writeTmpFile(sanitizeFileName(`notes_export_${Date.now()}.zip`), buffer)),
			mimeType: "application/zip"
		}
	},

	async createWithOptionalTag({
		title,
		type,
		tag,
		signal,
		content
	}: {
		title: string
		type: NoteType
		tag?: NoteTag
		signal?: AbortSignal
		content?: string
	}): Promise<Note> {
		const note = await this.create({
			title,
			content: content ?? "",
			type,
			signal
		})

		if (tag) {
			return await this.addTag({
				note,
				tag,
				signal
			})
		}

		return note
	},

	async importFromFile({
		uri,
		title,
		type,
		tag,
		signal
	}: {
		uri: string
		title: string
		type: NoteType
		// Importing from a tag-filtered screen attaches that screen's tag, so the imported note lands
		// in the list being viewed.
		tag?: NoteTag
		signal?: AbortSignal
	}): Promise<Note> {
		const file = new FileSystem.File(uri)

		if (!file.exists || file.size === 0) {
			throw new Error("Import file not found or empty")
		}

		if (file.size > MAX_IMPORT_FILE_BYTES) {
			throw new Error(i18n.t("import_file_too_large"))
		}

		const content = await file.text()

		if (exceedsNoteContentLimit(content)) {
			throw new Error(i18n.t("import_file_too_large"))
		}

		return await this.createWithOptionalTag({
			title,
			type,
			tag,
			signal,
			content
		})
	},

	async create({ title, content, type, signal }: { title: string; content: string; type: NoteType; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()
		let note = wrapSdkNote(
			await authedSdkClient.createNote(
				title,
				toSignalOpts(signal)
			)
		)

		// Listed before the follow-up writes: their socket echoes (New, ContentEdited) can arrive
		// before those writes resolve, and the handlers look the note up in this list.
		notesQueryUpdate({
			updater: prev => [...prev.filter(n => n.uuid !== note.uuid), note]
		})

		const contentHash = hashNoteContent(content)

		try {
			note = await this.setType({
				note,
				type,
				signal,
				knownContent: content,
				knownContentHash: contentHash
			})

			if (content === "") {
				// The server created the note with this content.
				noteContentQueryUpdate({
					params: {
						uuid: note.uuid
					},
					updater: content
				})
			} else {
				note = await this.setContent({
					note,
					content,
					signal,
					updateQuery: true,
					contentHash
				})
			}
		} catch (e) {
			await discardPartialNote(note)

			throw e
		}

		notesQueryUpdate({
			updater: prev => [...prev.filter(n => n.uuid !== note.uuid), note]
		})

		return note
	}
}

export default notes
