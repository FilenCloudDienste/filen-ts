import { normalizeRect, type PdfPoint, type PdfRect, type PdfTextFont } from "./annotations"
import { needsTextLayout } from "./textFonts"

// How far a text box (FreeText) has to grow for its text to show: its appearance wraps the text to the box's width and
// clips what is below its height (dom/pdfedit/annotations). Sizes in points, rects in page space.

export interface PdfTextBoxFit {
	readonly text: string
	readonly font: PdfTextFont
	// Points per em.
	readonly size: number
	// The border's width; the text is padded twice that on every side of it.
	readonly border: number
	// The spot a callout points at, which its box never grows over.
	readonly anchor?: PdfPoint | undefined
	// Clockwise degrees the text is drawn turned by (PdfAnnotationInfo.turn).
	readonly turn?: number | undefined
	// The widths of `parts` in the box's face and size.
	readonly measure: (parts: readonly string[]) => readonly number[]
}

const LINE_HEIGHT = 1.2
// A line's room below its descenders (em).
const LINE_GAP = 0.2
// The engine measures with metrics of its own: lines are taken as full a little early.
const FILL = 0.97
// The least room a callout keeps to its anchor when it grows towards it.
const LEADER_ROOM = 20

// The lines `text` takes wrapped at spaces to `width`; a word wider than that (or a run of ideographs) over several.
function wrappedLines({ text, size, measure }: PdfTextBoxFit, width: number): number {
	const parts = text.split(/\r\n?|\n/u).map(paragraph => paragraph.match(/ +|[^ ]+/gu) ?? [])

	if (width <= 0) return parts.length

	const widths = measure(parts.flat())
	let lines = parts.length
	let at = 0

	for (const paragraph of parts) {
		let x = 0

		for (const part of paragraph) {
			const wide = widths[at++] ?? 0

			if (part.startsWith(" ")) {
				x += wide

				continue
			}

			if (x > 0 && x + wide > width) {
				lines++
				x = 0
			}

			if (wide > width) {
				// A character that does not fit ends its line early.
				const filled = Math.max(size, width - size)
				const more = Math.ceil(wide / filled) - 1

				lines += more
				x = wide - more * filled
			} else x += wide
		}
	}

	return lines
}

// A point turned back by `turn`, so that text turned by it reads upright.
function turnedBack([x, y]: PdfPoint, turn: number): PdfPoint {
	switch (turn) {
		case 90:
			return [y, -x]
		case 180:
			return [-x, -y]
		case 270:
			return [-y, x]
		default:
			return [x, y]
	}
}

function rectTurnedBack([x0, y0, x1, y1]: PdfRect, turn: number): PdfRect {
	return normalizeRect([...turnedBack([x0, y0], turn), ...turnedBack([x1, y1], turn)])
}

// `rect` made `height` tall inside `box`: downwards, then upwards where the room below ends. Beside its anchor where the
// room above and below that ends first.
function heightened(rect: PdfRect, height: number, box: PdfRect, anchor?: PdfPoint): PdfRect {
	const [x0, y0, x1, y1] = rect
	const facing = anchor !== undefined && anchor[0] >= x0 && anchor[0] <= x1
	const low = facing && anchor[1] > y1 ? anchor[1] - LEADER_ROOM : box[3]
	const high = facing && anchor[1] < y0 ? anchor[1] + LEADER_ROOM : box[1]
	const reach = y0 + height
	const bottom = Math.max(y1, Math.min(reach, low))
	const above = bottom < reach ? bottom - height : y0

	if (facing && above < high && above < y0) {
		const width = x1 - x0

		for (const left of [anchor[0] + LEADER_ROOM, anchor[0] - LEADER_ROOM - width])
			if (left >= box[0] && left + width <= box[2]) return heightened([left, y0, left + width, y1], height, box)
	}

	return [x0, Math.min(y0, Math.max(above, high)), x1, bottom]
}

// `rect` grown inside the page's `box` until it shows the text; `rect` itself where it does already. It never shrinks,
// and a text taller than the page stays cut off.
export function growTextBox(rect: PdfRect, box: PdfRect, fit: PdfTextBoxFit): PdfRect {
	if (fit.text.trim() === "") return rect

	// Text laid out with embedded fonts reads upright whatever the box's own turn.
	const turn = needsTextLayout(fit.font, fit.text) ? 0 : (fit.turn ?? 0)
	const upright = rectTurnedBack(rect, turn)
	const height = upright[3] - upright[1]
	const padding = 4 * fit.border
	const lines = wrappedLines(fit, (upright[2] - upright[0] - padding) * FILL)

	if ((lines * LINE_HEIGHT - LINE_GAP) * fit.size + padding <= height) return rect

	// A line to spare, for one the engine wraps that was not counted.
	const wanted = (lines + 1) * LINE_HEIGHT * fit.size + padding
	const anchor = fit.anchor === undefined ? undefined : turnedBack(fit.anchor, turn)
	const grown = heightened(upright, wanted, rectTurnedBack(box, turn), anchor)

	return rectTurnedBack(grown, (360 - turn) % 360)
}
