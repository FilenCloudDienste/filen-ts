import { LINE_FLOATS, LineFloat } from "../../text/index"
import { REVISION_AUTHOR_COLORS } from "../layout/styles"

// The colours tracked changes print in (0xRRGGBB): the sRGB values of the review colours the page renderer draws
// with (its --fo-revision-* CSS variables), so a PDF shows the changes as the screen does.

// Per author colour slot (RunStyleInfo.author, 1-based): the text of a change, its underline and its strike.
const AUTHOR_RGB: readonly number[] = [0xdc2626, 0x2563eb, 0x0e8a3f, 0x9241da, 0xd96c00, 0x009497, 0xdb2777, 0x71717b]

// Bars beside changed lines: All Markup's, and Simple Markup's red.
const CHANGE_BAR_RGB = 0x1447e6
const SIMPLE_CHANGE_BAR_RGB = 0xe7000b

// The colour of author slot `slot` (1..REVISION_AUTHOR_COLORS), or undefined for none.
export function revisionAuthorRgb(slot: number): number | undefined {
	return slot >= 1 && slot <= REVISION_AUTHOR_COLORS ? AUTHOR_RGB[slot - 1] : undefined
}

// The change bars' colour of a review mode: red in Simple Markup, the plain bars in All Markup (the one marking
// commented text), as the screen draws them.
export function changeBarRgb(shown: { readonly highlights: boolean }): number {
	return shown.highlights ? CHANGE_BAR_RGB : SIMPLE_CHANGE_BAR_RGB
}

// Change bars' width, and how far left of a page's leftmost line they stand.
export const CHANGE_BAR_WIDTH = 2
const CHANGE_BAR_OFFSET = 12

// Where change bars stand on a page: a little left of its leftmost line (the body's margin edge), on screen and in a PDF.
export function changeBarX(page: { readonly lineCount: number; readonly lineFloats: ArrayLike<number> }): number {
	let left = Number.POSITIVE_INFINITY

	for (let line = 0; line < page.lineCount; line++) left = Math.min(left, page.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0)

	return Number.isFinite(left) ? Math.max(2, left - CHANGE_BAR_OFFSET) : 2
}
