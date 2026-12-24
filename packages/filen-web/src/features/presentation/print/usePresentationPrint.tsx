import { useEffect, useState, type ReactNode } from "react"
import { toast } from "sonner"
import type { SlideRef } from "@filen/office/core/presentation"
import type { OpenInfo, PresentationSessionApi } from "@filen/office/dom/presentation"
import { usePresentationPdfExport } from "@/features/presentation/hooks/usePresentationPdfExport"
import { PresentationPrintDialog } from "@/features/presentation/print/presentationPrintDialog"
import { usePreviewDownloadable } from "@/features/preview/lib/accessMode"
import { i18n } from "@/lib/i18n"
import { useAction } from "@/lib/keymap/useAction"
import { PRINT_KEYS } from "@/lib/print/printKeys"

// File ▸ Print… and Mod+P over an open deck open the print dialog (presentationPrintDialog.tsx). A print is a copy of
// the file like a download, so it is offered only where the file may be downloaded. The dialog is mounted by the deck's
// host (usePresentationPrintHost), which outlives the File menu that asks for it; the viewer and the editor report the
// slide on show for its Current slide choice.

// Per open session: its host's opener, and the slide on show.
const openers = new Map<PresentationSessionApi, (current: SlideRef | undefined) => void>()
const shown = new Map<PresentationSessionApi, SlideRef>()

function offered(session: PresentationSessionApi | undefined, info: OpenInfo | undefined, downloadable: boolean): boolean {
	return session !== undefined && info !== undefined && downloadable && info.slides.length > 0
}

// Opens the print dialog over the deck (with `current` as the Current slide), or undefined where it is not offered.
export function usePresentationPrint(
	session: PresentationSessionApi | undefined,
	info: OpenInfo | undefined
): ((current?: SlideRef) => void) | undefined {
	const downloadable = usePreviewDownloadable()

	if (session === undefined || !offered(session, info, downloadable)) return undefined

	return current => {
		openers.get(session)?.(current ?? shown.get(session))
	}
}

// The slide on show in the viewer or the editor, for the print dialog's Current slide.
export function usePresentationPrintSlide(session: PresentationSessionApi | undefined, current: SlideRef | undefined): void {
	useEffect(() => {
		if (session === undefined || current === undefined) return

		shown.set(session, current)

		return () => {
			if (shown.get(session) === current) shown.delete(session)
		}
	}, [session, current])
}

// The attribute the print stylesheet hides the app by while a deck is open (presentationPrint.css).
const OPEN_ATTRIBUTE = "data-fo-pptx-open"
let open = 0

// The deck's print host (the viewer's and the editor's): the print dialog while open, to mount beside the deck. Mod+P
// opens it where printing is offered; it is taken anyway where it is not, so the browser's own print never runs from
// the keyboard, with a notice where downloads are disallowed. Should the browser print anyway (its menu), the app's
// chrome is hidden from it while a deck is open. With the deck's `fileName` the dialog also saves its choices as a PDF.
export function usePresentationPrintHost(
	session: PresentationSessionApi | undefined,
	info: OpenInfo | undefined,
	fileName?: string
): ReactNode {
	const downloadable = usePreviewDownloadable()
	const exportPdf = usePresentationPdfExport(
		session === undefined || info === undefined || fileName === undefined
			? null
			: { session, fileName, encrypted: info.protection.encrypted }
	)
	const [opened, setOpened] = useState<{ readonly current: SlideRef | undefined } | null>(null)
	const available = offered(session, info, downloadable)

	useEffect(() => {
		if (session === undefined) return

		const opener = (current: SlideRef | undefined): void => {
			// Already open, the dialog stays as it is: its slide, and a print it is preparing.
			setOpened(previous => previous ?? { current })
		}

		openers.set(session, opener)

		return () => {
			if (openers.get(session) === opener) openers.delete(session)
		}
	}, [session])

	useAction(
		"office.print",
		event => {
			event.preventDefault()

			if (event.repeat) return

			if (available && session !== undefined) openers.get(session)?.(shown.get(session))
			else if (!downloadable) toast.info(i18n.t("preview:previewPptxPrintNotAllowed"))
		},
		PRINT_KEYS,
		[available, downloadable, session]
	)

	useEffect(() => {
		const root = document.documentElement

		open++
		root.setAttribute(OPEN_ATTRIBUTE, "")

		return () => {
			open--

			if (open === 0) root.removeAttribute(OPEN_ATTRIBUTE)
		}
	}, [])

	return opened === null || !available || session === undefined || info === undefined ? null : (
		<PresentationPrintDialog
			session={session}
			info={info}
			current={opened.current}
			onSavePdf={exportPdf}
			onClose={() => {
				setOpened(null)
			}}
		/>
	)
}
