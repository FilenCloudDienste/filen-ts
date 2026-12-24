import { useEffect, useState, type MouseEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ArrowRightIcon, PauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react"
import { rehearsalTime, type NarrationRecorder, type RehearsalClock, type ShowController } from "@filen/office/react/presentation"
import { Button } from "@/components/ui/button"

// The Rehearse Timings bar over the show: next, pause or resume the timing, the slide's time, time the slide again,
// the whole rehearsal's time. Recording (`recorder`), the narration pauses, resumes and starts again with the timing,
// and the bar says it records.

// How often the times are drawn.
const TICK_MS = 250

// The bar's buttons never take focus from the stage, which keeps the show's keys.
function keepFocus(event: MouseEvent): void {
	event.preventDefault()
}

function BarButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
	return (
		<Button
			type="button"
			variant="ghost"
			size="icon-sm"
			aria-label={label}
			title={label}
			onMouseDown={keepFocus}
			onClick={onClick}
		>
			{children}
		</Button>
	)
}

// `shownAt`: when the slide on stage came there.
export function RehearsalBar({
	clock,
	shownAt = 0,
	recorder,
	controller
}: {
	clock: RehearsalClock
	shownAt?: number
	recorder?: NarrationRecorder
	controller: () => ShowController | undefined
}) {
	const { t } = useTranslation("preview")
	const [tick, setTick] = useState(() => performance.now())
	const [paused, setPaused] = useState(clock.paused)
	const now = Math.max(tick, shownAt)

	useEffect(() => {
		if (paused) return undefined

		const timer = setInterval(() => {
			setTick(performance.now())
		}, TICK_MS)

		return () => {
			clearInterval(timer)
		}
	}, [paused])

	const next = (): void => {
		controller()?.next()
	}

	const togglePause = (): void => {
		const at = performance.now()
		const pausing = !paused

		if (pausing) {
			clock.pause(at)
			recorder?.pause(at)
		} else {
			clock.resume(at)
			recorder?.resume(at)
		}

		setPaused(pausing)
		setTick(at)
	}

	const repeat = (): void => {
		const at = performance.now()

		clock.repeat(at)
		recorder?.repeat(at)
		setTick(at)
	}

	return (
		<div
			role="toolbar"
			aria-label={t(recorder === undefined ? "previewPptxShowRehearseBar" : "previewPptxShowRecordBar")}
			className="fixed top-3 left-3 z-[2147483647] flex items-center gap-1 rounded-md bg-popover px-1.5 py-1 text-sm text-popover-foreground shadow-md"
		>
			{recorder === undefined ? null : (
				<span
					role="status"
					className="flex items-center gap-1.5 border-r border-border pr-2 pl-1"
				>
					<span
						aria-hidden
						className={paused ? "size-2 rounded-full bg-muted-foreground" : "size-2 rounded-full bg-destructive"}
					/>
					{t(paused ? "previewPptxShowRecordPaused" : "previewPptxShowRecording")}
				</span>
			)}
			<BarButton
				label={t("previewPptxShowRehearseNext")}
				onClick={next}
			>
				<ArrowRightIcon />
			</BarButton>
			<BarButton
				label={t(
					recorder === undefined
						? paused
							? "previewPptxShowRehearseResume"
							: "previewPptxShowRehearsePause"
						: paused
							? "previewPptxShowRecordResume"
							: "previewPptxShowRecordPause"
				)}
				onClick={togglePause}
			>
				{paused ? <PlayIcon /> : <PauseIcon />}
			</BarButton>
			<span
				className="min-w-12 px-1 text-center tabular-nums"
				title={t("previewPptxShowRehearseSlideTime")}
				aria-label={t("previewPptxShowRehearseSlideTime")}
			>
				{rehearsalTime(clock.slideMs(now))}
			</span>
			<BarButton
				label={t(recorder === undefined ? "previewPptxShowRehearseRepeat" : "previewPptxShowRecordRepeat")}
				onClick={repeat}
			>
				<RotateCcwIcon />
			</BarButton>
			<span
				className="min-w-14 border-l border-border px-2 text-center text-muted-foreground tabular-nums"
				title={t("previewPptxShowRehearseTotal")}
				aria-label={t("previewPptxShowRehearseTotal")}
			>
				{rehearsalTime(clock.totalMs(now))}
			</span>
		</div>
	)
}
