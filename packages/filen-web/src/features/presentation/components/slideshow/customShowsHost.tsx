import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { PresentationDocument, PresentationStore } from "@filen/office/react/presentation"
import { CustomShowsDialog } from "@/features/presentation/components/slideshow/customShowsDialog"
import { draftChanged, draftOf } from "@/features/presentation/components/slideshow/customShows.logic"
import { setCustomShowsOpen, useCustomShowsOpen } from "@/features/presentation/components/slideshow/showSettings"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { log } from "@/lib/log"

// The Custom Shows dialog as the deck's show layer holds it (the Slide Show tab only asks for it): the shows are kept
// in the file as one undoable change; an editable deck only. Focus goes back by the ribbon's rule (setCustomShowsOpen),
// recorded by the Set Up Slide Show host beside it.
export function CustomShowsHost({ store, deck }: { store: PresentationStore; deck: PresentationDocument }) {
	const { t } = useTranslation("preview")
	const open = useCustomShowsOpen(store)
	const editor = usePresentationEditor()?.editor
	const shows = deck.info?.customShows ?? []

	if (editor?.editable !== true) return null

	return (
		<CustomShowsDialog
			open={open}
			shows={shows}
			slides={deck.slides}
			onSave={next => {
				const draft = draftOf(next)

				if (!draftChanged(draft, shows)) return

				void editor.command({ family: "presentation", kind: "setCustomShows", shows: next }).then(result => {
					if (result.ok) return

					log.warn("presentation", "custom shows not kept", { reason: result.refusal })
					toast.error(t("previewPptxShowCustomShowsFailed"))
				})
			}}
			onClose={() => {
				setCustomShowsOpen(store, false)
			}}
		/>
	)
}
