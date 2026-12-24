import { caseRuns } from "../../text/caseRuns"
import { SMALL_CAPS_SCALE } from "../../text/styles"
import { SHAPE_SMALL_CAPS } from "./fontSet"

// A piece of left-to-right text set in small capitals: text[from, to) shaped with `flags` at `scale` of its size.
export interface CapsPiece {
	readonly from: number
	readonly to: number
	readonly flags: number
	readonly scale: number
}

// Splits text[start, end) into its lower-case stretches, drawn as smaller capitals, and what lies between them, in
// order. A combining mark stays with the letter it is on.
export function smallCapsPieces(text: string, start: number, end: number): CapsPiece[] {
	return caseRuns(text, start, end).map(({ from, to, lower }) => ({
		from,
		to,
		flags: lower ? SHAPE_SMALL_CAPS : 0,
		scale: lower ? SMALL_CAPS_SCALE : 1
	}))
}
