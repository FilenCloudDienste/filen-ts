import type { PdfAttachmentInfo } from "@filen/office/core/pdfedit/annotations"
import { PDF_ATTACHMENT_MAX_BYTES } from "@filen/office/dom/pdfedit"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import { attachmentFileName } from "@/features/pdf/annotations/annotationTools.logic"
import type { PdfAnnotationStore, PdfAttachPlacement } from "@/features/pdf/annotations/annotationStore"
import type { PdfToolContext } from "@/features/pdf/tools/registry"
import { downloadBlob } from "@/lib/downloadBlob"
import { i18n } from "@/lib/i18n"
import { log } from "@/lib/log"
import { toast } from "sonner"

// A PDF's attachments leave it only as downloads: their bytes typed application/octet-stream whatever they claim to
// be, so the browser saves them and never opens them inline. Files are added to it as the document's attachments or as
// file attachment annotations on a page.

// The entry of `list` for `source`. An annotation is looked for on its page first, then by its object number alone (its
// page may have moved since `source` was taken). One written directly in its page has no number (0): its page and its
// place there tell it from the others.
function entryOf(list: readonly PdfAttachmentInfo[], source: PdfAttachmentInfo["source"]): PdfAttachmentInfo | undefined {
	if (source.kind === "document") return list.find(entry => entry.source.kind === "document" && entry.source.key === source.key)

	const { inline } = source
	const { page, id } = source.ref
	const numbered = list.filter(
		entry => entry.source.kind === "annotation" && entry.source.ref.id === id && entry.source.inline === inline
	)

	return (
		numbered.find(entry => entry.source.kind === "annotation" && entry.source.ref.page === page) ?? (id === 0 ? undefined : numbered[0])
	)
}

// Downloads the attachment `source` under the name the document gives it; false when it is gone or empty.
export async function downloadAttachment(session: PdfEditSessionModel, source: PdfAttachmentInfo["source"]): Promise<boolean> {
	const [bytes, list] = await Promise.all([session.engine.call("attachment", { source }), session.engine.call("attachments", {})])

	if (bytes === null) return false

	const name = entryOf(list, source)?.name ?? "attachment"

	// The engine transferred its own copy: viewed as it is, not copied again.
	const owned = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes.slice()

	downloadBlob(attachmentFileName(name), new Blob([owned], { type: "application/octet-stream" }))

	return true
}

export interface AttachmentWords {
	// The download failed (logged).
	readonly failed: string
	// The attachment is gone or empty.
	readonly missing: string
}

// downloadAttachment from a button: every way it does not download is told (and an error logged); never rejects.
export function downloadAttachmentTold(
	session: PdfEditSessionModel,
	source: PdfAttachmentInfo["source"],
	words: AttachmentWords
): Promise<void> {
	return downloadAttachment(session, source).then(
		downloaded => {
			if (!downloaded) toast.error(words.missing)
		},
		(error: unknown) => {
			log.error("pdf", "attachment not downloaded", { error })
			toast.error(words.failed)
		}
	)
}

interface AttachedFile {
	readonly name: string
	readonly mime: string
	readonly bytes: Uint8Array<ArrayBuffer>
	readonly modified?: number
}

// A file chosen to attach, read whole; null (told) when it is too large or unreadable.
async function readAttached(file: File): Promise<AttachedFile | null> {
	if (file.size === 0 || file.size > PDF_ATTACHMENT_MAX_BYTES) {
		toast.error(i18n.t(file.size === 0 ? "preview:previewPdfAnnotAttachEmpty" : "preview:previewPdfAnnotAttachTooLarge"))

		return null
	}

	try {
		const bytes = new Uint8Array(await file.arrayBuffer())

		return { name: file.name, mime: file.type, bytes, ...(file.lastModified > 0 ? { modified: file.lastModified } : {}) }
	} catch (error) {
		log.warn("pdf", "file to attach not read", { error })
		toast.error(i18n.t("preview:previewPdfAnnotAttachFailed"))

		return null
	}
}

// Embeds `file` as one of the document's attachments (one command).
export async function attachToDocument(context: PdfToolContext, file: File): Promise<void> {
	const attached = await readAttached(file)

	if (attached === null) return

	// The bytes move to the engine, never copied.
	context.edit(session => session.dispatch("annotations.attach", attached, undefined, [attached.bytes.buffer]))
}

// A file attachment annotation for `file` where it was wanted, selected once made; the tool goes back to selection.
export async function placeAttachment(
	context: PdfToolContext,
	store: PdfAnnotationStore,
	wanted: PdfAttachPlacement,
	file: File
): Promise<void> {
	store.wantAttachment(null)

	const attached = await readAttached(file)

	if (attached === null) return

	const author = await store.author()

	if (author === null) return

	context.edit(async session => {
		const result = await session.dispatch(
			"annotations.fileAttachment",
			{ ...attached, page: wanted.page, at: wanted.at, author },
			undefined,
			[attached.bytes.buffer]
		)

		if (result.created !== undefined) store.selectRef(result.created)

		return result
	})
	context.finish()
}

// Removes an attachment: a document attachment from the document, a file attachment annotation from its page.
export function removeAttachment(context: PdfToolContext, source: PdfAttachmentInfo["source"]): void {
	context.edit(session =>
		source.kind === "document"
			? session.dispatch("annotations.detach", { key: source.key })
			: session.dispatch("annotations.delete", source.ref)
	)
}
