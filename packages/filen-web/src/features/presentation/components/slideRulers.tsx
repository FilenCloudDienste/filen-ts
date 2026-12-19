import { useLayoutEffect, useState, type RefObject } from "react"
import { EMU_PER_PX } from "@filen/office/core/drawingml"
import { rulerTicks, type RulerTick } from "@/features/preview/components/docxRuler.logic"
import type { DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

// PowerPoint's rulers along the slide canvas's top and left edges (View > Ruler): eighths of an inch or quarter
// centimetres measured both ways from the slide's centre, the slide's span lighter. They follow the slide as it is
// placed in the canvas (fitted, zoomed, scrolled), measured on layout, resize and scroll, never per frame.

export const RULER_PX = 20

interface Placement {
	// The slide's top-left corner from the rulers' origins (screen px).
	readonly x: number
	readonly y: number
}

export function SlideRulers({
	canvasRef,
	size,
	scale,
	unit
}: {
	canvasRef: RefObject<HTMLDivElement | null>
	// EMU.
	size: { readonly cx: number; readonly cy: number }
	// Screen px per slide px.
	scale: number
	unit: DocxLengthUnit
}) {
	const [placed, setPlaced] = useState<Placement | undefined>(undefined)

	useLayoutEffect(() => {
		const canvas = canvasRef.current

		if (canvas === null) return

		let frameRequest = 0
		const measure = (): void => {
			frameRequest = 0

			const frame = canvas.querySelector<HTMLElement>("[data-fo-slide-view] > .fo-slide-frame")

			if (frame === null) {
				setPlaced(undefined)

				return
			}

			const outer = canvas.getBoundingClientRect()
			const inner = frame.getBoundingClientRect()
			const x = inner.left - outer.left - RULER_PX
			const y = inner.top - outer.top - RULER_PX

			setPlaced(previous => (previous?.x === x && previous.y === y ? previous : { x, y }))
		}
		const schedule = (): void => {
			if (frameRequest === 0) frameRequest = requestAnimationFrame(measure)
		}
		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined

		measure()
		observer?.observe(canvas)

		const frame = canvas.querySelector<HTMLElement>("[data-fo-slide-view] > .fo-slide-frame")

		if (frame !== null) observer?.observe(frame)

		canvas.addEventListener("scroll", schedule, { capture: true, passive: true })

		return () => {
			observer?.disconnect()
			canvas.removeEventListener("scroll", schedule, { capture: true })

			if (frameRequest !== 0) cancelAnimationFrame(frameRequest)
		}
	}, [canvasRef, scale, size.cx, size.cy])

	if (placed === undefined || scale <= 0) return null

	const width = size.cx / EMU_PER_PX
	const height = size.cy / EMU_PER_PX

	return (
		<>
			<div
				aria-hidden
				className="pointer-events-none absolute top-0 left-0 z-10 size-5 border-r border-b bg-muted"
			/>
			<div
				aria-hidden
				data-slide-ruler="horizontal"
				className="pointer-events-none absolute top-0 right-0 z-10 h-5 overflow-hidden border-b bg-muted text-muted-foreground select-none"
				style={{ left: RULER_PX }}
			>
				<div
					className="absolute inset-y-0.5 bg-background"
					style={{ left: placed.x, width: width * scale }}
				/>
				<Ticks
					ticks={rulerTicks(width, width / 2, unit, scale)}
					offset={placed.x}
					scale={scale}
					vertical={false}
				/>
			</div>
			<div
				aria-hidden
				data-slide-ruler="vertical"
				className="pointer-events-none absolute bottom-0 left-0 z-10 w-5 overflow-hidden border-r bg-muted text-muted-foreground select-none"
				style={{ top: RULER_PX }}
			>
				<div
					className="absolute inset-x-0.5 bg-background"
					style={{ top: placed.y, height: height * scale }}
				/>
				<Ticks
					ticks={rulerTicks(height, height / 2, unit, scale)}
					offset={placed.y}
					scale={scale}
					vertical
				/>
			</div>
		</>
	)
}

function Ticks({ ticks, offset, scale, vertical }: { ticks: readonly RulerTick[]; offset: number; scale: number; vertical: boolean }) {
	return (
		<svg className="absolute inset-0 size-full overflow-visible">
			{ticks.map(tick => {
				const at = offset + tick.at * scale

				if (tick.label !== undefined) {
					return (
						<text
							key={tick.at}
							x={vertical ? RULER_PX / 2 : at}
							y={vertical ? at : RULER_PX / 2}
							textAnchor="middle"
							dominantBaseline="central"
							className="fill-current text-[9px]"
						>
							{tick.label}
						</text>
					)
				}

				const length = tick.kind === "minor" ? 2 : tick.kind === "half" ? 5 : 7
				const from = (RULER_PX - length) / 2

				return vertical ? (
					<line
						key={tick.at}
						x1={from}
						x2={from + length}
						y1={at}
						y2={at}
						className="stroke-current"
						strokeWidth={1}
					/>
				) : (
					<line
						key={tick.at}
						x1={at}
						x2={at}
						y1={from}
						y2={from + length}
						className="stroke-current"
						strokeWidth={1}
					/>
				)
			})}
		</svg>
	)
}
