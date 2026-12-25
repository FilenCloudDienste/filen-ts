import { EMU_PER_PX } from "../../../core/drawingml/reader"
import { lineEnds } from "../../../core/presentation/edit/commands/shape"
import type { Xfrm } from "../../../core/presentation/model"
import { multiply, previewMatrix } from "./handles"

// The CSS matrix (slide px) that shows a painted line whose box takes other extents or flips. A box's own matrix
// (previewMatrix) would scale the stroke with the box, and a flat line's box has no extent to scale from.

// A preview matrix that draws nothing.
export const HIDDEN: readonly number[] = [0, 0, 0, 0, 0, 0]

// Whether a line's box changes in more than its place and turn.
export function reshaped(from: Xfrm, to: Xfrm): boolean {
	return from.cx !== to.cx || from.cy !== to.cy || from.flipH !== to.flipH || from.flipV !== to.flipV
}

// A straight line's segment onto its new one: moved, turned, and scaled along itself only, so the stroke keeps its width.
export function segmentMatrix(from: Xfrm, to: Xfrm): number[] {
	const a = lineEnds(from)
	const b = lineEnds(to)
	const before = Math.hypot(a.end.x - a.start.x, a.end.y - a.start.y)
	const after = Math.hypot(b.end.x - b.start.x, b.end.y - b.start.y)
	const ratio = before > 0 ? after / before : 1
	const turnA = Math.atan2(a.end.y - a.start.y, a.end.x - a.start.x)
	const turnB = Math.atan2(b.end.y - b.start.y, b.end.x - b.start.x)
	const [cosA, sinA, cosB, sinB] = [Math.cos(turnA), Math.sin(turnA), Math.cos(turnB), Math.sin(turnB)]
	const onto = [cosB * ratio, sinB * ratio, -sinB, cosB, b.start.x / EMU_PER_PX, b.start.y / EMU_PER_PX]
	const x = a.start.x / EMU_PER_PX
	const y = a.start.y / EMU_PER_PX

	// Back to the origin along the x axis, then onto the new segment.
	return multiply(onto, [cosA, -sinA, sinA, cosA, -(cosA * x + sinA * y), sinA * x - cosA * y])
}

// How far a bent connector's picture may stretch: its strokes widen as much.
const STRETCH_LIMIT = 4

// Whether an extent grows past what its picture can show: from none painted (under a px), or by more than the limit.
function overstretched(from: number, to: number): boolean {
	return to > from && (from < EMU_PER_PX || to > from * STRETCH_LIMIT)
}

// A bent or curved connector's: its box's matrix, mirrored in the box where a flip changes. Nothing is drawn while an
// extent is overstretched: a leg along the other axis would show as a band.
export function bentMatrix(from: Xfrm, to: Xfrm): readonly number[] {
	if (overstretched(from.cx, to.cx) || overstretched(from.cy, to.cy)) return HIDDEN

	const matrix = previewMatrix(from, to)
	const sx = from.flipH === to.flipH ? 1 : -1
	const sy = from.flipV === to.flipV ? 1 : -1

	if (sx === 1 && sy === 1) return matrix

	const angle = (from.rot / 60000 / 180) * Math.PI
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)
	const x = (from.x + from.cx / 2) / EMU_PER_PX
	const y = (from.y + from.cy / 2) / EMU_PER_PX
	const a = sx * cos * cos + sy * sin * sin
	const b = (sx - sy) * sin * cos
	const d = sx * sin * sin + sy * cos * cos

	return multiply(matrix, [a, b, b, d, x - (a * x + b * y), y - (b * x + d * y)])
}
