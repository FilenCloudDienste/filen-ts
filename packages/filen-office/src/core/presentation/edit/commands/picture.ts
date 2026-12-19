import { HANDLE_PLACES, type DrawingHandle } from "../../../docx/objects/hits"
import type { EdgeFractions, SlideRef, Xfrm } from "../../model"
import type { DeckOp } from "../ops"
import { oneStep } from "./batch"
import { xfrmsOp, type PlacedShape } from "./shape"

// A picture's crop with its box: a crop handle dragged (the image stays where it is on the slide while the box's edge
// moves over it), Fill and Fit, a crop to an aspect ratio. A crop (a:srcRect, §20.1.8.55; fo:clip in ODF) is in
// 1/100,000 of the image per edge; the box shows the rest of the image stretched to it. A flip mirrors what the box
// shows, so the box's left edge shows the image's right one when flipped. Slide EMU throughout.

const WHOLE = 100_000
// The least of the image a crop handle leaves shown on each axis.
const MIN_SHOWN = 1_000

export interface ImageSize {
	readonly width: number
	readonly height: number
}

const NO_CROP: EdgeFractions = { l: 0, t: 0, r: 0, b: 0 }

function radians(rot: number): number {
	return ((rot / 60_000) * Math.PI) / 180
}

function isNone(crop: EdgeFractions): boolean {
	return crop.l === 0 && crop.t === 0 && crop.r === 0 && crop.b === 0
}

export function sameCrop(a: EdgeFractions | undefined, b: EdgeFractions | undefined): boolean {
	const p = a ?? NO_CROP
	const q = b ?? NO_CROP

	return p.l === q.l && p.t === q.t && p.r === q.r && p.b === q.b
}

// The whole image's extent along the box's axes (EMU): the box shows 1 - l - r of its width.
export function imageExtent(xfrm: Xfrm, crop: EdgeFractions | undefined): ImageSize {
	const c = crop ?? NO_CROP

	return { width: (xfrm.cx * WHOLE) / Math.max(1, WHOLE - c.l - c.r), height: (xfrm.cy * WHOLE) / Math.max(1, WHOLE - c.t - c.b) }
}

// The box the whole image fills where the box shows part of it (the crop taken back), turned with the box.
export function imageBox(xfrm: Xfrm, crop: EdgeFractions | undefined): Xfrm {
	const c = crop ?? NO_CROP
	const full = imageExtent(xfrm, c)
	const shown = shownEdges(c, xfrm)
	const left = (-shown.l / WHOLE) * full.width
	const top = (-shown.t / WHOLE) * full.height

	return placed(xfrm, left, top, left + full.width, top + full.height)
}

// The crop of the image edge shown at each side of the box (and back: the mapping is its own inverse).
function shownEdges(crop: EdgeFractions, xfrm: Xfrm): EdgeFractions {
	return {
		l: xfrm.flipH ? crop.r : crop.l,
		r: xfrm.flipH ? crop.l : crop.r,
		t: xfrm.flipV ? crop.b : crop.t,
		b: xfrm.flipV ? crop.t : crop.b
	}
}

// The box spanning (left, top)-(right, bottom) of the box's own frame (EMU from its top-left as it shows unturned),
// turned as the box is about its own centre.
function placed(xfrm: Xfrm, left: number, top: number, right: number, bottom: number): Xfrm {
	const angle = radians(xfrm.rot)
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)
	const ox = (left + right) / 2 - xfrm.cx / 2
	const oy = (top + bottom) / 2 - xfrm.cy / 2
	const centreX = xfrm.x + xfrm.cx / 2 + ox * cos - oy * sin
	const centreY = xfrm.y + xfrm.cy / 2 + ox * sin + oy * cos
	const cx = Math.round(right - left)
	const cy = Math.round(bottom - top)

	return { ...xfrm, x: Math.round(centreX - cx / 2), y: Math.round(centreY - cy / 2), cx, cy }
}

// The box and crop after dragging the crop handle `handle` by (dx, dy): the box's edge (or corner) follows the
// pointer along the box's own axes and the crop changes with it, so the image keeps its place and size. An edge goes
// no further out than the image's own edge, nor so far in that less than 1 % of the image shows.
export function croppedFrame(
	xfrm: Xfrm,
	crop: EdgeFractions | undefined,
	handle: DrawingHandle,
	dx: number,
	dy: number
): { readonly xfrm: Xfrm; readonly crop: EdgeFractions | undefined } {
	if (!(xfrm.cx > 0) || !(xfrm.cy > 0)) return { xfrm, crop }

	const [fx, fy] = HANDLE_PLACES[handle]
	const angle = radians(xfrm.rot)
	const lx = dx * Math.cos(angle) + dy * Math.sin(angle)
	const ly = -dx * Math.sin(angle) + dy * Math.cos(angle)
	const full = imageExtent(xfrm, crop)
	const shown = shownEdges(crop ?? NO_CROP, xfrm)
	// The image's edges in the box's frame.
	const imageL = (-shown.l / WHOLE) * full.width
	const imageR = xfrm.cx + (shown.r / WHOLE) * full.width
	const imageT = (-shown.t / WHOLE) * full.height
	const imageB = xfrm.cy + (shown.b / WHOLE) * full.height
	const minW = (full.width * MIN_SHOWN) / WHOLE
	const minH = (full.height * MIN_SHOWN) / WHOLE
	const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
	let left = 0
	let right = xfrm.cx
	let top = 0
	let bottom = xfrm.cy

	// An edge already out past the image (a negative crop from the file) may go back to where it is, no further.
	if (fx === 0) left = clamp(lx, Math.min(imageL, 0), right - minW)
	if (fx === 1) right = clamp(xfrm.cx + lx, left + minW, Math.max(imageR, xfrm.cx))
	if (fy === 0) top = clamp(ly, Math.min(imageT, 0), bottom - minH)
	if (fy === 1) bottom = clamp(xfrm.cy + ly, top + minH, Math.max(imageB, xfrm.cy))

	// Only the dragged edges change; the others keep their crop as it is, negative or not.
	const next = shownEdges(
		{
			l: fx === 0 ? Math.round(((left - imageL) / full.width) * WHOLE) : shown.l,
			r: fx === 1 ? Math.round(((imageR - right) / full.width) * WHOLE) : shown.r,
			t: fy === 0 ? Math.round(((top - imageT) / full.height) * WHOLE) : shown.t,
			b: fy === 1 ? Math.round(((imageB - bottom) / full.height) * WHOLE) : shown.b
		},
		xfrm
	)

	return { xfrm: placed(xfrm, left, top, right, bottom), crop: isNone(next) ? undefined : next }
}

// The crop that fills the box with the image at its own proportions, the overflow cut evenly from both sides (Fill).
export function fillCrop(xfrm: Xfrm, image: ImageSize): EdgeFractions | undefined {
	if (!(xfrm.cx > 0) || !(xfrm.cy > 0) || !(image.width > 0) || !(image.height > 0)) return undefined

	const box = xfrm.cx / xfrm.cy
	const own = image.width / image.height
	const cut = (shown: number): number => Math.round(((1 - shown) / 2) * WHOLE)

	if (Math.abs(box - own) < 1e-6) return undefined

	return box > own ? { l: 0, r: 0, t: cut(own / box), b: cut(own / box) } : { l: cut(box / own), r: cut(box / own), t: 0, b: 0 }
}

// The largest box of the proportions `width`:`height` inside the box, about its centre.
export function ratioBox(xfrm: Xfrm, width: number, height: number): Xfrm {
	if (!(xfrm.cx > 0) || !(xfrm.cy > 0) || !(width > 0) || !(height > 0)) return xfrm

	const scale = Math.min(xfrm.cx / width, xfrm.cy / height)
	const cx = width * scale
	const cy = height * scale
	const left = (xfrm.cx - cx) / 2
	const top = (xfrm.cy - cy) / 2

	return placed(xfrm, left, top, left + cx, top + cy)
}

// The image's proportions: its own size when known, else as the box shows it with its crop taken back.
export function imageProportions(xfrm: Xfrm, crop: EdgeFractions | undefined, size: ImageSize | undefined): ImageSize {
	return size !== undefined && size.width > 0 && size.height > 0 ? size : imageExtent(xfrm, crop)
}

// The one step that gives a picture `xfrm` and `crop` (each left out when unchanged); undefined when nothing changes.
export function pictureFrameOp(
	slide: SlideRef,
	shape: PlacedShape,
	current: EdgeFractions | undefined,
	next: { readonly xfrm: Xfrm; readonly crop: EdgeFractions | undefined }
): DeckOp | undefined {
	const ops: DeckOp[] = []

	if (!sameCrop(current, next.crop))
		ops.push({
			family: "picture",
			kind: "crop",
			target: { slide, id: shape.id },
			crop: next.crop === undefined || isNone(next.crop) ? undefined : next.crop
		})

	const move = xfrmsOp(slide, [shape], [{ ...shape, xfrm: next.xfrm }])

	if (move !== undefined) ops.push(move)

	return oneStep(ops)[0]
}

// Fill: the box kept, the image cropped to cover it at its own proportions.
export function fillOp(
	slide: SlideRef,
	shape: PlacedShape,
	current: EdgeFractions | undefined,
	size: ImageSize | undefined
): DeckOp | undefined {
	const image = imageProportions(shape.xfrm, current, size)

	return pictureFrameOp(slide, shape, current, { xfrm: shape.xfrm, crop: fillCrop(shape.xfrm, image) })
}

// Fit: the whole image, uncropped, in the largest box of its proportions inside the box.
export function fitOp(
	slide: SlideRef,
	shape: PlacedShape,
	current: EdgeFractions | undefined,
	size: ImageSize | undefined
): DeckOp | undefined {
	const image = imageProportions(shape.xfrm, current, size)

	return pictureFrameOp(slide, shape, current, { xfrm: ratioBox(shape.xfrm, image.width, image.height), crop: undefined })
}

// Crop to an aspect ratio: the largest box of `width`:`height` inside the box, the image cropped to fill it.
export function aspectRatioOp(
	slide: SlideRef,
	shape: PlacedShape,
	current: EdgeFractions | undefined,
	size: ImageSize | undefined,
	width: number,
	height: number
): DeckOp | undefined {
	const image = imageProportions(shape.xfrm, current, size)
	const box = ratioBox(shape.xfrm, width, height)

	return pictureFrameOp(slide, shape, current, { xfrm: box, crop: fillCrop(box, image) })
}
