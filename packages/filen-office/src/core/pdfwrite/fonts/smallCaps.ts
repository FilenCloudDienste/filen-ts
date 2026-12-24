import { SMALL_CAPS_SCALE } from "../../text/styles"
import { SHAPE_SMALL_CAPS } from "./fontSet"

// A piece of left-to-right text set in small capitals: text[from, to) shaped with `flags` at `scale` of its size.
export interface CapsPiece {
	readonly from: number
	readonly to: number
	readonly flags: number
	readonly scale: number
}

const LOWER = /\p{Ll}/u
const MARK = /\p{M}/u

// Splits text[start, end) into its lower-case stretches, drawn as smaller capitals, and what lies between them, in
// order. A combining mark stays with the letter it is on.
export function smallCapsPieces(text: string, start: number, end: number): CapsPiece[] {
	const pieces: CapsPiece[] = []

	for (let at = start; at < end;) {
		const lower = LOWER.test(text.charAt(at))
		let next = at + 1

		while (next < end && (LOWER.test(text.charAt(next)) === lower || MARK.test(text.charAt(next)))) next++

		pieces.push({ from: at, to: next, flags: lower ? SHAPE_SMALL_CAPS : 0, scale: lower ? SMALL_CAPS_SCALE : 1 })
		at = next
	}

	return pieces
}
