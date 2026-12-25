import { useEffect, useLayoutEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import type { PresentationRefusal } from "@filen/office/core/presentation"
import { PreviewErrorState } from "@/features/preview/components/previewErrorState"
import { RETRYABLE_REFUSALS } from "@/features/presentation/lib/openRefusal"
import { log } from "@/lib/log"

// A slide (a layout or master in the Slide Master view) that could not be rendered, over its empty page; the other
// slides stay a key away. Retry is offered where a second try can help.
export function SlideFailure({ reason, onRetry }: { reason: PresentationRefusal; onRetry: () => void }) {
	const { t } = useTranslation("preview")
	const rootRef = useRef<HTMLDivElement | null>(null)

	useEffect(() => {
		log.warn("presentation", "a slide could not be shown", { reason })
	}, [reason])

	// Focus on Retry goes to the slide's canvas with the message: from nowhere, the keys would no longer page the slides.
	useLayoutEffect(() => {
		const root = rootRef.current

		return () => {
			if (root?.contains(document.activeElement) === true)
				root.closest<HTMLElement>("[data-preview-surface]")?.focus({ preventScroll: true })
		}
	}, [])

	return (
		<div
			ref={rootRef}
			className="absolute inset-0 z-10 bg-background"
		>
			<PreviewErrorState
				message={t("previewPptxSlideFailed")}
				{...(RETRYABLE_REFUSALS.has(reason) ? { onRetry } : {})}
			/>
		</div>
	)
}
