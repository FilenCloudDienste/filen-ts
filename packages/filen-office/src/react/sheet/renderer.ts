import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId, type SheetLayout, type SheetRange, type SheetSplit } from "../../core/sheet/protocol"
import {
	decoratePane,
	decoratorInset,
	NO_EXTENSIONS,
	paintLayers,
	paintScene,
	rangeRects,
	sameParts,
	segments,
	type GridExtensionParts,
	type GridRect
} from "./layers"
import { followPixelRatio } from "../shared/pixelRatio"
import type { GridAxis } from "./axis"
import type { OutlineHit } from "./outline"
import { EXTRA_COLS, EXTRA_ROWS, structureEditable, type GridAxes, type SheetGridModel } from "./model"
import { BorderPainter } from "./paint/borders"
import type { GridCanvas } from "./paint/canvas"
import { paintCells, TEXT_PADDING } from "./paint/cells"
import { CLIP_DASH_PERIOD, paintChrome, type ChromeScene } from "./paint/chrome"
import { canvasSwatches, PatternCache } from "./paint/patterns"
import type { SheetFaces } from "./paint/faces"
import { TextMeasurer, textFont } from "./paint/text"
import { domExtent, toDom, toVirtual } from "./scroll"
import type { GridPoint } from "./selection"
import { readTheme } from "./readTheme"
import { DEFAULT_THEME, type SheetGridTheme } from "./theme"
import { clampZoom, fingers, gestureOf, pinchZoom, wheelZoom } from "./zoom"
import {
	bodyTotal,
	gridView,
	hitAxis,
	inLead,
	leadReveal,
	outlineHit,
	paneScreen,
	revealOffset,
	screenOf,
	scrolledFrom,
	edgeAt,
	spanTiles,
	tileSpans,
	MARGIN_COLS,
	MARGIN_ROWS,
	type GridView
} from "./view"

// Draws a grid on two canvases (cells; headers and selection over them) at most once a frame, sized to the
// scroller's viewport. The scroller holds only an empty extent element, so the browser scrolls nothing it has to
// paint; each scroll event maps the scroll position to the sheet's (scroll.ts) and asks for a frame. The frame
// fetches the tiles it lacks (they paint in a later frame), positions the editor and the accessible active cell,
// and grows the extent when the user scrolled to its end.
//
// A right-to-left sheet (SheetLayout.rightToLeft) is laid out as any other and shown mirrored: the painters
// mirror what they draw, hit-testing mirrors the pointer, and the scroller's horizontal offset runs from its end,
// so the scrollbar starts at the right and dragging it left brings in the columns past the left edge.
//
// Canvas rather than rows of memoised cell elements: both cost about the same for a step of a few rows, but a step
// that replaces the window (a page, a jump, a fast fling) makes the DOM build and lay out every cell again, several
// times the canvas's draw in Chromium (and past a frame on a slow CPU); and a canvas draws every border style,
// diagonals and turned text, which CSS borders cannot.

export interface GridElements {
	readonly root: HTMLElement
	readonly scroller: HTMLElement
	readonly extent: HTMLElement
	readonly cells: HTMLCanvasElement
	readonly chrome: HTMLCanvasElement
	// The accessible active cell, kept over the real one.
	readonly active: HTMLElement
}

export type GridHit =
	| { readonly kind: "cell"; readonly row: number; readonly col: number }
	| { readonly kind: "colHeader"; readonly col: number; readonly edge: number | null }
	| { readonly kind: "rowHeader"; readonly row: number; readonly edge: number | null }
	| { readonly kind: "corner" }
	// A level button, or a group's button or bracket, in an outline bar.
	| ({ readonly kind: "outline" } & OutlineHit)

interface Scroll {
	top: number
	left: number
	// A split window's leading panes' first row and column (undefined: the split's own), which scroll on their own.
	leadRow: number | undefined
	leadCol: number | undefined
	// The browser's offsets the virtual ones were last set from, to tell our own scrolling from the user's.
	domTop: number
	domLeft: number
	// The scale of the axes the virtual offsets are pixels of.
	scale: number
}

// A point on an axis at any zoom: the index it is in, and how far into it, as a share of its size.
interface AxisPoint {
	readonly index: number
	readonly share: number
}

// `at`: a scrolled part's offset.
function pointAt(view: GridView["rows"], at: number): AxisPoint {
	const position = view.bodyStart + at
	const index = view.axis.indexAt(position)
	const size = view.axis.size(index)

	return { index, share: size > 0 ? (position - view.axis.offset(index)) / size : 0 }
}

function pointOffset(axis: GridAxis, point: AxisPoint): number {
	return axis.offset(point.index) + point.share * axis.size(point.index)
}

// The last index an axis needs so `size` pixels from a point on are on it, taken at the default size past its end (0:
// it has them).
function reachFor(axis: GridAxis, from: AxisPoint, size: number): number {
	const missing = pointOffset(axis, from) + size - axis.total

	return missing <= 0 ? 0 : Math.max(from.index, axis.count - 1) + Math.ceil(missing / axis.defaultSize)
}

// Where the part of the axis that places `index` starts on screen: what ends before it is under the headers or the
// leading panes.
function partStart(view: GridView["rows"], index: number): number {
	return inLead(view, index) ? view.header : view.header + view.frozenSize
}

function sameSplit(a: SheetSplit | undefined, b: SheetSplit | undefined): boolean {
	if (a === undefined || b === undefined) return a === b

	return (
		a.x === b.x &&
		a.y === b.y &&
		a.firstRow === b.firstRow &&
		a.firstCol === b.firstCol &&
		a.topRow === b.topRow &&
		a.leftCol === b.leftCol
	)
}

// Rows (columns) left before the extent's end that make it grow.
const GROW_SLACK = 8
// The smallest font iOS focuses a field in without zooming the page (WebKit: text fields under 16 px zoom).
const TOUCH_FONT_PX = 16
// A scroll this long without another event has settled (a momentum's frames come 16 ms apart).
const SCROLL_IDLE_MS = 150
// A step of the copy's moving border.
const CLIP_STEP_MS = 100
// How far a scroll offset may be off a device pixel without being moved onto it.
const PIXEL_SLACK = 0.05

// Safari's trackpad pinch.
const GESTURES = ["gesturestart", "gesturechange", "gestureend"] as const

// The canvases' pixels per CSS pixel.
function canvasRatio(): number {
	return Math.max(1, Math.min(4, globalThis.devicePixelRatio || 1))
}

// Whether an event comes from an overlay (SheetGrid's children).
function overOverlay(event: Event): boolean {
	return event.target instanceof Element && event.target.closest(".fo-sheet-overlays") !== null
}

// The browser's scroll range for a scrolled part.
function domRange(view: GridView["rows"]): number {
	return Math.max(0, domExtent(bodyTotal(view)) - view.bodyView)
}

function withinScroll(dom: number, view: GridView["rows"]): number {
	return Math.max(0, Math.min(domRange(view), dom))
}

// A scrolled part's offset moved by `delta` of the sheet's own pixels, kept within its range. The browser's offset at
// the start of its range is the sheet's start, and at its end the sheet's last row (column) once the extent holds
// them all (`cap`): a pan that ran out of scroller has reached it. scroll.ts maps both ends one to one, so this is no
// jump unless the pan started deep in a scaled middle. Short of the cap the extent grows as the view nears its end,
// and the settled pan's offsets leave the next one room.
function panned(offset: number, dom: number, delta: number, view: GridView["rows"], cap: number): number {
	const range = Math.max(0, bodyTotal(view) - view.bodyView)

	if (dom <= 0) return 0
	if (dom >= domRange(view) - 1 && view.axis.count >= cap) return range

	return Math.max(0, Math.min(range, offset + delta))
}

// The inputs of a cells paint, compared by identity. The view is read through its own inputs (axes, layout, its
// scroll and size).
interface DrawnCells {
	readonly version: number
	readonly sheet: SheetId
	readonly layout: SheetLayout
	readonly axes: GridAxes
	readonly top: number
	readonly left: number
	// The leading panes' first row and column (a split window's scroll on their own).
	readonly leadRow: number
	readonly leadCol: number
	readonly width: number
	readonly height: number
	readonly pixelRatio: number
	readonly theme: SheetGridTheme
	readonly parts: GridExtensionParts
}

export class GridRenderer {
	private elements: GridElements | null = null
	private cells: GridCanvas | null = null
	private chrome: GridCanvas | null = null
	private measurer: TextMeasurer | null = null
	private borders: BorderPainter | null = null
	private readonly patterns = new PatternCache(canvasSwatches())
	private theme: SheetGridTheme = DEFAULT_THEME
	// The variables changed (or may have): read again when next used. An app moves its theme class in an effect of
	// its own, which runs after the grid's, so they are read at the frame, not at once.
	private themeStale = false
	private frame = 0
	private width = 0
	private height = 0
	private pixelRatio = 1
	private readonly scroll: Scroll = { top: 0, left: 0, leadRow: undefined, leadCol: undefined, domTop: 0, domLeft: 0, scale: 1 }
	// The last view of the sheet the offsets are of (`sheet`): the axes and body starts they are measured on.
	private measured: GridView | null = null
	// A wheel's pixels over a split's leading pane not yet a whole row or column.
	private readonly leadRest = { x: 0, y: 0 }
	// The split window the scroll was last set for (the layout's, never with frozen panes).
	private splitShown: SheetSplit | undefined = undefined
	// Fingers on the scroller, and whether the scrolling since the last pause is theirs (a pan, then its momentum):
	// such a scroll moves the sheet by the pixels it moves, not by the scaled mapping.
	private touches = 0
	// Fingers as the touch events alone count them (a pointerdown counts none).
	private touchPoints = 0
	// Fingers down when one last touched or left an overlay.
	private overlayTouches = 0
	private panning = false
	// A mouse or pen button held on the scroller (its scrollbar's thumb, a selection dragged past the edge): the
	// extent does not shrink under it.
	private pressed = false
	// A two-finger pinch: the zoom it started from, the fingers' distance then, and its touchmove listener's removal.
	private pinch: { readonly start: number; readonly distance: number; readonly release: () => void } | null = null
	// A trackpad pinch sent as gesture events (Safari): the zoom it started from.
	private gestureStart: number | null = null
	// The unrounded zoom Ctrl+wheel steps have reached, while the zoom shown is still the one they left.
	private wheelZoom: { readonly exact: number; readonly shown: number } | null = null
	// Whether a finger may be what edits (any coarse pointer): the editor's font stays at 16 px or more there.
	private coarse: MediaQueryList | null = null
	// The user asks for less motion: the copy's border holds still.
	private stillMotion: MediaQueryList | null = null
	// The last frame's chrome scene, which the copy's moving border steps redraw; its timer.
	private chromeScene: ChromeScene | null = null
	private clipTimer: ReturnType<typeof setInterval> | undefined = undefined
	private idle: ReturnType<typeof setTimeout> | undefined = undefined
	private sheet: SheetId | null = null
	// Each sheet's scroll position when the user left it, which holds at any zoom.
	private readonly scrolls = new Map<
		SheetId,
		{ top: AxisPoint; left: AxisPoint; leadRow: number | undefined; leadCol: number | undefined; split: SheetSplit | undefined }
	>()
	private view: GridView | null = null
	private extentWidth = -1
	private extentHeight = -1
	private readonly detach: (() => void)[] = []
	// The editor's box, placed over its cell on every frame while it is open.
	private editor: HTMLElement | null = null
	// A resize's guide: the edge after `index`.
	private guide: { axis: "rows" | "cols"; index: number } | null = null
	// What a fill-handle drag would fill (or keep, dragged back inside the selection).
	private fill: SheetRange | null = null
	// Where a drag of the selection's border would put the block (cellDrag.ts).
	private move: { range: SheetRange; insert: "rows" | "cols" | null } | null = null
	// The extensions' layers and decorators (layers.ts), and who hears of each frame (overlays re-placing).
	private parts: GridExtensionParts = NO_EXTENSIONS
	private inset: ((flags: number) => number) | undefined = undefined
	private readonly frameListeners = new Set<() => void>()
	// What the cells canvas shows was drawn from: a frame whose inputs all match draws the chrome only (a selection
	// move, an entry's keystroke). Null: the canvas holds nothing drawn (attached, resized, blanked).
	private drawn: DrawnCells | null = null
	// The last frame's tile request and the spans it was made for.
	private requested: {
		readonly sheet: SheetId
		readonly layout: SheetLayout
		readonly rows: GridAxis
		readonly cols: GridAxis
		readonly spans: readonly number[]
		readonly coordinates: readonly number[]
	} | null = null

	private readonly model: SheetGridModel

	constructor(model: SheetGridModel) {
		this.model = model
	}

	// `faces`: the faces cell text draws in (paint/faces.ts); null for the fonts installed.
	attach(elements: GridElements, faces: SheetFaces | null = null): void {
		this.dispose()
		this.elements = elements
		this.cells = elements.cells.getContext("2d")
		this.chrome = elements.chrome.getContext("2d")

		if (this.cells !== null) {
			this.measurer = new TextMeasurer(this.cells, faces)
			this.borders = new BorderPainter(this.cells)
		}

		// Faces that load after text was drawn in their stand-ins: everything drawn again in them.
		if (faces !== null) {
			faces.renew()
			this.detach.push(
				faces.onLoaded(() => {
					this.drawn = null
					this.schedule()
				})
			)
		}

		this.theme = readTheme(elements.root)
		this.themeStale = false

		const onScroll = (): void => {
			this.readScroll()
			this.schedule()
			this.waitIdle()
		}
		// Touch events go on through the browser's own pan (pointer events end at its start with pointercancel). A
		// move counts the fingers too: a browser may send no touchstart for a pan it started itself (Chromium's
		// synthetic gestures), only its pointerdown.
		const onTouchStart = (event: TouchEvent): void => {
			this.touches = event.touches.length
			this.touchPoints = event.touches.length
			this.panning = true
		}
		const onTouchEnd = (event: TouchEvent): void => {
			this.touches = event.touches.length
			this.touchPoints = event.touches.length

			if (this.touches === 0) this.waitIdle()
		}
		const onPress = (event: PointerEvent): void => {
			if (event.pointerType !== "touch") {
				this.pressed = true
			} else {
				this.touches = Math.max(1, this.touches)
				this.panning = true
			}
		}
		const onRelease = (): void => {
			if (!this.pressed) return

			this.pressed = false
			this.waitIdle()
		}
		const view = elements.scroller.ownerDocument.defaultView
		const resize = new ResizeObserver(() => {
			this.readSize()
			this.schedule()
		})

		// Past the browsers' scroll range a wheel step would move the sheet by the scaled distance: it moves it by its
		// own instead (scroll.ts). Not passive, so it can take the step. Ctrl+wheel (a trackpad's pinch too) zooms the
		// sheet, never the page; one arriving during a gesture-event pinch is that pinch's.
		const onWheel = (event: WheelEvent): void => {
			if (event.ctrlKey) {
				event.preventDefault()

				if (this.gestureStart === null) this.zoomWheel(event)
			} else if (this.leadWheel(event) || this.wheel(event)) {
				event.preventDefault()
			}
		}
		// The overlays (drawing objects, form controls) lie beside the scroller: a zoom over them is taken here, but not
		// while a press on one is held (a drag measures in the zoom it started at). Their plain scrolling is wheelOver's,
		// which one with content of its own to scroll keeps from the grid.
		const onOverlayWheel = (event: WheelEvent): void => {
			if (!event.ctrlKey || !overOverlay(event)) return

			if (event.buttons > 0) event.preventDefault()
			else onWheel(event)
		}
		// Two fingers zoom the sheet about their midpoint (touch-action keeps the page from zooming). The touchmove
		// listener that keeps the browser from panning meanwhile is there only during the pinch.
		const onPinchMove = (event: TouchEvent): void => {
			const pinch = this.pinch
			const at = fingers(event.touches)

			if (pinch === null || at === null) return

			if (event.cancelable) event.preventDefault()

			if (pinch.distance > 0) this.zoomAt(pinchZoom(pinch.start, at.distance / pinch.distance), at.x, at.y)
		}
		const onPinchStart = (event: TouchEvent): void => {
			const at = fingers(event.touches)

			if (at === null) {
				this.endPinch()

				return
			}

			if (this.pinch !== null) return

			elements.scroller.addEventListener("touchmove", onPinchMove, { passive: false })
			this.pinch = {
				start: this.zoomPercent(),
				distance: at.distance,
				release: () => elements.scroller.removeEventListener("touchmove", onPinchMove)
			}
		}
		const onPinchEnd = (event: TouchEvent): void => {
			if (event.touches.length !== 2) this.endPinch()
		}
		// Safari's trackpad pinch: gesture events, the page's zoom unless taken. A touch screen's pinch sends them too,
		// with two fingers down: that one is the touch events'.
		const onGesture = (event: Event): void => {
			const gesture = gestureOf(event)

			event.preventDefault()

			if (gesture === null || this.touchPoints >= 2) return

			if (event.type === "gesturestart") {
				this.gestureStart = this.zoomPercent()
			} else if (event.type === "gestureend") {
				this.gestureStart = null
			} else if (this.gestureStart !== null) {
				this.zoomAt(pinchZoom(this.gestureStart, gesture.scale), gesture.x, gesture.y)
			}
		}

		// Fingers on an overlay press or drag it: only a trackpad's pinch zooms there.
		const onOverlayTouch = (event: TouchEvent): void => {
			if (overOverlay(event)) this.overlayTouches = event.touches.length
		}
		const onOverlayGesture = (event: Event): void => {
			if (!overOverlay(event)) return

			if (this.overlayTouches === 0) onGesture(event)
			else event.preventDefault()
		}

		elements.root.addEventListener("wheel", onOverlayWheel, { passive: false })
		for (const type of ["touchstart", "touchend", "touchcancel"] as const)
			elements.root.addEventListener(type, onOverlayTouch, { passive: true })
		for (const type of GESTURES) elements.root.addEventListener(type, onOverlayGesture, { passive: false })
		elements.scroller.addEventListener("scroll", onScroll, { passive: true })
		elements.scroller.addEventListener("wheel", onWheel, { passive: false })
		elements.scroller.addEventListener("touchstart", onTouchStart, { passive: true })
		elements.scroller.addEventListener("touchmove", onTouchStart, { passive: true })
		elements.scroller.addEventListener("touchend", onTouchEnd, { passive: true })
		elements.scroller.addEventListener("touchcancel", onTouchEnd, { passive: true })
		elements.scroller.addEventListener("touchstart", onPinchStart, { passive: true })
		elements.scroller.addEventListener("touchend", onPinchEnd, { passive: true })
		elements.scroller.addEventListener("touchcancel", onPinchEnd, { passive: true })
		elements.scroller.addEventListener("gesturestart", onGesture, { passive: false })
		elements.scroller.addEventListener("gesturechange", onGesture, { passive: false })
		elements.scroller.addEventListener("gestureend", onGesture, { passive: false })
		elements.scroller.addEventListener("pointerdown", onPress, { passive: true })
		view?.addEventListener("pointerup", onRelease, { passive: true, capture: true })
		view?.addEventListener("pointercancel", onRelease, { passive: true, capture: true })
		resize.observe(elements.scroller)
		this.detach.push(
			() => elements.root.removeEventListener("wheel", onOverlayWheel),
			() => {
				for (const type of ["touchstart", "touchend", "touchcancel"] as const)
					elements.root.removeEventListener(type, onOverlayTouch)
				for (const type of GESTURES) elements.root.removeEventListener(type, onOverlayGesture)
			},
			() => elements.scroller.removeEventListener("scroll", onScroll),
			() => elements.scroller.removeEventListener("wheel", onWheel),
			() => elements.scroller.removeEventListener("touchstart", onTouchStart),
			() => elements.scroller.removeEventListener("touchmove", onTouchStart),
			() => elements.scroller.removeEventListener("touchend", onTouchEnd),
			() => elements.scroller.removeEventListener("touchcancel", onTouchEnd),
			() => elements.scroller.removeEventListener("touchstart", onPinchStart),
			() => elements.scroller.removeEventListener("touchend", onPinchEnd),
			() => elements.scroller.removeEventListener("touchcancel", onPinchEnd),
			() => elements.scroller.removeEventListener("gesturestart", onGesture),
			() => elements.scroller.removeEventListener("gesturechange", onGesture),
			() => elements.scroller.removeEventListener("gestureend", onGesture),
			() => this.endPinch(),
			() => {
				this.gestureStart = null
				this.wheelZoom = null
			},
			() => elements.scroller.removeEventListener("pointerdown", onPress),
			() => view?.removeEventListener("pointerup", onRelease, { capture: true }),
			() => view?.removeEventListener("pointercancel", onRelease, { capture: true }),
			() => clearTimeout(this.idle),
			() => this.animateClip(false),
			() => resize.disconnect(),
			// The scroller keeps its size on another screen, but its offsets may be off the device pixels there.
			followPixelRatio(() => {
				this.schedule()
				this.waitIdle()
			}),
			this.model.onPaint(() => this.schedule())
		)
		this.coarse = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia("(any-pointer: coarse)") : null
		this.stillMotion = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia("(prefers-reduced-motion: reduce)") : null
		// A theme that follows the system's scheme changes the variables without the app saying so.
		if (typeof globalThis.matchMedia === "function") {
			const scheme = globalThis.matchMedia("(prefers-color-scheme: dark)")
			const onScheme = (): void => this.refreshTheme()

			scheme.addEventListener("change", onScheme)
			this.detach.push(() => scheme.removeEventListener("change", onScheme))
		}

		this.readSize()
		this.restoreScroll()
		this.paint()
	}

	dispose(): void {
		for (const detach of this.detach.splice(0)) detach()

		if (this.frame !== 0) cancelAnimationFrame(this.frame)

		this.frame = 0
		this.elements = null
		this.drawn = null
	}

	refreshTheme(): void {
		if (this.elements === null) return

		this.themeStale = true
		this.schedule()
	}

	private currentTheme(): SheetGridTheme {
		if (this.themeStale && this.elements !== null) {
			this.themeStale = false
			this.theme = readTheme(this.elements.root)
			this.measurer?.reset()
		}

		return this.theme
	}

	// Placed at once, so it never shows a frame away from its cell.
	setEditor(editor: HTMLElement | null): void {
		this.editor = editor

		const view = this.view

		if (view !== null && editor !== null) this.place(view, this.model.getSnapshot().selection.active)
	}

	// A list with the same parts (a parent's render rebuilding it) repaints nothing.
	setExtensions(parts: GridExtensionParts): void {
		if (sameParts(parts, this.parts)) return

		this.parts = parts
		this.inset = decoratorInset(parts.decorators)
		this.schedule()
	}

	// Called after every frame drawn: what an overlay placed over a cell reads again (cellRect).
	onFrame(listener: () => void): () => void {
		this.frameListeners.add(listener)

		return () => {
			this.frameListeners.delete(listener)
		}
	}

	setFillPreview(range: SheetRange | null): void {
		this.fill = range
		this.schedule()
	}

	setMovePreview(move: { range: SheetRange; insert: "rows" | "cols" | null } | null): void {
		this.move = move
		this.schedule()
	}

	setGuide(guide: { axis: "rows" | "cols"; index: number } | null): void {
		this.guide = guide
		this.schedule()
	}

	schedule(): void {
		if (this.frame === 0 && this.elements !== null) this.frame = requestAnimationFrame(() => this.paint())
	}

	private readSize(): void {
		const scroller = this.elements?.scroller

		if (scroller === undefined) return

		this.width = scroller.clientWidth
		this.height = scroller.clientHeight
	}

	// The current sheet is shown right to left.
	private mirrored(): boolean {
		return this.model.layout(this.model.getSnapshot().sheet)?.rightToLeft === true
	}

	// The scroller's horizontal offset as laid out: from its end in a mirrored sheet.
	private laidOutLeft(scroller: HTMLElement): number {
		return this.mirrored() ? Math.max(0, scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft) : scroller.scrollLeft
	}

	// Keeps the virtual offsets when the browser's are what we set them to (rounding would move them otherwise). A
	// finger's pan moves the sheet one pixel per pixel, as on any other sheet; the scrollbar maps by position.
	private readScroll(): void {
		const scroller = this.elements?.scroller

		if (scroller === undefined || this.view === null) return

		// iOS reports offsets past either end while it bounces (a rubber band): the sheet stays at the end meanwhile.
		const top = withinScroll(scroller.scrollTop, this.view.rows)
		const left = withinScroll(this.laidOutLeft(scroller), this.view.cols)

		if (Math.abs(top - this.scroll.domTop) >= 1) {
			this.scroll.top = this.panning
				? panned(this.scroll.top, top, top - this.scroll.domTop, this.view.rows, SHEET_MAX_ROWS)
				: toVirtual(top, bodyTotal(this.view.rows), this.view.rows.bodyView)
			this.scroll.domTop = top
		}

		if (Math.abs(left - this.scroll.domLeft) >= 1) {
			this.scroll.left = this.panning
				? panned(this.scroll.left, left, left - this.scroll.domLeft, this.view.cols, SHEET_MAX_COLS)
				: toVirtual(left, bodyTotal(this.view.cols), this.view.cols.bodyView)
			this.scroll.domLeft = left
		}
	}

	// Restarts the wait for the scroll to settle (no scroll event and no finger down for SCROLL_IDLE_MS).
	private waitIdle(): void {
		clearTimeout(this.idle)
		this.idle = setTimeout(() => {
			this.idle = undefined

			if (this.touches === 0 && !this.pressed) this.settle()
		}, SCROLL_IDLE_MS)
	}

	// A settled scroll: a pan's browser offsets are set again from the sheet's (they drifted from the scaled mapping
	// while it moved one to one), one on part of a pixel (a drag past the edge, another screen's pixels) lands on a whole
	// one, and the extent gives back the blank rows and columns the view has left behind.
	private settle(): void {
		const sheet = this.model.getSnapshot().sheet
		let view = this.view

		if (view === null) return

		const top = this.onPixel(view.rows.scroll)
		const left = this.onPixel(view.cols.scroll)

		// The browsers' own offsets are on device pixels but for their rounding.
		if (Math.abs(top - view.rows.scroll) > PIXEL_SLACK || Math.abs(left - view.cols.scroll) > PIXEL_SLACK) {
			this.panning = false
			this.scroll.top = top
			this.scroll.left = left
			// At a zoom set since the last frame it shows more, which the extent has to keep.
			view = this.view = this.computeView()
			this.writeScroll()
			this.schedule()
		} else if (this.panning) {
			this.panning = false
			this.writeScroll()
		}

		if (view === null) return

		// No nearer than growIfAtEnd's slack to the end, so the extent does not grow straight back.
		this.model.shrink(sheet, view.rows.last + GROW_SLACK - EXTRA_ROWS, view.cols.last + GROW_SLACK - EXTRA_COLS)
	}

	// A sheet opens where the user left it in this session, else where its file did: the scrolled pane's first cell
	// at the top left.
	private restoreScroll(): void {
		const sheet = this.model.getSnapshot().sheet
		const layout = this.model.layout(sheet)
		const axes = this.model.axes(sheet)

		if (layout === null || axes === null) return

		const leaving = this.scrolledPoints()

		if (this.sheet !== null && leaving !== null)
			this.scrolls.set(this.sheet, {
				top: leaving.rows,
				left: leaving.cols,
				leadRow: this.scroll.leadRow,
				leadCol: this.scroll.leadCol,
				split: this.splitShown
			})

		this.sheet = sheet
		this.scroll.scale = axes.scale
		this.leadRest.x = 0
		this.leadRest.y = 0

		const kept = this.scrolls.get(sheet)
		const pane = layout.pane
		const split = pane === null ? (layout.split ?? undefined) : undefined

		this.splitShown = split

		// A split window opens with each pane at its own first cell, unless the user left it as it still is.
		if (split !== undefined && !sameSplit(kept?.split, split)) {
			this.startSplit(sheet, split, axes)

			return
		}

		// The scrolled part starts past the frozen block.
		const bodyRow = pane === null ? 0 : pane.rows > 0 ? pane.firstRow + pane.rows : 0
		const bodyCol = pane === null ? 0 : pane.cols > 0 ? pane.firstCol + pane.cols : 0

		this.scroll.leadRow = split === undefined ? undefined : kept?.leadRow
		this.scroll.leadCol = split === undefined ? undefined : kept?.leadCol

		const top = kept?.top ?? { index: pane?.topRow ?? 0, share: 0 }
		const left = kept?.left ?? { index: pane?.leftCol ?? 0, share: 0 }
		const { rows, cols } = this.makeRoom(sheet, axes, top, left)

		this.scroll.top = this.onPixel(pointOffset(rows, top) - rows.offset(bodyRow))
		this.scroll.left = this.onPixel(pointOffset(cols, left) - cols.offset(bodyCol))
		this.view = this.computeView()
		this.writeScroll()
	}

	// Each pane of a split window at the split's own first cell: the trailing panes scroll over the whole sheet.
	private startSplit(sheet: SheetId, split: SheetSplit, axes: GridAxes): void {
		const { rows, cols } = this.makeRoom(sheet, axes, { index: split.topRow, share: 0 }, { index: split.leftCol, share: 0 })

		this.leadRest.x = 0
		this.leadRest.y = 0
		this.scroll.leadRow = split.firstRow
		this.scroll.leadCol = split.firstCol
		this.scroll.top = rows.offset(split.topRow)
		this.scroll.left = cols.offset(split.leftCol)
		this.view = this.computeView()
		this.writeScroll()
	}

	// The current sheet's split window made, moved or removed: a new split starts its panes at its own first cells;
	// without one the sheet scrolls on from where the trailing pane was.
	private splitChanged(sheet: SheetId, layout: SheetLayout, axes: GridAxes): void {
		const split = layout.pane === null ? (layout.split ?? undefined) : undefined

		if (sameSplit(split, this.splitShown)) return

		this.splitShown = split
		this.leadRest.x = 0
		this.leadRest.y = 0

		if (split !== undefined) {
			this.startSplit(sheet, split, axes)

			return
		}

		const before = this.view
		const top = before === null ? this.scroll.top : before.rows.bodyStart + before.rows.scroll
		const left = before === null ? this.scroll.left : before.cols.bodyStart + before.cols.scroll

		this.scroll.leadRow = undefined
		this.scroll.leadCol = undefined
		this.scroll.top = 0
		this.scroll.left = 0

		const after = gridView(axes, layout, this.scroll, this.width, this.height, structureEditable(this.model.getSnapshot()))

		this.scroll.top = Math.max(0, top - after.rows.bodyStart)
		this.scroll.left = Math.max(0, left - after.cols.bodyStart)
		this.view = this.computeView()
		this.writeScroll()
	}

	// Moves a split's leading pane to start at `row` and `col` (undefined: where it is), the trailing pane staying
	// where it is.
	private moveLead(row: number | undefined, col: number | undefined): boolean {
		const before = this.view

		if (before === null || (row === undefined && col === undefined)) return false

		const nextRow =
			row === undefined || !before.rows.split ? before.rows.frozenFirst : Math.max(0, Math.min(row, before.rows.axis.count - 1))
		const nextCol =
			col === undefined || !before.cols.split ? before.cols.frozenFirst : Math.max(0, Math.min(col, before.cols.axis.count - 1))

		if (nextRow === before.rows.frozenFirst && nextCol === before.cols.frozenFirst) return false

		this.scroll.leadRow = nextRow
		this.scroll.leadCol = nextCol
		this.view = this.computeView()

		return true
	}

	// A wheel over a split's leading pane scrolls that pane alone, a row or column at a time as the pixels add up.
	// False when the pointer is not over one.
	leadWheel(event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "shiftKey" | "clientX" | "clientY">): boolean {
		const view = this.view
		const local = this.local(event.clientX, event.clientY)

		if (view === null || local === null || (!view.rows.split && !view.cols.split)) return false

		const x = this.layoutX(local.x)
		const inRows = view.rows.split && local.y >= view.rows.header && local.y < view.rows.header + view.rows.frozenSize
		const inCols = view.cols.split && x >= view.cols.header && x < view.cols.header + view.cols.frozenSize

		if (!inRows && !inCols) return false

		const unit = (axis: GridView["rows"]): number =>
			event.deltaMode === 1 ? axis.axis.defaultSize : event.deltaMode === 2 ? Math.max(1, axis.frozenSize) : 1
		const sideways = event.shiftKey && event.deltaX === 0
		const dy = sideways ? 0 : event.deltaY * unit(view.rows)
		const dx = (sideways ? event.deltaY : event.deltaX) * unit(view.cols) * (this.mirrored() ? -1 : 1)
		// The pane under the pointer takes its axis's step; the other axis scrolls as the sheet does.
		const step = (axis: GridView["rows"], delta: number, rest: "x" | "y"): number | undefined => {
			const total = this.leadRest[rest] + delta
			const start = axis.axis.offset(axis.frozenFirst)
			const target = Math.max(0, start + total)
			const next = total === 0 ? axis.frozenFirst : Math.min(axis.axis.count - 1, axis.axis.indexAt(target))

			this.leadRest[rest] = next === axis.frozenFirst ? total : target - axis.axis.offset(next)
			if (next <= 0 && total < 0) this.leadRest[rest] = 0

			return next === axis.frozenFirst ? undefined : next
		}
		const row = inRows && dy !== 0 ? step(view.rows, dy, "y") : undefined
		const col = inCols && dx !== 0 ? step(view.cols, dx, "x") : undefined
		const moved = this.moveLead(row, col)

		// What the pane does not take scrolls the sheet.
		const restX = inCols ? 0 : dx
		const restY = inRows ? 0 : dy

		if (restX !== 0 || restY !== 0) {
			this.scrollBy(restX, restY)

			return true
		}

		if (moved) {
			this.writeScroll()
			this.schedule()
		}

		return true
	}

	private computeView(): GridView | null {
		const sheet = this.model.getSnapshot().sheet
		const layout = this.model.layout(sheet)
		const axes = this.model.axes(sheet)

		if (layout === null || axes === null) return null

		// The offsets are still those of the sheet shown before, until restoreScroll.
		const own = sheet === this.sheet
		const view = gridView(
			own ? this.rescale(sheet, axes) : axes,
			layout,
			this.scroll,
			this.width,
			this.height,
			structureEditable(this.model.getSnapshot())
		)

		if (own) this.measured = view

		return view
	}

	// What the scrolled parts start at (null: nothing shown yet).
	private scrolledPoints(): { readonly rows: AxisPoint; readonly cols: AxisPoint } | null {
		const view = this.measured

		if (view === null) return null

		const shown = (axis: GridView["rows"], offset: number): number => Math.min(offset, Math.max(0, bodyTotal(axis) - axis.bodyView))

		return { rows: pointAt(view.rows, shown(view.rows, this.scroll.top)), cols: pointAt(view.cols, shown(view.cols, this.scroll.left)) }
	}

	// Takes the offsets over to `axes` when the zoom changed since they were set: the scrolled parts go on starting at the
	// same cell. By cell, not by the scales' ratio: the axes round each row's and column's size on its own. Before any
	// view is made of the offsets, as what moves them (a reveal, a wheel) may come before the next frame. Returns the
	// sheet's axes, which may have grown.
	private rescale(sheet: SheetId, axes: GridAxes): GridAxes {
		if (axes.scale === this.scroll.scale) return axes

		const start = this.scrolledPoints()

		this.scroll.scale = axes.scale

		if (start === null) return axes

		const roomy = this.makeRoom(sheet, axes, start.rows, start.cols)
		const next = this.computeView()

		if (next === null) return roomy

		this.scroll.top = this.onPixel(pointOffset(roomy.rows, start.rows) - next.rows.bodyStart)
		this.scroll.left = this.onPixel(pointOffset(roomy.cols, start.cols) - next.cols.bodyStart)
		this.view = this.computeView()

		if (!this.panning) this.writeScroll()
		else if (this.view !== null) this.takeOffsets(this.view)

		return roomy
	}

	// The axes with the extent grown to hold a whole view from `row` and `col` on: an offset is kept within the extent,
	// which may end before that at a smaller zoom. Again while what it grew by was narrower than the default; settle
	// gives back what the view does not need.
	private makeRoom(sheet: SheetId, axes: GridAxes, row: AxisPoint, col: AxisPoint): GridAxes {
		let roomy = axes

		for (;;) {
			const toRow = reachFor(roomy.rows, row, this.height)
			const toCol = reachFor(roomy.cols, col, this.width)

			if (toRow === 0 && toCol === 0) return roomy

			this.model.grow(sheet, toRow, toCol)

			const grown = this.model.axes(sheet) ?? roomy

			// The sheet's last row and column, or only hidden ones past the end.
			if (grown.rows.total <= roomy.rows.total && grown.cols.total <= roomy.cols.total) return grown

			roomy = grown
		}
	}

	// An offset on the nearest device pixel, so the lines and the text drawn from it are sharp, or on the whole CSS pixel
	// when that is nearer. Every row and column starts on a whole CSS one, which a ratio like 1.25 puts between two device
	// pixels: an offset at a start stays there, and none ends up in the row or column before.
	private onPixel(offset: number): number {
		const ratio = canvasRatio()
		const at = Math.max(0, offset)
		const whole = Math.round(at)
		const device = Math.round(at * ratio) / ratio

		return Math.abs(whole - at) <= Math.abs(device - at) ? whole : device
	}

	// The extent element sized for the view, then the browser's offsets set from the virtual ones.
	private writeScroll(): void {
		const elements = this.elements
		const view = this.view

		if (elements === null || view === null) return

		this.sizeExtent(view)

		const top = toDom(view.rows.scroll, bodyTotal(view.rows), view.rows.bodyView)
		const left = toDom(view.cols.scroll, bodyTotal(view.cols), view.cols.bodyView)

		this.scroll.top = view.rows.scroll
		this.scroll.left = view.cols.scroll
		elements.scroller.scrollTop = top
		elements.scroller.scrollLeft = this.mirrored()
			? Math.max(0, elements.scroller.scrollWidth - elements.scroller.clientWidth - left)
			: left
		this.scroll.domTop = elements.scroller.scrollTop
		this.scroll.domLeft = this.laidOutLeft(elements.scroller)
	}

	// The extent element sized for the view under a finger's pan, which takes no offset written: the browser's are taken
	// as they are then, so what a smaller extent cut from them is no movement of the finger's.
	private takeOffsets(view: GridView): void {
		const scroller = this.elements?.scroller

		if (scroller === undefined) return

		this.sizeExtent(view)
		this.scroll.domTop = withinScroll(scroller.scrollTop, view.rows)
		this.scroll.domLeft = withinScroll(this.laidOutLeft(scroller), view.cols)
	}

	// Whether the extent's size changed.
	private sizeExtent(view: GridView): boolean {
		const extent = this.elements?.extent

		if (extent === undefined) return false

		const width = Math.ceil(view.cols.header + view.cols.frozenSize + domExtent(bodyTotal(view.cols)))
		const height = Math.ceil(view.rows.header + view.rows.frozenSize + domExtent(bodyTotal(view.rows)))
		const changed = width !== this.extentWidth || height !== this.extentHeight

		if (width !== this.extentWidth) {
			extent.style.width = `${String(width)}px`
			this.extentWidth = width
		}

		if (height !== this.extentHeight) {
			extent.style.height = `${String(height)}px`
			this.extentHeight = height
		}

		return changed
	}

	currentView(): GridView | null {
		return this.view
	}

	paint(): void {
		this.frame = 0

		const elements = this.elements

		if (elements === null) return

		const snapshot = this.model.getSnapshot()

		if (snapshot.sheet !== this.sheet) this.restoreScroll()

		const layout = this.model.layout(snapshot.sheet)
		const held = this.model.axes(snapshot.sheet)

		if (layout !== null && held !== null) this.splitChanged(snapshot.sheet, layout, this.rescale(snapshot.sheet, held))

		const theme = this.currentTheme()
		const pixelRatio = canvasRatio()

		this.resizeCanvases(pixelRatio)

		const view = this.computeView()
		// After what may have grown the extent.
		const axes = this.model.axes(snapshot.sheet)

		if (layout === null || axes === null || view === null) {
			this.chromeScene = null
			this.animateClip(false)
			this.blank()

			return
		}

		this.view = view

		// A grown or shrunk extent changes what a scaled browser offset means: the browser's follows the sheet's. Not
		// under a finger's pan, which moves by deltas and takes no offset written while the browser scrolls (Chromium
		// goes on from its own): its offsets are set again once it settles.
		if (this.sizeExtent(view) && !this.panning) this.writeScroll()

		this.requestTiles(snapshot.sheet, layout, view)

		const parts = this.parts
		const extended = parts.decorators.length > 0 || parts.cellLayers.length > 0 || parts.chromeLayers.length > 0
		const scene = extended
			? paintScene({
					model: this.model,
					sheet: snapshot.sheet,
					layout,
					view,
					theme,
					scale: axes.scale,
					pixelRatio,
					rightToLeft: layout.rightToLeft
				})
			: null

		const version = this.model.cellsVersion()
		const drawn = this.drawn
		// A cells-stage layer is a whole pass that may read anything, so it draws on every frame unless it declares it
		// reads only what is compared here (pure); decorators mark tile entries, which move the model's cells version
		// when they change.
		const current =
			drawn !== null &&
			parts.cellLayers.every(layer => layer.pure === true) &&
			drawn.version === version &&
			drawn.sheet === snapshot.sheet &&
			drawn.layout === layout &&
			drawn.axes === axes &&
			drawn.top === view.rows.scroll &&
			drawn.left === view.cols.scroll &&
			drawn.leadRow === view.rows.frozenFirst &&
			drawn.leadCol === view.cols.frozenFirst &&
			drawn.width === view.width &&
			drawn.height === view.height &&
			drawn.pixelRatio === pixelRatio &&
			drawn.theme === theme &&
			drawn.parts === parts

		if (!current && this.cells !== null && this.measurer !== null && this.borders !== null) {
			const cells = this.cells

			// Cleared first: a paint that throws leaves the canvas to be drawn again.
			this.drawn = null
			paintCells(
				{ canvas: cells, measurer: this.measurer, borders: this.borders, patterns: this.patterns },
				{ model: this.model, sheet: snapshot.sheet, layout, view, theme, scale: axes.scale, pixelRatio, inset: this.inset },
				scene === null ? undefined : (rows, cols) => decoratePane(cells, scene, parts.decorators, "under", rows, cols)
			)

			if (scene !== null) {
				for (const pane of scene.panes) decoratePane(cells, scene, parts.decorators, "over", pane.rows, pane.cols)

				paintLayers(cells, scene, parts.cellLayers)
			}

			// The version read before the paint: anything that moved it meanwhile draws again next frame.
			this.drawn = {
				version,
				sheet: snapshot.sheet,
				layout,
				axes,
				top: view.rows.scroll,
				left: view.cols.scroll,
				leadRow: view.rows.frozenFirst,
				leadCol: view.cols.frozenFirst,
				width: view.width,
				height: view.height,
				pixelRatio,
				theme,
				parts
			}
		}

		const mark = this.model.clipMark()
		const clipRange = mark !== null && mark.sheet === snapshot.sheet && !this.model.cellless(snapshot.sheet) ? mark.range : null

		this.chromeScene = null
		this.animateClip(clipRange !== null)

		if (this.chrome !== null) {
			const chrome = this.chrome

			this.chromeScene = {
				overSelection: scene === null ? undefined : () => paintLayers(chrome, scene, parts.chromeLayers),
				fill: this.fill,
				move: this.move,
				clip: clipRange === null ? null : { range: clipRange, offset: this.clipOffset() },
				view,
				theme,
				pixelRatio,
				rightToLeft: layout.rightToLeft,
				selection: this.model.cellless(snapshot.sheet) ? null : snapshot.selection,
				merges: this.model.merges(layout),
				guide:
					this.guide === null
						? null
						: {
								axis: this.guide.axis,
								at:
									screenOf(this.guide.axis === "rows" ? view.rows : view.cols, this.guide.index) +
									(this.guide.axis === "rows" ? view.rows : view.cols).axis.size(this.guide.index)
							}
			}
			paintChrome(chrome, this.chromeScene)
		}

		this.place(view, snapshot.selection.active)
		this.growIfAtEnd(snapshot.sheet, view)

		for (const listener of this.frameListeners) listener()
	}

	// The copy's moving border steps on a timer while it shows on the sheet shown, redrawing the chrome layer alone
	// with the last frame's scene: a step is a few strokes, never the cells. Still where the user asks for less motion,
	// and idle while the page is hidden.
	private animateClip(on: boolean): void {
		const still = this.stillMotion?.matches === true

		if (on && !still) {
			this.clipTimer ??= setInterval(() => this.stepClip(), CLIP_STEP_MS)
		} else if (this.clipTimer !== undefined) {
			clearInterval(this.clipTimer)
			this.clipTimer = undefined
		}
	}

	private clipOffset(): number {
		return this.stillMotion?.matches === true ? 0 : Math.floor(performance.now() / CLIP_STEP_MS) % CLIP_DASH_PERIOD
	}

	private stepClip(): void {
		const scene = this.chromeScene
		const chrome = this.chrome

		// A frame on its way draws the border at its step anyway.
		if (scene === null || chrome === null || this.frame !== 0 || scene.clip === undefined || scene.clip === null) return
		if (this.elements?.root.ownerDocument.visibilityState === "hidden") return

		this.chromeScene = { ...scene, clip: { range: scene.clip.range, offset: this.clipOffset() } }
		paintChrome(chrome, this.chromeScene)
	}

	private blank(): void {
		const theme = this.currentTheme()

		this.drawn = null

		if (this.cells !== null) {
			this.cells.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0)
			this.cells.fillStyle = theme.background
			this.cells.fillRect(0, 0, this.width, this.height)
		}

		if (this.chrome !== null) {
			this.chrome.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0)
			this.chrome.clearRect(0, 0, this.width, this.height)
		}
	}

	private resizeCanvases(pixelRatio: number): void {
		const elements = this.elements

		if (elements === null) return

		const width = Math.max(1, Math.round(this.width * pixelRatio))
		const height = Math.max(1, Math.round(this.height * pixelRatio))

		if (elements.cells.width === width && elements.cells.height === height && this.pixelRatio === pixelRatio) return

		this.pixelRatio = pixelRatio

		for (const canvas of [elements.cells, elements.chrome]) {
			canvas.width = width
			canvas.height = height
			canvas.style.width = `${String(this.width)}px`
			canvas.style.height = `${String(this.height)}px`
		}

		// A resized canvas loses its state and what it showed.
		this.drawn = null
		this.measurer?.reset()
		this.borders?.reset()
	}

	// The tiles under the view plus a margin (frameTiles), asked for again unchanged while the spans stay.
	private requestTiles(sheet: SheetId, layout: SheetLayout, view: GridView): void {
		const rowSpans = tileSpans(view.rows, MARGIN_ROWS)
		const colSpans = tileSpans(view.cols, MARGIN_COLS)
		const spans = [...rowSpans.flat(), -1, ...colSpans.flat()]
		const last = this.requested

		// A frame over the same spans (a selection move, an entry's keystroke) asks for the same tiles.
		if (
			last !== null &&
			last.sheet === sheet &&
			last.layout === layout &&
			last.rows === view.rows.axis &&
			last.cols === view.cols.axis &&
			last.spans.length === spans.length &&
			last.spans.every((value, i) => value === spans[i])
		) {
			this.model.need(sheet, last.coordinates)

			return
		}

		const coordinates = spanTiles(view, rowSpans, colSpans, this.model.merges(layout))

		this.requested = { sheet, layout, rows: view.rows.axis, cols: view.cols.axis, spans, coordinates }
		this.model.need(sheet, coordinates)
	}

	// The accessible active cell and the editor over the active cell.
	private place(view: GridView, active: GridPoint): void {
		const elements = this.elements

		if (elements === null) return

		// A chartsheet has no cell to stand over.
		const box = this.model.cellless() ? null : this.cellBox(view, active)
		const a11y = elements.active
		const mirrored = this.mirrored()
		// Where a box laid out from x starts on screen.
		const screenX = (x: number, width: number): number => (mirrored ? view.width - x - width : x)

		if (box === null) {
			a11y.style.transform = "translate(-9999px, 0)"
		} else {
			a11y.style.transform = `translate(${String(elements.scroller.scrollLeft + screenX(box.x, box.width))}px, ${String(this.scroll.domTop + box.y)}px)`
			a11y.style.width = `${String(box.width)}px`
			a11y.style.height = `${String(box.height)}px`
		}

		const editor = this.editor
		const editing = this.model.getSnapshot().editing

		if (editor === null || editing === null) return

		// An entry open on another sheet (pointing at this one's cells) keeps its focus off screen.
		const editBox = editing.sheet === this.model.getSnapshot().sheet ? this.cellBox(view, { row: editing.row, col: editing.col }) : null

		if (editBox === null) {
			editor.style.transform = "translate(-9999px, 0)"

			return
		}

		const layout = this.model.layout(editing.sheet)
		const found = this.model.entry(editing.sheet, editing.row, editing.col)
		const style = this.model.style(found === null ? 0 : (found.tile.styles[found.entry] ?? 0))
		const scale = layout === null ? 1 : this.model.scale(layout)

		const editX = screenX(editBox.x, editBox.width)
		const base = this.model.style(0)
		const font = textFont(style, base, this.currentTheme().font, scale, this.measurer?.faces)
		// iOS zooms the page to a focused field whose font is under 16 px. Where a finger may edit, the editor is laid
		// out `grow` times larger (its font at least 16 px) and drawn scaled back down, so it looks the same.
		const large =
			font.px < TOUCH_FONT_PX && this.coarse?.matches === true
				? textFont(style, base, this.currentTheme().font, scale * ((TOUCH_FONT_PX + 0.01) / font.px), this.measurer?.faces)
				: null
		const grow = large === null ? 1 : large.px / font.px
		const shrink = grow === 1 ? "" : ` scale(${String(1 / grow)})`

		// Mirrored, the editor keeps its cell's right edge and grows to the left.
		editor.style.transformOrigin = mirrored ? "top right" : "top left"
		editor.style.transform = mirrored
			? `translate(calc(${String(editX + editBox.width)}px - 100%), ${String(editBox.y)}px)${shrink}`
			: `translate(${String(editX)}px, ${String(editBox.y)}px)${shrink}`
		// The box's textarea takes the sizes and the padding (css/sheet.css); the font is inherited by it and its backdrop.
		editor.style.setProperty("--fo-sheet-editor-min-width", `${String(editBox.width * grow)}px`)
		editor.style.setProperty("--fo-sheet-editor-min-height", `${String(editBox.height * grow)}px`)
		editor.style.setProperty(
			"--fo-sheet-editor-max-width",
			`${String(Math.max(editBox.width, mirrored ? editX + editBox.width : view.width - editX) * grow)}px`
		)
		editor.style.setProperty("--fo-sheet-editor-padding", `${String(Math.max(1, Math.round(TEXT_PADDING * scale)) * grow)}px`)
		editor.style.font = (large ?? font).css
	}

	// A cell's (or its merge's) box as the grid's root shows it (mirrored for a right-to-left sheet), in CSS pixels
	// from the root's top left; null when it is not on screen.
	cellRect(point: GridPoint): GridRect | null {
		const view = this.view

		if (view === null) return null

		const box = this.cellBox(view, point)

		if (box === null) return null

		return this.mirrored() ? { ...box, x: view.width - box.x - box.width } : box
	}

	// A range's bottom-right corner as the root shows it (bottom-left in a right-to-left sheet), or null when it is
	// not on screen (scrolled away, or under the frozen panes).
	cornerOf(range: SheetRange): { x: number; y: number } | null {
		const view = this.view

		if (view === null) return null

		const edge = (axis: GridView["rows"], index: number): number | null => {
			const at = screenOf(axis, index) + axis.axis.size(index)

			return at <= partStart(axis, index) || at > axis.view ? null : at
		}
		const x = edge(view.cols, range.endCol)
		const y = edge(view.rows, range.endRow)

		if (x === null || y === null) return null

		return { x: this.mirrored() ? view.width - x : x, y }
	}

	// A range's top-left corner as the root shows it (top-right in a right-to-left sheet), or null when it is not on
	// screen: where a touch selection's start handle sits.
	startCornerOf(range: SheetRange): { x: number; y: number } | null {
		const view = this.view

		if (view === null) return null

		const edge = (axis: GridView["rows"], index: number): number | null => {
			const at = screenOf(axis, index)

			return at < partStart(axis, index) || at >= axis.view ? null : at
		}
		const x = edge(view.cols, range.startCol)
		const y = edge(view.rows, range.startRow)

		if (x === null || y === null) return null

		return { x: this.mirrored() ? view.width - x : x, y }
	}

	// The part of a range on screen, as the root shows it, in CSS pixels from its top left: one box round what of it
	// the panes show (null: none of it). Where a menu about the selection is anchored.
	rangeRect(range: SheetRange): GridRect | null {
		const view = this.view

		if (view === null) return null

		const span = (axis: GridView["rows"], start: number, end: number): { from: number; to: number } | null => {
			let from = Number.POSITIVE_INFINITY
			let to = Number.NEGATIVE_INFINITY
			// The frozen part, then the scrolled part, each clipped to where it shows.
			for (const part of segments(axis)) {
				const a = Math.max(start, part.first)
				const b = Math.min(end, part.last)

				if (a > b) continue

				from = Math.min(from, Math.max(part.start, paneScreen(axis, a, part.lead)))
				to = Math.max(to, Math.min(part.end, paneScreen(axis, b, part.lead) + axis.axis.size(b)))
			}

			return to > from ? { from, to } : null
		}
		const cols = span(view.cols, range.startCol, range.endCol)
		const rows = span(view.rows, range.startRow, range.endRow)

		if (cols === null || rows === null) return null

		const box = { x: cols.from, y: rows.from, width: cols.to - cols.from, height: rows.to - rows.from }

		return this.mirrored() ? { ...box, x: view.width - box.x - box.width } : box
	}

	// A range's on-screen pieces (one per pane), laid out as the grid is (unmirrored, as layoutX gives a pointer).
	laidRects(range: SheetRange): GridRect[] {
		return this.view === null ? [] : rangeRects(this.view, range)
	}

	// A cell's (or its merge's) box laid out as the grid is, or null when it is not on screen.
	laidCellBox(point: GridPoint): GridRect | null {
		return this.view === null ? null : this.cellBox(this.view, point)
	}

	// A cell's (or its merge's) box on screen, or null when it is not on screen (scrolled away, or under the frozen
	// panes).
	cellBox(view: GridView, point: GridPoint): { x: number; y: number; width: number; height: number } | null {
		const layout = this.model.layout(this.model.getSnapshot().sheet)
		const merge =
			layout === null
				? null
				: this.model
						.merges(layout)
						.find(
							range =>
								point.row >= range.startRow &&
								point.row <= range.endRow &&
								point.col >= range.startCol &&
								point.col <= range.endCol
						)
		const startRow = merge?.startRow ?? point.row
		const startCol = merge?.startCol ?? point.col
		const endRow = merge?.endRow ?? point.row
		const endCol = merge?.endCol ?? point.col
		const x = screenOf(view.cols, startCol)
		const y = screenOf(view.rows, startRow)
		// A merge laid across a split's panes is drawn whole in the pane its first cell is in.
		const width = view.cols.split
			? view.cols.axis.offset(endCol + 1) - view.cols.axis.offset(startCol)
			: screenOf(view.cols, endCol) + view.cols.axis.size(endCol) - x
		const height = view.rows.split
			? view.rows.axis.offset(endRow + 1) - view.rows.axis.offset(startRow)
			: screenOf(view.rows, endRow) + view.rows.axis.size(endRow) - y

		if (
			width <= 0 ||
			height <= 0 ||
			x + width <= partStart(view.cols, startCol) ||
			y + height <= partStart(view.rows, startRow) ||
			x >= view.width ||
			y >= view.height
		)
			return null

		return { x, y, width, height }
	}

	private growIfAtEnd(sheet: SheetId, view: GridView): void {
		const rowsLeft = view.rows.axis.count - 1 - view.rows.last
		const colsLeft = view.cols.axis.count - 1 - view.cols.last

		if (view.rows.last >= view.rows.first && rowsLeft < GROW_SLACK) this.model.grow(sheet, view.rows.last + GROW_SLACK, 0)
		if (view.cols.last >= view.cols.first && colsLeft < GROW_SLACK) this.model.grow(sheet, 0, view.cols.last + GROW_SLACK)
	}

	// --- Hit-testing ---

	hit(clientX: number, clientY: number, slop: number): GridHit | null {
		const elements = this.elements
		const view = this.view

		if (elements === null || view === null) return null

		const rect = elements.scroller.getBoundingClientRect()
		const screenX = clientX - rect.left
		const y = clientY - rect.top

		// The scrollbars.
		if (screenX >= this.width || y >= this.height) return null

		const x = this.layoutX(screenX)

		const outline = outlineHit(view, x, y)

		if (outline !== null) return { kind: "outline", ...outline }
		// The rest of the outline bars.
		if (x < view.rows.gutter || y < view.cols.gutter) return null

		const row = hitAxis(view.rows, y)
		const col = hitAxis(view.cols, x)

		if (row === null || col === null) return null
		// Without headings a band is there only for the other bar's level buttons.
		if (!view.headings && (row.part === "header" || col.part === "header")) return null
		if (row.part === "header" && col.part === "header") return { kind: "corner" }
		if (row.part === "header" && col.part !== "header") return { kind: "colHeader", col: col.index, edge: edgeAt(view.cols, x, slop) }
		if (col.part === "header" && row.part !== "header") return { kind: "rowHeader", row: row.index, edge: edgeAt(view.rows, y, slop) }
		if (row.part === "header" || col.part === "header") return null

		return { kind: "cell", row: row.index, col: col.index }
	}

	// A screen x in the scroller as the grid is laid out (mirrored in a right-to-left sheet).
	layoutX(x: number): number {
		return this.mirrored() ? this.width - x : x
	}

	// Where a pointer is, in the scroller's own coordinates (on screen: layoutX gives the laid-out x).
	local(clientX: number, clientY: number): { x: number; y: number } | null {
		const scroller = this.elements?.scroller

		if (scroller === undefined) return null

		const rect = scroller.getBoundingClientRect()

		return { x: clientX - rect.left, y: clientY - rect.top }
	}

	// --- Scrolling ---

	// Scrolls the least that brings a cell fully into view (frozen rows and columns are always in view; a split's
	// leading pane scrolls on its own to a cell before it).
	reveal(point: GridPoint): void {
		const sheet = this.model.getSnapshot().sheet

		this.model.grow(sheet, point.row, point.col)
		this.view = this.computeView()

		// A split's leading pane brings in a cell before it or one the split cuts.
		const lead = this.view
		const movedLead =
			lead !== null && this.moveLead(leadReveal(lead.rows, point.row) ?? undefined, leadReveal(lead.cols, point.col) ?? undefined)
		const view = this.view

		if (view === null) return

		const top = revealOffset(view.rows, point.row)
		const left = revealOffset(view.cols, point.col)

		if (top === view.rows.scroll && left === view.cols.scroll) {
			if (movedLead) {
				this.writeScroll()
				this.schedule()
			}

			return
		}

		this.scroll.top = top
		this.scroll.left = left
		this.view = this.computeView()
		this.writeScroll()
		this.schedule()
	}

	// Scrolls a screen (Page Down, Alt+Page Down): as far as the active cell moved from `from` to `to`, so it keeps its
	// place on screen as in Excel, then the least more that shows it fully (at the sheet's start, past frozen panes).
	page(from: GridPoint, to: GridPoint): void {
		this.model.grow(this.model.getSnapshot().sheet, to.row, to.col)
		this.view = this.computeView()

		const view = this.view

		if (view === null) return

		const moved = (axis: GridView["rows"], start: number, end: number): number =>
			axis.scroll + axis.axis.offset(Math.max(end, scrolledFrom(axis))) - axis.axis.offset(Math.max(start, scrolledFrom(axis)))

		this.scroll.top = moved(view.rows, from.row, to.row)
		this.scroll.left = moved(view.cols, from.col, to.col)
		this.view = this.computeView()

		const shifted = this.view

		if (shifted !== null) {
			this.scroll.top = revealOffset(shifted.rows, to.row)
			this.scroll.left = revealOffset(shifted.cols, to.col)
			this.view = this.computeView()
		}

		this.writeScroll()
		this.schedule()
	}

	// A wheel step on a scaled axis (one whose scrolled part is larger than the browser's scroll range): taken and
	// applied in the sheet's own pixels, so a step moves the rows it moves on any other sheet. False leaves it to the
	// browser (no scaled axis, or the step is along one that is not).
	wheel(event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "shiftKey">): boolean {
		const view = this.view

		if (view === null) return false

		const scaledRows = domExtent(bodyTotal(view.rows)) < bodyTotal(view.rows)
		const scaledCols = domExtent(bodyTotal(view.cols)) < bodyTotal(view.cols)

		if (!scaledRows && !scaledCols) return false

		const { dx, dy } = this.wheelStep(view, event)

		if ((dy === 0 || !scaledRows) && (dx === 0 || !scaledCols)) return false

		this.scrollBy(dx, dy)

		return true
	}

	// A wheel over an overlay, which has no scroller of the browser's under it: scrolls what the pointer is over as the
	// wheel over the cells there does (Ctrl+wheel zooms, taken as a native event).
	wheelOver(event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "shiftKey" | "ctrlKey" | "clientX" | "clientY">): void {
		const view = this.view

		if (view === null || event.ctrlKey || this.leadWheel(event)) return

		const { dx, dy } = this.wheelStep(view, event)

		this.scrollBy(dx, dy)
	}

	// A wheel's step in the sheet's laid-out pixels.
	private wheelStep(
		view: GridView,
		event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "shiftKey">
	): { readonly dx: number; readonly dy: number } {
		// Lines as a row (or column) at the default size, pages as the scrolled part's view.
		const unit = (axis: GridView["rows"]): number =>
			event.deltaMode === 1 ? axis.axis.defaultSize : event.deltaMode === 2 ? Math.max(1, axis.bodyView) : 1
		// Shift turns a vertical wheel sideways, as the browsers do.
		const sideways = event.shiftKey && event.deltaX === 0
		const dy = sideways ? 0 : event.deltaY * unit(view.rows)
		const rawX = sideways ? event.deltaY : event.deltaX
		// Mirrored, the scrollbar runs from the right: a step right brings in the columns on the left.
		const dx = rawX * unit(view.cols) * (this.mirrored() ? -1 : 1)

		return { dx, dy }
	}

	// Fingers on the scroller, as its touch events count them.
	fingersDown(): number {
		return this.touchPoints
	}

	// --- Zoom ---

	// The zoom drawn, in whole percent (the app's, else the sheet's own).
	zoomPercent(): number {
		const layout = this.model.layout(this.model.getSnapshot().sheet)

		return layout === null ? 100 : Math.round(this.model.scale(layout) * 100)
	}

	// Zooms to `percent` (whole, within the range) keeping the sheet's point under (clientX, clientY) where it is; a
	// point over the headers or frozen panes keeps the scrolled part's first row or column. Returns the zoom set.
	zoomAt(percent: number, clientX: number, clientY: number): number {
		const next = Math.round(clampZoom(percent))

		if (next === this.zoomPercent()) return next

		const sheet = this.model.getSnapshot().sheet
		const local = this.local(clientX, clientY)
		// Its offsets taken over to a zoom set since the last frame. A sheet not drawn yet has none.
		const before = sheet === this.sheet ? this.computeView() : null

		this.model.setZoom(next)

		const zoomed = this.model.axes(sheet)

		if (before === null || zoomed === null || local === null) return next

		const along = this.layoutX(local.x)
		// How far into the scrolled part the point is.
		const into = (axis: GridView["rows"], at: number): number => Math.max(0, at - axis.header - axis.frozenSize)
		const col = pointAt(before.cols, before.cols.scroll + into(before.cols, along))
		const row = pointAt(before.rows, before.rows.scroll + into(before.rows, local.y))

		// Set below for the new zoom, not taken over to it.
		this.scroll.scale = zoomed.scale

		const axes = this.makeRoom(sheet, zoomed, row, col)
		const after = this.computeView()

		if (after === null) return next

		this.scroll.left = this.onPixel(pointOffset(axes.cols, col) - after.cols.bodyStart - into(after.cols, along))
		this.scroll.top = this.onPixel(pointOffset(axes.rows, row) - after.rows.bodyStart - into(after.rows, local.y))
		this.view = this.computeView()
		this.writeScroll()
		this.schedule()

		return next
	}

	// A Ctrl+wheel event's zoom, about the pointer. A trackpad pinch's increments are smaller than a whole percent:
	// they add up from the unrounded zoom while the one shown is still theirs.
	private zoomWheel(event: WheelEvent): void {
		const current = this.zoomPercent()
		const kept = this.wheelZoom
		const exact = wheelZoom(kept !== null && kept.shown === current ? kept.exact : current, event)

		this.wheelZoom = { exact, shown: this.zoomAt(exact, event.clientX, event.clientY) }
	}

	private endPinch(): void {
		this.pinch?.release()
		this.pinch = null
	}

	// Scrolls by laid-out pixels (dragging a selection past the edge, a wheel step on a scaled axis or over an overlay).
	scrollBy(dx: number, dy: number): void {
		const view = this.view

		if (view === null || (dx === 0 && dy === 0)) return

		this.scroll.top = Math.max(0, view.rows.scroll + dy)
		this.scroll.left = Math.max(0, view.cols.scroll + dx)
		this.view = this.computeView()
		this.writeScroll()
		this.schedule()
	}

	// A screen position along an axis's edge, for a resize's guide: where `index` ends.
	edgePosition(axis: "rows" | "cols", index: number): number | null {
		const view = this.view

		if (view === null) return null

		const own = axis === "rows" ? view.rows : view.cols

		return screenOf(own, index) + own.axis.size(index)
	}

	// Measures text as the grid draws it (autofit).
	measurerFor(): TextMeasurer | null {
		return this.measurer
	}

	themeFont(): string {
		return this.currentTheme().font
	}
}
