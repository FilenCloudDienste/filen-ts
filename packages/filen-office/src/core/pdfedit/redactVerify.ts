// Redaction rules shared by the editor (find, mark, apply) and the verifier that checks a saved redacted file: what
// was redacted (the manifest), why a check failed, term matching, the find presets, and the geometry both sides agree
// on. Coordinates are MuPDF page space (points, origin top left, y down), the space annotations and stext use.

import { foldCase, isWordAfter, isWordBefore, wordEdges } from "../text/caseFold"
import { nfcWithMap } from "../text/nfc"
import { invertMatrix, transformPoint, type PdfMatrix } from "./matrix"

export type RedactRect = readonly [number, number, number, number]
export type RedactQuad = readonly [number, number, number, number, number, number, number, number]

// "text": marked characters (quads); drawings are removed only where fully covered. "area": a drawn rectangle;
// drawings it touches are removed whole. "page": the whole page, as an area.
export type RedactionMarkKind = "text" | "area" | "page"

// A pending mark, as the review list shows it.
export interface RedactionMark {
	// The annotation's object number: stable across undo and redo, used to remove the mark.
	readonly id: number
	readonly page: number
	readonly kind: RedactionMarkKind
	readonly rect: RedactRect
	readonly quads: readonly RedactQuad[]
	// Text marks only: the characters under the mark as the page's text reads them, when the reader asked for them
	// (redactMarks with `text`); empty when the page draws none there (a scan).
	readonly text?: string
}

export interface RedactionRegion {
	// 0-based page index in the saved file.
	readonly page: number
	readonly kind: RedactionMarkKind
	readonly rect: RedactRect
}

export interface RedactionTerm {
	readonly text: string
	readonly matchCase: boolean
	readonly wholeWord: boolean
}

// What a redaction removed, handed to the verifier with the saved file.
export interface RedactionManifest {
	readonly regions: readonly RedactionRegion[]
	// Each must have no match anywhere in the file.
	readonly terms: readonly RedactionTerm[]
	// The words the marks covered (coveredWords): none may remain in a text alternative of the structure tree, where
	// tags would spell out what the pages no longer draw. Not searched elsewhere: a word may still be on a page
	// outside the marks.
	readonly hidden?: readonly RedactionTerm[]
	// Sanitize ran: no metadata, attachments, scripts or page-piece data may remain.
	readonly sanitized: boolean
	// Annotations over marks were removed, so the ones left must not draw into a mark.
	readonly annotationsRemoved: boolean
}

// Where a term was found, for the failure message.
export type RedactionPlace = "page" | "annotation" | "field" | "bookmark" | "metadata" | "attachment" | "tags" | "file"

export type RedactionFailure =
	// The file keeps earlier revisions.
	| { readonly code: "revisions"; readonly count: number }
	// A glyph still sits inside a mark (1-based page).
	| { readonly code: "text"; readonly page: number }
	// An image pixel inside a mark is not the fill.
	| { readonly code: "image"; readonly page: number }
	// A drawing touching an area mark survived.
	| { readonly code: "drawing"; readonly page: number }
	| { readonly code: "term"; readonly term: string; readonly place: RedactionPlace; readonly page?: number }
	// Sanitized, yet metadata of this kind remains.
	| { readonly code: "metadata"; readonly what: "info" | "xmp" | "attachments" | "scripts" | "pieceInfo" }
	// Thumbnails or alternate images remain.
	| { readonly code: "hiddenData" }
	// The page could not be loaded or run.
	| { readonly code: "unreadable"; readonly page: number }

export type RedactionVerdict = { readonly ok: true } | { readonly ok: false; readonly failure: RedactionFailure }

// Write options for a redacted file: a full rewrite without unused objects, so no earlier revision or orphaned
// original survives; never renumbered (savePlan.ts PDF_FULL_SAVE_OPTIONS: the document goes on after a copy or a
// failed check). Without object streams: MuPDF packs dictionaries nothing refers to into them too. The host adds its
// encryption option.
export const REDACTION_SAVE_OPTIONS = "garbage=yes,compress"

// ——— Geometry ———

export function rectsOverlap(left: RedactRect, right: RedactRect): boolean {
	return left[0] < right[2] && right[0] < left[2] && left[1] < right[3] && right[1] < left[3]
}

export function quadBounds(quad: RedactQuad): RedactRect {
	return [
		Math.min(quad[0], quad[2], quad[4], quad[6]),
		Math.min(quad[1], quad[3], quad[5], quad[7]),
		Math.max(quad[0], quad[2], quad[4], quad[6]),
		Math.max(quad[1], quad[3], quad[5], quad[7])
	]
}

export function rectUnion(rects: readonly RedactRect[]): RedactRect | null {
	if (rects.length === 0) return null

	let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]

	for (const rect of rects) {
		x0 = Math.min(x0, rect[0])
		y0 = Math.min(y0, rect[1])
		x1 = Math.max(x1, rect[2])
		y1 = Math.max(y1, rect[3])
	}

	return [x0, y0, x1, y1]
}

export function intersectRects(left: RedactRect, right: RedactRect): RedactRect | null {
	const out: RedactRect = [
		Math.max(left[0], right[0]),
		Math.max(left[1], right[1]),
		Math.min(left[2], right[2]),
		Math.min(left[3], right[3])
	]

	return out[0] < out[2] && out[1] < out[3] ? out : null
}

// The quad of a rectangle under a matrix (corners in rectangle order: x0y0, x1y0, x0y1, x1y1).
export function transformRectQuad(matrix: PdfMatrix, rect: RedactRect): RedactQuad {
	const [ax, ay] = transformPoint(matrix, rect[0], rect[1])
	const [bx, by] = transformPoint(matrix, rect[2], rect[1])
	const [cx, cy] = transformPoint(matrix, rect[0], rect[3])
	const [dx, dy] = transformPoint(matrix, rect[2], rect[3])

	return [ax, ay, bx, by, cx, cy, dx, dy]
}

export function transformRect(matrix: PdfMatrix, rect: RedactRect): RedactRect {
	return quadBounds(transformRectQuad(matrix, rect))
}

// The quad's corners as a convex polygon (the quad order is two rows, so the second row runs backwards).
function quadPolygon(quad: RedactQuad): readonly (readonly [number, number])[] {
	return [
		[quad[0], quad[1]],
		[quad[2], quad[3]],
		[quad[6], quad[7]],
		[quad[4], quad[5]]
	]
}

// Whether a (convex, parallelogram) quad and a rectangle share interior: separating-axis test on the rectangle's
// axes and the quad's edge normals.
export function quadOverlapsRect(quad: RedactQuad, rect: RedactRect): boolean {
	if (!rectsOverlap(quadBounds(quad), rect)) return false

	const polygon = quadPolygon(quad)
	const corners: readonly (readonly [number, number])[] = [
		[rect[0], rect[1]],
		[rect[2], rect[1]],
		[rect[2], rect[3]],
		[rect[0], rect[3]]
	]

	for (let index = 0; index < polygon.length; index++) {
		const from = polygon[index]
		const to = polygon[(index + 1) % polygon.length]

		if (from === undefined || to === undefined) continue

		const nx = to[1] - from[1]
		const ny = from[0] - to[0]

		if (Math.abs(nx) + Math.abs(ny) < 1e-12) continue

		let quadMin = Infinity
		let quadMax = -Infinity
		let rectMin = Infinity
		let rectMax = -Infinity

		for (const [x, y] of polygon) {
			const value = x * nx + y * ny

			quadMin = Math.min(quadMin, value)
			quadMax = Math.max(quadMax, value)
		}
		for (const [x, y] of corners) {
			const value = x * nx + y * ny

			rectMin = Math.min(rectMin, value)
			rectMax = Math.max(rectMax, value)
		}

		if (quadMax <= rectMin || rectMax <= quadMin) return false
	}

	return true
}

// The part of a glyph that counts as "inside" a mark: its advance box without 15 % at each side, from the baseline
// up to half the em. MuPDF removes a glyph when its box less 10 % at each side touches a mark; the smaller core keeps
// the check from failing on a neighbour that a mark only grazes, and every glyph that is substantially inside is
// still caught. `trm` maps glyph space (1 unit = 1 em) to page space.
export function glyphCore(trm: PdfMatrix, advance: number, vertical: boolean): RedactQuad {
	if (vertical) {
		const extent = Math.max(advance, 0.1)

		return transformRectQuad(trm, [-0.35, -0.85 * extent, 0.35, -0.15 * extent])
	}

	if (advance < 0.1) {
		// Zero-width glyphs (combining marks, invisible OCR fonts with no widths): a small box at the origin.
		return transformRectQuad(trm, [0, 0, 0.1, 0.5])
	}

	return transformRectQuad(trm, [0.15 * advance, 0, 0.85 * advance, 0.5])
}

// Calls `visit(column, row)` for every pixel of an image drawn with `ctm` whose area overlaps `rect`; `visit`
// returning false stops. `ctm` is the image matrix as a MuPDF device receives it: the unit square with pixel row 0
// at y = 0. Pixels only touching along an edge do not count.
export function forEachCoveredPixel(
	ctm: PdfMatrix,
	width: number,
	height: number,
	rect: RedactRect,
	visit: (column: number, row: number) => boolean | undefined
): void {
	const inverse = invertMatrix(ctm)

	if (inverse === null || width <= 0 || height <= 0) return

	const area = transformRect(inverse, rect)
	let columnFrom = Math.max(0, Math.floor(area[0] * width))
	let columnTo = Math.min(width - 1, Math.ceil(area[2] * width) - 1)
	let rowFrom = Math.max(0, Math.floor(area[1] * height))
	let rowTo = Math.min(height - 1, Math.ceil(area[3] * height) - 1)
	const inset = 1e-3
	const upright = ctm[1] === 0 && ctm[2] === 0

	// Upright or turned by a quarter, exactly: a pixel is a rectangle whose sides depend on its column alone and its row
	// alone, so only the columns and rows at the range's ends need the test (the one below, on one axis).
	if (upright || (ctm[0] === 0 && ctm[3] === 0)) {
		const covers = (index: number, count: number, scale: number, offset: number, low: number, high: number): boolean => {
			const from = scale * ((index + inset) / count) + offset
			const to = scale * ((index + 1 - inset) / count) + offset

			return Math.min(from, to) < high && low < Math.max(from, to)
		}
		const columnCovers = (column: number): boolean =>
			upright ? covers(column, width, ctm[0], ctm[4], rect[0], rect[2]) : covers(column, width, ctm[1], ctm[5], rect[1], rect[3])
		const rowCovers = (row: number): boolean =>
			upright ? covers(row, height, ctm[3], ctm[5], rect[1], rect[3]) : covers(row, height, ctm[2], ctm[4], rect[0], rect[2])

		while (columnFrom <= columnTo && !columnCovers(columnFrom)) columnFrom++
		while (columnFrom <= columnTo && !columnCovers(columnTo)) columnTo--
		while (rowFrom <= rowTo && !rowCovers(rowFrom)) rowFrom++
		while (rowFrom <= rowTo && !rowCovers(rowTo)) rowTo--

		for (let row = rowFrom; row <= rowTo; row++) {
			for (let column = columnFrom; column <= columnTo; column++) {
				if (visit(column, row) === false) return
			}
		}

		return
	}

	for (let row = rowFrom; row <= rowTo; row++) {
		for (let column = columnFrom; column <= columnTo; column++) {
			const pixel = transformRectQuad(ctm, [
				(column + inset) / width,
				(row + inset) / height,
				(column + 1 - inset) / width,
				(row + 1 - inset) / height
			])

			if (quadOverlapsRect(pixel, rect) && visit(column, row) === false) return
		}
	}
}

// Whether a line segment passes through a rectangle's interior (Liang–Barsky clip).
export function segmentCrossesRect(x0: number, y0: number, x1: number, y1: number, rect: RedactRect): boolean {
	const dx = x1 - x0
	const dy = y1 - y0
	let low = 0
	let high = 1

	for (const [p, q] of [
		[-dx, x0 - rect[0]],
		[dx, rect[2] - x0],
		[-dy, y0 - rect[1]],
		[dy, rect[3] - y0]
	] as const) {
		if (p === 0) {
			if (q <= 0) return false

			continue
		}

		const t = q / p

		if (p < 0) low = Math.max(low, t)
		else high = Math.min(high, t)

		if (low >= high) return false
	}

	return true
}

// ——— Terms ———

export interface TextMatch {
	readonly start: number
	readonly end: number
}

// Terms match the way the viewer's find does (dom/pdf/find.ts): both sides in NFC, so a precomposed letter matches a
// decomposed one, and any run of white space (non-breaking and line ends included) matches any run.

// White space other than a lone U+0020: the text needs collapsing.
const LOOSE_SPACE = /[^\S ]| {2}/u
const SPACE_RUNS = /\s+/gu

// The characters /\s/ matches (all in the BMP).
function isSpace(code: number): boolean {
	return (
		(code >= 0x09 && code <= 0x0d) ||
		code === 0x20 ||
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	)
}

// The form terms and texts are compared in: NFC, case folded unless `matchCase`, each run of white space one space.
export function searchForm(text: string, matchCase: boolean): string {
	const nfc = text.normalize("NFC")
	const folded = matchCase ? nfc : foldCase(nfc)

	return LOOSE_SPACE.test(folded) ? folded.replace(SPACE_RUNS, " ") : folded
}

// searchForm(text) with each of its UTF-16 units' span in `text` (start, end): a match maps back to whole characters
// and whole runs of white space. Null maps when the form keeps the text's indices.
interface MappedForm {
	readonly text: string
	readonly starts: Int32Array | null
	readonly ends: Int32Array | null
}

function mappedForm(text: string, matchCase: boolean): MappedForm {
	const nfc = nfcWithMap(text)
	const folded = matchCase ? nfc.text : foldCase(nfc.text)

	if (!LOOSE_SPACE.test(folded)) return { text: folded, starts: nfc.starts, ends: nfc.ends }

	const startOf = (at: number): number => nfc.starts?.[at] ?? at
	const endOf = (at: number): number => nfc.ends?.[at] ?? at + 1
	const starts = new Int32Array(folded.length)
	const ends = new Int32Array(folded.length)
	const chunks: string[] = []
	let length = 0
	let from = 0
	let at = 0

	while (at < folded.length) {
		if (!isSpace(folded.charCodeAt(at))) {
			starts[length] = startOf(at)
			ends[length] = endOf(at)
			length++
			at++

			continue
		}

		let end = at + 1

		while (end < folded.length && isSpace(folded.charCodeAt(end))) end++

		chunks.push(folded.slice(from, at), " ")
		starts[length] = startOf(at)
		ends[length] = endOf(end - 1)
		length++
		from = end
		at = end
	}

	chunks.push(folded.slice(from))

	return { text: chunks.join(""), starts: starts.subarray(0, length), ends: ends.subarray(0, length) }
}

// Matches of a needle in a text already in search form, in its indices; overlapping matches are skipped. The
// whole-word test reads the form too: its white space is still white space and its letters still letters.
function findForm(haystack: string, needle: string, wholeWord: boolean): TextMatch[] {
	const matches: TextMatch[] = []

	if (needle.length === 0) return matches

	for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
		const end = at + needle.length

		if (wholeWord && (isWordBefore(haystack, at) || isWordAfter(haystack, end))) continue

		matches.push({ start: at, end })
		at = end - 1
	}

	return matches
}

// Search forms of terms, built once per term and per term list: the same terms are matched against every string of a
// document.
const TERM_FORMS = new WeakMap<RedactionTerm, string>()
const TERM_LIST_FORMS = new WeakMap<readonly RedactionTerm[], readonly string[]>()

function termForm(term: RedactionTerm): string {
	let form = TERM_FORMS.get(term)

	if (form === undefined) {
		form = searchForm(term.text, term.matchCase)
		TERM_FORMS.set(term, form)
	}

	return form
}

function termForms(terms: readonly RedactionTerm[]): readonly string[] {
	let forms = TERM_LIST_FORMS.get(terms)

	if (forms === undefined) {
		forms = terms.map(termForm)
		TERM_LIST_FORMS.set(terms, forms)
	}

	return forms
}

// Matches of terms in one text, each form of the text built once, on first need.
export class TermMatcher {
	private readonly text: string
	private cased: MappedForm | undefined
	private folded: MappedForm | undefined

	public constructor(text: string) {
		this.text = text
	}

	// Every match of a literal term (no patterns), in the text's indices; overlapping matches are skipped.
	public match(term: RedactionTerm): TextMatch[] {
		const form = term.matchCase ? (this.cased ??= mappedForm(this.text, true)) : (this.folded ??= mappedForm(this.text, false))
		const matches = findForm(form.text, termForm(term), term.wholeWord)
		const { starts, ends } = form

		if (starts === null || ends === null) return matches

		return matches.map(({ start, end }) => ({ start: starts[start] ?? start, end: ends[end - 1] ?? end }))
	}

	// Every match of a compiled custom pattern (compilePattern), run on the NFC form with white space runs collapsed
	// (the pattern carries its own case flag), in the text's indices.
	public matchPattern(compiled: RegExp): TextMatch[] {
		const form = (this.cased ??= mappedForm(this.text, true))
		const matches: TextMatch[] = []

		pushMatches(form.text, compiled, matches)

		const { starts, ends } = form

		if (starts === null || ends === null) return matches

		return matches.map(({ start, end }) => ({ start: starts[start] ?? start, end: ends[end - 1] ?? end }))
	}
}

export function matchTerm(text: string, term: RedactionTerm): TextMatch[] {
	return new TermMatcher(text).match(term)
}

// The first term with a match in the text, or null. The text is folded only when some term ignores case.
export function matchedTerm(text: string, terms: readonly RedactionTerm[]): RedactionTerm | null {
	if (text.length === 0) return null

	const forms = termForms(terms)
	let cased: string | undefined
	let folded: string | undefined

	for (let index = 0; index < terms.length; index++) {
		const term = terms[index]
		const form = forms[index]

		if (term === undefined || form === undefined) continue

		const haystack = term.matchCase ? (cased ??= searchForm(text, true)) : (folded ??= searchForm(text, false))

		if (findForm(haystack, form, term.wholeWord).length > 0) return term
	}

	return null
}

// Shortest word a redaction's covered text adds to the manifest's hidden terms: shorter ones are too common to prove
// anything by their absence.
export const MIN_HIDDEN_WORD = 4
// Most hidden terms a manifest carries (the longest kept), the most terms the verifier is handed.
export const MAX_HIDDEN_TERMS = 1000

const EDGE_PUNCTUATION = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu
const COMBINING_MARK = /^\p{M}$/u

// The words of a page's text that its marks covered, read before they were applied: each word (split on white space,
// edge punctuation trimmed) of every run of covered characters, at least MIN_HIDDEN_WORD long. `covered[i]` tells
// whether UTF-16 unit `i` of `text` lies under a mark. A combining mark drawn without a width lies under none: it goes
// with its letter, as in whole-word matching.
export function coveredWords(text: string, covered: readonly boolean[]): string[] {
	const words = new Set<string>()
	let run = ""
	const flush = (): void => {
		for (const part of run.split(/\s+/u)) {
			const word = part.replace(EDGE_PUNCTUATION, "")

			if ([...word].length >= MIN_HIDDEN_WORD) words.add(word)
		}

		run = ""
	}

	for (let index = 0; index < text.length; index++) {
		if (covered[index] === true) {
			run += text[index]

			continue
		}

		const character = run === "" ? "" : String.fromCodePoint(text.codePointAt(index) ?? 0)

		if (COMBINING_MARK.test(character)) {
			run += character
			index += character.length - 1
		} else flush()
	}

	flush()

	return [...words]
}

// The manifest's hidden terms for covered words: each matched as a whole word, case and all, the longest kept up to
// MAX_HIDDEN_TERMS.
export function hiddenTerms(words: Iterable<string>): RedactionTerm[] {
	return [...new Set(words)]
		.sort((left, right) => right.length - left.length || (left < right ? -1 : 1))
		.slice(0, MAX_HIDDEN_TERMS)
		.map(text => ({ text, matchCase: true, wholeWord: true }))
}

// A term with at least one character that is not whitespace.
export function isSearchableTerm(text: string): boolean {
	return text.trim().length > 0
}

export type RedactionPreset = "emails" | "phoneNumbers" | "creditCards" | "ibans" | "ssns" | "dates"

export const REDACTION_PRESETS: readonly RedactionPreset[] = ["emails", "phoneNumbers", "creditCards", "ibans", "ssns", "dates"]

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu
const PHONE = /(?<![\p{L}\p{N}+])\+?\(?\d[\d ().\-/–]{4,24}\d(?![\p{L}\p{N}])/gu
// Payment card numbers: 13 to 19 digits, optionally grouped by single spaces or hyphens.
const CARD = /(?<![\p{L}\p{N}])\d(?:[ -]?\d){12,18}(?![\p{L}\p{N}])/gu
// IBANs (ISO 13616): country code, two check digits, then up to 30 letters or digits, optionally in groups of four.
const IBAN = /(?<![\p{L}\p{N}])[A-Za-z]{2}\d{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7}(?: [A-Za-z0-9]{1,4})?)(?![\p{L}\p{N}])/gu
// US Social Security numbers, written with hyphens or spaces (a bare nine-digit run is any number).
const SSN = /(?<![\p{L}\p{N}-])(\d{3})([- ])(\d{2})\2(\d{4})(?![\p{L}\p{N}]|-\d)/gu
const NUMERIC_DATE =
	/(?<![\p{L}\p{N}.\-/])(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./](?:\d{4}|\d{2}))(?![\p{L}\p{N}]|[-./]\d)/gu
const MONTH =
	"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?"
// "14 November 2026", "14th Nov. 2026", "November 14, 2026", "Nov 14th 2026".
const WORD_DATE = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:\\d{1,2}(?:st|nd|rd|th)?\\s${MONTH},?\\s\\d{4}|${MONTH}\\s\\d{1,2}(?:st|nd|rd|th)?,?\\s\\d{4})(?![\\p{L}\\p{N}])`,
	"giu"
)
const DATE = /^(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$/
// Amounts written with thousands separators ("1.234.567").
const GROUPED = /^\d{1,3}(?:[.,]\d{3})+$/

// The Luhn check digit test (ISO/IEC 7812-1).
function luhnValid(digits: string): boolean {
	let sum = 0

	for (let index = digits.length - 1, double = false; index >= 0; index--, double = !double) {
		let digit = digits.charCodeAt(index) - 48

		if (double) {
			digit *= 2

			if (digit > 9) digit -= 9
		}

		sum += digit
	}

	return sum % 10 === 0
}

// The ISO 7064 MOD 97-10 check of an IBAN (ISO 13616): the first four characters moved to the end, letters as 10–35.
function ibanValid(compact: string): boolean {
	const upper = compact.toUpperCase()
	const rearranged = upper.slice(4) + upper.slice(0, 4)
	let remainder = 0

	for (let index = 0; index < rearranged.length; index++) {
		const code = rearranged.charCodeAt(index)
		const value = code >= 65 ? code - 55 : code - 48

		remainder = (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97
	}

	return remainder === 1
}

// An SSN the Social Security Administration can issue: area not 000, 666 or 900–999, group not 00, serial not 0000.
function ssnValid(area: string, group: string, serial: string): boolean {
	const areaNumber = Number(area)

	return areaNumber !== 0 && areaNumber !== 666 && areaNumber < 900 && group !== "00" && serial !== "0000"
}

// A numeric date whose parts are a month (1–12) and a day (1–31): year first, or day and month in either order.
function numericDateValid(value: string): boolean {
	const [first = 0, second = 0, third = 0] = value.split(/[-./]/).map(Number)
	const inRange = (month: number, day: number): boolean => month >= 1 && month <= 12 && day >= 1 && day <= 31

	return /^\d{4}/.test(value) ? inRange(second, third) : inRange(first, second) || inRange(second, first)
}

// Pushes each match of `pattern` that `keep` accepts: it returns how many of the match's leading units to keep (0 drops
// it); all of it when there is no `keep`. Scanning resumes where a kept prefix ends, or, for a dropped match, `resume`
// units into it when that is given and positive.
function pushMatches(
	text: string,
	pattern: RegExp,
	matches: TextMatch[],
	keep?: (found: RegExpExecArray) => number,
	resume?: (value: string) => number
): void {
	pattern.lastIndex = 0

	for (let found = pattern.exec(text); found !== null; found = pattern.exec(text)) {
		if (found[0].length === 0) {
			pattern.lastIndex++

			continue
		}

		const length = keep === undefined ? found[0].length : keep(found)

		if (length > 0) {
			matches.push({ start: found.index, end: found.index + length })

			if (length < found[0].length) pattern.lastIndex = found.index + length
		} else if (resume !== undefined) {
			const offset = resume(found[0])

			if (offset > 0) pattern.lastIndex = found.index + offset
		}
	}
}

const GROUP_SEPARATOR = /[ -]/

// The length of the longest valid prefix of a grouped number that ends at a group boundary, else 0: the number may run
// on into unrelated short numbers or words ("4111 1111 1111 1111 2 15", "AT61 1904 3002 3457 3201 from your").
function validGroupedLength(value: string, valid: (candidate: string) => boolean): number {
	if (valid(value)) return value.length

	for (let cut = value.length - 1; cut > 0; cut--) {
		if (GROUP_SEPARATOR.test(value[cut] ?? "") && valid(value.slice(0, cut))) return cut
	}

	return 0
}

// Where to rescan a dropped grouped number: just past its first group, so a valid number after a leading unrelated
// one is still found ("Qty 2 4111 1111 1111 1111").
function nextGroup(value: string): number {
	return value.search(GROUP_SEPARATOR) + 1
}

// A card number ungrouped, or in the groups card layouts use (4-4-4-4, 4-6-5, 4-6-4, 4-4-4-3, 4-3-3-3, ...): a first
// group of four, then groups of three to six digits, all split by one kind of separator.
function cardValid(value: string): boolean {
	const digits = value.replace(/\D/g, "")

	if (digits.length < 13 || !luhnValid(digits)) return false

	const separators = value.match(/[ -]/g)

	if (separators === null) return true

	if (new Set(separators).size !== 1) return false

	const groups = value.split(/[ -]/)

	return groups[0]?.length === 4 && groups.every(group => group.length >= 3 && group.length <= 6)
}

function ibanTextValid(value: string): boolean {
	const compact = value.replace(/ /g, "")

	return compact.length >= 15 && compact.length <= 34 && ibanValid(compact)
}

// Matches of a preset in a text, in text order. The number presets keep only values whose check digits or ranges
// hold, so a reference or amount of the same shape is left out.
export function matchPreset(text: string, preset: RedactionPreset): TextMatch[] {
	const matches: TextMatch[] = []

	switch (preset) {
		case "emails":
			pushMatches(text, EMAIL, matches)
			break
		case "phoneNumbers":
			pushMatches(text, PHONE, matches, ([value]) => {
				const digits = value.replace(/\D/g, "").length

				return digits >= 7 && digits <= 15 && !DATE.test(value) && !GROUPED.test(value) ? value.length : 0
			})
			break
		case "creditCards":
			pushMatches(text, CARD, matches, ([value]) => validGroupedLength(value, cardValid), nextGroup)
			break
		case "ibans":
			pushMatches(text, IBAN, matches, ([value]) => validGroupedLength(value, ibanTextValid), nextGroup)
			break
		case "ssns":
			pushMatches(text, SSN, matches, found => (ssnValid(found[1] ?? "", found[3] ?? "", found[4] ?? "") ? found[0].length : 0))
			break
		case "dates":
			pushMatches(text, NUMERIC_DATE, matches, ([value]) => (numericDateValid(value) ? value.length : 0))
			pushMatches(text, WORD_DATE, matches, ([value]) => {
				const day = /(?:^|\s)(\d{1,2})(?:st|nd|rd|th)?(?=[\s,])/iu.exec(value)?.[1]

				return day !== undefined && Number(day) >= 1 && Number(day) <= 31 ? value.length : 0
			})
			matches.sort((left, right) => left.start - right.start)
			break
	}

	return matches
}

// A custom pattern, compiled to a regular expression: "#" is any digit, "@" any letter, "?" any letter or digit, a
// run of white space any run of white space, "\\" makes the next character literal, and every other character
// matches itself. The pattern is taken in NFC and matched against the NFC form of the text (matchPattern), and a
// letter piece also takes the combining marks that follow it, for marks NFC leaves apart. Every piece matches one
// character (plus its marks) except the white space run, which is always followed by a piece that cannot match white
// space, and a letter's marks are taken only when the next piece cannot match a mark, so matching never backtracks
// more than linearly however the pattern is written. Null when nothing in it matches a character.
export function compilePattern(pattern: RedactionTerm): RegExp | null {
	const text = pattern.text.normalize("NFC")
	const pieces: string[] = []
	// Per piece: a letter piece (marks may follow), or a literal that matches a combining mark.
	const letters: boolean[] = []
	const marks: boolean[] = []
	const spaced: boolean[] = []
	let space = false

	for (let index = 0; index < text.length; index++) {
		let char = text[index] ?? ""
		let literal = false

		if (char === "\\" && index + 1 < text.length) {
			index++
			char = text[index] ?? ""
			literal = true
		}

		if (/\s/u.test(char)) {
			space = pieces.length > 0

			continue
		}

		spaced.push(space)
		space = false

		if (!literal && char === "#") {
			pieces.push("\\p{Nd}")
			letters.push(false)
			marks.push(false)
		} else if (!literal && char === "@") {
			pieces.push("\\p{L}")
			letters.push(true)
			marks.push(false)
		} else if (!literal && char === "?") {
			pieces.push("[\\p{L}\\p{N}]")
			letters.push(true)
			marks.push(false)
		} else {
			pieces.push(char.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&"))
			letters.push(false)
			marks.push(/\p{M}/u.test(char))
		}
	}

	if (pieces.length === 0) return null

	let source = ""

	for (let index = 0; index < pieces.length; index++) {
		if (spaced[index] === true) source += "\\s+"

		source += pieces[index] ?? ""

		if (letters[index] === true && marks[index + 1] !== true) source += "\\p{M}*"
	}

	if (pattern.wholeWord) {
		const { last, first } = wordEdges()

		source = `(?<!${last})${source}(?!${first})`
	}

	return new RegExp(source, pattern.matchCase ? "gu" : "giu")
}

// Matches of a compiled custom pattern in a text, in the text's indices and text order.
export function matchPattern(text: string, compiled: RegExp): TextMatch[] {
	return new TermMatcher(text).matchPattern(compiled)
}

// What Find and redact searches for.
export interface RedactionQuery {
	readonly terms: readonly RedactionTerm[]
	readonly presets: readonly RedactionPreset[]
	// Custom patterns (compilePattern), with the same case and whole-word options as terms.
	readonly patterns?: readonly RedactionTerm[]
}

// One hit of a find, as the review list shows it.
export interface RedactionFinding {
	// Stable within one find: "page:index".
	readonly id: string
	readonly page: number
	// The matched text.
	readonly text: string
	readonly quads: readonly RedactQuad[]
	// The term or pattern (index into the query's terms or patterns) or preset that found it.
	readonly source:
		| { readonly kind: "term"; readonly index: number }
		| { readonly kind: "pattern"; readonly index: number }
		| { readonly kind: "preset"; readonly preset: RedactionPreset }
}

// The terms the verifier must find nowhere: a query term counts when it was found and every one of its findings stays
// marked (a hit the user chose to keep would otherwise fail the check, and a term found nowhere was never marked); each
// marked preset or pattern hit counts as its literal text.
export function verifiedTerms(
	terms: readonly RedactionTerm[],
	findings: readonly RedactionFinding[],
	marked: ReadonlySet<string>
): RedactionTerm[] {
	const found = new Set<number>()
	const kept = new Set<number>()
	const out: RedactionTerm[] = []
	const literals = new Set<string>()

	for (const finding of findings) {
		if (finding.source.kind !== "term") continue

		found.add(finding.source.index)

		if (!marked.has(finding.id)) kept.add(finding.source.index)
	}

	terms.forEach((term, index) => {
		if (found.has(index) && !kept.has(index) && isSearchableTerm(term.text)) out.push(term)
	})

	for (const finding of findings) {
		if (finding.source.kind === "term" || !marked.has(finding.id) || literals.has(finding.text)) continue

		literals.add(finding.text)
		out.push({ text: finding.text, matchCase: true, wholeWord: false })
	}

	return out
}

// ——— Decoding the strings a file carries ———

const CHUNK = 8192

// The first `length` UTF-16 units as a string, converted a chunk at a time (applied, not spread: spreading a typed
// array runs its iterator).
function unitsText(units: Uint16Array | Uint8Array, length: number): string {
	const chunks: string[] = []

	for (let index = 0; index < length; index += CHUNK) {
		chunks.push(String(Reflect.apply(String.fromCharCode, null, units.subarray(index, Math.min(index + CHUNK, length)))))
	}

	return chunks.join("")
}

function utf16(bytes: Uint8Array, from: number, littleEndian: boolean): string {
	const units = new Uint16Array(Math.max(0, (bytes.length - from) >> 1))

	for (let unit = 0, index = from; unit < units.length; unit++, index += 2) {
		const high = bytes[index] ?? 0
		const low = bytes[index + 1] ?? 0

		units[unit] = littleEndian ? low * 256 + high : high * 256 + low
	}

	return unitsText(units, units.length)
}

export function latin1Text(bytes: Uint8Array): string {
	return unitsText(bytes, bytes.length)
}

// UTF-8, with every invalid byte read as Latin-1 (binary data decodes without throwing).
export function utf8Text(bytes: Uint8Array): string {
	// Never more units than bytes: a sequence of n bytes decodes to at most 2 units, and n >= 2 for those.
	const units = new Uint16Array(bytes.length)
	let length = 0
	let index = 0

	while (index < bytes.length) {
		const first = bytes[index] ?? 0
		let size =
			first < 0x80 ? 1 : first >= 0xc2 && first < 0xe0 ? 2 : first >= 0xe0 && first < 0xf0 ? 3 : first >= 0xf0 && first < 0xf5 ? 4 : 0
		let code = size === 1 ? first : size === 2 ? first & 0x1f : size === 3 ? first & 0x0f : first & 0x07

		for (let next = 1; next < size; next++) {
			const byte = bytes[index + next]

			if (byte === undefined || (byte & 0xc0) !== 0x80) {
				size = 0

				break
			}

			code = code * 64 + (byte & 0x3f)
		}

		if (size === 0 || code > 0x10ffff) {
			units[length++] = first
			index++
		} else {
			if (code >= 0x10000) {
				units[length++] = 0xd800 + ((code - 0x10000) >> 10)
				units[length++] = 0xdc00 + ((code - 0x10000) & 0x3ff)
			} else {
				units[length++] = code
			}

			index += size
		}
	}

	return unitsText(units, length)
}

// A PDF text string's bytes: UTF-16 with a byte order mark, UTF-8 with one, else PDFDocEncoding (read as Latin-1).
export function pdfTextString(bytes: Uint8Array): string {
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16(bytes, 2, false)
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return utf16(bytes, 2, true)
	if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return utf8Text(bytes.subarray(3))

	return latin1Text(bytes)
}

const ENTITY = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

// XML character and entity references resolved (XMP spells text this way).
export function decodeXmlText(text: string): string {
	return text.replace(ENTITY, (whole, decimal?: string, hex?: string, named?: string) => {
		const code = decimal !== undefined ? Number(decimal) : hex !== undefined ? Number.parseInt(hex, 16) : -1

		if (code >= 0) return code <= 0x10ffff ? String.fromCodePoint(code) : whole

		return (named !== undefined ? NAMED[named] : undefined) ?? whole
	})
}

// Every reading of raw stream bytes a term could hide in: Latin-1, UTF-8 (with XML references resolved) and UTF-16
// in both byte orders at both alignments. Produced one at a time, so only one full-size reading is alive at once.
export function* streamReadings(bytes: Uint8Array): Generator<string, void, undefined> {
	yield latin1Text(bytes)
	yield decodeXmlText(utf8Text(bytes))

	if (bytes.length < 2) return

	yield utf16(bytes, 0, false)
	yield utf16(bytes, 1, false)
	yield utf16(bytes, 0, true)
	yield utf16(bytes, 1, true)
}
