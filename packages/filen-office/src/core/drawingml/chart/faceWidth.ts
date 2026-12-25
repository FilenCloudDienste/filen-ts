import { proportionalWidth, wrapLabel } from "./axes"
import { PX_PER_PT, isWideChar } from "./builder"

// Text widths by typeface. proportionalWidth models regular Calibri; common faces are up to 1.4 times as wide.

// How wide a family's regular and bold faces typically set text, over proportionalWidth.
const FACES: readonly (readonly [family: RegExp, regular: number, bold: number])[] = [
	[/mono|courier|consol|cousine/, 1.39, 1.39],
	[/verdana|dejavu sans/, 1.27, 1.42],
	[/tahoma/, 1.1, 1.27],
	[/georgia|gelasio/, 1.11, 1.28],
	[/calibri|carlito|aptos narrow/, 1.02, 1.04],
	[/times|tinos|liberation serif|garamond|cambria|caladea/, 1.02, 1.1],
	[/arial narrow/, 0.91, 0.97]
]

// Arial, and what draws a typeface not named above.
const REGULAR = 1.11
const BOLD = 1.18

// What wrapped text is allowed over its typical width: some strings run wider.
const SPARE = 1.05

// The width (px) `text` typically takes at `size` pt in a typeface.
export function textWidth(text: string, size: number, font: string, bold: boolean): number {
	const name = font.toLowerCase()
	const face = FACES.find(([family]) => family.test(name))
	const scale = face === undefined ? (bold ? BOLD : REGULAR) : face[bold ? 2 : 1]
	let longest = 0

	for (const line of text.split("\n")) {
		let wide = 0

		for (const char of line) if (isWideChar(char.codePointAt(0) ?? 0)) wide++

		// Wide characters take 1 em in every face.
		const full = wide * size * PX_PER_PT

		longest = Math.max(longest, full + (proportionalWidth(line, size) - full) * scale)
	}

	return longest
}

// The room (px) to leave for text typically `width` px wide.
export function roomFor(width: number): number {
	return width * SPARE
}

// Whether text typically `width` px wide may need more than `room`.
export function mayExceed(width: number, room: number): boolean {
	return roomFor(width) > room
}

// Whether text typically `width` px wide needs more than `room` even where its string runs narrower.
export function mustExceed(width: number, room: number): boolean {
	return width > room * SPARE
}

// The lines to reserve for `text`, set `wider` times as wide as proportionalWidth, those written in it each wrapped to
// `room` px. A line of one long word (or of a script without spaces) breaks anywhere.
export function wrappedLineCount(text: string, size: number, wider: number, room: number): number {
	const width = room / (wider * SPARE)
	let count = 0

	for (const written of text.split("\n"))
		for (const line of wrapLabel(written, size, width)) count += Math.max(1, Math.ceil(proportionalWidth(line, size) / width))

	return count
}
