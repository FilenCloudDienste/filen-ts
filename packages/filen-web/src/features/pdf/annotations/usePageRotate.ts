import { useEffect, useState } from "react"
import { isMupdfDocument } from "@filen/office/react/pdfedit"
import type { PdfToolOverlayProps } from "@/features/pdf/tools/registry"

// The page's own /Rotate (pdf.js pages report it; the editor's pages carry it already: 0), read once per page object;
// null until it is known. An overlay's page space (pageSpace) needs it before the swap.
export function usePageRotate(document: PdfToolOverlayProps["document"], page: number): number | null {
	const engine = isMupdfDocument(document)
	const [read, setRead] = useState<{ readonly document: unknown; readonly page: number; readonly rotate: number } | null>(null)

	useEffect(() => {
		if (engine) return

		let live = true

		void document.getPage(page + 1).then(
			proxy => {
				if (live) setRead({ document, page, rotate: proxy.rotate })
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [document, page, engine])

	if (engine) return 0

	return read?.document === document && read.page === page ? read.rotate : null
}
