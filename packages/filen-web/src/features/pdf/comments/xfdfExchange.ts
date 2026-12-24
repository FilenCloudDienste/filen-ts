import { XFDF_MAX_BYTES } from "@filen/office/core/pdfedit"
import { PdfEngineError, XFDF_EMPTY, XFDF_INVALID } from "@filen/office/dom/pdfedit"
import { pickFile } from "@/features/pdf/pages/pagesSurface.logic"
import { withPdfSession, type PdfToolContext } from "@/features/pdf/tools/registry"
import { downloadBlob } from "@/lib/downloadBlob"
import { i18n } from "@/lib/i18n"
import { log } from "@/lib/log"
import { toast } from "sonner"

// Comments exchanged with other PDF editors as XFDF files: every comment exported to a file named after the PDF, and a
// file's comments imported as one undoable change.

export const XFDF_ACCEPT = ".xfdf,application/vnd.adobe.xfdf"
const XFDF_TYPE = "application/vnd.adobe.xfdf"

// "report.pdf" → "report.xfdf".
export function xfdfFileName(pdfName: string): string {
	const stem = pdfName.replace(/\.pdf$/i, "").trim()

	return `${stem === "" ? "comments" : stem}.xfdf`
}

export async function exportComments(context: PdfToolContext): Promise<void> {
	try {
		const xfdf = await withPdfSession(context, session => session.engine.call("exportXfdf", { href: context.host.fileName }), "read")

		downloadBlob(xfdfFileName(context.host.fileName), new Blob([xfdf], { type: XFDF_TYPE }))
	} catch (error) {
		log.error("pdf", "comments not exported", { error })
		toast.error(i18n.t("preview:previewPdfCommentsExportFailed"))
	}
}

// A chosen file's bytes; null (told) when it is too large or unreadable. The editor reads them, so a UTF-16 file
// imports too.
async function readXfdf(file: File): Promise<Uint8Array<ArrayBuffer> | null> {
	if (file.size > XFDF_MAX_BYTES) {
		toast.error(i18n.t("preview:previewPdfCommentsImportInvalid"))

		return null
	}

	try {
		return new Uint8Array(await file.arrayBuffer())
	} catch (error) {
		log.warn("pdf", "comments file not read", { error })
		toast.error(i18n.t("preview:previewPdfCommentsImportInvalid"))

		return null
	}
}

// Tells why the editor refused the file itself (not XFDF, or no comments); false for any other failure.
function toldRefusal(error: unknown): boolean {
	if (!(error instanceof PdfEngineError) || error.failure !== "badRequest") return false

	if (error.message === XFDF_INVALID) toast.error(i18n.t("preview:previewPdfCommentsImportInvalid"))
	else if (error.message === XFDF_EMPTY) toast.info(i18n.t("preview:previewPdfCommentsImportEmpty"))
	else return false

	return true
}

// Asks for an XFDF file (from a click) and imports its comments; comments already in the document are not added again.
export function importComments(context: PdfToolContext): void {
	pickFile(XFDF_ACCEPT, file => {
		void readXfdf(file).then(xfdf => {
			if (xfdf === null) return

			context.edit(async session => {
				try {
					// Text boxes whose text a standard face cannot show are laid out in embedded fonts first; the bytes move to
					// the engine when none is.
					const result = await session.dispatchText("annotations.importXfdf", { xfdf }, [xfdf.buffer])

					if (result.pages.length === 0) toast.info(i18n.t("preview:previewPdfCommentsImportNothingNew"))
					else toast.success(i18n.t("preview:previewPdfCommentsImported"))

					return result
				} catch (error) {
					if (!toldRefusal(error)) throw error

					return null
				}
			})
		})
	})
}
