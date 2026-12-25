import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { DeckOp, SlideRef } from "@filen/office/core/presentation"
import {
	NarrationRecorder,
	narrationExtension,
	narrationShape,
	narrationType,
	RehearsalClock,
	rehearsalTime,
	rehearsedTimingsOp,
	type NarrationTake,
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
import { audioIcon } from "@/features/presentation/hooks/useMediaInsert"
import { log } from "@/lib/log"

// Rehearse Timings: the show runs advancing on clicks only while a recording bar times each slide (next, pause,
// repeat the slide, the slide's and the whole show's time); when it ends, the timings are kept on the slides (the show
// set to use them) as one undoable change, if the speaker says so. Record Slide Show does the same with the microphone
// recorded slide by slide: each slide's take is kept with the timings as the slide's narration, which plays with the
// slide (ink drawn meanwhile is offered to be kept as in any show).

interface Kept {
	readonly timings: ReadonlyMap<SlideRef, number>
	readonly totalMs: number
	readonly takes: ReadonlyMap<SlideRef, NarrationTake>
}

const NO_TAKES: ReadonlyMap<SlideRef, NarrationTake> = new Map()

// The microphone recorder for Record Slide Show (asked for before the show starts, so the browser's permission prompt
// never ends a full-screen show), or why there is none. `onLost`: the microphone went while it recorded.
export async function openNarration(onLost: () => void): Promise<NarrationRecorder | "unsupported" | "denied"> {
	const type = typeof MediaRecorder === "undefined" ? undefined : narrationType(candidate => MediaRecorder.isTypeSupported(candidate))
	// Absent outside a secure context.
	const devices = navigator.mediaDevices as MediaDevices | undefined

	if (type === undefined || devices === undefined) return "unsupported"

	try {
		const stream = await devices.getUserMedia({ audio: true })
		const tracks = stream.getTracks()
		const release = tracks.map(track => ({
			stop: () => {
				track.onended = null
				track.stop()
			}
		}))
		const narration = new NarrationRecorder({ getTracks: () => release }, type, mimeType => {
			// Safari starts a recorder on an ended microphone all the same, and records nothing.
			if (!stream.active) throw new Error("microphone lost")

			return new MediaRecorder(stream, { mimeType })
		})

		// Never fired by stop().
		for (const track of tracks)
			track.onended = () => {
				log.warn("presentation", "microphone lost while recording")
				// Chromium may leave the recorder running: the take ends here in every browser.
				narration.leave(performance.now())
				onLost()
			}

		return narration
	} catch (error) {
		log.warn("presentation", "microphone not available", { error })

		return "denied"
	}
}

// The ops inserting each take as its slide's narration; throws when the worker refuses one.
async function narrationOps(deck: PresentationDocument, takes: ReadonlyMap<SlideRef, NarrationTake>, name: string): Promise<DeckOp[]> {
	const session = deck.session
	const size = deck.info?.size

	if (takes.size === 0 || session === undefined || size === undefined) return []

	const poster = await audioIcon()
	const ops: DeckOp[] = []

	for (const [slide, take] of takes) {
		const type = take.blob.type
		const file = new File([take.blob], `${name}.${narrationExtension(type)}`, { type })
		const registered = await session.registerMedia({ kind: "file", file })

		if ("reason" in registered) throw new Error(`narration refused: ${registered.reason}`)

		ops.push({
			family: "media",
			kind: "insertNarration",
			slide,
			shape: narrationShape(size, name),
			media: { ...registered, poster, durationMs: take.durationMs }
		})
	}

	return ops
}

export interface Rehearsal {
	readonly rehearsing: boolean
	// The show about to start is a rehearsal; with `recorder`, a recording (Record Slide Show) of narration.
	readonly begin: (recorder?: NarrationRecorder) => void
	// The running recording's microphone went: the bar only times the slides from here on; the takes so far are kept.
	readonly microphoneLost: () => void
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
	// The recording's recorder while it runs.
	const [recorder, setRecorder] = useState<NarrationRecorder | undefined>(undefined)
	const [lost, setLost] = useState(false)
	// When the slide on stage came there, for the bar to draw its times anew (it does not tick while paused).
	const [shownAt, setShownAt] = useState(0)
	const live = useRef<{ controller: ShowController | undefined }>({ controller: undefined })

	// A recording the deck closes under lets go of the microphone (one that finished has already).
	useEffect(() => {
		if (recorder === undefined) return undefined

		return () => {
			recorder.discard()
		}
	}, [recorder])

	const finish = (): void => {
		if (clock === undefined) return

		const at = performance.now()

		clock.stop(at)
		setClock(undefined)
		setRecorder(undefined)

		const timings = clock.timings()
		const totalMs = clock.totalMs(at)
		const keepable = timings.size > 0 && editable && deck.session !== undefined

		if (recorder === undefined) {
			if (keepable) setKept({ timings, totalMs, takes: NO_TAKES })

			return
		}

		if (!keepable) {
			recorder.discard()

			return
		}

		void recorder.stop(at).then(
			takes => {
				setKept({ timings, totalMs, takes })
			},
			(error: unknown) => {
				log.warn("presentation", "narration not recorded", { error })
				setKept({ timings, totalMs, takes: NO_TAKES })
			}
		)
	}

	const keep = async (): Promise<void> => {
		const session = deck.session
		const current = kept
		const recorded = (current?.takes.size ?? 0) > 0

		setKept(undefined)

		if (session === undefined || current === undefined) return

		try {
			const narration = await narrationOps(deck, current.takes, t("previewPptxShowRecordNarrationName"))
			const op = rehearsedTimingsOp(current.timings, deck.info?.show, narration)

			if (op === undefined) return

			const result = await session.command(op)

			if (result.ok) return

			log.warn("presentation", "rehearsed timings not kept", { reason: result.refusal })
		} catch (error) {
			log.warn("presentation", "rehearsed timings not kept", { error })
		}

		toast.error(t(recorded ? "previewPptxShowRecordKeepFailed" : "previewPptxShowRehearseKeepFailed"))
	}

	const recorded = (kept?.takes.size ?? 0) > 0

	return {
		rehearsing: clock !== undefined,
		begin: next => {
			setKept(undefined)
			setClock(new RehearsalClock(performance.now()))
			setRecorder(next)
			setLost(false)
		},
		microphoneLost: () => {
			setLost(true)
		},
		attach: controller => {
			live.current.controller = controller

			if (clock === undefined) return () => undefined

			const show = (slide: SlideRef, returned = false): void => {
				const now = performance.now()

				clock.show(slide, now, returned)
				recorder?.slide(slide, now, returned)
				setShownAt(now)
			}
			const offSlide = controller.on("slide", event => {
				show(event.slide)
			})
			const offScreen = controller.on("screen", event => {
				if (event.screen === "end") {
					const now = performance.now()

					clock.leave(now)
					recorder?.leave(now)
				} else if (event.returned === true && clock.slide !== undefined) show(clock.slide, true)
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
					shownAt={shownAt}
					{...(recorder === undefined || lost ? {} : { recorder })}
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
						<AlertDialogTitle>
							{t(recorded ? "previewPptxShowRecordKeepTitle" : "previewPptxShowRehearseKeepTitle")}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{recorded
								? t("previewPptxShowRecordKeepDescription", {
										time: rehearsalTime(kept?.totalMs ?? 0),
										count: kept?.takes.size ?? 0
									})
								: t("previewPptxShowRehearseKeepDescription", { time: rehearsalTime(kept?.totalMs ?? 0) })}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>{t("previewPptxShowRehearseDiscard")}</AlertDialogCancel>
						<AlertDialogAction
							autoFocus
							onClick={() => void keep()}
						>
							{t(recorded ? "previewPptxShowRecordKeep" : "previewPptxShowRehearseKeep")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		)
	}
}
