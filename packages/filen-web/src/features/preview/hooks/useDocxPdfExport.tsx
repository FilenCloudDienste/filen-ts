import { useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { PageRange } from "@filen/office/core/pdfedit/pageRanges"
import type { PdfProtection } from "@filen/office/core/pdfwrite"
import type { DocxMarkupFilter, DocxMarkupMode } from "@filen/office/dom/docx"
import { exportPdfProtection } from "@/features/office/lib/pdfExportProtection"
import { pdfPasswordAllowed } from "@/features/office/lib/pdfPassword"
import { DocxPasswordPrompt } from "@/features/preview/components/docxPasswordPrompt"
import { DocxPdfOptionsDialog } from "@/features/preview/components/docxPdfOptionsDialog"
import { usePreviewDownload } from "@/features/preview/lib/accessMode"
import { downloadDocxPdf, unlockForPdf, type DocxPdfSource } from "@/features/preview/lib/docxPdf"

export interface DocxPdfExportTarget {
	readonly fileName: string
	// What is exported: the viewer's file, or the editor's layout.
	readonly source: () => DocxPdfSource
	// A password-protected file as it is stored: its password is asked and checked before the export, and the
	// PDF is encrypted with it. A viewer exports the document that check unlocked; an editor its own layout.
	readonly encryptedFile?: Uint8Array | undefined
	// `encryptedFile` is a password-encrypted OpenDocument text file: its password is checked against the document
	// the docx worker holds (its smallest stream only), and an editor's layout or the held package is exported.
	readonly checkPassword?: ((password: string, signal: AbortSignal) => Promise<"accepted" | "wrong" | "aborted" | "failed">) | undefined
	// The document has tracked changes or comments: the review mode it is shown in now, which Download as PDF offers to
	// export as shown (the document showing markup) beside the final document.
	readonly markup?: (() => DocxMarkupMode) | undefined
	// What Show Markup shows of a file the export lays out again (undefined: everything; an editor's layout is
	// exported as it shows it).
	readonly markupFilter?: (() => DocxMarkupFilter | undefined) | undefined
}

// Download as ▸ PDF for a Word document: the menu's action, which asks which pages first, and the password prompt a
// protected document asks next (render `prompt` beside the menu). While Encrypt with password is on, the passwords and permissions chosen for
// the export are asked before anything else and encrypt the PDF instead of the document's password. Offered only where the preview offers the file's own Download (the
// overlay's rule: never in the trash, never for a file that may not be downloaded); `target` null: not at all.
export function useDocxPdfExport(target: DocxPdfExportTarget | null): {
	readonly onDownloadPdf: (() => void) | undefined
	readonly prompt: ReactNode
	// The PDF is encrypted with the file's password (no PDF/A).
	readonly pdfProtected: boolean
} {
	const { t } = useTranslation("preview")
	// The protection chosen for the export the prompt is asked for (undefined: the document's password), its pages and
	// the review mode it shows (undefined: the final document).
	const [asking, setAsking] = useState<{
		readonly protection: PdfProtection | undefined
		readonly pages: readonly PageRange[] | undefined
		readonly markup: DocxMarkupMode | undefined
		readonly markupFilter: DocxMarkupFilter | undefined
	} | null>(null)
	// The pages are being chosen.
	const [choosing, setChoosing] = useState(false)
	const download = usePreviewDownload()
	const encrypted = target?.encryptedFile

	const start = (pages: readonly PageRange[] | undefined, showMarkup: boolean): void => {
		if (target === null) return

		// The mode as it is when the export starts.
		const markup = showMarkup ? target.markup?.() : undefined
		const markupFilter = markup === undefined ? undefined : target.markupFilter?.()

		void exportPdfProtection().then(protection => {
			if (protection === null) return

			if (encrypted === undefined) {
				void downloadDocxPdf(target.source(), target.fileName, undefined, protection, pages, markup, markupFilter)
			} else {
				setAsking({ protection, pages, markup, markupFilter })
			}
		})
	}

	const onDownloadPdf =
		target !== null && download !== null
			? () => {
					setChoosing(true)
				}
			: undefined

	const options =
		choosing && target !== null ? (
			<DocxPdfOptionsDialog
				markup={target.markup !== undefined}
				onExport={start}
				onClose={() => {
					setChoosing(false)
				}}
			/>
		) : null

	const passwordPrompt =
		target === null || encrypted === undefined ? null : (
			<DocxPasswordPrompt
				open={asking !== null}
				title={t("previewOfficePdfPasswordTitle")}
				body={t("previewOfficePdfPasswordBody")}
				wrongMessage={t("previewOfficePdfPasswordWrong")}
				label={t("previewOfficePdfPasswordLabel")}
				submitLabel={t("previewOfficePdfPasswordSubmit")}
				progressLabel={t("previewOfficePdfPasswordChecking")}
				onOpenChange={open => {
					if (!open) setAsking(null)
				}}
				verify={async (password, signal) => {
					// The PDF is encrypted with this password: one it cannot take is refused before any work starts.
					if (!pdfPasswordAllowed(password)) {
						setAsking(null)
						toast.error(t("previewDocxPdfPasswordUnsupported"))

						return "aborted"
					}

					const checkPassword = target.checkPassword

					if (checkPassword !== undefined) {
						const verdict = await checkPassword(password, signal).catch(() => "failed" as const)

						if (verdict !== "accepted") {
							return verdict === "wrong" ? "wrong" : "aborted"
						}

						const source = target.source()

						if (signal.aborted || (source.kind !== "editor" && source.kind !== "held")) {
							return "aborted"
						}

						setAsking(null)
						void downloadDocxPdf(
							source,
							target.fileName,
							password,
							asking?.protection,
							asking?.pages,
							asking?.markup,
							asking?.markupFilter
						)

						return "accepted"
					}

					const unlocked = await unlockForPdf(encrypted, password, signal).catch(() => ({ verdict: "failed" as const }))

					if (unlocked.verdict !== "accepted") {
						return unlocked.verdict === "wrong" ? "wrong" : "aborted"
					}

					// Cancelled while the check finished: nothing is exported.
					if (signal.aborted) {
						unlocked.document.release()

						return "aborted"
					}

					// The prompt closes as the export starts (its toast shows the progress); one export per password.
					setAsking(null)

					const source = target.source()

					if (source.kind === "editor") {
						unlocked.document.release()
						void downloadDocxPdf(
							source,
							target.fileName,
							password,
							asking?.protection,
							asking?.pages,
							asking?.markup,
							asking?.markupFilter
						)
					} else {
						void downloadDocxPdf(
							{ kind: "unlocked", document: unlocked.document },
							target.fileName,
							password,
							asking?.protection,
							asking?.pages,
							asking?.markup,
							asking?.markupFilter
						)
					}

					return "accepted"
				}}
			/>
		)

	const prompt = (
		<>
			{options}
			{passwordPrompt}
		</>
	)

	return { onDownloadPdf, prompt, pdfProtected: encrypted !== undefined }
}
