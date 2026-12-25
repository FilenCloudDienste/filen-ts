import { isImeKeydown } from "@filen/shared/keymap"
import {
	Fragment,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject
} from "react"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId, type SheetLayout } from "../../../core/sheet/protocol"
import type { DrawingAnchor } from "../../../core/xlsx/drawings/anchor"
import type { SheetFormControl, SheetFormControls, SheetFormControlValue } from "../../../core/xlsx/controls/feature"
import { isMacPlatform, shortcutOf, type SheetKeyBindings } from "../keys"
import type { GridAxes, SheetGridModel } from "../model"
import type { SheetGridHandle } from "../SheetGrid"
import { settled } from "../settled"
import { useDragEscape } from "./dragEscape"
import {
	anchorBox,
	anchorOf,
	draggedBox,
	mirroredHandle,
	nearView,
	otherPanes,
	placeOnScreen,
	sameKeys,
	type Handle,
	type ScreenPlacement,
	type SheetBox
} from "./geometry"
import { overlapping, unfilledCells } from "./ink"

// A sheet's form controls over the grid (SheetGrid's children), drawn as Excel draws its classic controls and placed
// on their anchors on every frame the grid draws (a style written only when it changes). Only the controls on screen
// or near it are mounted (and the selected one), none whose rows or columns are all hidden: a sheet's thousands of
// check boxes cost what the view shows. Operated as in Excel: a check box toggles, an option button is chosen, a
// drop-down opens its list, a list box selects, a spin button and a scroll bar step (a scroll bar's track pages, its
// thumb drags). A button runs nothing. A secondary press (or Ctrl/Cmd with a press) selects a control instead, for its
// menu: the selected control is framed, moved by dragging, resized by its handles, and deleted with Delete. Undo and
// redo act on the grid's keys; Escape cancels a drag, else gives the keys back to the grid. A finger that moves over a
// control not selected pans the sheet, except over a scroll bar or a list, which use it themselves.

export interface SheetFormControlsProps {
	readonly grid: SheetGridModel
	readonly handle: RefObject<SheetGridHandle | null>
	readonly sheet: SheetId
	readonly controls: SheetFormControls | undefined
	// Each control's state and a list's items (formControl.values), by key.
	readonly values: ReadonlyMap<number, SheetFormControlValue>
	// Controls are operated (a view-only file shows them only).
	readonly usable: boolean
	// Controls are selected, moved, resized and deleted.
	readonly editable: boolean
	readonly selected: number | null
	readonly onChange: (control: SheetFormControl, value: number) => void
	readonly onSelect: (control: SheetFormControl | null) => void
	// Resolves false when the move was refused: what the drag showed goes back.
	readonly onMove: (control: SheetFormControl, anchor: DrawingAnchor) => Promise<boolean>
	readonly onDelete: (control: SheetFormControl) => void
	// A double-click on the selected control, or Enter on it (Format Control).
	readonly onActivate?: (control: SheetFormControl) => void
	// Given while the workbook's macros may run: a button carrying a macro runs it when activated (a click, Enter or
	// Space). `element` is the button's box as drawn.
	readonly onMacroPress?: (control: SheetFormControl, element: HTMLElement) => void
	// The accessible name of a control without text of its own.
	readonly label: (control: SheetFormControl) => string
	// The grid's shortcut keys (SheetGrid's bindings): undo and redo act on them here too.
	readonly bindings?: SheetKeyBindings
	// Command is the primary modifier, as on a Mac (detected from the platform when absent).
	readonly mac?: boolean
}

// Points to pixels; Excel's controls draw their text in 8 pt.
const PT = 96 / 72
const FONT_PT = 8
const DRAG_SLOP = 3
// How far a finger may stray and still tap, px.
const TAP_SLOP = 10
const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"]

const FACE = "#f0f0f0"
const EDGE = "#a0a0a0"
const DARK = "#696969"
const INK = "#000000"
const SELECTED = "#0078d7"
// Text straight on the cells, where they have no fill: what the grid draws automatic text in.
const CELL_INK = "var(--fo-sheet-text, #000000)"

// The box of a check box or option button, the space before it and the one before its caption, px at 100 %.
const TICK_SIZE = 13
const TICK_INSET = 2
const TICK_GAP = 4

const MAC = isMacPlatform()

const NO_KEYS: ReadonlySet<number> = new Set()

// A control is mounted once its box comes within this share of the view's size, and kept until past KEEP_MARGIN.
const MOUNT_MARGIN = 0.5
const KEEP_MARGIN = 1

interface Placed {
	shown: boolean
	pane: string
	paneSize: string
	element: string
	size: string
}

interface Drag {
	readonly pointerId: number
	// The element pressed, which holds the pointer.
	readonly element: Element
	readonly control: SheetFormControl
	readonly handle: Handle | null
	readonly startX: number
	readonly startY: number
	readonly start: SheetBox
	moved: boolean
}

// A finger that pressed a control not selected: past TAP_SLOP it pans the sheet.
interface Pan {
	readonly pointerId: number
	readonly key: number
	x: number
	y: number
	moved: boolean
}

function keep(event: PointerEvent): void {
	event.stopPropagation()
}

export function SheetFormControls(props: SheetFormControlsProps) {
	const { grid, handle, sheet, controls, selected } = props
	const elements = useRef(new Map<number, HTMLDivElement>())
	// The copies of controls drawn in the other panes of a split window that show part of them, by key and copy.
	const echoElements = useRef(new Map<number, Map<number, HTMLDivElement>>())
	// How many copies each control has (none: not listed), by key.
	const [echoes, setEchoes] = useState<ReadonlyMap<number, number>>(new Map())
	const echoesRef = useRef<ReadonlyMap<number, number>>(echoes)
	// The controls mounted (on screen or near it), by key.
	const [near, setNear] = useState<ReadonlySet<number>>(new Set())
	const nearRef = useRef<ReadonlySet<number>>(near)
	// place() as the frames call it, for a placing that cannot wait for the next frame.
	const placeNow = useRef<(() => void) | null>(null)
	const written = useRef(new WeakMap<HTMLElement, Placed>())
	const draft = useRef<{ key: number; box: SheetBox } | null>(null)
	const drag = useRef<Drag | null>(null)
	const pan = useRef<Pan | null>(null)
	// A pan just ended (or gave way to a pinch): the click that may follow it operates nothing.
	const panned = useRef(false)
	// The panes whose drop-down is open, over the others.
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
	// The controls whose text stands on a filled cell or a drawing.
	const [onFill, setOnFill] = useState<ReadonlySet<number>>(new Set())
	const onFillRef = useRef<ReadonlySet<number>>(onFill)
	const latest = useRef(props)
	const [scale, setScale] = useState(1)
	const list = controls?.controls ?? []

	useEffect(() => {
		latest.current = props
	})

	const setEcho = (key: number, echo: number, element: HTMLDivElement | null): void => {
		const held = echoElements.current.get(key)

		if (element !== null) {
			if (held === undefined) echoElements.current.set(key, new Map([[echo, element]]))
			else held.set(echo, element)
		} else if (held !== undefined) {
			held.delete(echo)

			if (held.size === 0) echoElements.current.delete(key)
		}
	}

	// A new listing (the answer to a move) replaces what a drag showed.
	useEffect(() => {
		draft.current = null
	}, [controls])

	useEffect(() => {
		const gridHandle = handle.current

		if (gridHandle === null) return undefined

		let cellsRead = -1

		const place = (): void => {
			const view = gridHandle.renderer.currentView()
			const axes = grid.axes(sheet)
			const layout = grid.layout(sheet)
			const current = latest.current
			const nextEchoes = new Map<number, number>()
			const nextNear = new Set<number>()
			const styles = written.current
			const placedOf = (element: HTMLElement): Placed => {
				let placed = styles.get(element)

				if (placed === undefined) {
					placed = { shown: false, pane: "", paneSize: "", element: "", size: "" }
					styles.set(element, placed)
				}

				return placed
			}
			// A control's copies from `from` on are hidden (they go with the next render).
			const hideEchoes = (key: number, from: number): void => {
				const held = echoElements.current.get(key)

				if (held === undefined) return

				for (const [echo, element] of held) {
					const pane = element.parentElement

					if (echo >= from && pane !== null) hidePane(pane, placedOf(element))
				}
			}

			for (const control of current.controls?.controls ?? []) {
				const element = elements.current.get(control.key)
				const pane = element?.parentElement
				const dragged = draft.current?.key === control.key ? draft.current : null

				if (view === null || axes === null || layout === null) {
					if (element !== undefined && pane !== null && pane !== undefined) hidePane(pane, placedOf(element))

					hideEchoes(control.key, 0)
					continue
				}

				const box = dragged === null ? anchorBox(control.anchor, axes) : dragged.box

				// All its rows or columns hidden: nothing to show.
				if ((box.width === 0 || box.height === 0) && dragged === null && control.key !== current.selected) {
					if (element !== undefined && pane !== null && pane !== undefined) hidePane(pane, placedOf(element))

					hideEchoes(control.key, 0)
					continue
				}

				const at = placeOnScreen(view, box)
				const others = otherPanes(view, box)

				if (
					dragged !== null ||
					control.key === current.selected ||
					control.key === pan.current?.key ||
					others.length > 0 ||
					nearView(view, at.box, MOUNT_MARGIN) ||
					(nearRef.current.has(control.key) && nearView(view, at.box, KEEP_MARGIN))
				)
					nextNear.add(control.key)

				if (others.length > 0) nextEchoes.set(control.key, others.length)
				if (element === undefined || pane === null || pane === undefined) continue

				const placed = placedOf(element)
				const x = layout.rightToLeft ? view.width - at.box.x - at.box.width : at.box.x
				const clipX = layout.rightToLeft ? view.width - at.clip.x - at.clip.width : at.clip.x
				const held = others.length === 0 ? undefined : echoElements.current.get(control.key)

				// The other panes of a split window that show part of it draw it too, each clipped to its pane.
				others.forEach((part, echo) => {
					const copy = held?.get(echo)
					const copyPane = copy?.parentElement

					if (copy === undefined || copyPane === null || copyPane === undefined) return

					const partX = layout.rightToLeft ? view.width - part.box.x - part.box.width : part.box.x
					const partClipX = layout.rightToLeft ? view.width - part.clip.x - part.clip.width : part.clip.x

					placePane(copyPane, copy, placedOf(copy), part, partX, partClipX)
				})
				hideEchoes(control.key, others.length)

				// Off screen, a control's pane is hidden and left where it was (the selected one is placed wherever it is).
				if (!nearView(view, at.box, 0) && dragged === null && control.key !== current.selected) {
					hidePane(pane, placed)
					continue
				}

				placePane(pane, element, placed, at, x, clipX)
			}

			// The copies of a control being dragged (or panned on) stay mounted (hidden when they show nothing) until that
			// ends: one may hold the pointer capture, which goes with its element.
			const dragging = drag.current?.control.key ?? pan.current?.key

			if (dragging !== undefined) {
				const held = echoesRef.current.get(dragging) ?? 0

				if (held > (nextEchoes.get(dragging) ?? 0)) nextEchoes.set(dragging, held)
			}

			if (view !== null && axes !== null && layout !== null) {
				const before = nearRef.current
				const moved = !sameKeys(before, nextNear)
				const cells = grid.cellsVersion()

				if (moved) {
					nearRef.current = nextNear
					setNear(nextNear)
				}

				// What lies under the text is read again only when the cells or the layout changed, else only for the controls
				// just mounted.
				if (moved || cells !== cellsRead) {
					const mounted = (current.controls?.controls ?? []).filter(control => nextNear.has(control.key))
					const known = cells === cellsRead ? before : NO_KEYS
					const filled = filledUnder(onFillRef.current, known, mounted, grid, sheet, layout, axes)

					cellsRead = cells

					if (!sameKeys(onFillRef.current, filled)) {
						onFillRef.current = filled
						setOnFill(filled)
					}
				}
			}

			if (!sameCounts(echoesRef.current, nextEchoes)) {
				echoesRef.current = nextEchoes
				setEchoes(nextEchoes)
			}

			if (axes !== null) setScale(previous => (previous === axes.scale ? previous : axes.scale))
		}

		place()
		placeNow.current = place

		const stop = gridHandle.onFrame(place)

		return () => {
			stop()

			if (placeNow.current === place) placeNow.current = null
		}
	}, [grid, handle, sheet, controls])

	// Controls and copies just rendered are placed at once: the grid draws no frame until something on it changes.
	useEffect(() => {
		if (echoes.size > 0 || near.size > 0) placeNow.current?.()
	}, [echoes, near])

	// A newly selected control takes the keys.
	useEffect(() => {
		if (selected === null) return

		const element = elements.current.get(selected)
		const root = element?.closest(".fo-sheet")
		const active = element?.ownerDocument.activeElement

		if (element !== undefined && (active === null || active === element.ownerDocument.body || root?.contains(active ?? null) === true))
			element.focus({ preventScroll: true })
	}, [selected])

	const repaint = (): void => {
		handle.current?.renderer.schedule()
	}

	// The control goes back where it was, still selected.
	useDragEscape(drag, () => {
		draft.current = null
		repaint()
	})

	const setPaneOpen = (pane: string, opened: boolean): void => {
		setOpen(previous => {
			if (previous.has(pane) === opened) return previous

			const next = new Set(previous)

			if (opened) next.add(pane)
			else next.delete(pane)

			return next
		})
	}

	const begin = (event: PointerEvent<HTMLElement>, control: SheetFormControl, part: Handle | null): void => {
		event.stopPropagation()

		const axes = grid.axes(sheet)

		if (!props.editable || axes === null || event.button !== 0) return

		event.preventDefault()
		event.currentTarget.setPointerCapture(event.pointerId)
		drag.current = {
			pointerId: event.pointerId,
			element: event.currentTarget,
			control,
			handle: part,
			startX: event.clientX,
			startY: event.clientY,
			start: anchorBox(control.anchor, axes),
			moved: false
		}
	}

	// A finger down on a control not selected. The pointer is captured only once it pans: a tap's click stays the
	// control's.
	const press = (event: PointerEvent<HTMLElement>, control: SheetFormControl): void => {
		if (event.pointerType !== "touch" || !event.isPrimary || !pansSheet(control) || inList(event.target)) return

		pan.current = { pointerId: event.pointerId, key: control.key, x: event.clientX, y: event.clientY, moved: false }
	}

	const panBy = (event: PointerEvent<HTMLElement>): void => {
		const current = pan.current

		if (current === null || current.pointerId !== event.pointerId) return

		// Another finger on the cells makes a pinch: the zoom moves the sheet, and this finger operates nothing.
		if ((handle.current?.renderer.fingersDown() ?? 0) > 1) {
			panned.current = true
			pan.current = null

			return
		}

		const dx = event.clientX - current.x
		const dy = event.clientY - current.y

		if (!current.moved) {
			if (Math.hypot(dx, dy) <= TAP_SLOP) return

			current.moved = true
			event.currentTarget.setPointerCapture(event.pointerId)
		}

		current.x = event.clientX
		current.y = event.clientY
		handle.current?.renderer.scrollBy(grid.layout(sheet)?.rightToLeft === true ? dx : -dx, -dy)
	}

	const endPan = (event: PointerEvent<HTMLElement>): void => {
		if (pan.current?.pointerId !== event.pointerId) return

		panned.current = pan.current.moved
		pan.current = null
	}

	const follow = (event: PointerEvent<HTMLElement>): void => {
		const current = drag.current

		if (current === null || current.pointerId !== event.pointerId) return

		const mirrored = grid.layout(sheet)?.rightToLeft === true
		const dx = (event.clientX - current.startX) * (mirrored ? -1 : 1)
		const dy = event.clientY - current.startY

		if (!current.moved && Math.abs(dx) < DRAG_SLOP && Math.abs(dy) < DRAG_SLOP) return

		current.moved = true

		const side = mirrored ? mirroredHandle(current.handle) : current.handle

		draft.current = { key: current.control.key, box: draggedBox(current.start, side, dx, dy, event.shiftKey) }
		repaint()
	}

	const end = (event: PointerEvent<HTMLElement>, commit: boolean): void => {
		const current = drag.current

		if (current === null || current.pointerId !== event.pointerId) return

		drag.current = null

		const shown = draft.current
		const axes = grid.axes(sheet)

		if (!commit || !current.moved || shown === null || shown.key !== current.control.key || axes === null) {
			draft.current = null
			repaint()

			return
		}

		const anchor = anchorOf(current.control.anchor, shown.box, axes, { rows: SHEET_MAX_ROWS, cols: SHEET_MAX_COLS })

		void props.onMove(current.control, anchor).then(moved => {
			if (!moved && draft.current === shown) {
				draft.current = null
				repaint()
			}
		})
	}

	// A press that selects rather than operates: a secondary one (its menu follows), or one with Ctrl/Cmd.
	const selects = (event: PointerEvent<HTMLElement>): boolean =>
		props.editable && ((event.button !== 0 && event.pointerType === "mouse") || event.ctrlKey || event.metaKey)

	// Undo or redo with the keys on a control. One the step took away leaves them to the grid.
	const step = (element: HTMLElement, back: boolean): void => {
		settled(
			(back ? grid.undo() : grid.redo()).then(() => {
				// Once what the step changed is drawn, and a control its frame found no longer near is taken out.
				requestAnimationFrame(() => {
					requestAnimationFrame(() => {
						const active = element.ownerDocument.activeElement

						if (!element.isConnected && (active === null || active === element.ownerDocument.body)) handle.current?.focus()
					})
				})
			})
		)
	}

	// The keys a control leaves (its own, handled in its view, stop there).
	const keyDown = (event: KeyboardEvent<HTMLElement>, control: SheetFormControl): void => {
		// An input method's keys are its own.
		if (isImeKeydown(event.nativeEvent)) return

		const isSelected = selected === control.key
		const shortcut = shortcutOf(event, props.mac ?? MAC, props.bindings)

		if ((shortcut === "undo" || shortcut === "redo" || shortcut === "redoOrRepeat") && grid.canChange()) {
			step(event.currentTarget, shortcut === "undo")
		} else if (event.key === "Escape") {
			if (isSelected) props.onSelect(null)

			handle.current?.focus()
		} else if (!isSelected) {
			return
		} else if (event.key === "Delete" || event.key === "Backspace") {
			props.onDelete(control)
		} else if (event.key === "Enter" || event.key === "F2") {
			props.onActivate?.(control)
		} else return

		event.preventDefault()
		event.stopPropagation()
	}

	const axes = grid.axes(sheet)
	// Group boxes and labels lie under the controls they frame or name.
	const ordered = [...list.filter(control => passive(control)), ...list.filter(control => !passive(control))]

	// A control's pane: `echo` null for the control itself, else the index of a copy drawn in another pane of a split
	// window that shows part of it (operated and pressed as the control is; its name and its place in the tab order stay
	// with the control).
	const controlPane = (control: SheetFormControl, echo: number | null): ReactNode => {
		const id = echo === null ? String(control.key) : `${String(control.key)}:${String(echo)}`
		const isSelected = selected === control.key
		const value = props.values.get(control.key)
		const box = axes === null ? null : anchorBox(control.anchor, axes)

		return (
			<div
				key={id}
				className="fo-sheet-control-pane"
				style={{
					position: "absolute",
					left: 0,
					top: 0,
					overflow: "hidden",
					visibility: "hidden",
					pointerEvents: "none",
					// An open list lies over the controls below it, the selected one too.
					zIndex: open.has(id) ? 2 : isSelected ? 1 : undefined
				}}
			>
				<div
					ref={element => {
						if (echo !== null) setEcho(control.key, echo, element)
						else if (element === null) elements.current.delete(control.key)
						else elements.current.set(control.key, element)
					}}
					className={echo === null ? "fo-sheet-control" : "fo-sheet-control-echo"}
					data-control-key={echo === null ? control.key : undefined}
					data-selected={isSelected && echo === null ? "" : undefined}
					aria-hidden={echo === null ? undefined : true}
					tabIndex={echo === null ? (isSelected ? 0 : -1) : undefined}
					style={{
						position: "absolute",
						left: 0,
						top: 0,
						// A group box or label takes presses only on its frame and text; the cells under it get the rest.
						pointerEvents: passive(control) && !isSelected ? "none" : "auto",
						outline: "none",
						fontFamily: "'Segoe UI', Tahoma, Arial, sans-serif",
						fontSize: FONT_PT * PT * scale,
						lineHeight: 1.2,
						color: INK,
						userSelect: "none",
						cursor: isSelected ? "move" : "default",
						// A finger drags it once selected; until then it pans the sheet (by hand: the grid's scroller is not
						// an ancestor).
						touchAction: isSelected || pansSheet(control) ? "none" : undefined
					}}
					onPointerDownCapture={event => {
						pan.current = null
						panned.current = false

						if (isSelected) {
							// A handle starts its own drag.
							if (!(event.target instanceof Element && event.target.hasAttribute("data-handle"))) begin(event, control, null)

							return
						}

						if (!selects(event)) {
							press(event, control)

							return
						}

						props.onSelect(control)

						// A secondary press goes on to the grid's menu; a modified primary one stops here.
						if (event.button === 0) {
							event.preventDefault()
							event.stopPropagation()
						}
					}}
					onPointerMove={event => {
						follow(event)
						panBy(event)
					}}
					onPointerUp={event => {
						end(event, true)
						endPan(event)
					}}
					onPointerCancel={event => {
						end(event, false)
						endPan(event)
					}}
					onClickCapture={event => {
						if (!panned.current) return

						panned.current = false
						event.stopPropagation()
					}}
					onDoubleClick={event => {
						if (!isSelected) return

						event.stopPropagation()
						props.onActivate?.(control)
					}}
					onKeyDown={event => {
						keyDown(event, control)
					}}
					onWheel={event => {
						handle.current?.renderer.wheelOver(event)
					}}
				>
					<ControlView
						control={control}
						value={value?.value ?? 0}
						items={value?.items ?? []}
						scale={scale}
						usable={props.usable && !isSelected}
						selected={isSelected}
						tabbable={echo === null}
						ink={onFill.has(control.key) ? INK : CELL_INK}
						label={control.text === "" ? props.label(control) : control.text}
						wide={box !== null && box.width > box.height}
						onChange={next => {
							props.onChange(control, next)
						}}
						onOpen={opened => {
							setPaneOpen(id, opened)
						}}
						{...(props.onMacroPress !== undefined && control.kind === "button" && control.macro !== null && !isSelected
							? {
									onPress: (element: HTMLElement) => {
										props.onMacroPress?.(control, element)
									}
								}
							: {})}
					/>
					{isSelected ? (
						<Frame
							resizable={props.editable}
							onHandle={(event, part) => {
								begin(event, control, part)
							}}
							onMove={follow}
							onEnd={end}
						/>
					) : null}
				</div>
			</div>
		)
	}

	return (
		<>
			{ordered.map(control => {
				// Away from the view: nothing mounted.
				if (!near.has(control.key) && selected !== control.key) return null

				const count = echoes.get(control.key) ?? 0

				// Its copies beside it: the object's own pane stays the same element as they come and go.
				return (
					<Fragment key={control.key}>
						{controlPane(control, null)}
						{count === 0 ? null : Array.from({ length: count }, (_, k) => controlPane(control, k))}
					</Fragment>
				)
			})}
		</>
	)
}

function hidePane(pane: HTMLElement, placed: Placed): void {
	if (!placed.shown) return

	pane.style.visibility = "hidden"
	placed.shown = false
}

// A control's pane at its clip and the control at its box in it (laid out at `x`, the clip at `clipX`: mirrored for a
// right-to-left sheet); a style is written only when it changes.
function placePane(pane: HTMLElement, element: HTMLElement, placed: Placed, at: ScreenPlacement, x: number, clipX: number): void {
	const paneTransform = `translate(${String(clipX)}px, ${String(at.clip.y)}px)`
	const paneSize = `${String(at.clip.width)}x${String(at.clip.height)}`
	const transform = `translate(${String(x - clipX)}px, ${String(at.box.y - at.clip.y)}px)`
	const size = `${String(Math.max(1, at.box.width))}x${String(Math.max(1, at.box.height))}`

	if (placed.pane !== paneTransform) {
		pane.style.transform = paneTransform
		placed.pane = paneTransform
	}

	if (placed.paneSize !== paneSize) {
		pane.style.width = `${String(at.clip.width)}px`
		pane.style.height = `${String(at.clip.height)}px`
		placed.paneSize = paneSize
	}

	if (placed.element !== transform) {
		element.style.transform = transform
		placed.element = transform
	}

	if (placed.size !== size) {
		element.style.width = `${String(Math.max(1, at.box.width))}px`
		element.style.height = `${String(Math.max(1, at.box.height))}px`
		placed.size = size
	}

	if (!placed.shown) {
		pane.style.visibility = "visible"
		placed.shown = true
	}
}

function sameCounts(a: ReadonlyMap<number, number>, b: ReadonlyMap<number, number>): boolean {
	if (a.size !== b.size) return false

	for (const [key, count] of b) if (a.get(key) !== count) return false

	return true
}

function passive(control: SheetFormControl): boolean {
	return control.kind === "groupBox" || control.kind === "label"
}

// Whether a finger moved over the control (not selected) pans the sheet: a scroll bar and a list use it themselves.
function pansSheet(control: SheetFormControl): boolean {
	return control.kind !== "scrollBar" && control.kind !== "listBox"
}

// Whether a press is on a list's items (an open drop-down's).
function inList(target: EventTarget): boolean {
	return target instanceof Element && target.closest('[role="listbox"]') !== null
}

// The controls whose text, drawn on the sheet itself, starts on a cell with a fill or on a drawing (drawn below the
// controls, in the file's colours); `previous`' answer for the controls in `known` and while a cell is not loaded.
function filledUnder(
	previous: ReadonlySet<number>,
	known: ReadonlySet<number>,
	controls: readonly SheetFormControl[],
	grid: SheetGridModel,
	sheet: SheetId,
	layout: SheetLayout,
	axes: GridAxes
): ReadonlySet<number> {
	const filled = new Set<number>()
	let drawings: readonly SheetBox[] | null = null

	for (const control of controls) {
		if (control.text === "" || (control.kind !== "checkBox" && control.kind !== "optionButton" && control.kind !== "label")) continue

		if (known.has(control.key)) {
			if (previous.has(control.key)) filled.add(control.key)

			continue
		}

		const box = anchorBox(control.anchor, axes)
		const label = control.kind === "label"
		const inset = Math.min(Math.max(1, box.width - 1), label ? 1 : (TICK_INSET + TICK_SIZE + TICK_GAP + 1) * axes.scale)
		const at = {
			// Laid out from the left on a right-to-left sheet too.
			x: layout.rightToLeft ? box.x + box.width - inset : box.x + inset,
			y: box.y + (label ? Math.min(box.height / 2, 0.6 * FONT_PT * PT * axes.scale) : box.height / 2),
			width: 1,
			height: 1
		}

		drawings ??= (layout.extensions?.drawings?.objects ?? [])
			.filter(object => !object.hidden)
			.map(object => anchorBox(object.anchor, axes))

		const clear = !drawings.some(drawing => overlapping(drawing, at)) && unfilledCells(grid, sheet, layout, axes, at)

		if (clear === undefined ? previous.has(control.key) : !clear) filled.add(control.key)
	}

	return filled
}

// The width of a group box's frame that takes presses, px at 100 %.
const FRAME_HIT = 4

function Frame(props: {
	resizable: boolean
	onHandle: (event: PointerEvent<HTMLElement>, part: Handle) => void
	onMove: (event: PointerEvent<HTMLElement>) => void
	onEnd: (event: PointerEvent<HTMLElement>, commit: boolean) => void
}) {
	const at: Readonly<Record<Handle, { left: string; top: string; cursor: string }>> = {
		nw: { left: "0%", top: "0%", cursor: "nwse-resize" },
		n: { left: "50%", top: "0%", cursor: "ns-resize" },
		ne: { left: "100%", top: "0%", cursor: "nesw-resize" },
		e: { left: "100%", top: "50%", cursor: "ew-resize" },
		se: { left: "100%", top: "100%", cursor: "nwse-resize" },
		s: { left: "50%", top: "100%", cursor: "ns-resize" },
		sw: { left: "0%", top: "100%", cursor: "nesw-resize" },
		w: { left: "0%", top: "50%", cursor: "ew-resize" }
	}

	return (
		<div style={{ position: "absolute", inset: 0, outline: `1px dashed ${SELECTED}`, pointerEvents: "none" }}>
			{props.resizable
				? HANDLES.map(part => (
						<div
							key={part}
							data-handle={part}
							style={{
								position: "absolute",
								left: at[part].left,
								top: at[part].top,
								width: 7,
								height: 7,
								transform: "translate(-50%, -50%)",
								background: "#ffffff",
								border: `1px solid ${SELECTED}`,
								cursor: at[part].cursor,
								pointerEvents: "auto",
								touchAction: "none"
							}}
							onPointerDown={event => {
								props.onHandle(event, part)
							}}
							onPointerMove={props.onMove}
							onPointerUp={event => {
								props.onEnd(event, true)
							}}
							onPointerCancel={event => {
								props.onEnd(event, false)
							}}
						/>
					))
				: null}
		</div>
	)
}

interface ViewProps {
	readonly control: SheetFormControl
	readonly value: number
	readonly items: readonly string[]
	readonly scale: number
	readonly usable: boolean
	// Selected, not operated: a finger on it drags it.
	readonly selected: boolean
	// It takes Tab (false: a copy in another pane of a split window).
	readonly tabbable: boolean
	// The colour of text drawn straight on the cells.
	readonly ink: string
	readonly label: string
	// Its box is wider than tall (a spin button then steps across).
	readonly wide: boolean
	readonly onChange: (value: number) => void
	// A drop-down's list opened or closed.
	readonly onOpen: (open: boolean) => void
	// A button that runs its macro when activated.
	readonly onPress?: (element: HTMLElement) => void
}

// One control drawn at its box (100 % of the element), operated when usable.
function ControlView(props: ViewProps): ReactNode {
	switch (props.control.kind) {
		case "checkBox":
		case "optionButton":
			return <Toggle {...props} />
		case "dropDown":
			return <DropDown {...props} />
		case "listBox":
			return <ListBox {...props} />
		case "spinner":
			return <Spinner {...props} />
		case "scrollBar":
			return <ScrollBar {...props} />
		case "button":
			return (
				<div
					role="button"
					aria-label={props.label}
					aria-disabled={props.onPress === undefined}
					tabIndex={props.onPress === undefined || !props.tabbable ? undefined : 0}
					onPointerDown={props.onPress === undefined ? undefined : keep}
					onClick={
						props.onPress === undefined
							? undefined
							: event => {
									event.stopPropagation()
									props.onPress?.(event.currentTarget)
								}
					}
					onKeyDown={
						props.onPress === undefined
							? undefined
							: event => {
									if ((event.key === "Enter" || event.key === " ") && !event.repeat) {
										event.preventDefault()
										event.stopPropagation()
										props.onPress?.(event.currentTarget)
									}
								}
					}
					style={{
						position: "absolute",
						inset: 0,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						background: FACE,
						border: `1px solid ${DARK}`,
						boxShadow: `inset -1px -1px ${EDGE}, inset 1px 1px #ffffff`,
						overflow: "hidden",
						whiteSpace: "pre",
						textAlign: "center"
					}}
				>
					{props.control.text}
				</div>
			)
		case "groupBox":
			return (
				<div
					role="group"
					aria-label={props.label}
					style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
				>
					<div
						style={{
							position: "absolute",
							inset: 0,
							top: `${String(0.6 * FONT_PT * PT * props.scale)}px`,
							border: `1px solid ${EDGE}`,
							boxShadow: props.control.flat ? undefined : "1px 1px #ffffff, inset 1px 1px #ffffff"
						}}
					>
						{(
							[
								{ left: 0, right: 0, top: 0, height: FRAME_HIT * props.scale },
								{ left: 0, right: 0, bottom: 0, height: FRAME_HIT * props.scale },
								{ top: 0, bottom: 0, left: 0, width: FRAME_HIT * props.scale },
								{ top: 0, bottom: 0, right: 0, width: FRAME_HIT * props.scale }
							] as const
						).map((edge, index) => (
							<div
								key={index}
								style={{ position: "absolute", ...edge, pointerEvents: "auto" }}
							/>
						))}
					</div>
					<span
						style={{
							position: "absolute",
							left: 6 * props.scale,
							top: 0,
							padding: `0 ${String(2 * props.scale)}px`,
							background: "#ffffff",
							whiteSpace: "pre",
							pointerEvents: "auto"
						}}
					>
						{props.control.text}
					</span>
				</div>
			)
		case "label":
			return (
				<div
					style={{
						position: "absolute",
						inset: 0,
						overflow: "hidden",
						whiteSpace: "pre-wrap",
						// A label with no visible text takes presses on its whole box, or nothing could reach it.
						pointerEvents: props.control.text.trim() === "" ? "auto" : "none"
					}}
				>
					<span style={{ pointerEvents: "auto", color: props.ink }}>{props.control.text}</span>
				</div>
			)
		case "editBox":
			return <div style={{ position: "absolute", inset: 0, background: "#ffffff", border: `1px solid ${DARK}` }} />
	}
}

function Toggle({ control, value, scale, usable, tabbable, ink, label, onChange }: ViewProps) {
	const radio = control.kind === "optionButton"
	const size = TICK_SIZE * scale
	const next = radio ? 1 : value === 1 ? 0 : 1
	const toggle = (): void => {
		if (usable && !(radio && value === 1)) onChange(next)
	}

	return (
		<div
			role={radio ? "radio" : "checkbox"}
			aria-checked={value === 2 ? "mixed" : value === 1}
			aria-label={label}
			aria-disabled={!usable}
			tabIndex={usable && tabbable ? 0 : -1}
			onPointerDown={keep}
			onClick={toggle}
			onKeyDown={event => {
				if (event.key !== " " && event.key !== "Enter") return

				event.preventDefault()
				event.stopPropagation()
				toggle()
			}}
			style={{
				position: "absolute",
				inset: 0,
				display: "flex",
				alignItems: "center",
				gap: TICK_GAP * scale,
				paddingLeft: TICK_INSET * scale,
				overflow: "hidden",
				cursor: usable ? "pointer" : "default"
			}}
		>
			<span
				style={{
					flex: "none",
					width: size,
					height: size,
					boxSizing: "border-box",
					border: `1px solid ${control.flat ? INK : DARK}`,
					borderRadius: radio ? "50%" : 0,
					background: value === 2 ? "#dcdcdc" : "#ffffff",
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					boxShadow: control.flat ? undefined : `inset 1px 1px ${EDGE}`
				}}
			>
				{value === 1 ? (
					radio ? (
						<span style={{ width: size * 0.4, height: size * 0.4, borderRadius: "50%", background: INK }} />
					) : (
						<svg
							viewBox="0 0 10 10"
							width={size * 0.75}
							height={size * 0.75}
							aria-hidden
						>
							<path
								d="M1.5 5.2 L4 7.6 L8.6 2.4"
								fill="none"
								stroke={INK}
								strokeWidth="1.6"
							/>
						</svg>
					)
				) : null}
			</span>
			<span style={{ whiteSpace: "pre", overflow: "hidden", textOverflow: "clip", color: ink }}>{control.text}</span>
		</div>
	)
}

function arrow(direction: "up" | "down" | "left" | "right", size: number): ReactNode {
	const points = {
		up: "1,7 5,3 9,7",
		down: "1,3 5,7 9,3",
		left: "7,1 3,5 7,9",
		right: "3,1 7,5 3,9"
	}[direction]

	return (
		<svg
			viewBox="0 0 10 10"
			width={size}
			height={size}
			aria-hidden
		>
			<polygon
				points={points}
				fill={INK}
			/>
		</svg>
	)
}

const pressable = {
	display: "flex",
	alignItems: "center",
	justifyContent: "center",
	background: FACE,
	border: `1px solid ${EDGE}`,
	boxSizing: "border-box" as const,
	padding: 0,
	margin: 0,
	color: INK
}

function DropDown({ control, value, items, scale, usable, tabbable, label, onChange, onOpen }: ViewProps) {
	const [open, setOpen] = useState(false)
	const [above, setAbove] = useState(false)
	const box = useRef<HTMLDivElement | null>(null)
	const button = Math.max(12, 16 * scale)
	const row = FONT_PT * PT * scale * 1.35
	const shown = Math.max(1, Math.min(control.lines, items.length))
	const report = useEffectEvent(onOpen)

	useEffect(() => {
		if (!open) return undefined

		report(true)

		return () => {
			report(false)
		}
	}, [open])

	useEffect(() => {
		if (!open) return undefined

		const close = (event: globalThis.PointerEvent): void => {
			if (box.current !== null && event.target instanceof Node && box.current.contains(event.target)) return

			setOpen(false)
		}

		document.addEventListener("pointerdown", close, true)

		return () => {
			document.removeEventListener("pointerdown", close, true)
		}
	}, [open])

	// Closed, the focus a press gave the list goes back to the box.
	const close = (): void => {
		setOpen(false)
		box.current?.focus({ preventScroll: true })
	}

	const toggle = (): void => {
		if (!usable) return

		if (open) {
			close()

			return
		}

		const pane = box.current?.closest(".fo-sheet-control-pane")
		const rect = box.current?.getBoundingClientRect()
		const clip = pane?.getBoundingClientRect()

		setAbove(rect !== undefined && clip !== undefined && rect.bottom + shown * row > clip.bottom && rect.top - shown * row >= clip.top)
		setOpen(true)
	}

	const choose = (index: number): void => {
		close()

		if (index !== value) onChange(index)
	}

	return (
		<div
			ref={box}
			role="combobox"
			aria-label={label}
			aria-expanded={open}
			aria-disabled={!usable}
			tabIndex={usable && tabbable ? 0 : -1}
			onPointerDown={keep}
			onKeyDown={event => {
				if (!usable) return

				if (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
					toggle()
				} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					const next = Math.max(1, Math.min(items.length, value + (event.key === "ArrowDown" ? 1 : -1)))

					if (next !== value && items.length > 0) onChange(next)
				} else if (event.key === "Enter" || event.key === " ") {
					toggle()
				} else if (event.key === "Escape" && open) {
					close()
				} else return

				event.preventDefault()
				event.stopPropagation()
			}}
			style={{ position: "absolute", inset: 0 }}
		>
			<div
				onClick={toggle}
				style={{
					position: "absolute",
					inset: 0,
					display: "flex",
					background: "#ffffff",
					border: `1px solid ${control.flat ? INK : DARK}`,
					boxSizing: "border-box",
					cursor: usable ? "pointer" : "default"
				}}
			>
				<span
					style={{
						flex: 1,
						minWidth: 0,
						padding: `0 ${String(2 * scale)}px`,
						alignSelf: "center",
						whiteSpace: "pre",
						overflow: "hidden"
					}}
				>
					{value >= 1 ? (items[value - 1] ?? "") : ""}
				</span>
				<span style={{ ...pressable, width: button, flex: "none" }}>{arrow("down", button * 0.6)}</span>
			</div>
			{open ? (
				<ItemList
					items={items}
					value={value}
					row={row}
					scale={scale}
					operable
					onChoose={choose}
					style={{
						position: "absolute",
						left: 0,
						right: 0,
						...(above ? { bottom: "100%" } : { top: "100%" }),
						height: shown * row + 2,
						border: `1px solid ${INK}`,
						zIndex: 2
					}}
				/>
			) : null}
		</div>
	)
}

function ListBox({ control, value, items, scale, usable, selected, tabbable, label, onChange }: ViewProps) {
	const row = FONT_PT * PT * scale * 1.35
	const operable = usable && !control.multi

	return (
		<ItemList
			items={items}
			value={value}
			row={row}
			scale={scale}
			operable={operable}
			label={label}
			focusable={tabbable}
			onChoose={index => {
				if (value !== index) onChange(index)
			}}
			style={{
				position: "absolute",
				inset: 0,
				border: `1px solid ${control.flat ? INK : DARK}`,
				// Its own scrolling would take the finger that drags it.
				touchAction: selected ? "none" : undefined
			}}
		/>
	)
}

// Scrolls `element` the least that shows the row at `top`, `row` high.
function revealRow(element: HTMLElement, top: number, row: number): void {
	if (top < element.scrollTop) element.scrollTop = top
	else if (top + row > element.scrollTop + element.clientHeight) element.scrollTop = top + row - element.clientHeight
}

// A list's items in a scroll box: only the rows in view (and one either side) are drawn, and the chosen one is kept
// in view. Arrow keys choose the next or previous item when it takes focus.
function ItemList(props: {
	readonly items: readonly string[]
	readonly value: number
	readonly row: number
	readonly scale: number
	readonly operable: boolean
	readonly label?: string
	readonly focusable?: boolean
	readonly onChoose: (index: number) => void
	readonly style: CSSProperties
}) {
	const { items, value, row, scale, operable } = props
	const [element, setElement] = useState<HTMLDivElement | null>(null)
	const [view, setView] = useState({ top: 0, height: 0 })

	useEffect(() => {
		if (element === null) return undefined

		const measure = (): void => {
			const top = element.scrollTop
			const height = element.clientHeight

			setView(previous => (previous.top === top && previous.height === height ? previous : { top, height }))
		}

		measure()

		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null

		observer?.observe(element)
		element.addEventListener("scroll", measure, { passive: true })

		return () => {
			observer?.disconnect()
			element.removeEventListener("scroll", measure)
		}
	}, [element])

	// The chosen item scrolled into view when it changes (or the list opens).
	useEffect(() => {
		if (element === null || value < 1 || row <= 0) return

		revealRow(element, (value - 1) * row, row)
	}, [element, value, row])

	const first = row > 0 ? Math.max(0, Math.floor(view.top / row) - 1) : 0
	const last = row > 0 ? Math.min(items.length, Math.ceil((view.top + view.height) / row) + 1) : 0
	const rows: ReactNode[] = Array.from({ length: Math.max(0, last - first) }, (_, offset) => {
		const index = first + offset
		const item = items[index] ?? ""
		const chosen = value === index + 1

		return (
			<div
				key={index}
				role="option"
				aria-selected={chosen}
				aria-posinset={index + 1}
				aria-setsize={items.length}
				onClick={() => {
					if (operable) props.onChoose(index + 1)
				}}
				style={{
					position: "absolute",
					left: 0,
					right: 0,
					top: index * row,
					height: row,
					lineHeight: `${String(row)}px`,
					padding: `0 ${String(2 * scale)}px`,
					whiteSpace: "pre",
					overflow: "hidden",
					background: chosen ? SELECTED : undefined,
					color: chosen ? "#ffffff" : INK,
					cursor: operable ? "pointer" : "default"
				}}
			>
				{item === "" ? " " : item}
			</div>
		)
	})

	return (
		<div
			ref={setElement}
			role="listbox"
			aria-label={props.label}
			aria-disabled={!operable}
			tabIndex={props.focusable === true && operable ? 0 : -1}
			onPointerDown={keep}
			onKeyDown={event => {
				if (props.focusable !== true || !operable || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return

				event.preventDefault()
				event.stopPropagation()

				const next = Math.max(1, Math.min(items.length, value + (event.key === "ArrowDown" ? 1 : -1)))

				if (items.length > 0) props.onChoose(next)
			}}
			onWheel={event => {
				// A list with more items than it shows scrolls alone, at its ends too: what is left of a trackpad's fling
				// would move the sheet (heights are rounded to a pixel).
				if (!event.ctrlKey && event.deltaY !== 0 && event.currentTarget.scrollHeight - event.currentTarget.clientHeight > 1)
					event.stopPropagation()
			}}
			style={{
				overflowY: "auto",
				overflowX: "hidden",
				background: "#ffffff",
				boxSizing: "border-box",
				...props.style
			}}
		>
			<div style={{ position: "relative", height: items.length * row }}>{rows}</div>
		</div>
	)
}

function bounds(control: SheetFormControl): { low: number; high: number } {
	return { low: Math.min(control.min, control.max), high: Math.max(control.min, control.max) }
}

function Spinner({ control, value, scale, usable, tabbable, label, wide, onChange }: ViewProps) {
	const { low, high } = bounds(control)
	const step = (by: number): void => {
		const next = Math.max(low, Math.min(high, value + by))

		if (usable && next !== value) onChange(next)
	}

	return (
		<div
			role="spinbutton"
			aria-label={label}
			aria-valuenow={value}
			aria-valuemin={low}
			aria-valuemax={high}
			aria-disabled={!usable}
			tabIndex={usable && tabbable ? 0 : -1}
			onPointerDown={keep}
			onKeyDown={event => {
				const by =
					event.key === "ArrowUp" || event.key === "ArrowRight"
						? control.step
						: event.key === "ArrowDown" || event.key === "ArrowLeft"
							? -control.step
							: 0

				if (by === 0) return

				event.preventDefault()
				event.stopPropagation()
				step(by)
			}}
			style={{ position: "absolute", inset: 0, display: "flex", flexDirection: wide ? "row" : "column" }}
		>
			{(wide ? (["left", "right"] as const) : (["up", "down"] as const)).map(direction => (
				<div
					key={direction}
					onClick={() => {
						step(direction === "up" || direction === "right" ? control.step : -control.step)
					}}
					style={{ ...pressable, flex: 1, cursor: usable ? "pointer" : "default" }}
				>
					{arrow(direction, 8 * scale)}
				</div>
			))}
		</div>
	)
}

function ScrollBar({ control, value, scale, usable, tabbable, label, onChange }: ViewProps) {
	const track = useRef<HTMLDivElement | null>(null)
	const [dragged, setDragged] = useState<number | null>(null)
	// The thumb held: where the pointer was along the bar and how far from the thumb's middle, px.
	const grab = useRef<{ readonly from: number; readonly offset: number; moved: boolean } | null>(null)
	const { low, high } = bounds(control)
	const wide = control.horizontal
	const shown = dragged ?? value
	const range = high - low
	const fraction = range <= 0 ? 0 : (Math.max(low, Math.min(high, shown)) - low) / range
	const thumb = 16 * scale
	const clamp = (next: number): number => Math.max(low, Math.min(high, Math.round(next)))
	const set = (next: number): void => {
		const clamped = clamp(next)

		if (usable && clamped !== value) onChange(clamped)
	}
	// The arrows' size along the bar.
	const extent = wide ? "width" : "height"
	const along = (event: PointerEvent<HTMLElement>): number => (wide ? event.clientX : event.clientY)
	// The track's part the thumb's middle goes over, px: where it starts on screen, and how long it is.
	const travel = (): { start: number; length: number } => {
		const rect = track.current?.getBoundingClientRect()

		if (rect === undefined) return { start: 0, length: 0 }

		return { start: (wide ? rect.left : rect.top) + thumb / 2, length: Math.max(0, (wide ? rect.width : rect.height) - thumb) }
	}
	// The value with the thumb's middle at `position` on screen.
	const at = (position: number): number => {
		const { start, length } = travel()

		return length <= 0 ? low : low + (Math.max(0, Math.min(length, position - start)) / length) * range
	}

	return (
		<div
			role="scrollbar"
			aria-label={label}
			aria-orientation={wide ? "horizontal" : "vertical"}
			aria-valuenow={value}
			aria-valuemin={low}
			aria-valuemax={high}
			aria-disabled={!usable}
			tabIndex={usable && tabbable ? 0 : -1}
			onPointerDown={keep}
			onKeyDown={event => {
				const by =
					event.key === "ArrowDown" || event.key === "ArrowRight"
						? control.step
						: event.key === "ArrowUp" || event.key === "ArrowLeft"
							? -control.step
							: event.key === "PageDown"
								? control.page
								: event.key === "PageUp"
									? -control.page
									: 0

				if (by === 0) return

				event.preventDefault()
				event.stopPropagation()
				set(value + by)
			}}
			style={{
				position: "absolute",
				inset: 0,
				display: "flex",
				flexDirection: wide ? "row" : "column",
				background: "#e8e8e8"
			}}
		>
			<div
				onClick={() => {
					set(value - control.step)
				}}
				style={{ ...pressable, flex: "none", [extent]: thumb, cursor: usable ? "pointer" : "default" }}
			>
				{arrow(wide ? "left" : "up", 8 * scale)}
			</div>
			<div
				ref={track}
				onPointerDown={event => {
					if (!usable || event.button !== 0) return

					// A press on the track pages toward it.
					const toward = at(along(event))

					set(value + (toward > value ? control.page : -control.page))
				}}
				style={{ position: "relative", flex: 1, cursor: usable ? "pointer" : "default" }}
			>
				<div
					onPointerDown={event => {
						if (!usable || event.button !== 0) return

						event.stopPropagation()
						event.currentTarget.setPointerCapture(event.pointerId)

						const { start, length } = travel()

						grab.current = { from: along(event), offset: along(event) - start - fraction * length, moved: false }
						setDragged(value)
					}}
					onPointerMove={event => {
						const held = grab.current

						if (held === null) return

						if (along(event) !== held.from) held.moved = true

						if (held.moved) setDragged(clamp(at(along(event) - held.offset)))
					}}
					onPointerUp={event => {
						const held = grab.current

						grab.current = null
						setDragged(null)

						// Let go in place, it changes nothing.
						if (held?.moved === true) set(at(along(event) - held.offset))
					}}
					onPointerCancel={() => {
						grab.current = null
						setDragged(null)
					}}
					style={{
						...pressable,
						position: "absolute",
						...(wide
							? { top: 0, bottom: 0, width: thumb, left: `calc(${String(fraction * 100)}% - ${String(fraction * thumb)}px)` }
							: {
									left: 0,
									right: 0,
									height: thumb,
									top: `calc(${String(fraction * 100)}% - ${String(fraction * thumb)}px)`
								}),
						touchAction: "none"
					}}
				/>
			</div>
			<div
				onClick={() => {
					set(value + control.step)
				}}
				style={{ ...pressable, flex: "none", [extent]: thumb, cursor: usable ? "pointer" : "default" }}
			>
				{arrow(wide ? "right" : "down", 8 * scale)}
			</div>
		</div>
	)
}
