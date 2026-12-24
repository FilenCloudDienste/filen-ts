import { normalizeRect, type PdfPoint, type PdfRect } from "../../../core/pdfedit/annotations"
import {
	arrowDelta,
	boxCentre,
	centredRect,
	clampPoint,
	clampRect,
	distance,
	isArrow,
	TOOL_CLICK_SLOP,
	TOOL_MIN_SIZE,
	type ToolKey,
	type ToolPage,
	type ToolPointer,
	type ToolStep
} from "./types"

// The two ways every rect tool (text box, shapes, stamp, and later signature fields, redaction areas, crop) places a
// rect: dragging it out with the pointer, or from the keyboard (Enter on the focused page places a default-size rect
// at its centre or at `at`; arrows move it, Shift ×10; Alt+arrows resize it; Enter commits; Escape cancels). The host
// announces the placement's position in a live region on every step.

export interface RectSize {
	readonly width: number
	readonly height: number
	// Width / height kept when Shift is held (or always, for a stamp); absent: Shift makes a square.
	readonly aspect?: number
	readonly lockAspect?: boolean
}

export interface Placement {
	readonly page: number
	readonly box: PdfRect
	readonly rect: PdfRect
	readonly aspect?: number
}

// The keyboard placement a tool starts on Enter.
export function startPlacement(target: ToolPage, size: RectSize, at?: PdfPoint): Placement {
	const rect = centredRect(at ?? boxCentre(target.box), size.width, size.height, target.box)

	return {
		page: target.page,
		box: target.box,
		rect,
		...(size.lockAspect === true && size.aspect !== undefined ? { aspect: size.aspect } : {})
	}
}

// The width a rect of the kept `aspect` gets when `width` is asked for: capped to the room both sides have, but never
// so small that either side is under the minimum size.
function aspectWidth(width: number, aspect: number, roomX: number, roomY: number): number {
	return Math.max(TOOL_MIN_SIZE * Math.max(1, aspect), Math.min(width, roomX, roomY * aspect))
}

// One key on a keyboard placement: the moved/resized placement, null when cancelled, or the rect to commit.
export function placementKey(placement: Placement, key: ToolKey): ToolStep<Placement | null, PdfRect> {
	if (key.key === "Escape") return { state: null }
	if (key.key === "Enter") return { state: null, commit: placement.rect }
	if (!isArrow(key.key)) return { state: placement }

	const [dx, dy] = arrowDelta(key.key, key.shift === true)
	const [x0, y0, x1, y1] = placement.rect

	if (key.alt !== true) return { state: { ...placement, rect: clampRect([x0 + dx, y0 + dy, x1 + dx, y1 + dy], placement.box) } }

	let width = Math.max(TOOL_MIN_SIZE, x1 - x0 + dx)
	let height = Math.max(TOOL_MIN_SIZE, y1 - y0 + dy)

	if (placement.aspect !== undefined) {
		const wanted = dx !== 0 ? width : height * placement.aspect

		width = aspectWidth(wanted, placement.aspect, placement.box[2] - x0, placement.box[3] - y0)
		height = width / placement.aspect
	}

	// The top left corner stays; an edge grown past the page is clipped to it.
	const rect: PdfRect = [x0, y0, Math.min(placement.box[2], x0 + width), Math.min(placement.box[3], y0 + height)]

	return { state: { ...placement, rect } }
}

// The placement as a live region tells it: its top-left corner from the box's top-left, and its size, in whole points.
export function rectPosition(
	rect: PdfRect,
	box: PdfRect
): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } {
	return {
		left: Math.round(rect[0] - box[0]),
		top: Math.round(rect[1] - box[1]),
		width: Math.round(rect[2] - rect[0]),
		height: Math.round(rect[3] - rect[1])
	}
}

export interface RectDrag {
	readonly page: number
	readonly anchor: PdfPoint
	readonly rect: PdfRect
	// Whether the pointer went further than a click.
	readonly dragged: boolean
}

const UNBOUNDED: PdfRect = [-Infinity, -Infinity, Infinity, Infinity]

// The direction (1 or -1) a side runs in from `start`, and the room it has there: the way it is dragged, or for a side
// not dragged at all forwards, unless `start` lies at the far edge. Never by the size asked for: the side would turn
// over in the middle of a drag.
function sideRoom(start: number, delta: number, low: number, high: number): readonly [direction: number, room: number] {
	const back = start - low
	const forwards = high - start
	const direction = Math.sign(delta) || (forwards < TOOL_MIN_SIZE && back > forwards ? -1 : 1)

	return [direction, direction > 0 ? forwards : back]
}

// The rect from `anchor` to `point`, a square or the kept aspect while constrained. A constrained rect reaches as far
// as `box` lets it, and is never under the minimum size (moved inside `box` where the room is shorter than that).
export function dragRect(
	anchor: PdfPoint,
	point: PdfPoint,
	constrain: boolean,
	aspect: number | undefined,
	box: PdfRect = UNBOUNDED
): PdfRect {
	if (!constrain) return normalizeRect([anchor[0], anchor[1], point[0], point[1]])

	const dx = point[0] - anchor[0]
	const dy = point[1] - anchor[1]
	const ratio = aspect ?? 1
	const wanted = Math.max(Math.abs(dx), Math.abs(dy) * ratio)
	const [directionX, roomX] = sideRoom(anchor[0], dx, box[0], box[2])
	const [directionY, roomY] = sideRoom(anchor[1], dy, box[1], box[3])
	const width = aspectWidth(wanted, ratio, roomX, roomY)
	const height = width / ratio

	return clampRect(normalizeRect([anchor[0], anchor[1], anchor[0] + directionX * width, anchor[1] + directionY * height]), box)
}

// One pointer event of a rect drag (`drag` null before the press). Until the pointer passes the click slop, the rect is
// `size` centred on the pointer (a ghost of what a click places, which it places as shown); past it, the rect is
// dragged out from the anchor, grown to the minimum size on either side when shorter. The rect stays inside the page
// box.
export function rectDragPointer(
	drag: RectDrag | null,
	event: ToolPointer,
	size: RectSize
): ToolStep<RectDrag | null, { page: number; rect: PdfRect }> {
	const box = event.box
	const point = clampPoint(event.point, box)

	switch (event.type) {
		case "down":
			return { state: { page: event.page, anchor: point, rect: centredRect(point, size.width, size.height, box), dragged: false } }
		case "move": {
			if (drag === null || event.page !== drag.page) return { state: drag }

			const dragged = drag.dragged || distance(drag.anchor, point) > TOOL_CLICK_SLOP

			return {
				state: {
					...drag,
					dragged,
					rect: dragged
						? dragRect(drag.anchor, point, event.shift === true || size.lockAspect === true, size.aspect, box)
						: centredRect(point, size.width, size.height, box)
				}
			}
		}
		case "up": {
			if (drag === null) return { state: null }
			if (!drag.dragged) return { state: null, commit: { page: drag.page, rect: drag.rect } }

			const [x0, y0, x1, y1] = drag.rect
			const rect = clampRect([x0, y0, Math.max(x1, x0 + TOOL_MIN_SIZE), Math.max(y1, y0 + TOOL_MIN_SIZE)], box)

			return { state: null, commit: { page: drag.page, rect } }
		}
		case "cancel":
			return { state: null }
	}
}
