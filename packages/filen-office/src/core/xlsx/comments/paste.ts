import { relativeTarget } from "../../opc/partNames"
import { SHEET_MAX_COLS, type SheetId, type SheetRefusal } from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import { parseXml } from "../../xml/index"
import type { XlsxDocument } from "../edit/document"
import { cellKeyOf } from "../edit/history"
import { newGuid } from "../edit/sheetCopy"
import { namespacesOf } from "../write/namespaces"
import { noteSized, threadsRefusal, threadTarget } from "../threaded/edit"
import {
	emptyThreaded,
	placeholderText,
	readMentions,
	readThreaded,
	replaceThreads,
	type CommentWrite,
	type ThreadedPart
} from "../threaded/threads"
import { noteTarget, writeSheetNotes } from "./edit"
import { removeNotes, type NoteWrite } from "./notes"
import { AnnotationWrites, COMMENTS_TYPE, freePartName, partFolder, THREADED_RELATIONSHIP, THREADED_TYPE, VML_TYPE } from "./parts"
import { annotationStore } from "./store"
import { showNoteShapes } from "./vml"

// Paste Special's comments: the notes and threaded comments of copied cells written on the cells they are pasted on,
// as Excel's "Comments and notes" pastes them. A cell takes a note or a thread, never both: what the cell held goes. A
// copied note keeps its author, text and whether it shows all the time; a copied thread its comments' people, times,
// text and mentions, under new ids, with its placeholder note. A cell pasted from one without either keeps its own.

export interface AnnotationPaste {
	readonly row: number
	readonly col: number
	// The copied cell, on the copy's sheet.
	readonly fromRow: number
	readonly fromCol: number
}

function unavailable(detail: string): { readonly refused: SheetRefusal } {
	return { refused: { reason: "notesUnavailable", detail } }
}

// The cells of a sheet holding a note or a threaded comment (none where they cannot be read, as pasteAnnotations then
// says).
export async function annotatedCells(document: XlsxDocument, sheet: SheetId): Promise<{ readonly row: number; readonly col: number }[]> {
	const store = annotationStore(document.workbook)

	try {
		await store.load(document, sheet)
	} catch {
		return []
	}

	const keys = new Set([...(store.commentsOf(sheet)?.notes.keys() ?? []), ...(store.threadedOf(sheet)?.threads.keys() ?? [])])

	return Array.from(keys, key => ({ row: Math.floor(key / SHEET_MAX_COLS), col: key % SHEET_MAX_COLS }))
}

export async function pasteAnnotations(
	document: XlsxDocument,
	sheet: SheetId,
	source: SheetId,
	cells: readonly AnnotationPaste[],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const workbook = document.workbook
	const store = annotationStore(workbook)

	try {
		await store.load(document, source)
		await document.ready(source)
	} catch (error) {
		return unavailable(error instanceof Error ? error.message : String(error))
	}

	const refusal = threadsRefusal(document, source)

	if (refusal !== null) return { refused: refusal }

	const notes = store.commentsOf(source)
	const threads = store.threadedOf(source)
	const sourceVml = store.vmlOf(source)
	const noteCopies: NoteWrite[] = []
	const threadCopies: { readonly cell: AnnotationPaste; readonly comments: readonly CommentWrite[] }[] = []

	for (const cell of cells) {
		const key = cellKeyOf(cell.fromRow, cell.fromCol)
		const thread = threads?.threads.get(key)

		if (thread !== undefined && threads !== null) {
			const root = newGuid()

			threadCopies.push({
				cell,
				comments: [thread.root, ...thread.replies].map((comment, k) => ({
					row: cell.row,
					col: cell.col,
					id: k === 0 ? root : newGuid(),
					parentId: k === 0 ? null : root,
					personId: comment.personId,
					date: comment.date,
					text: comment.text,
					done: k === 0 && comment.done,
					...(comment.mentions && { mentions: readMentions(threads, comment) })
				}))
			})

			continue
		}

		const note = notes?.notes.get(key)

		// A thread's placeholder is the thread's.
		if (note === undefined || (note.thread !== null && threads?.comments.has(note.thread.toUpperCase()) === true)) continue

		noteCopies.push({
			row: cell.row,
			col: cell.col,
			author: note.author,
			text: note.text,
			uid: newGuid(),
			shown: sourceVml?.notes.get(key)?.shown === true
		})
	}

	if (noteCopies.length === 0 && threadCopies.length === 0) return null

	const target = threadCopies.length > 0 ? await threadTarget(document, sheet) : await noteTarget(document, sheet)

	if ("refused" in target) return target

	const writes = new AnnotationWrites(workbook)
	const receiving = new Set<number>()

	for (const write of noteCopies) receiving.add(cellKeyOf(write.row, write.col))
	for (const { cell } of threadCopies) receiving.add(cellKeyOf(cell.row, cell.col))

	// The threads and notes the cells held go; their shapes stay for the notes taking their place.
	const held: ThreadedPart | null = store.threadedOf(sheet)
	const removed = new Set<string>()

	for (const { comment, key } of held?.comments.values() ?? [])
		if (comment.parentId === null && receiving.has(key)) removed.add(comment.id)

	const heldNotes = store.commentsOf(sheet)
	const commentsName = store.parts(sheet).comments
	const replaced = new Set<number>()

	for (const key of receiving) if (heldNotes?.notes.has(key) === true) replaced.add(key)

	if (heldNotes !== null && commentsName !== null && replaced.size > 0)
		writes.setPart(commentsName, COMMENTS_TYPE, removeNotes(heldNotes, replaced))

	const placeholders: NoteWrite[] = []

	if (threadCopies.length > 0 || removed.size > 0) {
		let name = store.parts(sheet).threaded
		let part = held

		if (name === null) {
			name = freePartName(workbook, n => `${partFolder(workbook)}threadedComments/threadedComment${String(n)}.xml`)
			writes.addRelationship(target.part, { type: THREADED_RELATIONSHIP, target: relativeTarget(target.part, name) })
			part = readThreaded(parseXml(emptyThreaded(namespacesOf(workbook.strict).main)))
		}

		if (part === null) {
			writes.undo()

			return unavailable("threaded comments")
		}

		writes.setPart(
			name,
			THREADED_TYPE,
			replaceThreads(
				part,
				removed,
				threadCopies.flatMap(copy => copy.comments)
			)
		)

		for (const { cell, comments } of threadCopies) {
			const root = comments[0]?.id ?? ""

			placeholders.push({
				row: cell.row,
				col: cell.col,
				author: `tc=${root}`,
				text: noteSized(placeholderText(comments.map(comment => comment.text))),
				uid: root,
				plain: true
			})
		}
	}

	if (!(await writeSheetNotes(document, target, [...noteCopies, ...placeholders], writes))) {
		writes.undo()

		return unavailable("legacy drawing")
	}

	// A shape the cell already had takes the copied note's visibility; a placeholder's shape is hidden, as Excel's. One
	// parse and one write of the drawing for all of them.
	const visibility = new Map<number, boolean>()
	let shown = false

	for (const write of [...noteCopies, ...placeholders]) {
		visibility.set(cellKeyOf(write.row, write.col), write.shown === true)
		shown ||= write.shown === true
	}

	const vml = store.vmlOf(sheet)
	const vmlName = store.parts(sheet).vml
	const bytes = vml === null || vmlName === null ? null : showNoteShapes(vml, visibility)

	if (vmlName !== null && bytes !== null) {
		writes.setPart(vmlName, VML_TYPE, bytes)
		shown = true
	}

	const report = (sink: SheetChangeSink): void => {
		for (const write of [...noteCopies, ...placeholders])
			sink.look(sheet, { startRow: write.row, startCol: write.col, endRow: write.row, endCol: write.col })

		if (shown) sink.layout(sheet)
	}

	report(changes)

	return writes.step(report)
}
