import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import type { DocxEditorCommand, DocxTabAlignment, DocxTabStop, DocxValuesSnapshot } from "@filen/office/core/docx/edit"
import { docxRulerOf, sameDocxRuler, type DocxRulerGeometry, type PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxEditorHandle } from "@filen/office/react/docx/editor"
import { cn } from "@filen/shared"
import { lengthUnit, single } from "@/features/preview/components/docxEditor.logic"
import {
	TAB_REMOVE_DISTANCE,
	indentDrag,
	indentMarkers,
	marginDrag,
	nextTabAlignment,
	rulerStep,
	rulerTicks,
	rulerValue,
	tabAdd,
	tabMarkerX,
	tabMove,
	tabMovePosition,
	tabRemove,
	type IndentHandle,
	type RulerMargin,
	type RulerTick
} from "@/features/preview/components/docxRuler.logic"
import type { PreviewKey } from "@/lib/i18n"
import { exceedsDragThreshold } from "@/lib/windowDrag"

// Word's horizontal and vertical rulers over the caret's page: the margins (grey) and the section's columns, the
// caret's paragraph's indent markers and tab stops. Dragging a marker sets the paragraphs' indents, a tab stop
// moves (dragged off the ruler it goes), a press on the ruler sets a stop of the selector's alignment, and a
// margin boundary sets the section's margin. Alt drags off the grid. The markers are sliders for the keyboard.
// Placed over the page imperatively as the pages scroll: a scroll renders nothing.

// The rulers' thickness (px): the horizontal one's height, the vertical one's width.
const SIZE = 24

type DragTarget =
	| { readonly kind: "indent"; readonly handle: IndentHandle }
	| { readonly kind: "tab"; readonly stop: DocxTabStop }
	| { readonly kind: "newTab" }
	| { readonly kind: "margin"; readonly side: RulerMargin }

interface Drag {
	readonly target: DragTarget
	readonly pointerId: number
	// Where the press was (client px), and how far along the ruler the marker was from it (client px).
	readonly startX: number
	readonly startY: number
	readonly grab: number
	// The press became a drag: a marker only pressed stays. A press on the ruler sets a stop without one.
	readonly moved: boolean
	// Where the dragged thing is (px of the page, along the ruler), and whether it is off the ruler (a stop goes).
	readonly at: number
	readonly off: boolean
	// The guide over the pages (client px).
	readonly guide: { readonly at: number; readonly from: number; readonly length: number }
}

const ALIGNMENT_KEYS: Readonly<Record<DocxTabAlignment, PreviewKey>> = {
	left: "previewDocxTabLeft",
	center: "previewDocxTabCenter",
	right: "previewDocxTabRight",
	decimal: "previewDocxTabDecimal",
	bar: "previewDocxTabBar"
}

const MARGIN_KEYS: Readonly<Record<RulerMargin, PreviewKey>> = {
	left: "previewDocxRulerMarginLeft",
	right: "previewDocxRulerMarginRight",
	top: "previewDocxRulerMarginTop",
	bottom: "previewDocxRulerMarginBottom"
}

export interface DocxRulersProps {
	editor: PagedEditor | undefined
	handleRef: RefObject<DocxEditorHandle | null>
	// The rulers are shown (pages view, View > Ruler on).
	shown: boolean
	values: DocxValuesSnapshot | undefined
	enabled: { readonly indent: boolean; readonly tabs: boolean; readonly margins: boolean }
	zoom: number
	// `keepFocus`: the focus stays where it is (a slider the keyboard moves), not back in the document.
	execute: (command: DocxEditorCommand, options?: { readonly keepFocus?: boolean }) => void
	// The pages: the rulers frame them (always the same elements, so toggling the rulers keeps them mounted).
	children: ReactNode
}

// Places the rulers' scales over the page as it is on screen now.
function place(
	ruler: DocxRulerGeometry | undefined,
	handle: DocxEditorHandle | null,
	horizontal: { bar: HTMLElement | null; scale: HTMLElement | null },
	vertical: { bar: HTMLElement | null; scale: HTMLElement | null }
): void {
	const rect = ruler === undefined ? undefined : handle?.pageClientRect(ruler.page)

	if (rect === undefined) return

	if (horizontal.bar !== null && horizontal.scale !== null)
		horizontal.scale.style.transform = `translateX(${String(rect.left - horizontal.bar.getBoundingClientRect().left)}px)`

	if (vertical.bar !== null && vertical.scale !== null)
		vertical.scale.style.transform = `translateY(${String(rect.top - vertical.bar.getBoundingClientRect().top)}px)`
}

export function DocxRulers({ editor, handleRef, shown, values, enabled, zoom, execute, children }: DocxRulersProps) {
	const { t } = useTranslation("preview")
	const unit = lengthUnit(navigator.language)
	const [ruler, setRuler] = useState<DocxRulerGeometry | undefined>(undefined)
	const [alignment, setAlignment] = useState<DocxTabAlignment>("left")
	const [drag, setDrag] = useState<Drag | null>(null)
	const hBarRef = useRef<HTMLDivElement | null>(null)
	const hScaleRef = useRef<HTMLDivElement | null>(null)
	const vBarRef = useRef<HTMLDivElement | null>(null)
	const vScaleRef = useRef<HTMLDivElement | null>(null)
	const rulerRef = useRef<DocxRulerGeometry | undefined>(undefined)
	// The position a stop the keyboard moved goes to and the slider it left: once that slider is gone (the move landed),
	// the one at the position takes the focus back. A refused move leaves the slider: leaving it drops the claim.
	const movedTabRef = useRef<{ readonly position: number; readonly from: HTMLElement } | null>(null)
	const active = shown && editor !== undefined
	const shownRuler = active ? ruler : undefined

	// After each render (a zoom, a new ruler): over the page before paint.
	useLayoutEffect(() => {
		rulerRef.current = shownRuler
		place(
			shownRuler,
			handleRef.current,
			{ bar: hBarRef.current, scale: hScaleRef.current },
			{ bar: vBarRef.current, scale: vScaleRef.current }
		)

		const moved = movedTabRef.current

		if (moved === null || moved.from.isConnected) {
			return
		}

		movedTabRef.current = null

		const stop = hScaleRef.current?.querySelector<HTMLElement>(`[data-tab-position="${String(moved.position)}"]`) ?? null

		if (stop !== null && (document.activeElement === null || document.activeElement === document.body)) {
			stop.focus()
		}
	})

	// The caret's page and paragraph as the editor changes, the scale's place as the pages scroll or resize: once a
	// frame at most.
	useEffect(() => {
		if (!active) {
			return
		}

		let frame = 0
		const update = (): void => {
			frame = 0

			const next = docxRulerOf(editor)

			setRuler(previous => (sameDocxRuler(previous, next) ? previous : next))
			place(
				rulerRef.current,
				handleRef.current,
				{ bar: hBarRef.current, scale: hScaleRef.current },
				{ bar: vBarRef.current, scale: vScaleRef.current }
			)
		}
		const schedule = (): void => {
			if (frame === 0) {
				frame = requestAnimationFrame(update)
			}
		}
		const stop = editor.subscribe(schedule)
		const scroller = handleRef.current?.scrollElement() ?? null
		const observer = new ResizeObserver(schedule)

		scroller?.addEventListener("scroll", schedule, { passive: true })

		if (scroller !== null) {
			observer.observe(scroller)
		}

		schedule()

		return () => {
			stop()
			scroller?.removeEventListener("scroll", schedule)
			observer.disconnect()
			cancelAnimationFrame(frame)
		}
	}, [active, editor, handleRef])

	const indent = values === undefined ? undefined : single(values.indent)
	const tabs = values === undefined ? undefined : single(values.tabs)
	const rtl = values?.direction === "rtl"
	const area = shownRuler?.area
	const markers = indent === undefined || area === undefined ? undefined : indentMarkers(indent, area, rtl)
	const value = (twips: number): string => t("previewDocxRulerValue", { value: rulerValue(twips, unit), unit })

	// The command a drag (or a key) ending at `at` gives.
	const commandFor = (target: DragTarget, at: number, off: boolean, free: boolean): DocxEditorCommand | null => {
		if (shownRuler === undefined) {
			return null
		}

		switch (target.kind) {
			case "indent":
				return indent === undefined || area === undefined ? null : indentDrag(target.handle, indent, area, rtl, at, unit, free)
			case "tab":
				return area === undefined ? null : off ? tabRemove(target.stop) : tabMove(target.stop, at, area, rtl, unit, free)
			case "newTab":
				return area === undefined || off ? null : tabAdd(tabs ?? [], at, area, rtl, alignment, unit, free)
			case "margin":
				return marginDrag(shownRuler, target.side, at, unit, free)
		}
	}

	const vertical = (target: DragTarget): boolean => target.kind === "margin" && (target.side === "top" || target.side === "bottom")

	// Page px along the ruler and how far off it (screen px) a pointer is, and where the page starts along it (client px).
	const pointerAt = (target: DragTarget, clientX: number, clientY: number): { at: number; off: number; start: number } | undefined => {
		const rect = shownRuler === undefined ? undefined : handleRef.current?.pageClientRect(shownRuler.page)
		const bar = (vertical(target) ? vBarRef.current : hBarRef.current)?.getBoundingClientRect()

		if (rect === undefined || bar === undefined || zoom <= 0) {
			return undefined
		}

		return vertical(target)
			? {
					at: Math.max(0, Math.min(rect.height / zoom, (clientY - rect.top) / zoom)),
					off: Math.max(bar.left - clientX, clientX - bar.right, 0),
					start: rect.top
				}
			: {
					at: Math.max(0, Math.min(rect.width / zoom, (clientX - rect.left) / zoom)),
					off: Math.max(bar.top - clientY, clientY - bar.bottom, 0),
					start: rect.left
				}
	}

	const guideFor = (target: DragTarget, clientX: number, clientY: number): Drag["guide"] => {
		const scroller = handleRef.current?.scrollElement()?.getBoundingClientRect()

		return vertical(target)
			? { at: clientY, from: scroller?.left ?? 0, length: scroller?.width ?? 0 }
			: { at: clientX, from: scroller?.top ?? 0, length: scroller?.height ?? 0 }
	}

	// `marker`: where the pressed marker is (px of the page), none for a press on the ruler itself.
	const startDrag = (event: PointerEvent<HTMLElement>, target: DragTarget, marker?: number): void => {
		if (event.button !== 0 || drag !== null) {
			return
		}

		const found = pointerAt(target, event.clientX, event.clientY)

		if (found === undefined) {
			return
		}

		// The editor keeps the focus (and the selection the drag acts on).
		event.preventDefault()
		event.stopPropagation()
		event.currentTarget.setPointerCapture(event.pointerId)

		const { clientX, clientY } = event
		const isVertical = vertical(target)
		const grab = marker === undefined ? 0 : found.start + marker * zoom - (isVertical ? clientY : clientX)

		setDrag({
			target,
			pointerId: event.pointerId,
			startX: clientX,
			startY: clientY,
			grab,
			moved: marker === undefined,
			at: marker ?? found.at,
			off: false,
			guide: guideFor(target, isVertical ? clientX : clientX + grab, isVertical ? clientY + grab : clientY)
		})
	}

	// The drag with the pointer where the event has it: the marker keeps its distance from the pointer.
	const dragged = (from: Drag, event: PointerEvent<HTMLElement>): Drag => {
		if (!from.moved && !exceedsDragThreshold(event.clientX - from.startX, event.clientY - from.startY)) {
			return from
		}

		const isVertical = vertical(from.target)
		const clientX = isVertical ? event.clientX : event.clientX + from.grab
		const clientY = isVertical ? event.clientY + from.grab : event.clientY
		const found = pointerAt(from.target, clientX, clientY)

		return found === undefined
			? from
			: {
					...from,
					moved: true,
					at: found.at,
					off: from.target.kind !== "margin" && from.target.kind !== "indent" && found.off > TAB_REMOVE_DISTANCE,
					guide: guideFor(from.target, clientX, clientY)
				}
	}

	// A marker's events do not reach the scale under it as well.
	const moveDrag = (event: PointerEvent<HTMLElement>): void => {
		if (drag === null || event.pointerId !== drag.pointerId) {
			return
		}

		event.stopPropagation()
		setDrag(dragged(drag, event))
	}

	const endDrag = (event: PointerEvent<HTMLElement>, apply: boolean): void => {
		if (drag === null || event.pointerId !== drag.pointerId) {
			return
		}

		event.stopPropagation()
		setDrag(null)

		const ended = apply ? dragged(drag, event) : null
		const command = ended?.moved === true ? commandFor(ended.target, ended.at, ended.off, event.altKey) : null

		if (command !== null) {
			execute(command)
		}
	}

	const dragProps = {
		onPointerMove: moveDrag,
		onPointerUp: (event: PointerEvent<HTMLElement>) => {
			endDrag(event, true)
		},
		onPointerCancel: (event: PointerEvent<HTMLElement>) => {
			endDrag(event, false)
		},
		onLostPointerCapture: (event: PointerEvent<HTMLElement>) => {
			endDrag(event, false)
		}
	}

	// Escape cancels a drag.
	useEffect(() => {
		if (drag === null) {
			return
		}

		const key = (event: globalThis.KeyboardEvent): void => {
			if (event.key === "Escape" && !isImeKeydown(event)) {
				event.preventDefault()
				event.stopPropagation()
				setDrag(null)
			}
		}

		window.addEventListener("keydown", key, true)

		return () => {
			window.removeEventListener("keydown", key, true)
		}
	}, [drag])

	// Arrow keys move a marker one grid step; Delete clears a stop.
	const onKey = (event: KeyboardEvent<HTMLElement>, target: DragTarget, at: number): void => {
		if (isImeKeydown(event.nativeEvent)) {
			return
		}

		const step = rulerStep(unit) / 15
		const back = vertical(target) ? "ArrowUp" : "ArrowLeft"
		const forth = vertical(target) ? "ArrowDown" : "ArrowRight"
		const moved = event.key === back || event.key === forth
		const removed = (event.key === "Delete" || event.key === "Backspace") && target.kind === "tab"

		if (!moved && !removed) {
			return
		}

		const to = at + (event.key === back ? -step : step)
		const command = moved ? commandFor(target, to, false, false) : target.kind === "tab" ? tabRemove(target.stop) : null

		event.preventDefault()

		if (command === null) {
			return
		}

		if (!moved) {
			// The stop's slider goes with it: the document takes the focus back.
			movedTabRef.current = null
			execute(command)

			return
		}

		movedTabRef.current =
			target.kind === "tab" && area !== undefined
				? { position: tabMovePosition(target.stop, to, area, rtl, unit, false), from: event.currentTarget }
				: null

		execute(command, { keepFocus: true })
	}

	// Where a marker shows: where it is dragged to while it is.
	const shownAt = (target: DragTarget, at: number): number => {
		if (drag === null) {
			return at
		}

		const same =
			drag.target.kind === target.kind &&
			(target.kind === "indent"
				? drag.target.kind === "indent" && drag.target.handle === target.handle
				: target.kind === "tab"
					? drag.target.kind === "tab" && drag.target.stop.position === target.stop.position
					: target.kind === "margin"
						? drag.target.kind === "margin" && drag.target.side === target.side
						: true)

		if (!same) {
			return at
		}

		// A stop stays within where it may go (see tabMovePosition) while it is dragged along the ruler.
		return target.kind === "tab" && area !== undefined
			? tabMarkerX(tabMovePosition(target.stop, drag.at, area, rtl, unit, true), area, rtl)
			: drag.at
	}

	const slider = (
		key: string,
		target: DragTarget,
		at: number,
		label: string,
		valueTwips: number,
		interactive: boolean,
		className: string,
		content: ReactNode
	): ReactNode => {
		const shownPosition = shownAt(target, at)
		const gone =
			drag !== null &&
			drag.off &&
			target.kind === "tab" &&
			drag.target.kind === "tab" &&
			drag.target.stop.position === target.stop.position
		const isVertical = vertical(target)

		return (
			<div
				key={key}
				role="slider"
				aria-label={label}
				aria-orientation={isVertical ? "vertical" : "horizontal"}
				aria-valuenow={rulerValue(valueTwips, unit)}
				aria-valuetext={value(valueTwips)}
				aria-disabled={interactive ? undefined : true}
				data-tab-position={target.kind === "tab" ? target.stop.position : undefined}
				tabIndex={interactive ? 0 : -1}
				title={label}
				className={cn(
					"absolute outline-none focus-visible:ring-2 focus-visible:ring-ring",
					interactive && (isVertical ? "cursor-row-resize" : "cursor-col-resize"),
					gone && "opacity-30",
					className
				)}
				style={isVertical ? { top: shownPosition * zoom } : { left: shownPosition * zoom }}
				onPointerDown={
					interactive
						? event => {
								startDrag(event, target, at)
							}
						: undefined
				}
				onKeyDown={
					interactive
						? event => {
								onKey(event, target, at)
							}
						: undefined
				}
				onBlur={event => {
					// Left while still there (a refused move), not for a dialog the move opened (the author's name).
					const to = event.relatedTarget

					if (
						movedTabRef.current?.from === event.currentTarget &&
						event.currentTarget.isConnected &&
						!(to instanceof Element && to.closest('[role="dialog"], [role="alertdialog"]') !== null)
					) {
						movedTabRef.current = null
					}
				}}
				{...(interactive ? dragProps : {})}
			>
				{content}
			</div>
		)
	}

	const horizontalOrigin = shownRuler === undefined ? 0 : rtl ? (area?.right ?? shownRuler.right.at) : (area?.left ?? shownRuler.left.at)
	const marginSlider = (side: RulerMargin): ReactNode => {
		if (shownRuler === undefined) {
			return null
		}

		const edge = shownRuler[side]
		const length = side === "right" ? shownRuler.width - edge.at : side === "bottom" ? shownRuler.height - edge.at : edge.at
		const isVertical = side === "top" || side === "bottom"

		return slider(
			side,
			{ kind: "margin", side },
			edge.at,
			t(MARGIN_KEYS[side]),
			Math.round((length - edge.extra) * 15),
			enabled.margins,
			isVertical ? "left-0 h-1.5 w-full -translate-y-1/2" : "top-0 h-full w-1.5 -translate-x-1/2",
			null
		)
	}

	const indentLabel = (handle: IndentHandle): string =>
		t(
			handle === "firstLine"
				? "previewDocxRulerFirstLine"
				: handle === "hanging"
					? "previewDocxRulerHanging"
					: (handle === "start") !== rtl
						? "previewDocxRulerLeftIndent"
						: "previewDocxRulerRightIndent"
		)

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{active ? (
				<div
					className="flex shrink-0 border-b bg-muted text-muted-foreground select-none"
					style={{ height: SIZE }}
				>
					<button
						type="button"
						className="flex shrink-0 items-center justify-center border-r outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
						style={{ width: SIZE }}
						disabled={!enabled.tabs}
						aria-label={t("previewDocxRulerTabSelector", { alignment: t(ALIGNMENT_KEYS[alignment]) })}
						title={t("previewDocxRulerTabSelector", { alignment: t(ALIGNMENT_KEYS[alignment]) })}
						onPointerDown={event => {
							event.preventDefault()
						}}
						onClick={() => {
							setAlignment(nextTabAlignment(alignment))
						}}
					>
						<TabGlyph alignment={alignment} />
					</button>
					<div
						ref={hBarRef}
						role="group"
						aria-label={t("previewDocxRuler")}
						className="relative min-w-0 flex-1 overflow-hidden"
					>
						{shownRuler === undefined ? null : (
							<div
								ref={hScaleRef}
								className="absolute inset-y-0 left-0 bg-muted"
								style={{ width: shownRuler.width * zoom }}
								onPointerDown={
									enabled.tabs && area !== undefined
										? event => {
												startDrag(event, { kind: "newTab" })
											}
										: undefined
								}
								{...(enabled.tabs ? dragProps : {})}
							>
								{shownRuler.columns.map(column => (
									<div
										key={column.left}
										className="absolute inset-y-0.5 bg-background"
										style={{ left: column.left * zoom, width: (column.right - column.left) * zoom }}
									/>
								))}
								<Ticks
									ticks={rulerTicks(shownRuler.width, horizontalOrigin, unit, zoom)}
									zoom={zoom}
									vertical={false}
								/>
								{marginSlider("left")}
								{marginSlider("right")}
								{markers === undefined || indent === undefined ? null : (
									<>
										{slider(
											"firstLine",
											{ kind: "indent", handle: "firstLine" },
											markers.firstLine,
											indentLabel("firstLine"),
											indent.start + indent.firstLine - indent.hanging,
											enabled.indent,
											"top-0 h-2 w-2.5 -translate-x-1/2",
											<Triangle down />
										)}
										{slider(
											"hanging",
											{ kind: "indent", handle: "hanging" },
											markers.start,
											indentLabel("hanging"),
											indent.start,
											enabled.indent,
											"top-[13px] h-1.5 w-2.5 -translate-x-1/2",
											<Triangle down={false} />
										)}
										{slider(
											"start",
											{ kind: "indent", handle: "start" },
											markers.start,
											indentLabel("start"),
											indent.start,
											enabled.indent,
											"top-[19px] h-[5px] w-2.5 -translate-x-1/2 border border-foreground/70 bg-background",
											null
										)}
										{slider(
											"end",
											{ kind: "indent", handle: "end" },
											markers.end,
											indentLabel("end"),
											indent.end,
											enabled.indent,
											"top-[13px] h-1.5 w-2.5 -translate-x-1/2",
											<Triangle down={false} />
										)}
									</>
								)}
								{area === undefined
									? null
									: (tabs ?? []).map(stop =>
											slider(
												`tab:${String(stop.position)}`,
												{ kind: "tab", stop },
												tabMarkerX(stop.position, area, rtl),
												t("previewDocxRulerTabStop", { alignment: t(ALIGNMENT_KEYS[stop.alignment]) }),
												stop.position,
												enabled.tabs,
												"top-[11px] flex h-2.5 w-2.5 -translate-x-1/2 items-center justify-center",
												<TabGlyph alignment={stop.alignment} />
											)
										)}
								{drag?.target.kind === "newTab" && !drag.off ? (
									<div
										className="pointer-events-none absolute top-[11px] flex h-2.5 w-2.5 -translate-x-1/2 items-center justify-center"
										style={{ left: drag.at * zoom }}
									>
										<TabGlyph alignment={alignment} />
									</div>
								) : null}
							</div>
						)}
					</div>
				</div>
			) : null}
			<div className="flex min-h-0 min-w-0 flex-1">
				{active ? (
					<div
						ref={vBarRef}
						role="group"
						aria-label={t("previewDocxRulerVertical")}
						className="relative shrink-0 overflow-hidden border-r bg-muted text-muted-foreground select-none"
						style={{ width: SIZE }}
					>
						{shownRuler === undefined ? null : (
							<div
								ref={vScaleRef}
								className="absolute inset-x-0 top-0"
								style={{ height: shownRuler.height * zoom }}
							>
								<div
									className="absolute inset-x-0.5 bg-background"
									style={{ top: shownRuler.top.at * zoom, height: (shownRuler.bottom.at - shownRuler.top.at) * zoom }}
								/>
								<Ticks
									ticks={rulerTicks(shownRuler.height, shownRuler.top.at, unit, zoom)}
									zoom={zoom}
									vertical
								/>
								{marginSlider("top")}
								{marginSlider("bottom")}
							</div>
						)}
					</div>
				) : null}
				{children}
			</div>
			{drag === null || drag.off ? null : (
				<div
					aria-hidden
					className={cn(
						"pointer-events-none fixed z-30 border-dashed border-foreground/60",
						vertical(drag.target) ? "h-0 border-t" : "w-0 border-l"
					)}
					style={
						vertical(drag.target)
							? { top: drag.guide.at, left: drag.guide.from, width: drag.guide.length }
							: { left: drag.guide.at, top: drag.guide.from, height: drag.guide.length }
					}
				/>
			)}
		</div>
	)
}

function Ticks({ ticks, zoom, vertical }: { ticks: readonly RulerTick[]; zoom: number; vertical: boolean }) {
	return (
		<svg
			aria-hidden
			className="pointer-events-none absolute inset-0 size-full overflow-visible"
		>
			{ticks.map(tick => {
				const at = tick.at * zoom

				if (tick.label !== undefined) {
					return (
						<text
							key={tick.at}
							x={vertical ? SIZE / 2 : at}
							y={vertical ? at : SIZE / 2}
							textAnchor="middle"
							dominantBaseline="central"
							className="fill-current text-[9px]"
						>
							{tick.label}
						</text>
					)
				}

				const length = tick.kind === "minor" ? 2 : tick.kind === "half" ? 5 : 7
				const from = (SIZE - length) / 2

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

function Triangle({ down }: { down: boolean }) {
	return (
		<svg
			aria-hidden
			viewBox="0 0 10 6"
			className="pointer-events-none size-full fill-background stroke-foreground/70"
		>
			<path d={down ? "M0.5 0.5H9.5L5 5.5Z" : "M0.5 5.5H9.5L5 0.5Z"} />
		</svg>
	)
}

// Word's tab stop glyphs: an L for a left stop, an inverted T for a centred one, a reversed L for a right one, the
// T with a dot for a decimal one, a bar for a bar tab.
function TabGlyph({ alignment }: { alignment: DocxTabAlignment }) {
	const paths: Readonly<Record<DocxTabAlignment, string>> = {
		left: "M2 1V8H8",
		center: "M5 1V8M1 8H9",
		right: "M8 1V8H2",
		decimal: "M5 1V8M1 8H9",
		bar: "M5 1V9"
	}

	return (
		<svg
			aria-hidden
			viewBox="0 0 10 10"
			className="pointer-events-none size-2.5 fill-none stroke-foreground"
			strokeWidth={1.5}
		>
			<path d={paths[alignment]} />
			{alignment === "decimal" ? (
				<circle
					cx={7.5}
					cy={5}
					r={0.9}
					className="fill-foreground stroke-none"
				/>
			) : null}
		</svg>
	)
}
