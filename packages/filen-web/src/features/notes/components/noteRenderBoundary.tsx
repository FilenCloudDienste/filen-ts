import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { RenderErrorBoundary } from "@/components/renderErrorBoundary"
import { Button } from "@/components/ui/button"

// Contains a note (or one pane of it) that throws while rendering, as the markdown parser does during render: a note is
// also other people's text. Keyed by the caller on the content it shows.
export function NoteRenderBoundary({ children }: { children: ReactNode }) {
	return (
		<RenderErrorBoundary
			scope="notes"
			message="note render failed"
			fallback={retry => <NoteRenderError onRetry={retry} />}
		>
			{children}
		</RenderErrorBoundary>
	)
}

function NoteRenderError({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation(["notes", "common"])

	return (
		<div
			role="alert"
			className="flex size-full min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
		>
			<p className="text-sm font-medium">{t("notesRenderError")}</p>
			<Button
				size="sm"
				variant="outline"
				onClick={onRetry}
			>
				{t("common:tryAgain")}
			</Button>
		</div>
	)
}
