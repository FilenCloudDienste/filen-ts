import { toast } from "sonner"
import { outlineRtf, type SlideRef } from "@filen/office/core/presentation"
import { PresentationCallError } from "@filen/office/dom/presentation"
import { exportToast, type PresentationExportTarget } from "@/features/presentation/hooks/usePresentationPdfExport"
import { blobSink, runPresentationJob } from "@/features/presentation/lib/presentationJobs"
import { usePreviewDownloadable } from "@/features/preview/lib/accessMode"
import { fileStem } from "@/features/spreadsheet/save/sheetSave.logic"
import { downloadBlob } from "@/lib/downloadBlob"

// File ▸ Export as document (RTF), for a word processor: the outline (each slide's title and body text at its list
// levels, read as the Outline view reads them, hidden slides left out unless asked for) or handouts (each slide's
// picture with its speaker notes beside it, made in a jobs worker). Both from the deck as it is now, downloaded as
// "<name>.rtf". Offered only where the file may be downloaded.

// leaveOut: the slides the outline skips (the hidden ones, unless they are included).
export type RtfExportChoice =
	| { readonly kind: "outline"; readonly leaveOut: ReadonlySet<SlideRef> }
	| { readonly kind: "handouts"; readonly includeHidden: boolean }

const RTF = "application/rtf"

async function exportRtf(target: PresentationExportTarget, choice: RtfExportChoice): Promise<void> {
	const name = `${fileStem(target.fileName)}.rtf`
	const run = exportToast("previewPptxExportRtfProgress")
	const { signal } = run.controller

	try {
		if (choice.kind === "outline") {
			const read = target.session.outlineText()

			signal.addEventListener("abort", () => target.abortCall?.(read), { once: true })

			const slides = await read

			signal.throwIfAborted()

			const kept = choice.leaveOut.size === 0 ? slides : slides.filter(slide => !choice.leaveOut.has(slide.ref))

			// Never a document that silently lacks a slide.
			if (kept.some(slide => slide.unreadable === true)) throw new PresentationCallError("malformed", "outlineText")

			const chunks = outlineRtf(kept.map(slide => ({ title: slide.title?.body, body: slide.body?.body })))

			downloadBlob(name, new Blob(chunks as Uint8Array<ArrayBuffer>[], { type: RTF }))
		} else {
			const output = blobSink(RTF)

			await runPresentationJob("handouts", { includeHidden: choice.includeHidden }, target.session, output.sink, {
				signal,
				onProgress: run.progress
			})
			downloadBlob(name, output.blob())
		}

		toast.dismiss(run.id)
	} catch (error) {
		run.fail(error)
	}
}

// The export, or undefined where it is not offered (downloads disallowed, no open session).
export function usePresentationRtfExport(target: PresentationExportTarget | null): ((choice: RtfExportChoice) => void) | undefined {
	const downloadable = usePreviewDownloadable()

	if (target === null || !downloadable) return undefined

	return choice => {
		void exportRtf(target, choice)
	}
}
