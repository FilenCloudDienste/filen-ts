import type { PDFAnnotation, PDFObject } from "mupdf"

// Which way up a stamp is drawn. MuPDF draws a stamp in the page's own space, before /Rotate, and gives its appearance
// an identity matrix whenever a change makes it draw the stamp anew: on a turned page the stamp would lie on its side or
// upside down. The quarter turn goes on the appearance's /Matrix (ISO 32000-2 §12.5.5) after the last update().

// Each quarter turn, in degrees as /Rotate counts them, as a matrix's linear part.
const TURNS: readonly (readonly [number, readonly [number, number, number, number]])[] = [
	[90, [0, 1, -1, 0]],
	[180, [-1, 0, 0, -1]],
	[270, [0, -1, 1, 0]]
]

// The quarter turn a matrix makes, whatever its scale and offset; 0 for any other matrix (a tilt or a mirroring too).
export function quarterTurn(matrix: readonly number[]): number {
	const linear = matrix.slice(0, 4)
	const scale = Math.hypot(...linear) / Math.SQRT2

	return TURNS.find(([, turn]) => turn.every((value, index) => Math.abs((linear[index] ?? 0) - value * scale) < scale * 0.01))?.[0] ?? 0
}

function numbers(array: PDFObject, count: number): number[] {
	return array.isArray() && array.length === count ? Array.from({ length: count }, (_, index) => array.get(index).asNumber()) : []
}

function turnOf(annotation: PDFAnnotation): number {
	return quarterTurn(numbers(annotation.getObject().get("AP", "N", "Matrix"), 6))
}

// The largest box of `width` to `height` in the middle of `rect`.
function fitted([x0 = 0, y0 = 0, x1 = 0, y1 = 0]: readonly number[], width: number, height: number): number[] {
	const scale = Math.min(Math.abs(x1 - x0) / width, Math.abs(y1 - y0) / height) / 2
	const x = (x0 + x1) / 2
	const y = (y0 + y1) / 2

	return [x - width * scale, y - height * scale, x + width * scale, y + height * scale]
}

// Regenerates an annotation's appearance (update()), a stamp's turned by `turn`: the page's /Rotate for a new stamp, by
// default the turn it had, so that a change leaves it as it was, also one placed before its page was turned.
export function updateTurned(annotation: PDFAnnotation, turn?: number): void {
	const wanted = annotation.getType() === "Stamp" ? (turn ?? turnOf(annotation)) : 0
	const matrix = TURNS.find(([degrees]) => degrees === wanted)?.[1]

	if (matrix === undefined) {
		annotation.update()

		return
	}

	const object = annotation.getObject()
	const rect = numbers(object.get("Rect"), 4)

	annotation.update()

	// Not drawn anew: another program's drawing, which MuPDF keeps.
	if (turnOf(annotation) === wanted) return

	const normal = object.get("AP", "N")
	const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = numbers(normal.get("BBox"), 4)
	const width = x1 - x0
	const height = y1 - y0

	if (!normal.isStream() || width <= 0 || height <= 0) return

	normal.put("Matrix", [...matrix, 0, 0])

	// A stamp drawn from its name keeps its shape: update() fitted the rect to it lying the other way. A picture (drawn
	// in a unit square) fills its rect.
	if (wanted !== 180 && width !== height) object.put("Rect", fitted(rect, height, width))
}
