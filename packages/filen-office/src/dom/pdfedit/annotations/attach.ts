import type { PDFDocument, PDFObject } from "mupdf"
import { attachmentDisplayName, type PdfPoint } from "../../../core/pdfedit/annotations"
import { pdfDateString } from "../../../core/pdfedit/xfdf"
import type { PdfAuthored, PdfCreated } from "./create"
import { annotationId, finite, loadPage, PdfAnnotationError, stampCreated } from "./shared"

// Adding files to a document: to its EmbeddedFiles name tree (the document's attachments), or as a file attachment
// annotation at a spot of a page (ISO 32000-2 §7.11.4, §12.5.6.15).

// The longest name kept (UTF-16 code units).
const MAX_NAME = 255
const FALLBACK_NAME = "attachment"
// A file attachment's icon is drawn this size.
const ICON_SIDE = 20
const MIME = /^[a-z0-9!#$&^_.+-]{1,127}\/[a-z0-9!#$&^_.+-]{1,127}$/i

export interface PdfAttachedFile {
	readonly name: string
	readonly mime: string
	readonly bytes: Uint8Array
	// The file's own modification date (epoch milliseconds), when known.
	readonly modified?: number
}

// The name as embedded: without hidden or reordering characters, path separators taken as part of a path (the last
// part kept), at most MAX_NAME.
export function attachmentName(name: string): string {
	const last = name.split(/[/\\]/).pop() ?? ""
	const shown = attachmentDisplayName(last).slice(0, MAX_NAME).trim()

	return shown === "" ? FALLBACK_NAME : shown
}

function mimeOf(mime: string): string {
	return MIME.test(mime) ? mime.toLowerCase() : "application/octet-stream"
}

// The file specification of an embedded file (ISO 32000-2 §7.11.3, §7.11.4), made here rather than with MuPDF's
// addEmbeddedFile, which leaves a journal operation open (the next undo is refused).
function embed(document: PDFDocument, file: PdfAttachedFile, name: string, now: Date): PDFObject {
	if (file.bytes.byteLength === 0) throw new PdfAnnotationError("invalid", "empty file")

	const modified = file.modified !== undefined && Number.isFinite(file.modified) && file.modified > 0 ? file.modified : now.getTime()
	const params = document.newDictionary()

	params.put("Size", file.bytes.byteLength)
	params.put("CreationDate", document.newString(pdfDateString(now.getTime())))
	params.put("ModDate", document.newString(pdfDateString(modified)))

	const info = document.newDictionary()

	info.put("Type", document.newName("EmbeddedFile"))
	info.put("Subtype", document.newName(mimeOf(file.mime)))
	info.put("Params", params)

	const stream = document.addStream(file.bytes, info)
	const files = document.newDictionary()

	files.put("F", stream)
	files.put("UF", stream)

	const spec = document.newDictionary()

	spec.put("Type", document.newName("Filespec"))
	spec.put("F", document.newString(name))
	spec.put("UF", document.newString(name))
	spec.put("EF", files)

	return document.addObject(spec)
}

// A key of the EmbeddedFiles tree not yet taken: the name, else "name (2)", "name (3)", ...
function freeKey(document: PDFDocument, name: string): string {
	const taken = new Set(Object.keys(document.getEmbeddedFiles()))

	if (!taken.has(name)) return name

	const dot = name.lastIndexOf(".")
	const stem = dot > 0 ? name.slice(0, dot) : name
	const extension = dot > 0 ? name.slice(dot) : ""

	for (let number = 2; ; number++) {
		const candidate = `${stem} (${String(number)})${extension}`

		if (!taken.has(candidate)) return candidate
	}
}

// Embeds `file` as a document attachment; returns its key in the EmbeddedFiles tree.
export function addDocumentAttachment(document: PDFDocument, file: PdfAttachedFile, now: Date): string {
	const key = freeKey(document, attachmentName(file.name))

	document.insertEmbeddedFile(key, embed(document, file, key, now))

	return key
}

// Removes the document attachment `key`.
export function removeDocumentAttachment(document: PDFDocument, key: string): void {
	if (!Object.hasOwn(document.getEmbeddedFiles(), key)) throw new PdfAnnotationError("notFound", "no such attachment")

	document.deleteEmbeddedFile(key)
}

// A file attachment annotation (a paperclip icon) whose icon's top-left is `at`, carrying `file`; its note is the
// file's name.
export function addFileAttachment(document: PDFDocument, input: PdfAuthored & PdfAttachedFile & { readonly at: PdfPoint }): PdfCreated {
	const x = finite(input.at[0], "point")
	const y = finite(input.at[1], "point")
	const name = attachmentName(input.name)
	const spec = embed(document, input, name, input.now)
	const annotation = loadPage(document, input.page).createAnnotation("FileAttachment")

	annotation.setRect([x, y, x + ICON_SIDE, y + ICON_SIDE])
	annotation.setFileSpec(spec)
	annotation.setIcon("Paperclip")
	annotation.setContents(name)
	stampCreated(annotation, input.author, input.now)
	annotation.update()

	return { ref: { page: input.page, id: annotationId(annotation) }, pages: [input.page] }
}
