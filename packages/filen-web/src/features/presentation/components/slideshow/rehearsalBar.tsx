import { useEffect, useState, type MouseEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ArrowRightIcon, PauseIcon, PlayIcon, RotateCcwIcon } from "lucide-react"
import { rehearsalTime, type RehearsalClock, type ShowController } from "@filen/office/react/presentation"
import { Button } from "@/components/ui/button"

// The Rehearse Timings bar over the show: next, pause or resume the timing, the slide's time, time the slide again,
// the whole rehearsal's time.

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

export function RehearsalBar({ clock, controller }: { clock: RehearsalClock; controller: () => ShowController | undefined }) {
	const { t } = useTranslation("preview")
	const [now, setNow] = useState(() => performance.now())
	const [paused, setPaused] = useState(clock.paused)

	useEffect(() => {
		if (paused) return undefined

		const timer = setInterval(() => {
			setNow(performance.now())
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

		if (clock.paused) clock.resume(at)
		else clock.pause(at)

		setPaused(clock.paused)
		setNow(at)
	}

	const repeat = (): void => {
		const at = performance.now()

		clock.repeat(at)
		setNow(at)
	}

	return (
		<div
			role="toolbar"
			aria-label={t("previewPptxShowRehearseBar")}
			className="fixed top-3 left-3 z-[2147483647] flex items-center gap-1 rounded-md bg-popover px-1.5 py-1 text-sm text-popover-foreground shadow-md"
		>
			<BarButton
				label={t("previewPptxShowRehearseNext")}
				onClick={next}
			>
				<ArrowRightIcon />
			</BarButton>
			<BarButton
				label={t(paused ? "previewPptxShowRehearseResume" : "previewPptxShowRehearsePause")}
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
				label={t("previewPptxShowRehearseRepeat")}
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
