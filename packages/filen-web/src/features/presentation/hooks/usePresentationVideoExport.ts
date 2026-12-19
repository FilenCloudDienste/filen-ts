import { toast } from "sonner"
import { exportToast, type PresentationExportTarget } from "@/features/presentation/hooks/usePresentationPdfExport"
import { blobSink, PresentationJobRefused, runPresentationJob } from "@/features/presentation/lib/presentationJobs"
import { usePreviewDownloadable } from "@/features/preview/lib/accessMode"
import { fileStem } from "@/features/spreadsheet/save/sheetSave.logic"
import { downloadBlob } from "@/lib/downloadBlob"
import { i18n } from "@/lib/i18n"

// File ▸ Export as video: the visible slides played as an MP4 video or an animated GIF, each entering with its
// transition and staying for its own timing, else the seconds chosen. Made in a jobs worker from the deck as it is now
// and downloaded as "<name>.mp4" or "<name>.gif". Offered only where the file may be downloaded.

export interface VideoExportChoice {
	readonly format: "mp4" | "gif"
	readonly heightPx: number
	readonly slideSeconds: number
}

async function exportVideo(target: PresentationExportTarget, choice: VideoExportChoice): Promise<void> {
	const run = exportToast("previewPptxExportVideoProgress")
	const output = blobSink(choice.format === "gif" ? "image/gif" : "video/mp4")

	try {
		await runPresentationJob(
			"video",
			{ format: choice.format, heightPx: choice.heightPx, defaultSlideMs: choice.slideSeconds * 1000 },
			target.session,
			output.sink,
			{ signal: run.controller.signal, onProgress: run.progress }
		)

		downloadBlob(`${fileStem(target.fileName)}.${choice.format}`, output.blob())
		toast.dismiss(run.id)
	} catch (error) {
		// No encoder for the video in this browser (WebCodecs missing, or no codec an MP4 holds).
		if (error instanceof PresentationJobRefused && error.outcome.reason === "unsupported" && !run.controller.signal.aborted) {
			toast.dismiss(run.id)
			toast.error(i18n.t("preview:previewPptxExportUnsupported"))

			return
		}

		// The show runs longer than an export makes.
		if (error instanceof PresentationJobRefused && error.outcome.reason === "tooLarge" && !run.controller.signal.aborted) {
			toast.dismiss(run.id)
			toast.error(i18n.t("preview:previewPptxExportVideoTooLong"))

			return
		}

		run.fail(error)
	}
}

// The export, or undefined where it is not offered (downloads disallowed, no open session).
export function usePresentationVideoExport(target: PresentationExportTarget | null): ((choice: VideoExportChoice) => void) | undefined {
	const downloadable = usePreviewDownloadable()

	if (target === null || !downloadable) return undefined

	return choice => {
		void exportVideo(target, choice)
	}
}
