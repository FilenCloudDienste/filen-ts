import { isMacPlatform, type ChordEvent } from "@filen/shared/keymap"
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import { HANDLE_PLACES } from "../../../core/docx/objects/hits"
import { DrawingList, PathCommand } from "../../../core/drawingml/displayList"
import { EMU_PER_PX } from "../../../core/drawingml/reader"
import { geometryInto } from "../../../core/presentation/geometryPaths"
import { canZOrder, zOrderOp } from "../../../core/presentation/edit/commands/arrange"
import { canGroup, groupOp, ungroupOps } from "../../../core/presentation/edit/commands/group"
import {
	ROTATE_SNAP,
	deleteOp,
	duplicateOp,
	nudgedShapes,
	steppedShapes,
	turnedShapes,
	xfrmsOp,
	type PlacedShape
} from "../../../core/presentation/edit/commands/shape"
import { imageBox } from "../../../core/presentation/edit/commands/picture"
import type { DeckOp } from "../../../core/presentation/edit/ops"
import {
	PATH_CLOSE,
	PATH_CUBIC,
	PATH_LINE,
	PATH_MOVE,
	PATH_QUAD,
	type Geometry,
	type PresetGeometry,
	type ShapeRef,
	type SlideGrid,
	type SlideGuide,
	type SlideRef,
	type Xfrm
} from "../../../core/presentation/model"
import { sitePoint } from "../../../core/presentation/connectors"
import type { SlideRender } from "../../../core/presentation/output"
import type { CommandResult, PresentationSessionApi } from "../../../dom/presentation/protocol"
import { snapThreshold, type Guide, type Spacing } from "./guides"
import {
	DRAG_START_PX,
	HANDLES_LIMIT,
	HANDLE_GRAB_PX,
	ROTATE_OFFSET_PX,
	ShapeDrag,
	adjustPoints,
	boxHandles,
	boxPoint,
	cropHandles,
	endsOf,
	handleCursor,
	handlePoint,
	hasEndHandles,
	hasRotateHandle,
	multiply,
	pressTarget,
	previewMatrix,
	rotatePoint,
	shownHandleAt,
	type DragModifiers,
	type DrawingHandle,
	type GlueTarget,
	type HandleHit,
	type HandleSpace,
	type Point,
	type ShapeDragOptions
} from "./handles"
import { Z_ORDER_OF, cycleTarget, objectKeyAction, type ObjectCommand, type ObjectKeyBindings } from "./keyboard"
import { HIDDEN, bentMatrix, reshaped, segmentMatrix } from "./linePreview"
import { revealBoxes } from "./reveal"
import {
	boundsOf,
	clickTarget,
	hitPath,
	placements,
	selectable,
	selectedShapes,
	selectionGroup,
	shapeOf,
	shapeText,
	shapesInside,
	siblingShapes,
	slideShapes,
	useShapeSelection,
	type Bounds,
	type PictureCropping,
	type ShapeSelection,
	type SlideShape
} from "./selection"
import { formatShapesOp, type TextEditing } from "./text/editing"
import { TouchPan } from "./touchPan"
import { guideCursor, guideDragged, pressGuide } from "./viewAids"
import { defaultTextBindings, formatKey, textKeyCommand, type TextKeyBindings } from "./text/keys"

// The editor's layer over the slide (SlideView's overlay slot, the frame's size, screen px): the selection's frames
// and handles, the marquee and the smart guides, and the pointer and keys that select, move, resize, turn and
// arrange shapes. A drag is shown by transforming the painted layers (CSS), drawn once per animation frame, and ends
// in one op; the worker renders the slide again only after the drop. The boxes the op wrote are shown until the
// render that has them arrives, so keys pressed in a row (nudges) build on each other.

export interface ShapeEditLabels {
	// The canvas's accessible name.
	readonly canvas: string
	// Its accessible description: the keys that leave it (F6 to the ribbon), since Tab moves between shapes.
	readonly keys?: string
	// What the live region says about the selection (empty: nothing selected). `named`, for one shape: the start of its
	// text or prompt ("" for none), and `twin` when another shape at its level would read the same without its id.
	describe(shapes: readonly SlideShape[], named?: { readonly text: string; readonly twin?: boolean }): string
}

export interface ShapeEditLayerProps {
	readonly render: SlideRender | undefined
	// The slide's size, EMU.
	readonly size: { readonly cx: number; readonly cy: number }
	// The grid drags snap to when its `snap` is set (OpenInfo's grid); absent: none.
	readonly grid?: SlideGrid
	// The drawing guides shown, which drags snap to as they do to the slide's edges; absent: none.
	readonly guides?: readonly SlideGuide[]
	// Screen px per slide px (SlideView's onScale).
	readonly scale: number
	readonly selection: ShapeSelection
	readonly editable: boolean
	readonly bindings: ObjectKeyBindings
	readonly labels: ShapeEditLabels
	readonly command: (op: DeckOp) => Promise<CommandResult>
	// A double click or Enter on one shape: edit its text.
	// `at`: where a double-click entered it (slide px), for the first caret; absent from the keyboard (Enter, F2).
	// `selectAll`: the body opens with its text selected (Enter, as PowerPoint's).
	readonly onEnterText?: (
		shape: ShapeRef,
		at?: { readonly x: number; readonly y: number },
		options?: { readonly selectAll?: boolean }
	) => void
	// The shapes' text without a body open: a character typed on a selected shape opens its body with that character
	// (`editing` holds it, and what follows, until the body is ready), and the body's formatting keys (`bindings`,
	// PowerPoint's by default) format the whole text of the selected shapes, seeded from `session`, as one op.
	readonly text?: {
		readonly editing: TextEditing
		readonly session: Pick<PresentationSessionApi, "textSeed">
		readonly bindings?: TextKeyBindings
	}
	// Whether a key that types a character with Option is a shortcut of the app's: it is not typed then.
	readonly shortcut?: (event: ChordEvent) => boolean
}

// How far (screen px) the layer reaches past the slide on every side, so handles drawn outside it (a rotate handle
// above a shape at the top edge, half of every edge handle) still take a press, with a finger too.
export const HIT_MARGIN_PX = ROTATE_OFFSET_PX + 2 * HANDLE_GRAB_PX
// Kept clear around a shape the keys scroll into view (screen px): its handles.
const REVEAL_MARGIN_PX = ROTATE_OFFSET_PX + HANDLE_GRAB_PX
// A finger held this long on empty slide clears the selection: before the long press that opens the slide's menu.
const HOLD_MS = 400
// Keys whose press or release during a drag changes it without the pointer moving (Ctrl copies, Shift constrains).
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Alt", "Meta"])

const FRAME = "var(--fo-object-frame, #2563eb)"
const HANDLE = "var(--fo-handle-stroke, #2563eb)"
// The light half of every frame, so it shows on a dark slide too: a line under a solid one, the gaps of a dashed one.
const HALO = "var(--fo-frame-halo, #fff)"
const GUIDE = "var(--fo-guide, #ec4899)"

interface Pending {
	readonly start: Point
	readonly screen: Point
	// "tap": a finger on empty slide that scrolls, which selects nothing but clears the selection when it lifts unmoved.
	readonly kind: "move" | "marquee" | "tap"
	readonly additive: boolean
	readonly before: readonly number[]
	// A modifier press on a selected shape: it leaves the selection on release, unless the press became a drag.
	readonly deselect?: number
	// A plain press on a shape a click puts the caret in: its body opens on a release without a drag.
	readonly enter?: number
	// A plain press on a selected group over one of its members: the member is selected on a release without a drag
	// (`intoEnters`: and its body opened where the press landed, for a text box or placeholder).
	readonly into?: number
	readonly intoEnters?: boolean
}

// Whether a shape's text can be entered (a double-click, Enter): one with a body, not drawn as a line. A picture, a
// group, a chart or a medium has none (PowerPoint opens its tab or its child instead, never an error).
function holdsText(shape: SlideShape): boolean {
	return shape.body !== undefined && shape.line !== true && shape.media === undefined
}

// A click puts the caret in a placeholder, a text box or a table's cell (PowerPoint); it only selects another shape.
function clickEntersText(shape: SlideShape): boolean {
	return holdsText(shape) && shape.body !== "shape"
}

// A shape with one body, which typing on it adds to and the formatting keys format whole while it is selected (a
// table's cells take either only once one is entered).
function oneBody(shape: SlideShape): boolean {
	return holdsText(shape) && shape.body !== "table"
}

// A selected shape as the commands take it: the box the editor shows (an op's, until its render arrives), with the
// file's locks and whether it is a line.
function placedOf(shape: SlideShape, expected: ReadonlyMap<number, PlacedShape> | undefined): PlacedShape {
	const box = expected?.get(shape.id)
	const route = box?.route ?? shape.route
	// An adjust drag's outline until the render that has it arrives.
	const adjust = box?.adjust ?? shape.adjust

	return {
		id: shape.id,
		xfrm: box?.xfrm ?? shape.xfrm,
		...(route === undefined ? {} : { route }),
		...(adjust === undefined ? {} : { adjust }),
		...(shape.locks === undefined ? {} : { locks: shape.locks }),
		...(shape.line === true ? { line: true as const } : {}),
		...(shape.connection === undefined ? {} : { connection: shape.connection }),
		...(shape.space === undefined ? {} : { space: shape.space })
	}
}

// The top-level shape a shape is in (itself at the slide's level).
function outermostOf(render: SlideRender | undefined, shape: SlideShape): SlideShape {
	let at = shape

	for (let depth = 0; at.parent !== undefined && depth < 129; depth++) {
		const parent = shapeOf(render, at.parent)

		if (parent === undefined) break

		at = parent
	}

	return at
}

// Whether a press released (or still held) at `at` is a click, not a drag (screen px).
function isClick(from: Point, at: Point): boolean {
	return Math.hypot(at.x - from.x, at.y - from.y) < DRAG_START_PX
}

// The app's one Mac test (Mod is Cmd), shared with its keymap so the canvas and the app agree.
const isApple = isMacPlatform

function cssMatrix(matrix: readonly number[]): string {
	return `matrix(${matrix.map(value => String(Math.round((Number.isFinite(value) ? value : 0) * 10000) / 10000)).join(",")})`
}

function sameBox(a: Xfrm, b: Xfrm): boolean {
	return a.x === b.x && a.y === b.y && a.cx === b.cx && a.cy === b.cy && a.rot === b.rot && a.flipH === b.flipH && a.flipV === b.flipV
}

// Whether a render's outline holds the a:avLst values an adjust drop wrote (an adjust drop leaves the box as it was).
function sameAdjust(now: PresetGeometry | undefined, expected: PresetGeometry | undefined): boolean {
	if (expected === undefined) return true
	if (now === undefined || now.preset !== expected.preset || now.guides.length !== expected.guides.length) return false

	return expected.guides.every(guide => now.guides.some(shown => shown.name === guide.name && shown.formula === guide.formula))
}

// Within the rounding a box takes through a group's child space and back (a few EMU, a 1/60,000° turn).
function nearBox(a: Xfrm, b: Xfrm): boolean {
	const near = (p: number, q: number, slack: number): boolean => Math.abs(p - q) <= slack
	const turn = Math.abs(a.rot - b.rot)

	return (
		near(a.x, b.x, 4) &&
		near(a.y, b.y, 4) &&
		near(a.cx, b.cx, 4) &&
		near(a.cy, b.cy, 4) &&
		(turn <= 1 || turn >= 21_600_000 - 1) &&
		a.flipH === b.flipH &&
		a.flipV === b.flipV
	)
}

// A crop handle's mark (screen px, `k` px per EMU): an L along the two edges at a corner, a bar along the edge at a
// side, drawn just inside the box.
const CROP_ARM_PX = 10

function cropMark(xfrm: Xfrm, handle: DrawingHandle, k: number, emuPerScreenPx: number): string {
	const at = (point: Point): string => `${(point.x * k).toFixed(1)} ${(point.y * k).toFixed(1)}`
	const point = handlePoint(xfrm, handle)
	const ax = xfrm.cx > 0 ? (CROP_ARM_PX * emuPerScreenPx) / xfrm.cx : 0
	const ay = xfrm.cy > 0 ? (CROP_ARM_PX * emuPerScreenPx) / xfrm.cy : 0
	const [fx, fy] = HANDLE_PLACES[handle]

	if (fx !== 0.5 && fy !== 0.5) {
		const dx = fx === 0 ? ax : -ax
		const dy = fy === 0 ? ay : -ay

		return `M${at(boxPoint(xfrm, fx + dx, fy))}L${at(point)}L${at(boxPoint(xfrm, fx, fy + dy))}`
	}

	return fx === 0.5
		? `M${at(boxPoint(xfrm, fx - ax, fy))}L${at(boxPoint(xfrm, fx + ax, fy))}`
		: `M${at(boxPoint(xfrm, fx, fy - ay))}L${at(boxPoint(xfrm, fx, fy + ay))}`
}

// The matrix that shows a shape's painted layers in a box it is moving to (undefined: where they are); HIDDEN when only
// its outline can show it.
function previewDelta(shape: SlideShape, box: PlacedShape): readonly number[] | undefined {
	// A connector given a new route: its painted route is not the new one.
	if (box.route !== undefined && box.route !== shape.route) return HIDDEN
	if (sameBox(shape.xfrm, box.xfrm)) return undefined
	if (shape.line !== true || !reshaped(shape.xfrm, box.xfrm)) return previewMatrix(shape.xfrm, box.xfrm)

	return shape.path === undefined ? segmentMatrix(shape.xfrm, box.xfrm) : bentMatrix(shape.xfrm, box.xfrm)
}

// The lines among `boxes` whose picture is not under their outline: hidden by the preview, a group member's (painted on
// its group's layers) or a copy's (`copies`) away from it.
function bareLines(render: SlideRender | undefined, boxes: readonly PlacedShape[], copies = false): ReadonlySet<number> {
	const out = new Set<number>()

	for (const box of boxes) {
		const shape = box.line === true ? shapeOf(render, box.id) : undefined

		if (shape === undefined) continue
		if (copies || shape.parent !== undefined ? !sameBox(shape.xfrm, box.xfrm) : previewDelta(shape, box) === HIDDEN) out.add(box.id)
	}

	return out
}

// The outlines' opacity over their light line: a line's own, with none, lies on the line and lets its colour through.
function outlineOpacity(halo: string): number {
	return halo === "" ? 0.35 : 1
}

// The SVG path of the boxes' outlines and of their handles (screen px); `halo`: the outlines with a light line under
// them, all but those of lines that lie on their own picture (not in `bare`), where it would hide the line's colour and
// the end handles mark the selection. The picture that crops shows its crop marks (`crop`) in place of its handles, and
// the whole image's box (`image`, dashed) around what it shows.
function framePaths(
	shapes: readonly PlacedShape[],
	scale: number,
	handles: boolean,
	bare?: ReadonlySet<number>,
	cropping?: PictureCropping,
	adjusting?: number
): { outline: string; halo: string; handles: string; rotate: string; crop: string; image: string; adjust: string } {
	const k = scale / EMU_PER_PX
	const emuPerScreenPx = scale > 0 ? EMU_PER_PX / scale : EMU_PER_PX
	const offset = ROTATE_OFFSET_PX * emuPerScreenPx
	const at = (point: Point): string => `${(point.x * k).toFixed(1)} ${(point.y * k).toFixed(1)}`
	let outline = ""
	let halo = ""
	let squares = ""
	let rotate = ""
	let crop = ""
	let image = ""
	let adjust = ""

	const dot = (point: Point): string => `M${(point.x * k - 4).toFixed(1)} ${(point.y * k).toFixed(1)}a4 4 0 1 0 8 0a4 4 0 1 0 -8 0`

	for (const shape of shapes) {
		const xfrm = shape.xfrm

		// An adjust drag shows the outline it gives.
		if (shape.id === adjusting && shape.adjust !== undefined) {
			const adjusted = geometryOutline(shape.adjust, xfrm, k)

			outline += adjusted
			halo += adjusted
		}

		// Adjust handles (PowerPoint's yellow ones), not while a picture crops.
		if (handles && shape.id !== cropping?.id)
			for (const point of adjustPoints(shape)) {
				const x = point.x * k
				const y = point.y * k

				adjust += `M${x.toFixed(1)} ${(y - 5).toFixed(1)}L${(x + 5).toFixed(1)} ${y.toFixed(1)}L${x.toFixed(1)} ${(y + 5).toFixed(1)}L${(x - 5).toFixed(1)} ${y.toFixed(1)}Z`
			}

		// A line shows as itself with a handle on each end (PowerPoint), any other shape as its box.
		if (shape.line === true) {
			const ends = endsOf(shape)
			const route = shape.route === undefined ? undefined : routeOutline(shape.route, xfrm, k)
			const line = route ?? `M${at(ends.start)}L${at(ends.end)}`

			const marked = handles && hasEndHandles(shape)

			outline += line

			if (!marked || bare?.has(shape.id) === true) halo += line
			if (marked) squares += dot(ends.start) + dot(ends.end)

			continue
		}

		const frame = `M${at(boxPoint(xfrm, 0, 0))}L${at(boxPoint(xfrm, 1, 0))}L${at(boxPoint(xfrm, 1, 1))}L${at(boxPoint(xfrm, 0, 1))}Z`

		outline += frame
		halo += frame

		if (!handles) continue

		if (shape.id === cropping?.id) {
			const whole = imageBox(xfrm, cropping.crop)

			image += `M${at(boxPoint(whole, 0, 0))}L${at(boxPoint(whole, 1, 0))}L${at(boxPoint(whole, 1, 1))}L${at(boxPoint(whole, 0, 1))}Z`

			for (const handle of cropHandles(shape, emuPerScreenPx)) crop += cropMark(xfrm, handle, k, emuPerScreenPx)

			continue
		}

		for (const handle of boxHandles(shape, emuPerScreenPx)) {
			const point = handlePoint(xfrm, handle)

			squares += `M${(point.x * k - 4).toFixed(1)} ${(point.y * k - 4).toFixed(1)}h8v8h-8Z`
		}

		if (!hasRotateHandle(shape)) continue

		const top = boxPoint(xfrm, 0.5, 0)
		const knob = rotatePoint(xfrm, offset)
		const x = knob.x * k
		const y = knob.y * k

		rotate += `M${at(top)}L${at(knob)}M${(x - 5).toFixed(1)} ${y.toFixed(1)}a5 5 0 1 0 10 0a5 5 0 1 0 -10 0`
	}

	return { outline, halo, handles: squares, rotate, crop, image, adjust }
}

const outlineScratch = new DrawingList()

// A preset outline drawn in its box as an SVG path (screen px, `k` px per EMU), arcs as cubics.
function geometryOutline(geometry: Geometry, xfrm: Xfrm, k: number): string {
	const list = outlineScratch

	list.rewindPath(0, 0)

	if (geometryInto(list, geometry, xfrm.cx, xfrm.cy) === undefined) return ""

	const coords = list.coords
	let at = 0
	let out = ""
	const point = (): string => {
		const placed = sitePoint(xfrm, (coords[at] ?? 0) * EMU_PER_PX, (coords[at + 1] ?? 0) * EMU_PER_PX)

		at += 2

		return `${(placed.x * k).toFixed(1)} ${(placed.y * k).toFixed(1)}`
	}

	for (let command = 0; command < list.commandCount; command++) {
		switch (list.commands[command]) {
			case PathCommand.MOVE:
				out += `M${point()}`
				break
			case PathCommand.LINE:
				out += `L${point()}`
				break
			case PathCommand.CUBIC:
				out += `C${point()} ${point()} ${point()}`
				break
			case PathCommand.QUAD:
				out += `Q${point()} ${point()}`
				break
			case PathCommand.CLOSE:
				out += "Z"
				break
			default:
				break
		}
	}

	list.rewindPath(0, 0)

	return out
}

// A connector's route as an SVG path (screen px, `k` px per EMU): each point placed through its box; undefined for one
// holding an arc.
function routeOutline(route: Geometry, xfrm: Xfrm, k: number): string | undefined {
	if (route.kind !== "custom") return undefined

	let out = ""

	for (const path of route.paths) {
		const kx = path.w > 0 ? xfrm.cx / path.w : 1
		const ky = path.h > 0 ? xfrm.cy / path.h : 1
		const coords = path.coords
		let at = 0
		const point = (): string => {
			const placed = sitePoint(xfrm, (coords[at] ?? 0) * kx, (coords[at + 1] ?? 0) * ky)

			at += 2

			return `${(placed.x * k).toFixed(1)} ${(placed.y * k).toFixed(1)}`
		}

		for (const command of path.commands) {
			if (command === PATH_MOVE) out += `M${point()}`
			else if (command === PATH_LINE) out += `L${point()}`
			else if (command === PATH_CUBIC) out += `C${point()} ${point()} ${point()}`
			else if (command === PATH_QUAD) out += `Q${point()} ${point()}`
			else if (command === PATH_CLOSE) out += "Z"
			else return undefined
		}
	}

	return out
}

// A connector end's glue marks (screen px): the connection sites of the shape under it, and the one it glues to.
const SITE_RADIUS_PX = 3
const GLUED_RADIUS_PX = 4

function sitesPath(points: readonly Point[], scale: number, radius: number): string {
	const k = scale / EMU_PER_PX
	let path = ""

	for (const point of points) {
		// A site the deck's format cannot glue to is not one (NaN).
		if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue

		const x = point.x * k
		const y = point.y * k

		path += `M${(x - radius).toFixed(1)} ${y.toFixed(1)}a${String(radius)} ${String(radius)} 0 1 0 ${String(2 * radius)} 0a${String(radius)} ${String(radius)} 0 1 0 ${String(-2 * radius)} 0`
	}

	return path
}

function guidePath(guides: readonly Guide[], spacing: readonly Spacing[], scale: number): string {
	const k = scale / EMU_PER_PX
	let path = ""

	for (const guide of guides) {
		const at = (guide.at * k).toFixed(1)

		path +=
			guide.axis === "x"
				? `M${at} ${(guide.from * k).toFixed(1)}V${(guide.to * k).toFixed(1)}`
				: `M${(guide.from * k).toFixed(1)} ${at}H${(guide.to * k).toFixed(1)}`
	}

	for (const mark of spacing) {
		const from = mark.from * k
		const to = mark.to * k
		const at = mark.at * k

		path +=
			mark.axis === "x"
				? `M${from.toFixed(1)} ${at.toFixed(1)}H${to.toFixed(1)}M${from.toFixed(1)} ${(at - 4).toFixed(1)}v8M${to.toFixed(1)} ${(at - 4).toFixed(1)}v8`
				: `M${at.toFixed(1)} ${from.toFixed(1)}V${to.toFixed(1)}M${(at - 4).toFixed(1)} ${from.toFixed(1)}h8M${(at - 4).toFixed(1)} ${to.toFixed(1)}h8`
	}

	return path
}

export function ShapeEditLayer({
	render,
	size,
	grid,
	guides,
	scale,
	selection,
	editable,
	bindings,
	labels,
	command,
	onEnterText,
	text,
	shortcut
}: ShapeEditLayerProps) {
	const state = useShapeSelection(selection)
	const rootRef = useRef<HTMLDivElement | null>(null)
	const outlineRef = useRef<SVGPathElement | null>(null)
	const haloRef = useRef<SVGPathElement | null>(null)
	const handlesRef = useRef<SVGPathElement | null>(null)
	const adjustRef = useRef<SVGPathElement | null>(null)
	const rotateRef = useRef<SVGPathElement | null>(null)
	const guidesRef = useRef<SVGPathElement | null>(null)
	const sitesRef = useRef<SVGPathElement | null>(null)
	const gluedRef = useRef<SVGPathElement | null>(null)
	const cropMarksRef = useRef<SVGPathElement | null>(null)
	const cropHaloRef = useRef<SVGPathElement | null>(null)
	const imageOutlineRef = useRef<SVGPathElement | null>(null)
	const imageHaloRef = useRef<SVGPathElement | null>(null)
	const marqueeRef = useRef<SVGRectElement | null>(null)
	const marqueeHaloRef = useRef<SVGRectElement | null>(null)
	const dragRef = useRef<ShapeDrag | undefined>(undefined)
	// Where a handle was pressed (screen px), until the pointer has gone DRAG_START_PX from there: a click on a handle,
	// a pixel of jitter with it, snaps nothing.
	const handlePressRef = useRef<Point | undefined>(undefined)
	const pendingRef = useRef<Pending | undefined>(undefined)
	// The pointer a press or drag follows: any other (a second finger, a pen beside a finger) is ignored until it ends.
	const pointerRef = useRef<number | undefined>(undefined)
	const frameRef = useRef<{ point: Point; modifiers: DragModifiers; screen: Point } | undefined>(undefined)
	const rafRef = useRef(0)
	const panRef = useRef<TouchPan | undefined>(undefined)
	const holdRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	// Painted layer elements transformed by a preview, with the transform they had.
	const previewedRef = useRef(new Map<HTMLElement, string>())
	// Painted layer elements a crop preview clips, with the clip they had, and the picture it is shown for (a crop
	// drag's, until the render showing the crop arrives): its image stays put while its box changes.
	const clippedRef = useRef(new Map<HTMLElement, string>())
	const cropPreviewRef = useRef<number | undefined>(undefined)
	// Boxes an op wrote that the render does not show yet, with their slide (ids are a slide's own) and the render they
	// were dropped on, and the commands still running.
	const [awaited, setAwaited] = useState<
		{ readonly slide: SlideRef; readonly from: SlideRender | undefined; readonly boxes: ReadonlyMap<number, PlacedShape> } | undefined
	>(undefined)
	const inflightRef = useRef(0)
	const missesRef = useRef(0)
	// The formatting keys' runs on selected shapes, one after another.
	const formattingRef = useRef<Promise<void>>(Promise.resolve())
	// Pressed with a pointer since the last key: the canvas shows no keyboard focus.
	const [pointed, setPointed] = useState(false)
	// What the live region says, and the selection it says it of.
	const [announcement, setAnnouncement] = useState({ of: "", text: "" })
	const shapes = slideShapes(render)
	const slide: SlideRef | undefined = render?.ref
	const expected = awaited?.slide === slide ? awaited?.boxes : undefined
	const selected = selectedShapes(render, state)
	const placed: PlacedShape[] = selected.map(shape => placedOf(shape, expected))
	// Members of one group selected: that group (framed dashed), and the shapes at their level (what Tab, Select All
	// and the z-order commands go through); else the slide's top-level shapes.
	const group = selectionGroup(render, selected)
	const level = group === undefined ? shapes : siblingShapes(render, selected[0])
	const emuPerScreenPx = scale > 0 ? EMU_PER_PX / scale : EMU_PER_PX
	// The picture that crops: the one shape selected, while Crop is on.
	const cropping =
		editable && state.cropping !== undefined && placed.length === 1 && placed[0]?.id === state.cropping.id ? state.cropping : undefined
	const handles: HandleSpace = { placed, scale, editable, cropping: cropping?.id }

	// The layer elements of the painted slide, by layer index.
	const layerElements = (): Map<number, HTMLElement> => {
		const out = new Map<number, HTMLElement>()
		const frame = rootRef.current?.closest(".fo-slide-frame") ?? rootRef.current?.parentElement

		if (frame === null || frame === undefined) return out

		for (const element of frame.querySelectorAll<HTMLElement>(".fo-slide-content [data-fo-layer]")) {
			out.set(Number(element.dataset["foLayer"]), element)
		}

		return out
	}

	const restoreClips = (): void => {
		for (const [element, clip] of clippedRef.current) element.style.clipPath = clip

		clippedRef.current.clear()
	}

	const restorePreview = (): void => {
		for (const [element, transform] of previewedRef.current) element.style.transform = transform

		previewedRef.current.clear()
		restoreClips()
		cropPreviewRef.current = undefined
	}

	// A layer's element clipped to `box` (slide EMU), through the inverse of the matrix it is painted with.
	const clipTo = (element: HTMLElement, matrix: readonly number[], box: Xfrm): void => {
		const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
		const det = a * d - b * c

		if (det === 0 || !Number.isFinite(det)) return

		const local = (point: Point): string => {
			const x = point.x / EMU_PER_PX - e
			const y = point.y / EMU_PER_PX - f

			return `${((d * x - c * y) / det).toFixed(2)}px ${((-b * x + a * y) / det).toFixed(2)}px`
		}
		const corners = [boxPoint(box, 0, 0), boxPoint(box, 1, 0), boxPoint(box, 1, 1), boxPoint(box, 0, 1)]

		if (!clippedRef.current.has(element)) clippedRef.current.set(element, element.style.clipPath)

		element.style.clipPath = `polygon(${corners.map(local).join(",")})`
	}

	// Shows each shape's painted layers in the box it is moving to. A group member is drawn on its group's layers, so
	// only its frame shows where it is going.
	const preview = (boxes: readonly PlacedShape[]): void => {
		if (render === undefined) return

		const elements = layerElements()

		for (const box of boxes) {
			const shape = shapeOf(render, box.id)

			if (shape === undefined || shape.parent !== undefined) continue

			// A crop: the picture painted where it is, shown only inside its new box.
			if (box.id === cropPreviewRef.current) {
				for (const index of shape.layers) {
					const element = elements.get(index)
					const layer = render.layers[index]

					if (element !== undefined && layer !== undefined && element.style.width !== "0px")
						clipTo(element, layer.matrix, box.xfrm)
				}

				continue
			}

			const delta = previewDelta(shape, box)

			for (const index of shape.layers) {
				const element = elements.get(index)
				const layer = render.layers[index]

				if (element === undefined || layer === undefined || element.style.width === "0px") continue
				if (!previewedRef.current.has(element)) previewedRef.current.set(element, element.style.transform)

				element.style.transform =
					delta === undefined ? (previewedRef.current.get(element) ?? "") : cssMatrix(multiply(delta, layer.matrix))
			}
		}
	}

	const drawFrames = (
		boxes: readonly PlacedShape[],
		guides: readonly Guide[],
		spacing: readonly Spacing[],
		sites?: readonly Point[],
		glued?: Point,
		crop: PictureCropping | undefined = cropping,
		adjusting?: number,
		copies?: boolean
	): void => {
		const bare = bareLines(render, boxes, copies)
		const paths = framePaths(boxes, scale, editable && boxes.length <= HANDLES_LIMIT, bare, crop, adjusting)

		haloRef.current?.setAttribute("d", paths.halo)
		outlineRef.current?.setAttribute("d", paths.outline)
		outlineRef.current?.setAttribute("stroke-opacity", String(outlineOpacity(paths.halo)))
		handlesRef.current?.setAttribute("d", paths.handles)
		adjustRef.current?.setAttribute("d", paths.adjust)
		rotateRef.current?.setAttribute("d", paths.rotate)
		cropHaloRef.current?.setAttribute("d", paths.crop)
		cropMarksRef.current?.setAttribute("d", paths.crop)
		imageOutlineRef.current?.setAttribute("d", paths.image)
		imageHaloRef.current?.setAttribute("d", paths.image)
		guidesRef.current?.setAttribute("d", guidePath(guides, spacing, scale))
		sitesRef.current?.setAttribute("d", sitesPath(sites ?? [], scale, SITE_RADIUS_PX))
		gluedRef.current?.setAttribute("d", sitesPath(glued === undefined ? [] : [glued], scale, GLUED_RADIUS_PX))
	}

	// The slide of the last render that arrived.
	const shownSlideRef = useRef<SlideRef | undefined>(undefined)

	// The render arrived: follow the slide, keep what it still has, and drop the boxes it now shows.
	useLayoutEffect(() => {
		if (render === undefined) return

		const switched = shownSlideRef.current !== render.ref

		shownSlideRef.current = render.ref
		selection.show(render.ref)
		selection.reconcile(render)

		if (awaited === undefined) return

		if (expected === undefined) {
			// Another slide's boxes: they wait for theirs. A render it got meanwhile without them settles it once it is
			// back.
			missesRef.current = 1

			// The layers they were shown on went with the switch; a later render leaves this slide's drag alone.
			if (switched) {
				previewedRef.current.clear()
				restoreClips()
				cropPreviewRef.current = undefined
			}

			return
		}

		const shown = [...expected].every(([id, { xfrm, adjust }]) => {
			const now = shapeOf(render, id)

			// A member's box comes back through its group's child space, rounded on the way there and back.
			return (
				now === undefined ||
				((now.parent === undefined ? sameBox(now.xfrm, xfrm) : nearBox(now.xfrm, xfrm)) && sameAdjust(now.adjust, adjust))
			)
		})

		// The render they were dropped on, back from another slide, says nothing about them.
		if (shown) missesRef.current = 0
		else if (render !== awaited.from) missesRef.current++

		// A render that does not show them yet (an earlier command's) keeps them; two in a row with nothing running
		// mean they will not come (something else changed the slide).
		if (shown || (inflightRef.current === 0 && missesRef.current >= 2)) {
			previewedRef.current.clear()
			restoreClips()
			cropPreviewRef.current = undefined
			setAwaited(undefined)

			return
		}

		// SlideView paints this render in its own layout effect, after this one: preview on the new layers then.
		const boxes = [...expected.values()]

		queueMicrotask(() => {
			previewedRef.current.clear()
			restoreClips()
			preview(boxes)
		})
	}, [render])

	// A finger's scroll of the zoomed slide takes over the press it began as, which leaves the selection as it was.
	useLayoutEffect(() => {
		const view = rootRef.current?.closest<HTMLElement>("[data-fo-slide-view]")

		if (view === null || view === undefined) return

		const pan = new TouchPan(view, {
			busy: () => pointerRef.current !== undefined || guideDragged(rootRef.current?.parentElement),
			drop: pointer => {
				if (pointerRef.current !== pointer) return

				const pending = pendingRef.current

				if (dragRef.current !== undefined) restorePreview()

				endPointer()

				if (pending?.kind === "move") selection.set(pending.before)
			}
		})

		panRef.current = pan

		return () => {
			panRef.current = undefined
			pan.dispose()
			clearTimeout(holdRef.current)
		}
	}, [selection])

	// The op's result; undefined for no op.
	const run = async (op: DeckOp | undefined, boxes?: readonly PlacedShape[]): Promise<CommandResult | undefined> => {
		if (op === undefined) {
			restorePreview()

			return undefined
		}

		if (boxes !== undefined && slide !== undefined) {
			const next = new Map(expected)

			for (const box of boxes) next.set(box.id, box)

			missesRef.current = 0
			setAwaited({ slide, from: render, boxes: next })
			preview(boxes)
		}

		inflightRef.current++

		let result: CommandResult

		try {
			result = await command(op)
		} catch {
			result = { ok: false, refusal: "failed" }
		} finally {
			inflightRef.current--
		}

		if (!result.ok && boxes !== undefined) {
			// Another slide may be shown by now, with boxes of its own.
			if (selection.getSnapshot().slide === slide) restorePreview()

			setAwaited(now => (now?.slide === slide ? undefined : now))
		}

		return result
	}

	// The layer reaches HIT_MARGIN_PX past the slide: points are measured from the slide's own corner.
	const slidePoint = (event: { readonly clientX: number; readonly clientY: number }): Point => {
		const rect = rootRef.current?.getBoundingClientRect()
		const k = scale > 0 ? EMU_PER_PX / scale : EMU_PER_PX

		return { x: (event.clientX - (rect?.left ?? 0) - HIT_MARGIN_PX) * k, y: (event.clientY - (rect?.top ?? 0) - HIT_MARGIN_PX) * k }
	}

	const modifiersOf = (event: {
		readonly shiftKey: boolean
		readonly ctrlKey: boolean
		readonly metaKey: boolean
		readonly altKey: boolean
	}): DragModifiers => ({
		shift: event.shiftKey,
		// On a Mac, Option; a move also copies with Control (PowerPoint's Control+drag), which a press cannot start
		// with (the secondary click) but may hold once the drag runs.
		ctrl: isApple() ? event.altKey || (event.ctrlKey && dragRef.current?.kind === "move") : event.ctrlKey,
		alt: isApple() ? event.metaKey : event.altKey
	})

	// What a drag snaps to besides the smart guides: the drawing guides shown, and the grid when objects snap to it.
	const snapOf = (others: readonly Bounds[]): NonNullable<ShapeDragOptions["snap"]> => ({
		others,
		slide: size,
		...(grid?.snap === true ? { grid } : {}),
		...(guides === undefined || guides.length === 0 ? {} : { guides })
	})

	// The boxes a drag of `moving` snaps to: every other shape on the slide; for members of a group, their siblings
	// and the shapes outside the group (whose own box follows its members).
	const othersOf = (moving: readonly SlideShape[]): Bounds[] => {
		const ids = new Set(moving.map(shape => shape.id))
		const first = moving[0]
		const outer = first?.parent === undefined ? undefined : outermostOf(render, first).id
		const others: Bounds[] = []

		for (const shape of shapes)
			if (!ids.has(shape.id) && shape.id !== outer) others.push(boundsOf(expected?.get(shape.id)?.xfrm ?? shape.xfrm))

		if (outer !== undefined)
			for (const shape of siblingShapes(render, first))
				if (!ids.has(shape.id)) others.push(boundsOf(expected?.get(shape.id)?.xfrm ?? shape.xfrm))

		return others
	}

	// The slide's shapes a connector's end glues to: every other top-level shape with connection sites, back to front.
	const glueTargets = (connector: number): GlueTarget[] => {
		const out: GlueTarget[] = []

		for (const shape of shapes)
			if (shape.id !== connector && shape.sites !== undefined && shape.sites.length > 0)
				out.push({ id: shape.id, xfrm: expected?.get(shape.id)?.xfrm ?? shape.xfrm, sites: shape.sites })

		return out
	}

	const startDrag = (hit: HandleHit, start: Point): void => {
		if (slide === undefined) return

		const others = othersOf(selected)

		cropPreviewRef.current = hit.kind === "crop" ? hit.id : undefined

		dragRef.current = new ShapeDrag({
			kind: hit.kind,
			slide,
			shapes: placed,
			id: hit.id,
			...(hit.kind === "resize" || hit.kind === "crop" ? { handle: hit.handle } : {}),
			...(hit.kind === "end" ? { end: hit.end } : {}),
			...(hit.kind === "adjust" ? { adjust: hit.index } : {}),
			...(hit.kind === "crop" && cropping?.crop !== undefined ? { crop: cropping.crop } : {}),
			start,
			snap: snapOf(others),
			threshold: snapThreshold(scale, EMU_PER_PX),
			...(hit.kind === "end" && placed.some(shape => shape.id === hit.id && shape.connection !== undefined)
				? { glue: glueTargets(hit.id) }
				: {})
		})
	}

	const flush = (): void => {
		rafRef.current = 0

		const frame = frameRef.current
		const drag = dragRef.current

		if (frame === undefined) return

		if (drag !== undefined) {
			const moved = drag.move(frame.point, frame.modifiers)

			// A copying move keeps the originals painted where they are and draws the copies' boxes.
			if (moved.copy === true) restorePreview()
			else preview(moved.shapes)

			drawFrames(
				moved.shapes,
				moved.guides,
				moved.spacing,
				moved.sites,
				moved.glued,
				drag.kind === "crop" && cropping !== undefined ? { id: cropping.id, crop: drag.crop } : cropping,
				drag.kind === "adjust" ? drag.adjusting : undefined,
				moved.copy
			)

			return
		}

		const pending = pendingRef.current
		const rect = marqueeRef.current

		if (pending?.kind === "marquee" && rect !== null) {
			const x = Math.min(pending.screen.x, frame.screen.x)
			const y = Math.min(pending.screen.y, frame.screen.y)

			for (const part of [rect, marqueeHaloRef.current]) {
				part?.setAttribute("x", String(x))
				part?.setAttribute("y", String(y))
				part?.setAttribute("width", String(Math.abs(frame.screen.x - pending.screen.x)))
				part?.setAttribute("height", String(Math.abs(frame.screen.y - pending.screen.y)))
				part?.style.removeProperty("display")
			}
		}
	}

	const schedule = (): void => {
		if (rafRef.current === 0) rafRef.current = requestAnimationFrame(flush)
	}

	const screenPoint = (event: { readonly clientX: number; readonly clientY: number }): Point => {
		const rect = rootRef.current?.getBoundingClientRect()

		return { x: event.clientX - (rect?.left ?? 0) - HIT_MARGIN_PX, y: event.clientY - (rect?.top ?? 0) - HIT_MARGIN_PX }
	}

	const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
		if (pointerRef.current !== undefined && pointerRef.current !== event.pointerId) {
			// A second pointer while one drags: ignored, and kept from scrolling or zooming the page.
			event.preventDefault()

			return
		}

		// Control+click on a Mac is the secondary click: the context menu's (onContextMenu), not an additive press.
		if (event.button !== 0 || (event.ctrlKey && event.pointerType === "mouse" && isApple()) || slide === undefined) return

		const root = rootRef.current

		pointerRef.current = event.pointerId
		setPointed(true)
		root?.focus({ preventScroll: true })
		root?.setPointerCapture(event.pointerId)
		event.preventDefault()

		const point = slidePoint(event)
		const screen = screenPoint(event)
		const additive = event.shiftKey || event.ctrlKey || event.metaKey
		const pressed = pressTarget(render, state.ids, { ...handles, touch: event.pointerType === "touch" }, point)

		if (pressed?.kind === "handle") {
			// The crop is being read again after a render: a drag from the crop held now could move the image.
			if (pressed.hit.kind === "crop" && cropping?.reading === true) {
				endPointer()

				return
			}

			startDrag(pressed.hit, point)
			handlePressRef.current = screen

			return
		}

		const target = pressed?.target
		const shape = target?.shape
		const before = state.ids

		if (shape === undefined) {
			// A drawing guide under the press, where no shape is, takes it (its drag captures the pointer).
			if (pressGuide(root?.parentElement, event)) {
				panRef.current?.forget()
				endPointer()

				return
			}

			// The selection stays while the finger may still scroll the slide.
			if (event.pointerType === "touch" && panRef.current?.take(event.pointerId) === true) {
				pendingRef.current = { start: point, screen, kind: "tap", additive, before }

				if (!additive) {
					holdRef.current = setTimeout(() => {
						selection.clear()
					}, HOLD_MS)
				}

				return
			}

			if (!additive) selection.clear()

			pendingRef.current = { start: point, screen, kind: "marquee", additive, before }

			return
		}

		// A modifier press adds the shape at once (a drag then moves it with the rest); one already selected leaves
		// the selection only on a release without a drag, so Shift held from the start constrains a move. Only shapes
		// of one level are selected together: a shape at another one replaces the selection.
		const deselect = additive && state.ids.includes(shape.id) ? shape.id : undefined
		const sameLevel = before.length === 0 || shapeOf(render, before[0] ?? -1)?.parent === shape.parent

		if (additive && deselect === undefined) selection.set(sameLevel ? [...state.ids, shape.id] : [shape.id])
		else if (!additive && !state.ids.includes(shape.id)) selection.set([shape.id])

		// A click on a selected group goes into it on release (its press still drags the group).
		const into = additive ? undefined : target?.into
		const intoEnters =
			into !== undefined && editable && onEnterText !== undefined && clickEntersText(into) && event.pointerType !== "touch"

		// A plain click on a text placeholder, text box or table puts the caret there, unless it lands in a selection of
		// several (it keeps that selection); a finger's first tap only selects (a second one enters).
		const enter =
			!additive &&
			editable &&
			onEnterText !== undefined &&
			clickEntersText(shape) &&
			!(before.length > 1 && before.includes(shape.id)) &&
			(event.pointerType !== "touch" || before.includes(shape.id))
				? shape.id
				: undefined

		pendingRef.current = {
			start: point,
			screen,
			kind: "move",
			additive,
			before,
			...(deselect === undefined ? {} : { deselect }),
			...(enter === undefined ? {} : { enter }),
			...(into === undefined ? {} : { into: into.id, ...(intoEnters ? { intoEnters } : {}) })
		}
	}

	const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
		if (pointerRef.current !== undefined && pointerRef.current !== event.pointerId) return

		const point = slidePoint(event)
		const screen = screenPoint(event)
		const pending = pendingRef.current

		if (dragRef.current === undefined && pending === undefined) {
			// Hover: the cursor a press here would get.
			const root = rootRef.current

			if (root === null) return

			const hit = shownHandleAt(handles, point)
			const over =
				hit === undefined ? hitPath(render, point, HANDLE_GRAB_PX * emuPerScreenPx * 0.5, new Set(state.ids))[0] : undefined
			const box = hit === undefined ? undefined : placed.find(shape => shape.id === hit.id)?.xfrm

			root.style.cursor =
				hit?.kind === "rotate"
					? "grab"
					: hit?.kind === "end"
						? "crosshair"
						: hit?.kind === "adjust"
							? "pointer"
							: hit !== undefined && box !== undefined
								? handleCursor(box, hit.handle)
								: over !== undefined && editable
									? "move"
									: hit === undefined && over === undefined
										? guideCursor(root.parentElement, event)
										: ""

			return
		}

		if (pending !== undefined && dragRef.current === undefined) {
			if (isClick(pending.screen, screen)) return

			if (pending.kind === "move") {
				if (!editable || selection.getSnapshot().ids.length === 0) {
					pendingRef.current = undefined

					return
				}

				// The selection as it is after the press (the pressed shape added).
				pendingRef.current = undefined
				startDragFromSelection(pending.start)
			}
		}

		if (handlePressRef.current !== undefined && isClick(handlePressRef.current, screen)) return

		handlePressRef.current = undefined
		frameRef.current = { point, modifiers: modifiersOf(event), screen }
		schedule()
	}

	// A move drag starts from the selection the press left (React has not rendered it yet).
	const startDragFromSelection = (start: Point): void => {
		if (slide === undefined || render === undefined) return

		const chosen = selectedShapes(render, selection.getSnapshot())
		const now = chosen.map(shape => placedOf(shape, expected))
		const others = othersOf(chosen)

		dragRef.current = new ShapeDrag({
			kind: "move",
			slide,
			shapes: now,
			start,
			snap: snapOf(others),
			threshold: snapThreshold(scale, EMU_PER_PX)
		})
	}

	// Ends the press or drag the layer follows (its pointer's capture, the frame waiting to be drawn, the guides, the
	// marquee); what it was is the caller's to finish or drop.
	const endPointer = (): void => {
		const pointer = pointerRef.current
		const root = rootRef.current

		pointerRef.current = undefined
		dragRef.current = undefined
		pendingRef.current = undefined
		handlePressRef.current = undefined
		frameRef.current = undefined
		clearTimeout(holdRef.current)

		if (rafRef.current !== 0) cancelAnimationFrame(rafRef.current)

		rafRef.current = 0
		guidesRef.current?.setAttribute("d", "")
		sitesRef.current?.setAttribute("d", "")
		gluedRef.current?.setAttribute("d", "")

		if (marqueeRef.current !== null) marqueeRef.current.style.display = "none"
		if (marqueeHaloRef.current !== null) marqueeHaloRef.current.style.display = "none"
		if (pointer !== undefined && root?.hasPointerCapture(pointer) === true) root.releasePointerCapture(pointer)
	}

	// An op that makes shapes (group, ungroup, duplicate, a Ctrl+drag's copies) selects what it makes, at any level
	// (inside a group too); refused, the request is withdrawn and the selection is what it was (unless something
	// replaced the request meanwhile).
	const runSelectingNew = (op: DeckOp | undefined): boolean => {
		if (op === undefined || slide === undefined) return false

		const withdraw = selection.selectNew(slide, { placements: placements(render) })

		void run(op).then(result => {
			if (result?.ok !== true) withdraw()
		})

		return true
	}

	const finish = (event: PointerEvent<HTMLDivElement>, cancelled: boolean): void => {
		if (pointerRef.current !== event.pointerId) return

		const drag = dragRef.current
		const pending = pendingRef.current
		const press = handlePressRef.current
		// Read before endPointer() clears the drag: the Mac Control copy applies only during a move.
		const modifiers = modifiersOf(event)

		endPointer()

		if (drag !== undefined) {
			if (cancelled || (press !== undefined && isClick(press, screenPoint(event)))) {
				restorePreview()
				drawFrames(placed, [], [])

				return
			}

			const moved = drag.move(slidePoint(event), modifiers)

			// A crop handle's drop: the picture keeps cropping, from the crop the drop gave it (back to the one it had
			// when the command is refused).
			if (drag.kind === "crop" && cropping !== undefined) {
				const op = drag.end()

				if (op === undefined) {
					restorePreview()
					drawFrames(placed, [], [])

					return
				}

				const { id, crop: before } = cropping

				selection.crop(id, drag.crop)
				void run(op, moved.shapes).then(result => {
					if (result?.ok !== true) selection.crop(id, before)
				})

				return
			}

			if (moved.copy === true) {
				// The originals stay; the copies become the selection once the render shows them.
				drawFrames(placed, [], [])
				runSelectingNew(drag.end())

				return
			}

			const op = drag.end()

			// The frames where the drop left them, whatever the last frame of the drag drew (an adjust drag's outline).
			drawFrames(op === undefined ? placed : moved.shapes, [], [])
			void run(op, moved.shapes)

			return
		}

		// A modifier click on a selected shape, released without a drag: it leaves the selection.
		if (pending?.kind === "move" && pending.deselect !== undefined && !cancelled) selection.toggle(pending.deselect)

		// A click on a selected group, released without a drag: the member under it is selected (a text box's or
		// placeholder's body opens where the click landed).
		if (pending?.kind === "move" && pending.into !== undefined && !cancelled && slide !== undefined) {
			selection.set([pending.into])

			if (pending.intoEnters === true)
				onEnterText?.({ slide, id: pending.into }, { x: pending.start.x / EMU_PER_PX, y: pending.start.y / EMU_PER_PX })
		}

		// A plain click on a text placeholder, text box or table, released without a drag: the caret goes where it landed.
		if (pending?.kind === "move" && pending.enter !== undefined && !cancelled && slide !== undefined)
			onEnterText?.({ slide, id: pending.enter }, { x: pending.start.x / EMU_PER_PX, y: pending.start.y / EMU_PER_PX })

		if (pending?.kind === "tap" && !pending.additive && !cancelled) selection.clear()

		if (pending?.kind === "marquee" && !cancelled) {
			const end = slidePoint(event)
			const area = {
				x: Math.min(pending.start.x, end.x),
				y: Math.min(pending.start.y, end.y),
				r: Math.max(pending.start.x, end.x),
				b: Math.max(pending.start.y, end.y)
			}
			const inside = shapesInside(shapes, area)
			// Only shapes of one level are selected together, as on a press.
			const adds = pending.additive && shapeOf(render, pending.before[0] ?? -1)?.parent === undefined

			if (inside.length > 0 || !pending.additive) selection.set(adds ? [...pending.before, ...inside] : inside)
		}
	}

	const objectCommand = (name: ObjectCommand): boolean => {
		if (slide === undefined) return false

		const ids = placed.map(shape => shape.id)

		// Inside a group, Select All selects the group's members (PowerPoint).
		if (name === "selectAll") {
			selection.set(level.filter(selectable).map(shape => shape.id))

			return true
		}

		if (!editable || ids.length === 0) return false

		// Ungroup: every selected group in one op (one undo step). Inside a group, members group into a group of their
		// own there, and a member group ungroups into its group.
		if (name === "group") return canGroup(selected) && runSelectingNew(groupOp(slide, ids))
		if (name === "ungroup") return runSelectingNew(ungroupOps(slide, selected)[0])

		if (name === "duplicate") {
			// The copies stack as the originals do (back to front), in their group for members, and become the selection.
			const chosen = new Set(ids)

			return runSelectingNew(
				duplicateOp(
					slide,
					level.filter(shape => chosen.has(shape.id)).map(shape => shape.id),
					undefined,
					undefined,
					selected[0]?.space
				)
			)
		}

		const to = Z_ORDER_OF[name]

		// Members move among their siblings.
		if (
			to === undefined ||
			!canZOrder(
				level.map(shape => shape.id),
				new Set(ids),
				to
			)
		)
			return false

		void run(zOrderOp(slide, ids, to))

		return true
	}

	// A body's formatting key (Mod+B, Mod+E…) on shapes selected as objects formats their whole text, as the ribbon
	// does, in one op (one undo step). Presses in a row apply in order, each on what the one before made.
	const formatSelection = (event: KeyboardEvent<HTMLDivElement>): boolean => {
		if (text === undefined || !editable || slide === undefined) return false

		const apple = isApple()
		const key = textKeyCommand(event, text.bindings ?? defaultTextBindings(apple), apple)
		const format = key === undefined ? undefined : formatKey(key)
		const targets = selected.filter(oneBody).map(shape => ({ slide, id: shape.id }))

		if (format === undefined || targets.length === 0) return false

		const session = text.session

		formattingRef.current = formattingRef.current.then(async () => {
			const op = await formatShapesOp(session, targets, format)

			if (op !== undefined) await run(op)
		})

		return true
	}

	// Whether a character typed with Option is a text key or a shortcut of the app's, which comes first; a formatting key
	// formats the selection.
	const optionShortcut = (event: KeyboardEvent<HTMLDivElement>): boolean => {
		if (!event.altKey || text === undefined) return false
		if (formatSelection(event)) {
			event.preventDefault()

			return true
		}

		const apple = isApple()

		return textKeyCommand(event, text.bindings ?? defaultTextBindings(apple), apple) !== undefined || shortcut?.(event) === true
	}

	// The keys keep what they select or change in view, at a zoom (a pointer is there already).
	const reveal = (boxes: readonly PlacedShape[]): void => {
		revealBoxes(
			rootRef.current,
			boxes.map(box => box.xfrm),
			scale,
			HIT_MARGIN_PX,
			REVEAL_MARGIN_PX
		)
	}

	// A modifier pressed or released during a drag: the frame waiting to be drawn takes it.
	const dragModifierKey = (event: KeyboardEvent<HTMLDivElement>): boolean => {
		const frame = frameRef.current

		if (dragRef.current === undefined || frame === undefined || !MODIFIER_KEYS.has(event.key)) return false

		frameRef.current = { ...frame, modifiers: modifiersOf(event) }
		schedule()

		return true
	}

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		if (slide === undefined || dragModifierKey(event)) return
		if (pointerRef.current === undefined) setPointed(false)

		const action = objectKeyAction(event, bindings, isApple())

		if (action === undefined) {
			if (formatSelection(event)) event.preventDefault()

			return
		}

		switch (action.kind) {
			case "command":
				if (objectCommand(action.command)) event.preventDefault()

				return
			case "escape":
				if (dragRef.current !== undefined || pendingRef.current !== undefined) {
					endPointer()
					restorePreview()
					drawFrames(placed, [], [])
				} else if (cropping !== undefined) {
					// Out of cropping, the picture still selected.
					selection.endCrop()
				} else if (group !== undefined) {
					// Out of the group: the group is selected again (PowerPoint), one level per press.
					selection.set([group.id])
					reveal([placedOf(group, expected)])
				} else if (state.ids.length > 0) {
					selection.clear()
				} else {
					return
				}

				event.preventDefault()

				return
			case "cycle": {
				// Inside a group, Tab goes round its members.
				const next = cycleTarget(
					level.filter(selectable).map(shape => shape.id),
					state.ids,
					action.back
				)

				if (next === undefined) return

				const shape = shapeOf(render, next)

				selection.set([next])

				if (shape !== undefined) reveal([placedOf(shape, expected)])

				event.preventDefault()

				return
			}
			case "enter": {
				if (cropping !== undefined) {
					selection.endCrop()
					event.preventDefault()

					return
				}

				const only = selected.length === 1 ? selected[0] : undefined

				if (only === undefined || !holdsText(only) || onEnterText === undefined || !editable) return

				onEnterText({ slide, id: only.id }, undefined, action.selectAll ? { selectAll: true } : undefined)
				event.preventDefault()

				return
			}
			case "type": {
				if (optionShortcut(event)) return

				// The character opens the body (the caret at the end of its text, nothing replaced) and is typed there.
				const only = selected.length === 1 ? selected[0] : undefined

				if (only === undefined || !oneBody(only) || onEnterText === undefined || text === undefined || !editable) return
				// An input method's key: its composition is typed once the body is open, never as this key.
				if (event.nativeEvent.isComposing || event.keyCode === 229) return

				event.preventDefault()
				text.editing.expect({ typed: action.text })
				onEnterText({ slide, id: only.id })

				return
			}
			case "delete":
				if (!editable || placed.length === 0) return

				event.preventDefault()
				selection.clear()
				void run(
					deleteOp(
						slide,
						placed.map(shape => shape.id)
					)
				)

				return
			case "nudge": {
				if (!editable || placed.length === 0) return

				event.preventDefault()

				const boxes = nudgedShapes(placed, action.direction, action.large)
				const op = xfrmsOp(slide, placed, boxes)

				if (op === undefined) return

				reveal(boxes)
				void run(op, boxes)

				return
			}
			case "resize":
			case "rotate": {
				if (!editable || placed.length === 0) return

				event.preventDefault()

				const boxes =
					action.kind === "resize"
						? steppedShapes(placed, action.direction)
						: turnedShapes(placed, action.clockwise ? ROTATE_SNAP : -ROTATE_SNAP)
				const op = xfrmsOp(slide, placed, boxes)

				if (op === undefined) return

				reveal(boxes)
				void run(op, boxes)

				return
			}
		}
	}

	// A secondary click selects what the menu will act on, as PowerPoint: a shape outside the selection becomes the
	// selection, one inside it (or a handle of it) keeps it, empty slide clears it. The menu itself is the host's.
	const onContextMenu = (event: { readonly clientX: number; readonly clientY: number }): void => {
		if (slide === undefined || dragRef.current !== undefined) return

		const point = slidePoint(event)
		const ids = selection.getSnapshot().ids
		// A selected group keeps its selection under the click (its menu, not its member's).
		const shape = clickTarget(render, ids, point, HANDLE_GRAB_PX * emuPerScreenPx * 0.5)?.shape

		if (shape !== undefined) {
			if (!ids.includes(shape.id)) selection.set([shape.id])

			return
		}

		if (shownHandleAt(handles, point) === undefined && ids.length > 0) selection.clear()
	}

	const onDoubleClick = (event: { readonly clientX: number; readonly clientY: number }): void => {
		if (!editable || slide === undefined || onEnterText === undefined) return

		const point = slidePoint(event)
		// The innermost shape under it: a double click on a grouped shape's text edits that text (PowerPoint).
		const path = hitPath(render, point, HANDLE_GRAB_PX * emuPerScreenPx * 0.5, new Set(selection.getSnapshot().ids))
		const shape = path[path.length - 1]

		if (shape === undefined || !holdsText(shape)) return
		if (shape.parent !== undefined && !selection.getSnapshot().ids.includes(shape.id)) selection.set([shape.id])

		onEnterText({ slide, id: shape.id }, { x: point.x / EMU_PER_PX, y: point.y / EMU_PER_PX })
	}

	const describe = (): string => {
		const only = selected.length === 1 ? selected[0] : undefined

		if (only === undefined) return labels.describe(selected)

		const said = (shape: SlideShape): string => labels.describe([shape], { text: shapeText(render, shape) })
		const name = said(only)
		const twin = level.some(shape => shape.id !== only.id && shape.role === only.role && said(shape) === name)

		return twin ? labels.describe([only], { text: shapeText(render, only), twin }) : name
	}

	const paths = framePaths(placed, scale, editable && placed.length <= HANDLES_LIMIT, bareLines(render, placed), cropping)
	// The group whose members are selected, framed dashed (its box as an op left it until the render shows it).
	const groupOutline =
		group === undefined ? "" : framePaths([{ id: group.id, xfrm: expected?.get(group.id)?.xfrm ?? group.xfrm }], scale, false).outline
	const announced = selected.length === 0 ? "" : `${String(slide)}:${selected.map(shape => String(shape.id)).join()}`

	// Said anew for another selection only, not as the selected shape's text changes.
	if (announcement.of !== announced) setAnnouncement({ of: announced, text: describe() })

	const keysId = useId()

	return (
		<div
			ref={rootRef}
			className="fo-shape-edit"
			data-fo-shape-edit=""
			// Nothing drawn here says where keyboard focus is: the host's canvas shows it.
			data-fo-empty={placed.length === 0 && !pointed ? "" : undefined}
			role="application"
			aria-label={labels.canvas}
			aria-describedby={labels.keys === undefined ? undefined : keysId}
			tabIndex={0}
			style={{ position: "absolute", inset: -HIT_MARGIN_PX, touchAction: "none", outline: "none" }}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={event => {
				finish(event, false)
			}}
			onPointerCancel={event => {
				finish(event, true)
			}}
			onLostPointerCapture={event => {
				if (dragRef.current !== undefined || pendingRef.current !== undefined) finish(event, true)
			}}
			onKeyDown={onKeyDown}
			onKeyUp={event => {
				dragModifierKey(event)
			}}
			onBlur={event => {
				// Not while the window alone lost focus.
				if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget) setPointed(false)
			}}
			onContextMenu={onContextMenu}
			onDoubleClick={onDoubleClick}
		>
			<svg
				aria-hidden="true"
				style={{
					position: "absolute",
					left: HIT_MARGIN_PX,
					top: HIT_MARGIN_PX,
					width: `calc(100% - ${String(2 * HIT_MARGIN_PX)}px)`,
					height: `calc(100% - ${String(2 * HIT_MARGIN_PX)}px)`,
					overflow: "visible",
					pointerEvents: "none"
				}}
			>
				<path
					ref={guidesRef}
					fill="none"
					stroke={GUIDE}
					strokeWidth={1}
					d=""
				/>
				<path
					ref={haloRef}
					data-fo-halo=""
					fill="none"
					stroke={HALO}
					strokeWidth={3}
					d={paths.halo}
				/>
				<path
					ref={outlineRef}
					fill="none"
					stroke={FRAME}
					strokeWidth={1}
					strokeOpacity={outlineOpacity(paths.halo)}
					d={paths.outline}
				/>
				<path
					ref={rotateRef}
					fill="var(--fo-handle, #fff)"
					stroke={HANDLE}
					strokeWidth={1}
					d={paths.rotate}
				/>
				<path
					ref={handlesRef}
					fill="var(--fo-handle, #fff)"
					stroke={HANDLE}
					strokeWidth={1}
					d={paths.handles}
				/>
				<path
					ref={adjustRef}
					data-fo-adjust-handles=""
					fill="var(--fo-adjust-handle, #facc15)"
					stroke="var(--fo-adjust-handle-stroke, #a16207)"
					strokeWidth={1}
					d={paths.adjust}
				/>
				<path
					ref={imageOutlineRef}
					data-fo-crop-image=""
					fill="none"
					stroke={FRAME}
					strokeWidth={1}
					strokeDasharray="4 3"
					d={paths.image}
				/>
				<path
					ref={imageHaloRef}
					data-fo-halo=""
					fill="none"
					stroke={HALO}
					strokeWidth={1}
					strokeDasharray="3 4"
					strokeDashoffset={3}
					d={paths.image}
				/>
				<path
					ref={cropHaloRef}
					data-fo-halo=""
					fill="none"
					stroke={HALO}
					strokeWidth={5}
					strokeLinecap="square"
					d={paths.crop}
				/>
				<path
					ref={cropMarksRef}
					data-fo-crop-marks=""
					fill="none"
					stroke="var(--fo-crop-mark, #111)"
					strokeWidth={3}
					strokeLinecap="square"
					d={paths.crop}
				/>
				<path
					data-fo-group-frame=""
					fill="none"
					stroke={FRAME}
					strokeWidth={1}
					strokeDasharray="4 3"
					d={groupOutline}
				/>
				<path
					data-fo-halo=""
					fill="none"
					stroke={HALO}
					strokeWidth={1}
					strokeDasharray="3 4"
					strokeDashoffset={3}
					d={groupOutline}
				/>
				<path
					ref={sitesRef}
					fill="var(--fo-handle, #fff)"
					stroke={HANDLE}
					strokeWidth={1}
					d=""
				/>
				<path
					ref={gluedRef}
					fill={HANDLE}
					stroke={HANDLE}
					strokeWidth={1}
					d=""
				/>
				<rect
					ref={marqueeRef}
					fill="var(--fo-marquee, rgb(37 99 235 / 0.08))"
					stroke={FRAME}
					strokeWidth={1}
					strokeDasharray="4 2"
					style={{ display: "none" }}
				/>
				<rect
					ref={marqueeHaloRef}
					data-fo-halo=""
					fill="none"
					stroke={HALO}
					strokeWidth={1}
					strokeDasharray="2 4"
					strokeDashoffset={2}
					style={{ display: "none" }}
				/>
			</svg>
			{labels.keys === undefined ? null : (
				<div
					id={keysId}
					hidden
				>
					{labels.keys}
				</div>
			)}
			<div
				aria-live="polite"
				style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" }}
			>
				{announcement.text}
			</div>
		</div>
	)
}
