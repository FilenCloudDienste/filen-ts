import { useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { SlideRef } from "@filen/office/core/presentation"
import {
	RehearsalClock,
	rehearsalTime,
	rehearsedTimingsOp,
	type PresentationDocument,
	type ShowController
} from "@filen/office/react/presentation"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle
} from "@/components/ui/alert-dialog"
import { RehearsalBar } from "@/features/presentation/components/slideshow/rehearsalBar"
import { log } from "@/lib/log"

// Rehearse Timings: the show runs advancing on clicks only while a recording bar times each slide (next, pause,
// repeat the slide, the slide's and the whole show's time); when it ends, the timings are kept on the slides (the show
// set to use them) as one undoable change, if the speaker says so.

interface Kept {
	readonly timings: ReadonlyMap<SlideRef, number>
	readonly totalMs: number
}

export interface Rehearsal {
	readonly rehearsing: boolean
	// The show about to start is a rehearsal.
	readonly begin: () => void
	// The running show's controller: its slides are timed.
	readonly attach: (controller: ShowController) => () => void
	// The show ended: the timings are offered to be kept.
	readonly finish: () => void
	// Over the show while it runs.
	readonly bar: ReactNode
	// "Keep the new slide timings?"
	readonly prompt: ReactNode
}

// `returnFocus`: where focus goes once the prompt is answered.
export function useRehearsal({
	deck,
	editable,
	returnFocus
}: {
	deck: PresentationDocument
	editable: boolean
	returnFocus: () => HTMLElement | null
}): Rehearsal {
	const { t } = useTranslation("preview")
	const [clock, setClock] = useState<RehearsalClock | undefined>(undefined)
	const [kept, setKept] = useState<Kept | undefined>(undefined)
	const live = useRef<{ controller: ShowController | undefined }>({ controller: undefined })

	const finish = (): void => {
		if (clock === undefined) return

		const at = performance.now()

		clock.stop(at)
		setClock(undefined)

		const timings = clock.timings()

		if (timings.size > 0 && editable && deck.session !== undefined) setKept({ timings, totalMs: clock.totalMs(at) })
	}

	const keep = async (): Promise<void> => {
		const session = deck.session
		const op = kept === undefined ? undefined : rehearsedTimingsOp(kept.timings, deck.info?.show)

		setKept(undefined)

		if (session === undefined || op === undefined) return

		try {
			const result = await session.command(op)

			if (result.ok) return

			log.warn("presentation", "rehearsed timings not kept", { reason: result.refusal })
		} catch (error) {
			log.warn("presentation", "rehearsed timings not kept", { error })
		}

		toast.error(t("previewPptxShowRehearseKeepFailed"))
	}

	return {
		rehearsing: clock !== undefined,
		begin: () => {
			setKept(undefined)
			setClock(new RehearsalClock(performance.now()))
		},
		attach: controller => {
			live.current.controller = controller

			if (clock === undefined) return () => undefined

			const offSlide = controller.on("slide", event => {
				clock.show(event.slide, performance.now())
			})
			const offScreen = controller.on("screen", event => {
				if (event.screen === "end") clock.stop(performance.now())
			})

			return () => {
				offSlide()
				offScreen()

				if (live.current.controller === controller) live.current.controller = undefined
			}
		},
		finish,
		bar:
			clock === undefined ? null : (
				<RehearsalBar
					clock={clock}
					controller={() => live.current.controller}
				/>
			),
		prompt: (
			<AlertDialog
				open={kept !== undefined}
				onOpenChange={open => {
					if (!open) setKept(undefined)
				}}
			>
				<AlertDialogContent finalFocus={() => returnFocus() ?? true}>
					<AlertDialogHeader>
						<AlertDialogTitle>{t("previewPptxShowRehearseKeepTitle")}</AlertDialogTitle>
						<AlertDialogDescription>
							{t("previewPptxShowRehearseKeepDescription", { time: rehearsalTime(kept?.totalMs ?? 0) })}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>{t("previewPptxShowRehearseDiscard")}</AlertDialogCancel>
						<AlertDialogAction
							autoFocus
							onClick={() => void keep()}
						>
							{t("previewPptxShowRehearseKeep")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		)
	}
}
