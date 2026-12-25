import { findPattern, passEmptyMatch } from "../../core/docx/findPattern"
import { LINE_INTS, LineInt } from "../../core/text/displayList"
import { nfcWithMap, type NfcText } from "../../core/text/nfc"
import { DOCX_FIND_LIMIT, FIND_INTS, type DocxFindOptions } from "./protocol"

// Find over laid-out pages. A match belongs to the page whose line holds its first character, so a paragraph
// split over two pages (whose text both pages carry) reports each match once.

export interface FindablePage {
	readonly index: number
	readonly sourceCount: number
	readonly sourceTexts: readonly string[]
	readonly lineCount: number
	// lineInts as the text layout writes them (LINE_INTS per line, fields at LineInt).
	readonly lineInts: Int32Array
}

// The text a laid-out page shows, in line order: the part of each paragraph on its lines (a paragraph split over two
// pages carries its whole text on both), a line break between paragraphs.
export function docxPageText(page: FindablePage): string {
	let text = ""
	let source = -1
	let end = -1

	for (let line = 0; line < page.lineCount; line++) {
		const i = line * LINE_INTS
		const lineSource = page.lineInts[i + LineInt.SOURCE] ?? -1
		const start = page.lineInts[i + LineInt.TEXT_START] ?? 0
		const lineEnd = page.lineInts[i + LineInt.TEXT_END] ?? 0
		const part = (page.sourceTexts[lineSource] ?? "").slice(start, lineEnd)

		if (lineSource !== source) {
			if (source >= 0) text += "\n"
		} else if (start !== end) text += " "

		text += part
		source = lineSource
		end = lineEnd
	}

	return text
}

// The page's line that holds offset `at` of `source`, or -1.
export function lineOf(page: FindablePage, source: number, at: number): number {
	for (let line = 0; line < page.lineCount; line++) {
		const i = line * LINE_INTS

		if (
			page.lineInts[i + LineInt.SOURCE] === source &&
			at >= (page.lineInts[i + LineInt.TEXT_START] ?? 0) &&
			at < (page.lineInts[i + LineInt.TEXT_END] ?? 0)
		)
			return line
	}

	return -1
}

// Each source's lines on a page, in text order: `lines` holds line indices grouped by source, source k's from
// first[k] to first[k + 1]. Lets a page's matches find their lines in one walk instead of a line scan per match.
interface SourceLines {
	readonly first: Int32Array
	readonly lines: Int32Array
}

function sourceLines(page: FindablePage): SourceLines {
	const first = new Int32Array(page.sourceCount + 1)
	const lines = new Int32Array(page.lineCount)
	const ints = page.lineInts

	for (let line = 0; line < page.lineCount; line++) {
		const source = ints[line * LINE_INTS + LineInt.SOURCE] ?? -1

		if (source >= 0 && source < page.sourceCount) first[source + 1] = (first[source + 1] ?? 0) + 1
	}

	for (let source = 0; source < page.sourceCount; source++) first[source + 1] = (first[source + 1] ?? 0) + (first[source] ?? 0)

	const next = first.slice(0, page.sourceCount)

	for (let line = 0; line < page.lineCount; line++) {
		const source = ints[line * LINE_INTS + LineInt.SOURCE] ?? -1

		if (source < 0 || source >= page.sourceCount) continue

		const at = next[source] ?? 0

		lines[at] = line
		next[source] = at + 1
	}

	// A paragraph's lines run in text order; anything else is put in it.
	for (let source = 0; source < page.sourceCount; source++) {
		const from = first[source] ?? 0
		const to = first[source + 1] ?? 0
		let sorted = true

		for (let k = from + 1; k < to && sorted; k++) {
			sorted =
				(ints[(lines[k - 1] ?? 0) * LINE_INTS + LineInt.TEXT_START] ?? 0) <=
				(ints[(lines[k] ?? 0) * LINE_INTS + LineInt.TEXT_START] ?? 0)
		}

		if (!sorted) {
			lines
				.subarray(from, to)
				.sort((a, b) => (ints[a * LINE_INTS + LineInt.TEXT_START] ?? 0) - (ints[b * LINE_INTS + LineInt.TEXT_START] ?? 0))
		}
	}

	return { first, lines }
}

// A page's matches for one query: source, start, end per match (FIND_PAGE_INTS), without the page index, so a page
// moved to another index (same lines, same texts) keeps them.
const FIND_PAGE_INTS = 3

interface PageMatches {
	readonly sourceTexts: readonly string[]
	readonly matches: Int32Array
}

// Find over laid-out pages that keeps each page's matches for the current query, so searching again as more pages
// arrive (or after an edit replaces some) scans only pages it has not seen. A page is known by its line array and
// texts, which a laid-out page never changes (a page laid out again is a new page). A paragraph split over pages
// carries the same text string on each: its NFC form is kept from one page to the next.
export class DocxFinder {
	private key: string | undefined = undefined
	private pages = new WeakMap<Int32Array, PageMatches>()
	private lastText: string | undefined = undefined
	private lastNfc: NfcText | undefined = undefined

	find(pages: Iterable<FindablePage | undefined>, query: string, options: DocxFindOptions = {}): Int32Array {
		const pattern = findPattern(query, options)

		if (pattern === null) return new Int32Array(0)

		// One past the limit: whoever shows the matches can tell there are more.
		const limit = (options.limit ?? DOCX_FIND_LIMIT) + 1
		const key = `${options.caseSensitive === true ? 1 : 0}${options.wholeWord === true ? 1 : 0}${options.syntax ?? "literal"}${limit}:${query}`

		if (key !== this.key) {
			this.key = key
			this.pages = new WeakMap()
		}

		const out: number[] = []

		pages: for (const page of pages) {
			if (page === undefined) continue

			const { matches } = this.pageMatches(page, pattern, limit)

			for (let k = 0; k < matches.length; k += FIND_PAGE_INTS) {
				out.push(page.index, matches[k] ?? 0, matches[k + 1] ?? 0, matches[k + 2] ?? 0)

				if (out.length / FIND_INTS >= limit) break pages
			}
		}

		return Int32Array.from(out)
	}

	clear(): void {
		this.key = undefined
		this.pages = new WeakMap()
		this.lastText = undefined
		this.lastNfc = undefined
	}

	private nfc(text: string): NfcText {
		if (text !== this.lastText || this.lastNfc === undefined) {
			this.lastText = text
			this.lastNfc = nfcWithMap(text)
		}

		return this.lastNfc
	}

	// The page's matches (at most `limit`), searched once per query.
	private pageMatches(page: FindablePage, pattern: RegExp, limit: number): PageMatches {
		const kept = this.pages.get(page.lineInts)

		if (kept !== undefined && kept.sourceTexts === page.sourceTexts) return kept

		const out: number[] = []
		const { first, lines } = sourceLines(page)
		const ints = page.lineInts

		sources: for (let source = 0; source < page.sourceCount; source++) {
			const from = first[source] ?? 0
			const to = first[source + 1] ?? 0

			// No line of the paragraph on this page: nothing of it can match here.
			if (from === to) continue

			const { text, starts, ends } = this.nfc(page.sourceTexts[source] ?? "")
			let line = from

			pattern.lastIndex = 0

			for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
				const found = match.index
				const foundEnd = found + match[0].length

				if (foundEnd === found) {
					passEmptyMatch(pattern, match)

					continue
				}

				// Back to the original text, widened to whole characters.
				const start = starts === null ? found : (starts[found] ?? found)
				const end = ends === null ? foundEnd : (ends[foundEnd - 1] ?? foundEnd)

				// Matches run forward, and so do the paragraph's lines: the line holding this match's start is
				// at or after the last one's.
				while (line < to && (ints[(lines[line] ?? 0) * LINE_INTS + LineInt.TEXT_END] ?? 0) <= start) line++

				// Past the paragraph's last line here: the rest of it is on another page.
				if (line >= to) continue sources

				if (start < (ints[(lines[line] ?? 0) * LINE_INTS + LineInt.TEXT_START] ?? 0)) continue

				out.push(source, start, end)

				if (out.length / FIND_PAGE_INTS >= limit) break sources
			}
		}

		const matches: PageMatches = { sourceTexts: page.sourceTexts, matches: Int32Array.from(out) }

		this.pages.set(page.lineInts, matches)

		return matches
	}
}

export function findMatches(pages: Iterable<FindablePage | undefined>, query: string, options: DocxFindOptions = {}): Int32Array {
	return new DocxFinder().find(pages, query, options)
}
