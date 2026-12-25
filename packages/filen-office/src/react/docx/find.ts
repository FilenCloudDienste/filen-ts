import { TurnInt, turnMatrixAt, turnRect, turnsOf } from "../../core/docx/layout/turns"
import {
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_LEVEL_SHIFT,
	FragmentFloat,
	FragmentInt,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt
} from "../../core/text/index"
import { findMatches, lineOf } from "../../dom/docx/find"
import { FIND_INTS, type DocxFindOptions, type DocxPageData } from "../../dom/docx/protocol"

// Find matches as the page list shows them. The engine searches every page (DocxSessionApi.find); this
// also runs over pages already on this side, e.g. in tests or without a session.

export interface DocxFindMatch {
	readonly page: number
	// The page's source (paragraph) and the match's offsets in its text.
	readonly source: number
	readonly start: number
	readonly end: number
}

export type { DocxFindOptions }

export function findMatchList(matches: Int32Array): DocxFindMatch[] {
	const out: DocxFindMatch[] = []

	for (let at = 0; at + FIND_INTS <= matches.length; at += FIND_INTS) {
		out.push({ page: matches[at] ?? 0, source: matches[at + 1] ?? 0, start: matches[at + 2] ?? 0, end: matches[at + 3] ?? 0 })
	}

	return out
}

export function findInDocument(
	pages: readonly (DocxPageData | undefined)[],
	query: string,
	options: DocxFindOptions = {}
): DocxFindMatch[] {
	return findMatchList(findMatches(pages, query, options))
}

export { lineOf }

// Where a match is on its page (px from the page's top left corner).
export interface DocxMatchBox {
	readonly top: number
	// Its start and end across the page: `from` is the greater one in right to left text.
	readonly from: number
	readonly to: number
}

// The box of a match's part on the line its start is on, undefined when the page has no such line. Read from the page's
// data, as the page may not be mounted: a match inside a run is placed by its share of the run's characters.
export function matchBox(page: DocxPageData, match: DocxFindMatch): DocxMatchBox | undefined {
	const line = lineOf(page, match.source, match.start)

	if (line < 0) return undefined

	const f = line * LINE_FLOATS
	const i = line * LINE_INTS
	const top = page.lineFloats[f + LineFloat.TOP] ?? 0
	const first = page.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
	const last = first + (page.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0)
	let left = Number.POSITIVE_INFINITY
	let right = Number.NEGATIVE_INFINITY

	for (let k = first; k < last; k++) {
		const start = page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0
		const end = page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_END] ?? 0

		if (end <= match.start || start >= match.end) continue

		const x = page.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0
		const width = page.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? 0
		const before = ((Math.max(match.start, start) - start) / (end - start)) * width
		const through = ((Math.min(match.end, end) - start) / (end - start)) * width
		const rtl = (((page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) >> FRAGMENT_LEVEL_SHIFT) & 1) === 1

		left = Math.min(left, rtl ? x + width - through : x + before)
		right = Math.max(right, rtl ? x + width - before : x + through)
	}

	if (left > right) left = right = page.lineFloats[f + LineFloat.X] ?? 0

	const turn = turnsOf(page.turnCount ?? 0, page.turnInts, page.lineCount, TurnInt.LINE_FROM)?.[line] ?? -1

	if (turn >= 0 && page.turnFloats !== undefined && page.turnInts !== undefined) {
		const box = turnRect(
			turnMatrixAt(page.turnFloats, page.turnInts, turn),
			left,
			top,
			right - left,
			page.lineFloats[f + LineFloat.HEIGHT] ?? 0,
			{ x: 0, y: 0, width: 0, height: 0 }
		)

		return { top: box.y, from: box.x, to: box.x + box.width }
	}

	const rtl = ((page.lineInts[i + LineInt.FLAGS] ?? 0) & LineFlag.RTL) !== 0

	return rtl ? { top, from: right, to: left } : { top, from: left, to: right }
}
