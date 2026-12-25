import { useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { EMU_PER_PX } from "../../../core/drawingml/reader"
import type { SlideGrid, SlideGuide } from "../../../core/presentation/model"
import { draggedGuides, gridStepPx, guidePosition } from "./guides"

// The slide view's drawing aids over the slide (SlideView's overlay slot, the frame's size, screen px): the grid's
// lines and the drawing guides, as PowerPoint's View > Gridlines and Guides show them, in dark and light dashes by
// turns: they show on a slide of any colour. The grid is one SVG pattern whatever its step; a guide is one element. A
// guide dragged moves (Ctrl, Option on a Mac, copies it) and one dragged off the slide goes; the drag moves the
// element alone and ends in one change. Under a shape layer (drawn after this one), shapes win the press as they do in
// PowerPoint: the layer offers a press that hits no shape or handle to the guides (pressGuide), and shows their cursor
// where one would take it (guideCursor).

// How wide (screen px) a guide takes a press.
const GUIDE_GRAB_PX = 7
const GRID_COLOR = "var(--fo-grid, rgb(0 0 0 / 0.22))"
const GRID_LIGHT = "var(--fo-grid-light, rgb(255 255 255 / 0.22))"
const GUIDE_COLOR = "var(--fo-drawing-guide, rgb(0 0 0 / 0.45))"
const GUIDE_LIGHT = "var(--fo-drawing-guide-light, rgb(255 255 255 / 0.45))"
const GUIDE_DASHES = `${GUIDE_COLOR} 0 3px, ${GUIDE_LIGHT} 3px 6px`

export interface SlideViewAidsLabels {
	readonly vertical: string
	readonly horizontal: string
	// A guide's distance from the slide's centre (EMU, signed) while it is dragged.
	position(fromCentre: number): string
}

export interface SlideViewAidsProps {
	// The slide's size, EMU.
	readonly size: { readonly cx: number; readonly cy: number }
	// Screen px per slide px (SlideView's onScale).
	readonly scale: number
	// The grid to draw; absent: none.
	readonly grid?: SlideGrid
	// The drawing guides to draw; absent: none.
	readonly guides?: readonly SlideGuide[]
	// A guide dragged: the guides after the drag. Until an answer given settles, they are drawn as sent; `guides` has
	// them by then, or the change was refused. Absent: guides do not move.
	readonly onGuidesChange?: (guides: readonly SlideGuide[]) => void | Promise<unknown>
	readonly labels: SlideViewAidsLabels
}

// A SlideViewAids' guides that move, by the element it sits in (the overlay a shape layer shares).
interface GuideGrab {
	// The guide a press at a client point takes (`touch`: a finger's wider reach).
	at(clientX: number, clientY: number, touch: boolean): { readonly index: number; readonly guide: SlideGuide } | undefined
	start(event: ReactPointerEvent<HTMLElement>, index: number): void
	dragging(): boolean
}

const grabs = new WeakMap<Element, GuideGrab>()

function grabAt(container: Element | null | undefined, event: ReactPointerEvent<HTMLElement>) {
	const grab = container === null || container === undefined ? undefined : grabs.get(container)
	const hit = grab?.at(event.clientX, event.clientY, event.pointerType === "touch")

	return grab === undefined || hit === undefined ? undefined : { grab, ...hit }
}

// A press a shape layer found no shape or handle at, taken by the drawing guide under it in `container` (the
// element both layers sit in): the guide's drag starts and captures the pointer. False: no guide there.
export function pressGuide(container: Element | null | undefined, event: ReactPointerEvent<HTMLElement>): boolean {
	const hit = grabAt(container, event)

	if (hit === undefined) return false

	hit.grab.start(event, hit.index)

	return true
}

// Whether a drawing guide in `container` is being dragged.
export function guideDragged(container: Element | null | undefined): boolean {
	return container !== null && container !== undefined && grabs.get(container)?.dragging() === true
}

// The cursor a drawing guide in `container` gives a press there; "" where none would take it.
export function guideCursor(container: Element | null | undefined, event: ReactPointerEvent<HTMLElement>): string {
	const hit = grabAt(container, event)

	return hit === undefined ? "" : hit.guide.axis === "x" ? "col-resize" : "row-resize"
}

interface GuideDrag {
	// The guide as it was pressed.
	readonly guide: SlideGuide
	readonly pointer: number
	readonly element: HTMLElement
	at: number
}

export function SlideViewAids({ size, scale, grid, guides: given, onGuidesChange, labels }: SlideViewAidsProps) {
	// An id url() takes as written.
	const patternId = `fo-grid-${useId().replace(/[^\w-]/gu, "")}`
	const dragRef = useRef<GuideDrag | undefined>(undefined)
	const readoutRef = useRef<HTMLDivElement | null>(null)
	const rootRef = useRef<HTMLDivElement | null>(null)
	// The guides as last sent, until every change on its way is answered.
	const [sent, setSent] = useState<readonly SlideGuide[] | undefined>(undefined)
	const inflightRef = useRef(0)
	// None given (hidden meanwhile): none drawn.
	const guides = sent === undefined || given === undefined || given.length === 0 ? given : sent
	const width = (size.cx / EMU_PER_PX) * scale
	const height = (size.cy / EMU_PER_PX) * scale
	const k = scale / EMU_PER_PX

	if (scale <= 0) return null

	const stepX = grid === undefined ? 0 : gridStepPx(grid.cx, scale)
	const stepY = grid === undefined ? 0 : gridStepPx(grid.cy, scale)
	const gridPath = `M0 0V${stepY.toFixed(2)}M0 0H${stepX.toFixed(2)}`
	// Guides at the same place, told apart in their keys.
	const seen = new Map<string, number>()

	const showReadout = (guide: SlideGuide, at: number): void => {
		const readout = readoutRef.current

		if (readout === null) return

		const centre = (guide.axis === "x" ? size.cx : size.cy) / 2

		readout.textContent = labels.position(guidePosition(at) - centre)
		readout.style.display = "block"
		readout.style.transform =
			guide.axis === "x" ? `translate(${(at * k + 6).toFixed(1)}px, 6px)` : `translate(6px, ${(at * k + 6).toFixed(1)}px)`
	}

	// A press on guide `index`, on its strip (`element`) or offered by a shape layer over it.
	const onDown = (event: ReactPointerEvent<HTMLElement>, index: number, element: HTMLElement | undefined): void => {
		const guide = guides?.[index]

		if (event.button !== 0 || guide === undefined || element === undefined || onGuidesChange === undefined) return

		event.preventDefault()
		event.stopPropagation()
		element.setPointerCapture(event.pointerId)
		dragRef.current = {
			guide,
			pointer: guide.axis === "x" ? event.clientX : event.clientY,
			element,
			at: guide.at
		}
		showReadout(guide, guide.at)
	}

	const grab: GuideGrab = {
		at: (clientX, clientY, touch) => {
			const root = rootRef.current

			if (root === null || guides === undefined || k <= 0) return undefined

			const rect = root.getBoundingClientRect()
			const reach = ((touch ? 2 : 1) * GUIDE_GRAB_PX) / 2
			let best: { index: number; guide: SlideGuide } | undefined
			let nearest = reach

			guides.forEach((guide, index) => {
				const distance = Math.abs(guide.axis === "x" ? clientX - rect.left - guide.at * k : clientY - rect.top - guide.at * k)

				if (distance <= nearest) {
					nearest = distance
					best = { index, guide }
				}
			})

			return best
		},
		start: (event, index) => {
			onDown(event, index, rootRef.current?.querySelectorAll<HTMLElement>("[data-fo-guide]")[index])
		},
		// A guide gone meanwhile took its drag's end with it.
		dragging: () => dragRef.current?.element.isConnected === true
	}

	// Offered to a shape layer in the same overlay while the guides move.
	const attach = (root: HTMLDivElement | null): (() => void) | undefined => {
		rootRef.current = root

		const container = root?.parentElement

		if (container === null || container === undefined || onGuidesChange === undefined) return undefined

		grabs.set(container, grab)

		return () => {
			rootRef.current = null

			if (grabs.get(container) === grab) grabs.delete(container)
		}
	}

	const onMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const drag = dragRef.current

		if (drag === undefined || k <= 0) return

		const { guide } = drag
		const pointer = guide.axis === "x" ? event.clientX : event.clientY

		drag.at = guide.at + (pointer - drag.pointer) / k
		drag.element.style.transform =
			guide.axis === "x"
				? `translateX(${((drag.at - guide.at) * k).toFixed(1)}px)`
				: `translateY(${((drag.at - guide.at) * k).toFixed(1)}px)`
		showReadout(guide, drag.at)
	}

	const end = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean): void => {
		const drag = dragRef.current

		if (drag === undefined) return

		dragRef.current = undefined
		drag.element.style.transform = ""

		if (readoutRef.current !== null) readoutRef.current.style.display = "none"
		if (drag.element.hasPointerCapture(event.pointerId)) drag.element.releasePointerCapture(event.pointerId)
		if (!commit || guides === undefined || onGuidesChange === undefined || drag.at === drag.guide.at) return

		// The guides may have changed since the press (an answer to an earlier change): the one pressed by its place.
		const index = guides.findIndex(guide => guide.axis === drag.guide.axis && guide.at === drag.guide.at)
		const next = draggedGuides(guides, index, drag.at, event.ctrlKey || event.altKey, size)

		if (next === guides) return

		const answer = onGuidesChange(next)

		if (!(answer instanceof Promise)) return

		const settled = (): void => {
			inflightRef.current--

			if (inflightRef.current === 0) setSent(undefined)
		}

		inflightRef.current++
		setSent(next)
		void answer.then(settled, settled)
	}

	return (
		<div
			ref={attach}
			data-fo-view-aids=""
			style={{ position: "absolute", inset: 0, width, height, pointerEvents: "none" }}
		>
			{stepX > 0 && stepY > 0 ? (
				<svg
					aria-hidden
					width={width}
					height={height}
					style={{ position: "absolute", inset: 0, overflow: "hidden" }}
				>
					<defs>
						<pattern
							id={patternId}
							patternUnits="userSpaceOnUse"
							width={stepX}
							height={stepY}
						>
							<path
								d={gridPath}
								fill="none"
								stroke={GRID_COLOR}
								strokeWidth={1}
								strokeDasharray="1 2"
							/>
							<path
								d={gridPath}
								fill="none"
								stroke={GRID_LIGHT}
								strokeWidth={1}
								strokeDasharray="1 2"
								strokeDashoffset={2}
							/>
						</pattern>
					</defs>
					<rect
						width={width}
						height={height}
						fill={`url(#${patternId})`}
					/>
				</svg>
			) : null}
			{guides?.map((guide, index) => {
				const at = guide.at * k
				const vertical = guide.axis === "x"
				const key = `${guide.axis}:${String(guide.at)}`
				const twin = seen.get(key) ?? 0

				seen.set(key, twin + 1)

				return (
					<div
						key={`${key}:${String(twin)}`}
						role="separator"
						aria-orientation={vertical ? "vertical" : "horizontal"}
						aria-label={vertical ? labels.vertical : labels.horizontal}
						data-fo-guide={guide.axis}
						style={{
							position: "absolute",
							...(vertical
								? { left: at - GUIDE_GRAB_PX / 2, top: 0, width: GUIDE_GRAB_PX, height, cursor: "col-resize" }
								: { top: at - GUIDE_GRAB_PX / 2, left: 0, height: GUIDE_GRAB_PX, width, cursor: "row-resize" }),
							pointerEvents: onGuidesChange === undefined ? "none" : "auto",
							touchAction: "none"
						}}
						onPointerDown={event => {
							onDown(event, index, event.currentTarget)
						}}
						onPointerMove={onMove}
						onPointerUp={event => {
							end(event, true)
						}}
						onPointerCancel={event => {
							end(event, false)
						}}
					>
						<div
							style={{
								position: "absolute",
								// A border's 1px, not a box's: it is never thinner than one device px.
								...(vertical
									? { left: GUIDE_GRAB_PX / 2, top: 0, bottom: 0, borderLeft: "1px solid transparent" }
									: { top: GUIDE_GRAB_PX / 2, left: 0, right: 0, borderTop: "1px solid transparent" }),
								backgroundOrigin: "border-box",
								backgroundImage: `repeating-linear-gradient(${vertical ? "to bottom" : "to right"}, ${GUIDE_DASHES})`,
								// Forced colours drop gradients.
								forcedColorAdjust: "none"
							}}
						/>
					</div>
				)
			})}
			<div
				ref={readoutRef}
				aria-hidden
				style={{
					display: "none",
					position: "absolute",
					left: 0,
					top: 0,
					padding: "1px 4px",
					borderRadius: 3,
					font: "11px/1.4 system-ui, sans-serif",
					background: "var(--fo-tooltip-bg, rgb(0 0 0 / 0.75))",
					color: "var(--fo-tooltip-fg, #fff)",
					whiteSpace: "nowrap",
					pointerEvents: "none"
				}}
			/>
		</div>
	)
}
