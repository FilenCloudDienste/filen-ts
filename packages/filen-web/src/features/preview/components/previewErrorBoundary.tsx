import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { RenderErrorBoundary } from "@/components/renderErrorBoundary"
import { Button } from "@/components/ui/button"
import type { DriveItem } from "@/features/drive/lib/item"
import { PreviewErrorState, PreviewUnsupportedState } from "@/features/preview/components/previewErrorState"

// Scoped to the preview body ONLY — the header (Save/prev/next/download/close) lives outside it, so the overlay stays
// fully closeable even while this is showing its fallback. A synchronous viewer throw (e.g. the markdown parser, which
// runs during render, not inside an effect) would otherwise propagate past this dialog uncaught. Keyed by the slot at
// its call site (the same key PreviewBody itself remounts on) so a crash on one slot can never stick once the user steps
// to a different one. Retry renders the viewer again; Download is the host's, read from a PreviewDownloadableProvider
// above this boundary.
export function PreviewErrorBoundary({ item, children }: { item: DriveItem | undefined; children: ReactNode }) {
	return (
		<RenderErrorBoundary
			scope="preview"
			message="viewer render failed"
			fallback={retry => (
				<PreviewRenderError
					item={item}
					onRetry={retry}
				/>
			)}
		>
			{children}
		</RenderErrorBoundary>
	)
}

function PreviewRenderError({ item, onRetry }: { item: DriveItem | undefined; onRetry: () => void }) {
	const { t } = useTranslation(["preview", "common"])

	if (item === undefined) {
		return (
			<PreviewErrorState
				message={t("previewRenderError")}
				onRetry={onRetry}
			/>
		)
	}

	return (
		<PreviewUnsupportedState
			item={item}
			message={t("previewRenderError")}
			secondary={
				<Button
					variant="outline"
					onClick={onRetry}
				>
					{t("common:tryAgain")}
				</Button>
			}
		/>
	)
}
