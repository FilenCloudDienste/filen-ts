import { isImeKeydown } from "@filen/shared/keymap"
import {
	Fragment,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject
} from "react"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId, type SheetLayout } from "../../../core/sheet/protocol"
import type { DrawingAnchor } from "../../../core/xlsx/drawings/anchor"
import type { SheetDrawingObject, SheetDrawings } from "../../../core/xlsx/drawings/feature"
import type { DrawingMacroArea } from "../../../core/xlsx/drawings/read"
import type { DrawingRender } from "../../../core/xlsx/drawings/render"
import type { DocxMedia } from "../../../dom/docx/protocol"
import { rasterOpaque, rasterSize } from "../../../core/docx/objects/images"
import { DocxMediaCache } from "../../docx/media"
import { pixelRatio, usePixelRatio } from "../../shared/pixelRatio"
import { installedRunFonts } from "../../../core/drawingml/paintShared"
import { drawingImages, imageMime, inlineImageUrls, paintDrawing } from "../../docx/paint/drawing"
import { paintDrawingEffects } from "../../docx/paint/effects"
import type { GridAxes, SheetGridModel } from "../model"
import type { SheetGridHandle } from "../SheetGrid"
import { settled } from "../settled"
import {
	canvasPicture,
	drawPicture,
	regionContains,
	regionIn,
	releaseCanvas,
	sameRegion,
	sourceOf,
	type PictureRegion
} from "./canvasPicture"
import { isMacPlatform, shortcutOf, type SheetKeyBindings } from "../keys"
import { useDragEscape } from "./dragEscape"
import { FittedPictures, fittedSize, wantsFit, type FittedCopy } from "./fitted"
import { OBJECT_INK, inkReach, inkable, overlapping, reachBox, unfilledCells, type InkReach } from "./ink"
import {
	anchorBox,
	anchorOf,
	collapsed,
	draggedBox,
	drawnBox,
	macroAreaAt,
	mirroredHandle,
	nearView,
	otherPanes,
	placeOnScreen,
	sameKeys,
	type Handle,
	type SheetBox
} from "./geometry"

// A sheet's drawing objects over the grid (SheetGrid's children): each drawn as SVG from its display list (pictures'
// media read once and shared), or by `renderGraphic` (charts), placed on its anchor and re-placed imperatively on
// every frame the grid draws. An object is drawn once it comes on screen or near it (the others keep an empty box), and
// stays drawn while the sheet shows: an SVG <image> decoded again would only add to what Chromium keeps of it for the
// document's life. A plain raster picture is drawn on a canvas instead (canvasPicture.ts), decoded at its box's size
// and its pixels released while it is out of view. A selected object shows its frame and eight handles: dragged, it moves; a
// handle resizes it (a corner keeps the picture's proportions; Shift does the other); arrows nudge it; Delete removes
// it. The keys follow Excel's for floating shapes ("Keyboard shortcuts in Excel"): Tab and Shift+Tab cycle the
// objects (objectInView picks the first, Ctrl+Alt+5), Escape gives the keys back to the grid, Enter or F2 opens what a
// double-click does (a chart's editor), Shift+F10 or the menu key opens its menu; Tab past the last object moves on
// to what follows the grid (a task pane: the chart editor), Shift+Tab before the first returns to the cells. F6 is
// the view's, which cycles its panes.

export interface SheetObjectSource {
	// since: the stamp a drawing holding charts last answered with (DrawingRender's live).
	render(sheet: SheetId, key: number, stamp: string, since?: string): Promise<DrawingRender | null>
	media(partName: string): Promise<DocxMedia | null>
}

export interface SheetObjectsProps {
	readonly grid: SheetGridModel
	readonly handle: RefObject<SheetGridHandle | null>
	readonly sheet: SheetId
	readonly drawings: SheetDrawings | undefined
	readonly source: SheetObjectSource
	// The selected object's key, or null.
	readonly selected: number | null
	readonly canEdit: boolean
	readonly onSelect: (object: SheetDrawingObject | null) => void
	// Resolves false when the move was refused: what the drag showed goes back.
	readonly onMove: (object: SheetDrawingObject, anchor: DrawingAnchor) => Promise<boolean>
	readonly onDelete: (object: SheetDrawingObject) => void
	// A double-click, or Enter or F2 on the selected object (a chart's editor).
	readonly onActivate?: (object: SheetDrawingObject) => void
	// Given while the workbook's macros may run: a click (a press and release in place) on an object carrying a macro
	// runs it instead of selecting it, as in Excel; Ctrl/Cmd or a secondary press still selects it, and a selected one is
	// moved. `element` is the object's box as drawn, `macro` the one the press is on; `area` the group member it is a
	// member's, undefined for the object's own. `drawn` is the object's laid-out size in px before the one-pixel minimum
	// its element gets (a zero-size object still takes a pixel to be pressed), undefined when it is not laid out.
	readonly onMacroClick?: (
		object: SheetDrawingObject,
		element: HTMLElement,
		macro: string,
		area: DrawingMacroArea | undefined,
		drawn: { readonly width: number; readonly height: number } | undefined
	) => void
	// What draws objects the display list does not (chart frames; slicers and timelines, else drawn as their
	// fallback shape), at their size in px and the zoom (the factor the sheet's own sizes are multiplied by: a chart
	// lays out at 100 % and scales).
	readonly renderGraphic?: (object: SheetDrawingObject, width: number, height: number, scale: number) => ReactNode | undefined
	// The accessible name of an object (its alternative text, else a description of it).
	readonly label: (object: SheetDrawingObject) => string
	// The grid's shortcut keys (SheetGrid's bindings): undo and redo act on them here too.
	readonly bindings?: SheetKeyBindings
	// Command is the primary modifier, as on a Mac (detected from the platform when absent).
	readonly mac?: boolean
}

const HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"]

// A press that moves less than this is a click (it selects, it does not move).
const DRAG_SLOP = 3

// Objects within this many views' sizes of the view are drawn (DRAW_MARGIN). A picture on a canvas holds pixels for
// the part of its box within KEEP_MARGIN, drawn again once the part within CANVAS_MARGIN is not all held, and gives them
// back past KEEP_MARGIN: a canvas holds every pixel it has, where the platform rasters an <image> only where it shows.
const DRAW_MARGIN = 0.5
const CANVAS_MARGIN = 0.25
const KEEP_MARGIN = 0.5

// The device pixels the canvases hold in all, in views of the grid's (what shows comes first).
const CANVAS_VIEWS = 4

// How much larger (in device pixels) the view must grow than when pictures went to SVG before they try canvases again:
// enough that a picture at the budget's edge does not flip back and forth as the view changes a little.
const SVG_RETRY_GROWTH = 1.25

const MAC = isMacPlatform()

type CanvasKind = "opaque" | "canvas" | "none"

const OBJECT_MEDIA_LIMITS = { maxBytes: 96 * 1024 * 1024, maxEntries: Number.POSITIVE_INFINITY }

// Of a box without a height or a width, where the others would lie on these and on its middle, which moves it.
const END_HANDLES: readonly Handle[] = ["nw", "se"]

const TABBABLE = 'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'

interface ObjectSize {
	readonly width: number
	readonly height: number
	readonly scale: number
	// The object has no height or no width where it is (a drag under way does not count).
	readonly flat: boolean
}

// The stamps the objects were last placed under, by key, for the sheet they are on.
interface PlacedStamps {
	readonly sheet: SheetId
	readonly stamps: ReadonlyMap<number, string>
}

// An object's black text over nothing filled of its own (ink.ts), and what the cells under it were last found to be.
interface ObjectInk {
	readonly reach: InkReach
	cells: number
	axes: GridAxes | null
	box: SheetBox | null
	clear: boolean | undefined
	// Whether a lower object overlaps it, and what that was found with.
	covered: boolean
	coveredFor: { readonly list: readonly SheetDrawingObject[]; readonly axes: GridAxes; readonly draft: SheetBox | null } | null
}

interface Drag {
	readonly pointerId: number
	// The element pressed, which holds the pointer.
	readonly element: Element
	readonly object: SheetDrawingObject
	readonly handle: Handle | null
	readonly startX: number
	readonly startY: number
	readonly start: SheetBox
	readonly keepRatio: boolean
	moved: boolean
}

let painted = 0

// A prefix of ids unique to each painted drawing on the page.
function paintId(): string {
	painted++

	return `fos${String(painted)}-`
}

// The macro a press on an object's box runs: its own, or the group member's where the press is (with that member).
function pressedMacro(
	object: SheetDrawingObject,
	event: PointerEvent<HTMLElement>
): { readonly macro: string; readonly area: DrawingMacroArea | undefined } | undefined {
	if (object.macro !== undefined) return { macro: object.macro, area: undefined }
	if (object.macroAreas === undefined) return undefined

	const box = event.currentTarget.getBoundingClientRect()
	const area =
		box.width <= 0 || box.height <= 0
			? undefined
			: macroAreaAt(object, (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height)

	return area === undefined ? undefined : { macro: area.macro, area }
}

export function SheetObjects(props: SheetObjectsProps) {
	const { grid, handle, sheet, drawings, selected } = props
	// The session's version: a group holding charts draws again when it moves (its charts follow the cells).
	const version = useSyncExternalStore(grid.subscribe, () => grid.getSnapshot().state.version)
	const elements = useRef(new Map<number, HTMLDivElement>())
	// The copies of objects drawn in the other panes of a split window that show part of them, by key and copy.
	const echoElements = useRef(new Map<number, Map<number, HTMLDivElement>>())
	// How many copies each object has (none: not listed), by key.
	const [echoes, setEchoes] = useState<ReadonlyMap<number, number>>(new Map())
	const echoesRef = useRef<ReadonlyMap<number, number>>(echoes)
	const drag = useRef<Drag | null>(null)
	// A press on an object carrying a macro, which runs it once released in place.
	const macroPress = useRef<{
		readonly pointerId: number
		readonly key: number
		readonly x: number
		readonly y: number
		readonly macro: string
		readonly area: DrawingMacroArea | undefined
	} | null>(null)
	// The box a drag shows until the session's answer lands, by key.
	const draft = useRef<{ key: number; box: SheetBox } | null>(null)
	// Each laid-out object's box as last placed, by key, before the one-pixel minimum of its element.
	const laidOut = useRef<ReadonlyMap<number, SheetBox>>(new Map())
	const [sizes, setSizes] = useState<ReadonlyMap<string, ObjectSize>>(new Map())
	const [placed, setPlaced] = useState<PlacedStamps>({ sheet, stamps: new Map() })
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
	// The objects drawn (on screen or near it), by key.
	const [near, setNear] = useState<ReadonlySet<number>>(new Set())
	// What of each object near the view a canvas would hold (the canvas margin's part of its box, kept while that stays
	// inside it and the object within the keep margin): pictures on a canvas hold pixels only for that, by key.
	const [regions, setRegions] = useState<ReadonlyMap<string, PictureRegion>>(new Map())
	const latest = useRef(props)
	// Pictures' object URLs, shared by every object of the view (`source` stays the same for a session).
	const [coarse] = useState(() => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches)
	// Bounded by bytes only: a picture scrolled out and back keeps its URL (and the platform its decode) for as long
	// as the encoded pictures fit, however many there are.
	const [media] = useState(() => {
		const source = props.source

		return new DocxMediaCache({ media: partName => source.media(partName) }, OBJECT_MEDIA_LIMITS)
	})
	const [fitted] = useState(() => new FittedPictures())
	// Device pixels per CSS pixel, followed as it changes (zoom, another screen): canvases are drawn again at it.
	const ratio = usePixelRatio()
	const objects = drawings?.objects.filter(object => !object.hidden) ?? []
	// What place() last drew and last found close (read there without a render).
	const shownRef = useRef<ReadonlySet<number>>(near)
	const regionsRef = useRef<ReadonlyMap<string, PictureRegion>>(regions)
	// What each drawn object is: a picture on a canvas, opaque or not, or anything else (ObjectDrawing tells), by key.
	const kindRef = useRef(new Map<string, CanvasKind>())
	// The drawn objects whose text takes the theme's colour over cells without a fill, by stamp.
	const inkRef = useRef(new Map<string, ObjectInk>())
	// Pictures past the canvases' budget, drawn as SVG from then on (by key).
	const svgOnlyRef = useRef(new Set<string>())
	// The stamps place() last saw, by key, and the sheet they are of.
	const stampsRef = useRef<readonly string[]>([])
	const stampsSheet = useRef(sheet)
	// The view's device pixels when a picture last went to SVG: a view grown well past them lets them all try again.
	const svgSince = useRef(0)
	const [svgOnly, setSvgOnly] = useState<ReadonlySet<string>>(() => new Set())
	// A report of what a drawing is lands in a frame of its own (one for any number of reports).
	const placeSoon = useRef<number | null>(null)
	// The styles place() last wrote on each object's pane and element (by element: a remounted one starts hidden).
	const written = useRef(new WeakMap<HTMLElement, PlacedStyles>())
	// place() as the frames call it, for a placing that cannot wait for the next frame.
	const placeNow = useRef<(() => void) | null>(null)

	useEffect(() => {
		latest.current = props
	})

	useEffect(() => () => media.dispose(), [media])
	useEffect(() => () => fitted.dispose(), [fitted])
	useEffect(
		() => () => {
			if (placeSoon.current !== null) cancelAnimationFrame(placeSoon.current)

			// Or no placing would be asked for again (StrictMode's rehearsed unmount keeps the component).
			placeSoon.current = null
		},
		[]
	)

	// A new listing (the answer to a move) replaces what a drag showed.
	useEffect(() => {
		draft.current = null
	}, [drawings])

	useEffect(() => {
		const gridHandle = handle.current

		if (gridHandle === null) return undefined

		const place = (): void => {
			const view = gridHandle.renderer.currentView()
			const axes = grid.axes(sheet)
			const layout = grid.layout(sheet)
			const list = latest.current.drawings?.objects ?? []
			const nextSizes = new Map<string, ObjectSize>()
			const nextNear = new Set<number>()
			const nextRegions = new Map<string, PictureRegion>()
			const nextEchoes = new Map<number, number>()
			const boxes = new Map<number, SheetBox>()
			// In a split window, the pane each object is placed in (the view when it has no split).
			const areas = new Map<number, SheetBox>()
			// An object's copies from `from` on are hidden (they go with the next render).
			const hideEchoes = (key: number, from: number): void => {
				const held = echoElements.current.get(key)

				if (held === undefined) return

				for (const [echo, element] of held) {
					const pane = element.parentElement

					if (echo >= from && pane !== null) hideObject(pane, placedStyles(written.current, element))
				}
			}
			// The boxes of the objects drawn below the one being placed, on the sheet.
			const below: SheetBox[] = []
			let marksChanged = false
			const stamps = list.map(object => object.stamp)

			// An object edited in place (moved, resized: as many objects, a new stamp at a key) keeps what its drawing said
			// it is until it says so again; after an insert or a delete keys shift, and nothing carries over.
			if (stamps.length === stampsRef.current.length) {
				stamps.forEach((stamp, k) => {
					const before = stampsRef.current[k]

					if (before === undefined || before === stamp || kindRef.current.has(stamp)) return

					const kind = kindRef.current.get(before)
					const ink = inkRef.current.get(before)

					if (kind !== undefined) kindRef.current.set(stamp, kind)
					if (ink !== undefined) inkRef.current.set(stamp, ink)
					if (svgOnlyRef.current.has(before)) {
						svgOnlyRef.current.add(stamp)
						marksChanged = true
					}
				})
			}

			if (
				stampsSheet.current !== sheet ||
				stamps.length !== stampsRef.current.length ||
				stamps.some((stamp, k) => stamp !== stampsRef.current[k])
			) {
				// What objects gone were is forgotten.
				const listed = new Set(stamps)

				for (const stamp of kindRef.current.keys()) if (!listed.has(stamp)) kindRef.current.delete(stamp)
				for (const stamp of svgOnlyRef.current) if (!listed.has(stamp)) svgOnlyRef.current.delete(stamp)
				for (const stamp of inkRef.current.keys()) if (!listed.has(stamp)) inkRef.current.delete(stamp)

				stampsSheet.current = sheet
				setPlaced({ sheet, stamps: new Map(list.map(object => [object.key, object.stamp])) })
			}

			stampsRef.current = stamps

			const selectedKey = latest.current.selected

			for (const object of list) {
				const element = elements.current.get(object.key)
				const pane = element?.parentElement

				if (element === undefined || pane === null || pane === undefined) continue

				const styles = placedStyles(written.current, element)

				if (view === null || axes === null || layout === null) {
					hideObject(pane, styles)
					hideEchoes(object.key, 0)
					continue
				}

				const dragged = draft.current !== null && draft.current.key === object.key ? draft.current : null
				const box = dragged === null ? anchorBox(object.anchor, axes) : dragged.box
				const at = placeOnScreen(view, box)
				// In hidden rows or columns it shows nowhere; selected or dragged, it keeps its place as one off screen does.
				const gone = dragged === null && object.key !== selectedKey && collapsed(object.anchor, box, axes)
				// Laid out, then mirrored for a right-to-left sheet (the drawing itself is not).
				const mirrored = layout.rightToLeft
				const x = mirrored ? view.width - at.box.x - at.box.width : at.box.x
				const clipX = mirrored ? view.width - at.clip.x - at.clip.width : at.clip.x
				const width = Math.max(0, at.box.width)
				const height = Math.max(0, at.box.height)
				// A line has no height (or width): it still takes a pixel, so it draws and can be pressed.
				const shown = drawnBox(at.box, axes.scale)

				// Off screen, an object's pane is hidden and left where it was: no style is written for it while it stays
				// away, so a frame touches only the objects in view (the selected or dragged one is placed wherever it is: it
				// keeps the keys and its menu's place).
				const onScreen = !gone && (nearView(view, at.box, 0) || dragged !== null || object.key === selectedKey)

				if (onScreen) {
					// The pane clips the object (its frame and handles too) below the headers and beside frozen panes.
					placeObject(
						pane,
						element,
						styles,
						`translate(${String(clipX)}px, ${String(at.clip.y)}px)`,
						`${String(at.clip.width)}px`,
						`${String(at.clip.height)}px`,
						`translate(${String(x - clipX)}px, ${String(at.box.y - at.clip.y)}px)`,
						`${String(shown.width)}px`,
						`${String(shown.height)}px`
					)
				} else hideObject(pane, styles)

				// The other panes of a split window that show part of it draw it too, each clipped to its pane.
				const others = gone ? [] : otherPanes(view, box)
				const copies = others.length === 0 ? undefined : echoElements.current.get(object.key)

				if (others.length > 0) nextEchoes.set(object.key, others.length)

				others.forEach((part, echo) => {
					const copy = copies?.get(echo)
					const copyPane = copy?.parentElement

					if (copy === undefined || copyPane === null || copyPane === undefined) return

					const partX = mirrored ? view.width - part.box.x - part.box.width : part.box.x
					const partClipX = mirrored ? view.width - part.clip.x - part.clip.width : part.clip.x

					placeObject(
						copyPane,
						copy,
						placedStyles(written.current, copy),
						`translate(${String(partClipX)}px, ${String(part.clip.y)}px)`,
						`${String(part.clip.width)}px`,
						`${String(part.clip.height)}px`,
						`translate(${String(partX - partClipX)}px, ${String(part.box.y - part.clip.y)}px)`,
						`${String(shown.width)}px`,
						`${String(shown.height)}px`
					)
				})
				hideEchoes(object.key, others.length)

				const ink = onScreen || others.length > 0 ? inkRef.current.get(object.stamp) : undefined

				if (ink !== undefined) {
					const text = reachBox(box, ink.reach, mirrored)
					const draftBox = draft.current?.box ?? null
					const known = ink.coveredFor

					if (known?.list !== list || known.axes !== axes || known.draft !== draftBox) {
						ink.covered = below.some(lower => overlapping(lower, text))
						ink.coveredFor = { list, axes, draft: draftBox }
					}

					const themed = !ink.covered && clearCells(ink, grid, sheet, layout, axes, text)

					// Cells still loading say nothing yet: it stays as it is.
					if (themed !== undefined) {
						inkObject(element, styles, themed)

						for (const copy of copies?.values() ?? []) inkObject(copy, placedStyles(written.current, copy), themed)
					}
				}

				if (!gone) below.push(box)

				const still = dragged === null ? box : anchorBox(object.anchor, axes)

				nextSizes.set(object.stamp, {
					width: Math.round(width),
					height: Math.round(height),
					scale: axes.scale,
					flat: Math.round(still.width) <= 0 || Math.round(still.height) <= 0
				})

				boxes.set(object.key, { x, y: at.box.y, width, height })

				// A split pane clips its object: its canvas holds only what that pane can show (copies draw the rest).
				const splitPane: SheetBox | null =
					view.rows.split || view.cols.split
						? {
								x: view.cols.split ? clipX : 0,
								y: view.rows.split ? at.clip.y : 0,
								width: view.cols.split ? at.clip.width : view.width,
								height: view.rows.split ? at.clip.height : view.height
							}
						: null

				if (splitPane !== null) areas.set(object.key, splitPane)

				const area = splitPane ?? view

				const needed = regionIn(x, at.box.y, width, height, area, CANVAS_MARGIN)
				const held = regionsRef.current.get(object.stamp)

				if (needed !== null) {
					const kept = regionIn(x, at.box.y, width, height, area, KEEP_MARGIN) ?? needed

					nextRegions.set(object.stamp, held !== undefined && regionContains(held, needed) ? held : kept)
				} else if (held !== undefined && regionIn(x, at.box.y, width, height, area, KEEP_MARGIN) !== null) {
					nextRegions.set(object.stamp, held)
				} else if (svgOnlyRef.current.delete(object.stamp)) {
					// Out of view: it may come back on a canvas.
					marksChanged = true
				}
				// Drawn once near, kept drawn.
				if ((!gone && nearView(view, at.box, DRAW_MARGIN)) || shownRef.current.has(object.key)) nextNear.add(object.key)
			}

			// The canvases share a budget of device pixels, from the topmost picture down: first what each shows on screen
			// (a picture larger than the view, or whose shown part no longer fits, is drawn as SVG from then on), then the margins around it while the
			// budget lasts (past it, a margin holds no pixels: nothing shows there). A part an opaque picture above covers
			// whole shows nothing and holds no pixels.
			if (view !== null) {
				const scale = ratio * ratio
				const budget = CANVAS_VIEWS * view.width * view.height * scale
				const area = (part: PictureRegion): number => part.width * part.height * scale
				const covers: SheetBox[] = []
				const shownParts = new Map<string, PictureRegion>()
				const viewPixels = view.width * view.height * scale
				let used = 0

				// The view grew well past what it was when pictures went to SVG (a larger window, a zoom out, the side
				// panel closed): they may fit on canvases again.
				if (svgOnlyRef.current.size > 0 && viewPixels > svgSince.current * SVG_RETRY_GROWTH) {
					svgOnlyRef.current.clear()
					marksChanged = true
				}

				for (let k = list.length - 1; k >= 0; k--) {
					const object = list[k]

					if (object === undefined) continue

					const id = object.stamp
					const box = boxes.get(object.key)
					const kind = kindRef.current.get(id)
					const wanted = nextRegions.get(id)

					if (box === undefined || wanted === undefined) continue
					if (kind === undefined || kind === "none" || svgOnlyRef.current.has(id)) {
						nextRegions.delete(id)
						continue
					}

					const rect = (part: PictureRegion): SheetBox => ({
						x: box.x + part.x,
						y: box.y + part.y,
						width: part.width,
						height: part.height
					})
					const shown = regionIn(box.x, box.y, box.width, box.height, areas.get(object.key) ?? view, 0)
					const hidden = (part: PictureRegion): boolean => {
						const placed = rect(part)

						return covers.some(cover => covering(cover, placed))
					}

					if (shown === null || hidden(shown)) {
						// Nothing of it shows: a margin's pixels come later, if the budget lasts and nothing covers them.
						if (hidden(wanted)) nextRegions.delete(id)

						continue
					}

					// A picture larger than the view, or whose shown part no longer fits: SVG, where the platform rasters only
					// the part on screen.
					if (box.width * box.height * scale > viewPixels || used + area(shown) > budget) {
						nextRegions.delete(id)
						svgOnlyRef.current.add(id)
						svgSince.current = viewPixels
						marksChanged = true
						continue
					}

					used += area(shown)
					shownParts.set(id, shown)

					if (kind === "opaque") covers.push(rect(shown))
				}

				for (let k = list.length - 1; k >= 0; k--) {
					const id = list[k]?.stamp ?? ""
					const wanted = nextRegions.get(id)

					if (wanted === undefined) continue

					const shown = shownParts.get(id)
					const more = area(wanted) - (shown === undefined ? 0 : area(shown))

					if (used + more <= budget) used += more
					else if (shown === undefined) nextRegions.delete(id)
					else nextRegions.set(id, shown)
				}
			}

			if (marksChanged) setSvgOnly(new Set(svgOnlyRef.current))

			laidOut.current = boxes
			setSizes(previous => (sameSizes(previous, nextSizes) ? previous : nextSizes))

			if (view !== null && axes !== null && layout !== null && !sameKeys(shownRef.current, nextNear)) {
				shownRef.current = nextNear
				setNear(nextNear)
			}

			// A dragged object's copies stay mounted (hidden when they show nothing) until the drag ends: one may hold the
			// pointer capture, which goes with its element.
			const dragging = drag.current?.object.key

			if (dragging !== undefined) {
				const held = echoesRef.current.get(dragging) ?? 0

				if (held > (nextEchoes.get(dragging) ?? 0)) nextEchoes.set(dragging, held)
			}

			if (!sameCounts(echoesRef.current, nextEchoes)) {
				echoesRef.current = nextEchoes
				setEchoes(nextEchoes)
			}

			if (view !== null && axes !== null && layout !== null && !sameRegions(regionsRef.current, nextRegions)) {
				regionsRef.current = nextRegions
				setRegions(nextRegions)
			}
		}

		place()
		placeNow.current = place

		const stop = gridHandle.onFrame(place)

		return () => {
			stop()

			if (placeNow.current === place) placeNow.current = null
		}
	}, [grid, handle, sheet, drawings, ratio])

	// Copies just rendered are placed at once: the grid draws no frame until something on it changes.
	useEffect(() => {
		if (echoes.size > 0) placeNow.current?.()
	}, [echoes])

	// A newly selected object takes the keys (once its element is there: an inserted one comes with the next listing),
	// unless the keys are somewhere other than the sheet, such as a panel beside it; a new listing alone moves nothing.
	const focusPending = useRef<number | null>(null)

	useEffect(() => {
		focusPending.current = selected
	}, [selected])

	useEffect(() => {
		const pending = focusPending.current
		const element = pending === null ? undefined : elements.current.get(pending)

		if (element === undefined) return

		focusPending.current = null
		// An object selected away from the view (Tab to the next) is placed before it takes the keys: a hidden pane
		// takes no focus.
		placeNow.current?.()

		const active = element.ownerDocument.activeElement
		const root = element.closest(".fo-sheet")

		if (active === null || active === element.ownerDocument.body || root?.contains(active) === true)
			element.focus({ preventScroll: true })
	}, [selected, drawings])

	// A frame for the frame listeners (place) to draw the objects again: no cell changed, so the cells' version stays.
	const repaint = (): void => {
		handle.current?.renderer.schedule()
	}

	// The object goes back where it was, still selected.
	useDragEscape(drag, () => {
		draft.current = null
		repaint()
	})

	// A frame soon for what the drawings reported (one for any number of reports).
	const placeLater = (): void => {
		if (placeSoon.current !== null) return

		placeSoon.current = requestAnimationFrame(() => {
			placeSoon.current = null
			repaint()
		})
	}

	const begin = (event: PointerEvent<HTMLElement>, object: SheetDrawingObject, part: Handle | null): void => {
		macroPress.current = null

		// A selected object is moved like any other: only a press on one not selected runs its macro.
		const pressed =
			part === null &&
			selected !== object.key &&
			props.onMacroClick !== undefined &&
			event.button === 0 &&
			!event.ctrlKey &&
			!event.metaKey
				? pressedMacro(object, event)
				: undefined

		if (pressed !== undefined) {
			event.stopPropagation()
			event.preventDefault()

			// As in Excel, a press on another object's macro leaves no object selected.
			if (selected !== null) props.onSelect(null)
			macroPress.current = { pointerId: event.pointerId, key: object.key, x: event.clientX, y: event.clientY, ...pressed }

			return
		}

		if (event.button !== 0 && event.pointerType === "mouse") {
			// A secondary press selects it for the menu that opens.
			props.onSelect(object)

			return
		}

		event.stopPropagation()
		props.onSelect(object)

		const axes = grid.axes(sheet)

		if (!props.canEdit || axes === null || (part === null ? object.noMove : object.noResize)) return

		event.preventDefault()
		event.currentTarget.setPointerCapture(event.pointerId)
		drag.current = {
			pointerId: event.pointerId,
			element: event.currentTarget,
			object,
			handle: part,
			startX: event.clientX,
			startY: event.clientY,
			start: anchorBox(object.anchor, axes),
			keepRatio: object.kind === "picture",
			moved: false
		}
	}

	const follow = (event: PointerEvent<HTMLElement>): void => {
		const current = drag.current

		if (current === null || current.pointerId !== event.pointerId) return

		const mirrored = grid.layout(sheet)?.rightToLeft === true
		const dx = (event.clientX - current.startX) * (mirrored ? -1 : 1)
		const dy = event.clientY - current.startY

		if (!current.moved && Math.abs(dx) < DRAG_SLOP && Math.abs(dy) < DRAG_SLOP) return

		current.moved = true
		draft.current = {
			key: current.object.key,
			// The handle pressed is the one on screen; the box is the sheet's.
			box: draggedBox(
				current.start,
				mirrored ? mirroredHandle(current.handle) : current.handle,
				dx,
				dy,
				current.keepRatio !== event.shiftKey,
				current.object.kind === "connector"
			)
		}
		repaint()
	}

	const end = (event: PointerEvent<HTMLElement>, commit: boolean): void => {
		const current = drag.current

		if (current === null || current.pointerId !== event.pointerId) return

		drag.current = null

		const box = draft.current?.key === current.object.key ? draft.current.box : null
		const axes = grid.axes(sheet)

		if (!commit || !current.moved || box === null || axes === null) {
			draft.current = null
			repaint()

			return
		}

		const shown = draft.current
		const clear = (): void => {
			if (draft.current !== shown) return

			draft.current = null
			repaint()
		}

		// Refused, or the session closed or failed: the object goes back where it is. Kept: the new listing replaces the
		// draft, or, when the listing did not change, the next frame does.
		props.onMove(current.object, anchorOf(current.object.anchor, box, axes, { rows: SHEET_MAX_ROWS, cols: SHEET_MAX_COLS })).then(
			moved => {
				if (!moved) clear()
				else requestAnimationFrame(clear)
			},
			() => {
				clear()
			}
		)
	}

	const key = (event: KeyboardEvent<HTMLElement>, object: SheetDrawingObject): void => {
		// An input method's keys are its own.
		if (isImeKeydown(event.nativeEvent)) return

		const axes = grid.axes(sheet)
		const step = event.altKey ? 1 : 10
		const moves: Readonly<Record<string, readonly [number, number]>> = {
			ArrowLeft: [-step, 0],
			ArrowRight: [step, 0],
			ArrowUp: [0, -step],
			ArrowDown: [0, step]
		}
		const move = moves[event.key]
		const shortcut = shortcutOf(event, props.mac ?? MAC, props.bindings)

		if ((event.key === "Enter" || event.key === "F2") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
			props.onActivate?.(object)
		} else if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") {
			// The object's menu (the grid's, which lists what acts on the selected object), where the object stands.
			const box = event.currentTarget.getBoundingClientRect()

			event.currentTarget.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: box.left + Math.min(box.width / 2, 16),
					clientY: box.top + Math.min(box.height / 2, 16)
				})
			)
		} else if (event.key === "Delete" || event.key === "Backspace") {
			if (props.canEdit) props.onDelete(object)
		} else if (event.key === "Escape") {
			props.onSelect(null)
			handle.current?.focus()
		} else if (move !== undefined) {
			// The arrows nudge the object; with Shift they resize it from its trailing or bottom edge, as in Excel.
			const resize = event.shiftKey

			if (props.canEdit && !(resize ? object.noResize : object.noMove) && axes !== null) {
				const dx = grid.layout(sheet)?.rightToLeft === true ? -move[0] : move[0]
				const box = draggedBox(
					anchorBox(object.anchor, axes),
					resize ? (move[0] !== 0 ? "e" : "s") : null,
					dx,
					move[1],
					false,
					object.kind === "connector"
				)

				settled(props.onMove(object, anchorOf(object.anchor, box, axes, { rows: SHEET_MAX_ROWS, cols: SHEET_MAX_COLS })))
			}
		} else if (event.key === "Tab") {
			// Tab walks the objects in z-order, as in Excel; past the last it moves on, before the first back to the cells.
			const at = objects.findIndex(candidate => candidate.key === object.key)
			const next = objects[at + (event.shiftKey ? -1 : 1)]

			if (next !== undefined) props.onSelect(next)
			else if (event.shiftKey) {
				props.onSelect(null)
				handle.current?.focus()
			} else if (!focusBeside(event.currentTarget, true)) {
				props.onSelect(null)
				handle.current?.focus()
			}
		} else if (shortcut === "undo" || shortcut === "redo" || shortcut === "redoOrRepeat") {
			// Undo and redo on the keys the grid has them on.
			settled(shortcut === "undo" ? grid.undo() : grid.redo())
		} else if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) {
			return
		}

		event.preventDefault()
		event.stopPropagation()
	}

	// As many objects on the same sheet as were last placed: no key names another object since (after an insert or a
	// delete keys shift).
	const sameListing = placed.sheet === sheet && placed.stamps.size === (drawings?.objects.length ?? 0)

	// An object's pane: `echo` null for the object itself, else the index of a copy drawn in another pane of a split
	// window that shows part of it (pressed and dragged as the object is; its keys and name stay with the object).
	const objectPane = (object: SheetDrawingObject, echo: number | null): ReactNode => {
		const isSelected = selected === object.key
		// An object edited in place (a new stamp at its key) is what it was last placed as until place() has seen it.
		const stamp = sizes.has(object.stamp) || !sameListing ? object.stamp : (placed.stamps.get(object.key) ?? object.stamp)
		const size = sizes.get(stamp)
		const drawn = echo !== null || near.has(object.key) || isSelected
		// A slicer or timeline the host draws; else its fallback shape.
		const control =
			drawn && (object.kind === "slicer" || object.kind === "timeline")
				? props.renderGraphic?.(object, size?.width ?? 0, size?.height ?? 0, size?.scale ?? 1)
				: undefined

		return (
			<div
				key={echo === null ? object.key : `${String(object.key)}:${String(echo)}`}
				className="fo-sheet-object-pane"
				// The selected object (its frame and handles) above the others, whatever its place in z-order.
				style={{
					position: "absolute",
					left: 0,
					top: 0,
					overflow: "hidden",
					visibility: "hidden",
					pointerEvents: "none",
					zIndex: isSelected ? 1 : undefined
				}}
			>
				<div
					ref={element => {
						if (echo !== null) setEcho(object.key, echo, element)
						else if (element === null) elements.current.delete(object.key)
						else elements.current.set(object.key, element)
					}}
					className={echo === null ? "fo-sheet-object" : "fo-sheet-object-echo"}
					data-object-key={object.key}
					data-selected={isSelected && echo === null ? "" : undefined}
					role={echo === null ? "img" : undefined}
					aria-label={echo === null ? props.label(object) : undefined}
					aria-hidden={echo === null ? undefined : true}
					// The selected object is the grid's one stop among them: Shift+Tab from what follows comes back to it.
					tabIndex={echo === null ? (isSelected ? 0 : -1) : undefined}
					style={{
						position: "absolute",
						left: 0,
						top: 0,
						// On a touch screen an object takes the finger once selected (a tap selects it through the grid,
						// objectAt): until then a pan over it scrolls the grid.
						pointerEvents: isSelected || !coarse ? "auto" : "none",
						touchAction: "none",
						cursor: props.canEdit && !object.noMove ? "move" : "default",
						outline: "none"
					}}
					onPointerDown={event => {
						begin(event, object, null)
					}}
					onPointerMove={follow}
					onPointerUp={event => {
						const press = macroPress.current

						macroPress.current = null

						if (
							press !== null &&
							press.pointerId === event.pointerId &&
							press.key === object.key &&
							Math.abs(event.clientX - press.x) < DRAG_SLOP &&
							Math.abs(event.clientY - press.y) < DRAG_SLOP
						) {
							event.stopPropagation()
							props.onMacroClick?.(object, event.currentTarget, press.macro, press.area, laidOut.current.get(object.key))

							return
						}

						end(event, true)
					}}
					onPointerCancel={event => {
						end(event, false)
					}}
					onDoubleClick={event => {
						event.stopPropagation()
						props.onActivate?.(object)
					}}
					onKeyDown={
						echo === null
							? event => {
									key(event, object)
								}
							: undefined
					}
					onWheel={event => {
						// The grid scrolls under the object (its scroller is not an ancestor of the overlays).
						handle.current?.renderer.wheelOver(event)
					}}
				>
					{!drawn ? null : object.kind === "chart" || object.kind === "chartex" ? (
						(props.renderGraphic?.(object, size?.width ?? 0, size?.height ?? 0, size?.scale ?? 1) ?? <ObjectPlaceholder />)
					) : control !== undefined ? (
						control
					) : (
						<ObjectDrawing
							sheet={sheet}
							object={object}
							source={props.source}
							media={media}
							fitted={fitted}
							size={size}
							version={version}
							ratio={ratio}
							region={
								echo !== null
									? null
									: (regions.get(stamp) ??
										(isSelected && size !== undefined ? { x: 0, y: 0, width: size.width, height: size.height } : null))
							}
							// A copy draws as SVG, where the platform rasters only the part its pane shows.
							canvas={echo === null && !svgOnly.has(stamp)}
							onKind={kind => {
								if (echo !== null) return

								if (kindRef.current.get(object.stamp) === kind) return

								kindRef.current.set(object.stamp, kind)
								// What it covers or what the budget holds may change: placed again in the next frame.
								placeLater()
							}}
							onInk={reach => {
								if (echo !== null) return

								if (reach === null) {
									inkRef.current.delete(object.stamp)

									return
								}

								inkRef.current.set(object.stamp, {
									reach,
									cells: -1,
									axes: null,
									box: null,
									clear: undefined,
									covered: false,
									coveredFor: null
								})
								placeLater()
							}}
						/>
					)}
					{isSelected ? (
						<SelectionFrame
							handles={!props.canEdit || object.noResize ? [] : size?.flat === true ? END_HANDLES : HANDLES}
							grip={props.canEdit && !object.noMove && size?.flat === true}
							onHandle={(event, part) => {
								begin(event, object, part)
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
			{objects.map(object => {
				const count = echoes.get(object.key) ?? 0

				// Its copies beside it: the object's own pane stays the same element as they come and go.
				return (
					<Fragment key={object.key}>
						{objectPane(object, null)}
						{count === 0 ? null : Array.from({ length: count }, (_, k) => objectPane(object, k))}
					</Fragment>
				)
			})}
		</>
	)
}

// The topmost object drawn at a point of the page (its key), or null: how a tap selects an object on a touch screen,
// where objects let the finger through to the grid until selected.
export function objectAt(root: ParentNode, clientX: number, clientY: number): number | null {
	const objects = Array.from(
		root.querySelectorAll<HTMLElement>(".fo-sheet-object[data-object-key], .fo-sheet-object-echo[data-object-key]")
	)

	for (let k = objects.length - 1; k >= 0; k--) {
		const element = objects[k]
		const pane = element?.parentElement

		if (element === undefined || pane === null || pane === undefined || pane.style.visibility === "hidden") continue

		const box = element.getBoundingClientRect()
		const clip = pane.getBoundingClientRect()
		const inside = (rect: DOMRect): boolean =>
			clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom

		if (inside(box) && inside(clip)) return Number(element.dataset["objectKey"])
	}

	return null
}

// The first shown object on screen in z-order (on screen: true), else the sheet's first, for a key that selects one
// (Ctrl+Alt+5); null without any.
export function objectInView(
	handle: SheetGridHandle | null,
	grid: SheetGridModel,
	sheet: SheetId,
	drawings: SheetDrawings | undefined
): { readonly object: SheetDrawingObject; readonly onScreen: boolean } | null {
	const shown = drawings?.objects.filter(object => !object.hidden) ?? []
	const view = handle?.renderer.currentView() ?? null
	const axes = grid.axes(sheet)

	if (view !== null && axes !== null) {
		for (const object of shown) {
			const box = anchorBox(object.anchor, axes)

			if (!collapsed(object.anchor, box, axes) && nearView(view, placeOnScreen(view, box).box, 0)) return { object, onScreen: true }
		}
	}

	const first = shown[0]

	return first === undefined ? null : { object: first, onScreen: false }
}

// What place() last wrote on an object's pane and element: a style is written again only when it changes, so a frame
// that moves nothing writes nothing (and the platform recalculates no style).
interface PlacedStyles {
	shown: boolean
	paneTransform: string
	paneWidth: string
	paneHeight: string
	transform: string
	width: string
	height: string
	// Its black text takes the theme's colour.
	ink: boolean
}

function placedStyles(written: WeakMap<HTMLElement, PlacedStyles>, element: HTMLElement): PlacedStyles {
	const known = written.get(element)

	if (known !== undefined) return known

	// A pane is rendered hidden, with nothing placed.
	const styles: PlacedStyles = {
		shown: false,
		paneTransform: "",
		paneWidth: "",
		paneHeight: "",
		transform: "",
		width: "",
		height: "",
		ink: false
	}

	written.set(element, styles)

	return styles
}

function hideObject(pane: HTMLElement, styles: PlacedStyles): void {
	if (!styles.shown) return

	pane.style.visibility = "hidden"
	styles.shown = false
}

function inkObject(element: HTMLElement, styles: PlacedStyles, themed: boolean): void {
	if (styles.ink === themed) return

	if (themed) element.style.setProperty("--fo-sheet-object-ink", "var(--fo-sheet-text, #000000)")
	else element.style.removeProperty("--fo-sheet-object-ink")

	styles.ink = themed
}

// Whether the cells under an object's text have no fill, looked up again when the cells or the box changed.
function clearCells(
	ink: ObjectInk,
	grid: SheetGridModel,
	sheet: SheetId,
	layout: SheetLayout,
	axes: GridAxes,
	box: SheetBox
): boolean | undefined {
	const cells = grid.cellsVersion()
	const known = ink.box

	if (
		known === null ||
		ink.cells !== cells ||
		ink.axes !== axes ||
		known.x !== box.x ||
		known.y !== box.y ||
		known.width !== box.width ||
		known.height !== box.height
	) {
		ink.cells = cells
		ink.axes = axes
		ink.box = box
		ink.clear = unfilledCells(grid, sheet, layout, axes, box)
	}

	return ink.clear
}

function placeObject(
	pane: HTMLElement,
	element: HTMLElement,
	styles: PlacedStyles,
	paneTransform: string,
	paneWidth: string,
	paneHeight: string,
	transform: string,
	width: string,
	height: string
): void {
	if (styles.paneTransform !== paneTransform) {
		pane.style.transform = paneTransform
		styles.paneTransform = paneTransform
	}

	if (styles.paneWidth !== paneWidth) {
		pane.style.width = paneWidth
		styles.paneWidth = paneWidth
	}

	if (styles.paneHeight !== paneHeight) {
		pane.style.height = paneHeight
		styles.paneHeight = paneHeight
	}

	if (styles.transform !== transform) {
		element.style.transform = transform
		styles.transform = transform
	}

	if (styles.width !== width) {
		element.style.width = width
		styles.width = width
	}

	if (styles.height !== height) {
		element.style.height = height
		styles.height = height
	}

	// Shown once placed.
	if (!styles.shown) {
		pane.style.visibility = "visible"
		styles.shown = true
	}
}

function covering(outer: SheetBox, inner: SheetBox): boolean {
	return (
		outer.x <= inner.x &&
		outer.y <= inner.y &&
		outer.x + outer.width >= inner.x + inner.width &&
		outer.y + outer.height >= inner.y + inner.height
	)
}

// Focus to what follows the grid `from` is in (forward) or what precedes it, the next pane as F6 moves; false when
// nothing does.
export function focusBeside(from: Element, forward: boolean): boolean {
	const root = from.closest(".fo-sheet")

	if (root === null) return false

	const candidates = Array.from(from.ownerDocument.querySelectorAll<HTMLElement>(TABBABLE)).filter(
		element =>
			element.tabIndex >= 0 &&
			!root.contains(element) &&
			!element.matches(":disabled") &&
			element.getClientRects().length > 0 &&
			(root.compareDocumentPosition(element) & (forward ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING)) !== 0
	)
	const target = forward ? candidates[0] : candidates.at(-1)

	target?.focus()

	return target !== undefined
}

function sameRegions(a: ReadonlyMap<string, PictureRegion>, b: ReadonlyMap<string, PictureRegion>): boolean {
	if (a.size !== b.size) return false

	for (const [key, region] of b) if (!sameRegion(a.get(key), region)) return false

	return true
}

function sameCounts(a: ReadonlyMap<number, number>, b: ReadonlyMap<number, number>): boolean {
	if (a.size !== b.size) return false

	for (const [key, count] of b) if (a.get(key) !== count) return false

	return true
}

function sameSizes(a: ReadonlyMap<string, ObjectSize>, b: ReadonlyMap<string, ObjectSize>): boolean {
	if (a.size !== b.size) return false

	for (const [key, size] of b) {
		const other = a.get(key)

		if (
			other === undefined ||
			other.width !== size.width ||
			other.height !== size.height ||
			other.scale !== size.scale ||
			other.flat !== size.flat
		)
			return false
	}

	return true
}

function ObjectPlaceholder() {
	return (
		<div
			className="fo-sheet-object-placeholder"
			style={{
				position: "absolute",
				inset: 0,
				background: "var(--fo-placeholder-fill, #f1f1f1)",
				border: "1px solid var(--fo-placeholder-stroke, #c8c8c8)"
			}}
		/>
	)
}

function fitStep(size: { readonly width: number; readonly height: number } | undefined, ratio: number): string {
	if (size === undefined || size.width < 1 || size.height < 1) return ""

	const step = fittedSize(size.width, size.height, ratio, { left: 0, top: 0, right: 0, bottom: 0 })

	return `${String(step.width)}x${String(step.height)}`
}

interface ShownMedia {
	readonly parts: readonly { readonly partName: string; readonly type: string }[]
	// Object URLs of bitmaps the drawing carries (a metafile's).
	readonly urls: readonly string[]
	// Copies of pictures at the box's size.
	readonly fitted: readonly FittedCopy[]
}

const NO_MEDIA: ShownMedia = { parts: [], urls: [], fitted: [] }

// One object drawn as SVG once its display list and media are in; a placeholder when it cannot be drawn. The pictures
// the shown drawing uses stay lent until another drawing replaces it or the object goes.
function ObjectDrawing(props: {
	sheet: SheetId
	object: SheetDrawingObject
	source: SheetObjectSource
	media: DocxMediaCache
	fitted: FittedPictures
	// The object's box on screen (CSS px): a picture far larger is shown from a copy of that size.
	size: { readonly width: number; readonly height: number } | undefined
	version: number
	// What of the box near the view a picture on a canvas holds (null: none of it).
	region: PictureRegion | null
	// Device pixels per CSS pixel (it changes with the browser's zoom and the screen).
	ratio: number
	// May it draw on a canvas (false: past the canvases' budget, it draws as SVG).
	canvas: boolean
	// What it draws: a picture on a canvas (opaque: without transparency, over its whole box), or anything else.
	onKind: (kind: CanvasKind) => void
	// Its black text may take the theme's colour (ink.ts): how far the text reaches, null for a drawing that keeps the
	// file's.
	onInk: (reach: InkReach | null) => void
}) {
	const host = useRef<HTMLDivElement>(null)
	const [failed, setFailed] = useState(false)
	// Whether the drawing holds charts (DrawingRender live): then it follows the session's version.
	const [live, setLive] = useState(false)
	// The live stamp of what is shown: asked with it, an unchanged drawing answers "same".
	const shown = useRef<string | undefined>(undefined)
	const shownMedia = useRef<ShownMedia>(NO_MEDIA)
	const { sheet, object, source, media, fitted, onKind, onInk } = props
	const allowCanvas = props.canvas
	const followed = live ? props.version : 0
	const { key, stamp } = object
	const picture = object.kind === "picture"
	// A picture on a canvas (canvasPicture.ts): the canvas and how to read its bytes; null for the SVG path.
	const [target, setTarget] = useState<{
		readonly canvas: HTMLCanvasElement
		// The media part it shows, null for bytes the drawing carries.
		readonly part: string | null
		readonly blob: () => Promise<Blob>
		// The picture's size in pixels (a region decodes only its part); undefined when its header does not say.
		readonly natural: { readonly width: number; readonly height: number } | undefined
	} | null>(null)
	// The canvas path failed here (no createImageBitmap): the SVG path draws it.
	const [noCanvas, setNoCanvas] = useState(false)
	// A picture the SVG path draws: its copy at the box's size is made again when the box's step changes.
	const [svgPicture, setSvgPicture] = useState(false)
	const fitKey = svgPicture ? fitStep(props.size, props.ratio) : ""
	const drawnFor = useRef<object | null>(null)
	const { ratio } = props
	const boxWidth = props.size?.width ?? 0
	const boxHeight = props.size?.height ?? 0
	const { region } = props
	const regionX = region?.x ?? -1
	const regionY = region?.y ?? -1
	const regionWidth = region?.width ?? 0
	const regionHeight = region?.height ?? 0
	const drawnKey = useRef("")
	const sizeRef = useRef(props.size)

	useEffect(() => {
		sizeRef.current = props.size
	})

	useEffect(() => {
		const release = (held: ShownMedia): void => {
			for (const entry of held.parts) media.release(entry.partName, entry.type)
			for (const url of held.urls) media.revokeBytesUrl(url)
			for (const fit of held.fitted) fit.release()
		}

		return () => {
			release(shownMedia.current)
			shownMedia.current = NO_MEDIA
		}
	}, [media])

	useEffect(() => {
		let cancelled = false
		const parts: { partName: string; type: string }[] = []
		const urls: string[] = []
		const fits: FittedCopy[] = []
		const release = (held: ShownMedia): void => {
			for (const entry of held.parts) media.release(entry.partName, entry.type)
			for (const url of held.urls) media.revokeBytesUrl(url)
			for (const fit of held.fitted) fit.release()
		}

		void (async () => {
			const rendered = await source.render(sheet, key, stamp, shown.current).catch(() => null)

			if (cancelled || rendered?.kind === "same") return

			if (rendered === null || rendered.kind !== "drawing") {
				setFailed(rendered === null || rendered.reason !== "empty")

				return
			}

			if (rendered.live !== undefined) setLive(true)

			const plain = noCanvas || !allowCanvas ? null : canvasPicture(rendered.drawing)

			if (plain !== null) {
				let blob: () => Promise<Blob>
				let natural: { readonly width: number; readonly height: number } | undefined
				let opaque: boolean
				let part: string | null = null

				if (plain.kind === "part") {
					parts.push({ partName: plain.partName, type: plain.type })

					const url = await media.acquire(plain.partName, plain.type)

					if (url === undefined) throw new Error("picture unavailable")

					part = `${plain.type}\u0000${plain.partName}`
					natural = media.rasterSize(plain.partName, plain.type)
					opaque = media.opaque(plain.partName, plain.type)
					// The cache's own blob (no copy).
					blob = () => {
						const held = media.blob(plain.partName, plain.type)

						return held === undefined ? Promise.reject(new Error("picture unavailable")) : Promise.resolve(held)
					}
				} else {
					const bytes = new Blob([plain.bytes as Uint8Array<ArrayBuffer>], { type: plain.type })

					natural = rasterSize(plain.bytes)
					opaque = rasterOpaque(plain.bytes)

					blob = () => Promise.resolve(bytes)
				}

				if (cancelled) {
					release({ parts, urls, fitted: fits })

					return
				}

				// The canvas shown stays (and shows what it did) until the new picture is drawn on it.
				const held = host.current?.firstElementChild
				const canvas = held instanceof HTMLCanvasElement ? held : document.createElement("canvas")

				if (canvas !== held) {
					canvas.setAttribute("aria-hidden", "true")
					canvas.style.position = "absolute"
					host.current?.replaceChildren(canvas)
				}

				release(shownMedia.current)
				shownMedia.current = { parts, urls, fitted: fits }
				shown.current = rendered.live
				// The same picture (the object moved or was resized): what the canvas holds of it is still right.
				setTarget(previous =>
					part !== null && previous?.part === part && previous.canvas === canvas ? previous : { canvas, part, blob, natural }
				)
				setFailed(false)
				onKind(opaque ? "opaque" : "canvas")

				return
			}

			setTarget(null)
			onKind("none")

			if (picture) setSvgPicture(true)

			const partUrls = new Map<string, string | undefined>()

			await Promise.all(
				drawingImages(rendered.drawing).map(async image => {
					const partName = image.svgPartName ?? image.partName
					const type = imageMime(image)

					if (partName === undefined || type === "") return

					parts.push({ partName, type })

					const url = await media.acquire(partName, type)

					partUrls.set(partName, url)

					const box = sizeRef.current

					if (
						cancelled ||
						url === undefined ||
						!picture ||
						box === undefined ||
						box.width < 1 ||
						box.height < 1 ||
						image.svgPartName !== undefined
					)
						return

					const size = fittedSize(box.width, box.height, pixelRatio(), image.crop)
					const blob = media.blob(partName, type)

					if (blob === undefined || !wantsFit(media.pixels(partName, type), size, image.format)) return

					const copy = fitted.acquire(partName, blob, size)

					fits.push(copy)
					partUrls.set(partName, (await copy.url) ?? url)
				})
			)

			if (cancelled) {
				release({ parts, urls, fitted: fits })

				return
			}

			const inline = inlineImageUrls(rendered.drawing, (bytes, type) => {
				const url = media.createBytesUrl(bytes, type)

				if (url !== undefined) urls.push(url)

				return url
			})
			// A sheet has no font loading of its own: text draws in the fonts installed by the names it gives, as cells do.
			const runFonts = installedRunFonts(rendered.drawing.texts)
			const idPrefix = paintId()
			const themed = inkable(rendered.drawing)
			const svg = paintDrawing(runFonts === undefined ? rendered.drawing : { ...rendered.drawing, runFonts }, {
				document,
				idPrefix,
				imageUrl: image => inline.get(image) ?? partUrls.get(image.svgPartName ?? image.partName ?? ""),
				...(themed ? { ink: OBJECT_INK } : {})
			})

			paintDrawingEffects(svg, rendered.drawing.effects, rendered.drawing.width, rendered.drawing.height, idPrefix, rendered.drawing)

			host.current?.replaceChildren(svg)
			release(shownMedia.current)
			shownMedia.current = { parts, urls, fitted: fits }

			shown.current = rendered.live
			setFailed(false)
			onInk(themed ? inkReach(svg, rendered.drawing) : null)
		})().catch(() => {
			release({ parts, urls, fitted: fits })

			// The media did not load or the list did not paint: a placeholder stands in.
			if (!cancelled) setFailed(true)
		})

		return () => {
			cancelled = true

			// Copies still being made for a drawing that will not show are let go at once, so waiting ones are not made.
			if (shownMedia.current.fitted !== fits) for (const fit of fits) fit.release()
		}
	}, [sheet, key, stamp, source, media, fitted, followed, picture, fitKey, noCanvas, allowCanvas])

	// A picture's canvas gives its pixels back when the object goes.
	useEffect(() => {
		const element = host.current

		return () => {
			const canvas = element?.firstElementChild

			if (canvas instanceof HTMLCanvasElement) releaseCanvas(canvas)
		}
	}, [])

	// The canvas's picture: the part of it the region shows, decoded at its device pixels and placed where it stands in
	// the box; the canvas's pixels released when no region holds it.
	useEffect(() => {
		if (target === null) return undefined

		const { canvas, natural } = target

		if (regionWidth <= 0 || regionHeight <= 0 || boxWidth < 1 || boxHeight < 1) {
			releaseCanvas(canvas)
			drawnFor.current = null

			return undefined
		}

		const box = { width: boxWidth, height: boxHeight }
		const asked = { x: regionX, y: regionY, width: regionWidth, height: regionHeight }
		const whole = natural === undefined || (asked.x <= 0 && asked.y <= 0 && asked.width >= boxWidth && asked.height >= boxHeight)
		const source = whole ? undefined : sourceOf(asked, box, natural)
		const shown = source?.region ?? { x: 0, y: 0, width: boxWidth, height: boxHeight }
		const width = Math.max(1, Math.round(shown.width * ratio))
		const height = Math.max(1, Math.round(shown.height * ratio))
		const key = `${String(shown.x)},${String(shown.y)},${String(width)}x${String(height)}`

		if (drawnFor.current === target && drawnKey.current === key) return undefined

		let stale = false

		target
			.blob()
			.then(blob => drawPicture(canvas, blob, width, height, () => stale, source))
			.then(
				drawn => {
					if (!drawn) {
						if (!stale) setNoCanvas(true)

						return
					}

					canvas.style.left = `${String(shown.x)}px`
					canvas.style.top = `${String(shown.y)}px`
					canvas.style.width = `${String(shown.width)}px`
					canvas.style.height = `${String(shown.height)}px`
					drawnFor.current = target
					drawnKey.current = key
				},
				() => {
					if (!stale) setNoCanvas(true)
				}
			)

		return () => {
			stale = true
		}
	}, [target, boxWidth, boxHeight, regionX, regionY, regionWidth, regionHeight, ratio])

	return (
		<>
			<div
				ref={host}
				style={{ position: "absolute", inset: 0, pointerEvents: "none", visibility: failed ? "hidden" : undefined }}
			/>
			{failed ? <ObjectPlaceholder /> : null}
		</>
	)
}

function SelectionFrame(props: {
	handles: readonly Handle[]
	// A box without a height or a width is a pixel thick: a strip as thick as a handle takes the pointer for it.
	grip: boolean
	onHandle: (event: PointerEvent<HTMLElement>, handle: Handle) => void
	onMove: (event: PointerEvent<HTMLElement>) => void
	onEnd: (event: PointerEvent<HTMLElement>, commit: boolean) => void
}) {
	return (
		<div
			className="fo-sheet-object-frame"
			style={{
				position: "absolute",
				inset: 0,
				outline: "1px solid var(--fo-sheet-selection-line, #1e3a8a)",
				boxShadow: "0 0 0 2px var(--fo-sheet-selection-halo, rgba(255, 255, 255, 0.85))",
				pointerEvents: "none"
			}}
		>
			{props.grip ? (
				<div
					className="fo-sheet-object-grip"
					style={{
						position: "absolute",
						left: "50%",
						top: "50%",
						width: "100%",
						height: "100%",
						minWidth: "var(--fo-sheet-object-handle-hit, 24px)",
						minHeight: "var(--fo-sheet-object-handle-hit, 24px)",
						transform: "translate(-50%, -50%)",
						pointerEvents: "auto",
						touchAction: "none"
					}}
				/>
			) : null}
			{props.handles.map(handle => (
				<div
					key={handle}
					data-handle={handle}
					className="fo-sheet-object-handle"
					style={{
						position: "absolute",
						left: handle.includes("w") ? 0 : handle.includes("e") ? "100%" : "50%",
						top: handle.startsWith("n") ? 0 : handle.startsWith("s") ? "100%" : "50%",
						width: "var(--fo-sheet-object-handle-hit, 24px)",
						height: "var(--fo-sheet-object-handle-hit, 24px)",
						transform: "translate(-50%, -50%)",
						pointerEvents: "auto",
						touchAction: "none",
						cursor: `${handle}-resize`
					}}
					onPointerDown={event => {
						event.stopPropagation()
						props.onHandle(event, handle)
					}}
					onPointerMove={props.onMove}
					onPointerUp={event => {
						props.onEnd(event, true)
					}}
					onPointerCancel={event => {
						props.onEnd(event, false)
					}}
				>
					<span
						style={{
							position: "absolute",
							left: "50%",
							top: "50%",
							width: 8,
							height: 8,
							transform: "translate(-50%, -50%)",
							background: "var(--fo-sheet-object-handle, #ffffff)",
							border: "1px solid var(--fo-sheet-selection-line, #1e3a8a)",
							borderRadius: 2
						}}
					/>
				</div>
			))}
		</div>
	)
}
