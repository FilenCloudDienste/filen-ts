import type { PdfGlyphRun } from "./fontSet"

// Synthetic styles. A run's face may lack the bold or italic asked for (a fallback family's, as a rule) while the runs
// beside it have it, so a text is drawn in groups of runs that take the same ones.

// Synthetic italic: the slant of a face drawn in place of an italic one.
export const FAUX_ITALIC = 0.21

export interface PdfRunGroup {
	readonly runs: readonly PdfGlyphRun[]
	readonly fauxBold: boolean
	readonly fauxItalic: boolean
	// What the pen passed before the group: the advances of the runs before it (1/1000 em) and their glyphs (letter
	// spacing goes after each).
	readonly offset: number
	readonly glyphs: number
}

// The stroke around a synthetic bold's glyphs, for a font size.
export function fauxStroke(size: number): number {
	return size / 30
}

// Shaped runs in groups with equal synthetic styles, in drawing order; the runs as they are when they all agree.
export function runGroups(runs: readonly PdfGlyphRun[]): readonly PdfRunGroup[] {
	const first = runs[0]

	if (first === undefined) return []

	if (runs.every(run => run.fauxBold === first.fauxBold && run.fauxItalic === first.fauxItalic))
		return [{ runs, fauxBold: first.fauxBold, fauxItalic: first.fauxItalic, offset: 0, glyphs: 0 }]

	const groups: PdfRunGroup[] = []
	let start = 0
	let offset = 0
	let glyphs = 0

	while (start < runs.length) {
		const { fauxBold, fauxItalic } = runs[start] as PdfGlyphRun
		let end = start
		let width = 0
		let count = 0

		for (let run = runs[end]; run?.fauxBold === fauxBold && run.fauxItalic === fauxItalic; run = runs[++end]) {
			for (const advance of run.advances) width += advance

			count += run.glyphs.length
		}

		groups.push({ runs: runs.slice(start, end), fauxBold, fauxItalic, offset, glyphs })
		start = end
		offset += width
		glyphs += count
	}

	return groups
}
