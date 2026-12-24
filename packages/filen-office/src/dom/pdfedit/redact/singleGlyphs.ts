import type * as Mupdf from "mupdf"
import { concatMatrix, IDENTITY_MATRIX, transformPoint, type PdfMatrix } from "../../../core/pdfedit/matrix"
import {
	contentOperations,
	spliceContent,
	writeOperation,
	type ContentEdit,
	type PdfOperand,
	type PdfOperation
} from "../../../core/pdfedit/contentStream"
import type { RedactRect } from "../../../core/pdfedit/redactVerify"
import {
	cloneForm,
	joinLines,
	matrixOf,
	MAX_FORM_DEPTH,
	numbers,
	pageContent,
	PATH_BUILD,
	PATH_PAINT,
	setPage,
	streamBytes,
	TEXT_SHOW,
	withEntries,
	type RewrittenContent
} from "./content"
import {
	drawnState,
	INITIAL_STATE,
	lineSettings,
	linesOf,
	lineStateDict,
	stateValue,
	unwrittenLines,
	writeState,
	type DrawnState,
	type WrittenLines
} from "./inheritedState"

// The text a redaction is about to touch, every character code of it shown by a Tj of its own and every kerning by a TJ
// of its own. MuPDF 1.28.6 drops the advance of the first glyph it removes from a string it keeps a part of, and mistakes
// that of a scaled one, which moves the rest of the line. A glyph shown alone leaves its advance behind in full. What a
// misjudged string moves, the check after a text edit refuses, the one after a redaction only where it ends up under a
// mark. And wherever on a page they are, it draws a string shown with ' or " over the line before where TD set the
// leading, and scales the kerning of scaled text twice: the first become a T* and a Tj, the second whole strings with the
// kerning between them. A form without resources of its own is given those it reads: MuPDF looks for none elsewhere.

// The byte ranges of a font's character codes, each byte from `low` to `high`.
interface CodeRange {
	readonly low: readonly number[]
	readonly high: readonly number[]
}

interface FontCodes {
	readonly ranges: readonly CodeRange[]
	readonly vertical: boolean
	// Its glyphs may be of any size.
	readonly unbounded: boolean
}

interface TextState {
	readonly transform: PdfMatrix
	readonly font: Mupdf.PDFObject | null
	readonly size: number
	// Of the stream drawing the form: the form's resources need not list it.
	readonly borrowed: boolean
	readonly drawn: DrawnState
	readonly written: WrittenLines
	// Whether a graphics state set lines: MuPDF leaves out an operator that sets one back to what it wrote itself before.
	readonly overset: boolean
}

// What a graphics state sets.
interface GraphicsState {
	readonly lines: DrawnState
	// `name`: the one given to the font.
	readonly font: { readonly object: Mupdf.PDFObject; readonly name: string; readonly size: number } | null
}

interface SplitContent extends RewrittenContent {
	// Its strings may come out otherwise under another transform.
	readonly shows: boolean
	// The name given to the font it was drawn with, where it shows text with it.
	readonly font: string | null
}

interface Splitting {
	readonly document: Mupdf.PDFDocument
	readonly scratch: Mupdf.PDFObject[]
	readonly regions: readonly RedactRect[]
	// By object number.
	readonly fonts: Map<number, FontCodes | null>
	// The copies of forms, by what they come out the same for (copyKey); null for one that needs none.
	readonly copies: Map<string, Mupdf.PDFObject | null>
	// The numbers of the forms without text.
	readonly textless: Set<number>
	// Of the names given so far.
	count: number
}

const ONE_BYTE: readonly CodeRange[] = [{ low: [0], high: [0xff] }]
const TWO_BYTES: readonly CodeRange[] = [{ low: [0, 0], high: [0xff, 0xff] }]
const UCS2: readonly CodeRange[] = [
	{ low: [0, 0], high: [0xd7, 0xff] },
	{ low: [0xe0, 0], high: [0xff, 0xff] }
]
const UTF16: readonly CodeRange[] = [...UCS2, { low: [0xd8, 0, 0xdc, 0], high: [0xdb, 0xff, 0xdf, 0xff] }]
// How far a glyph reaches off its baseline, in font sizes.
const REACH = 2
const OUTLINED = new Set([1, 2, 5, 6])
const STROKE = new Set(["S", "s", "B", "B*", "b", "b*"])

const selectFont = (name: string, size: number): Uint8Array =>
	writeOperation("Tf", [
		{ kind: "name", value: name },
		{ kind: "number", value: size }
	])

// Null where the file does not tell the ranges without a doubt.
function rangesOf(encoding: Mupdf.PDFObject): readonly CodeRange[] | null {
	if (!encoding.isStream()) {
		const name = encoding.asName()

		if (name.startsWith("Identity-")) return TWO_BYTES
		if (name.includes("-UCS2-")) return UCS2

		return name.includes("-UTF16-") ? UTF16 : null
	}

	const ranges: CodeRange[] = []

	if (!encoding.get("UseCMap").isNull()) return null

	for (const { operator, operands } of contentOperations(streamBytes(encoding))) {
		if (operator === "usecmap") return null
		if (operator !== "endcodespacerange") continue

		for (let at = 0; at + 1 < operands.length; at += 2) {
			const [low, high] = [operands[at], operands[at + 1]]

			if (low?.kind !== "string" || high?.kind !== "string" || low.bytes.length !== high.bytes.length) return null

			ranges.push({ low: [...low.bytes], high: [...high.bytes] })
		}
	}

	return ranges.length === 0 ? null : ranges
}

function readCodes(font: Mupdf.PDFObject): FontCodes | null {
	if (!font.isDictionary()) return null

	const subtype = font.get("Subtype").asName()

	if (subtype !== "Type0") return { ranges: ONE_BYTE, vertical: false, unbounded: subtype === "Type3" }

	const encoding = font.get("Encoding")
	const ranges = rangesOf(encoding)

	return ranges === null
		? null
		: { ranges, vertical: encoding.asName().endsWith("-V") || encoding.get("WMode").asNumber() === 1, unbounded: false }
}

function codesOf({ fonts }: Splitting, font: Mupdf.PDFObject | null): FontCodes | null {
	if (font === null) return null

	const number = font.asIndirect()
	const known = fonts.get(number)

	if (known !== undefined) return known

	const codes = readCodes(font)

	if (number !== 0) fonts.set(number, codes)

	return codes
}

// The character codes of a string, or null where one is in none of the font's ranges.
function splitCodes(bytes: Uint8Array, ranges: readonly CodeRange[]): Uint8Array[] | null {
	const codes: Uint8Array[] = []

	for (let at = 0; at < bytes.length;) {
		let length = 1

		while (
			!ranges.some(
				({ low, high }) =>
					low.length === length &&
					low.every((from, index) => (bytes[at + index] ?? -1) >= from && (bytes[at + index] ?? -1) <= (high[index] ?? -1))
			)
		)
			if (++length > 4) return null

		codes.push(bytes.subarray(at, at + length))
		at += length
	}

	return codes
}

// A text-showing operation glyph by glyph, or with its strings whole (`ranges` null); null to leave it as it is.
function splitShow({ operator, operands }: PdfOperation, ranges: readonly CodeRange[] | null, scaled: boolean): Uint8Array | null {
	const shown = operands.at(-1)
	const parts: Uint8Array[] = []

	if (shown === undefined || (shown.kind === "array") !== (operator === "TJ") || operands.length !== (operator === '"' ? 3 : 1))
		return null
	if (ranges === null && (operator === "Tj" || (operator === "TJ" && !scaled))) return null

	if (operator === '"') {
		const [wordSpace, charSpace] = operands

		if (wordSpace?.kind !== "number" || charSpace?.kind !== "number") return null

		parts.push(writeOperation("Tw", [wordSpace]), writeOperation("Tc", [charSpace]))
	}
	if (operator === "'" || operator === '"') parts.push(writeOperation("T*", []))

	for (const item of shown.kind === "array" ? shown.items : [shown]) {
		if (item.kind === "number") {
			parts.push(writeOperation("TJ", [{ kind: "array", items: [item] }]))
			continue
		}

		const codes = item.kind !== "string" ? null : ranges === null ? [item.bytes] : splitCodes(item.bytes, ranges)

		if (codes === null) return null

		for (const bytes of codes) parts.push(writeOperation("Tj", [{ kind: "string", bytes }]))
	}

	return parts.length < 2 ? null : joinLines(parts)
}

// Whether text on a line may reach a region: the line is taken to go on both ways without end, since where on it a string
// ends takes the widths of its glyphs.
function isNear(line: PdfMatrix, { transform, size, drawn }: TextState, codes: FontCodes, regions: readonly RedactRect[]): boolean {
	const [a, b, c, d, e, f] = concatMatrix(line, transform)
	const [alongX, alongY] = codes.vertical ? [c, d] : [a, b]
	const length = Math.hypot(alongX, alongY)
	// How far a point is off the line.
	const off = (x: number, y: number): number => (x * -alongY + y * alongX) / length
	const at = off(...transformPoint([a, b, c, d, e, f], 0, codes.vertical ? 0 : stateValue(drawn, "Ts")))
	const reach = Math.abs(codes.vertical ? off(a, b) : off(c, d)) * Math.abs(size) * REACH

	return (
		codes.unbounded ||
		regions.some(([x0, y0, x1, y1]) => {
			const corners = [off(x0, y0), off(x1, y0), off(x0, y1), off(x1, y1)]

			// So that what cannot be measured is near.
			return !(Math.min(...corners) > at + reach || Math.max(...corners) < at - reach)
		})
	)
}

const stateKey = (drawn: DrawnState): string => String.fromCharCode(...joinLines(writeState(drawn)))

function copyKey(form: number, { transform, font, size, drawn }: TextState, textless: boolean): string {
	const state = stateKey(drawn)

	return textless ? `${String(form)} ${state}` : [form, state, font?.asIndirect() ?? 0, size, ...transform].join(" ")
}

function splitIn(
	context: Splitting,
	bytes: Uint8Array,
	resources: Mupdf.PDFObject,
	start: TextState,
	open: ReadonlySet<number>
): SplitContent {
	const { document, regions } = context
	const edits: ContentEdit[] = []
	// By the names given to them.
	const added = {
		XObject: new Map<string, Mupdf.PDFObject>(),
		Font: new Map<string, Mupdf.PDFObject>(),
		ExtGState: new Map<string, Mupdf.PDFObject>()
	}
	// Those the stream sets, by name: many set one again and again.
	const known = new Map<string, GraphicsState>()
	// The names of those made here, by what they set.
	const lineStates = new Map<string, string>()
	// MuPDF draws a page as though the first Q without a q set it back to its start, and any other were not there.
	const saved: TextState[] = open.size === 0 ? [start] : []
	let state = start
	let line: PdfMatrix = IDENTITY_MATRIX
	let shows = false
	let borrowed: string | null = null
	// Where the path being built started.
	let path: number | null = null
	const move = (x: number, y: number): void => {
		line = concatMatrix([1, 0, 0, 1, x, y], line)
	}
	const nameIn = (map: keyof typeof added, object: Mupdf.PDFObject): string => {
		let name: string

		do name = `Split${String(context.count++)}`
		while (!resources.get(map, name).isNull())

		added[map].set(name, object)

		return name
	}
	const graphicsState = (name: string): GraphicsState => {
		let found = known.get(name)

		if (found === undefined) {
			const set = resources.get("ExtGState", name)
			const text = set.isDictionary() ? set.get("Font") : null
			const font = text?.isArray() === true ? text.get(0) : null

			found = {
				lines: linesOf(set),
				font: text === null || font === null ? null : { object: font, name: nameIn("Font", font), size: text.get(1).asNumber() }
			}
			known.set(name, found)
		}

		return found
	}
	// Before what starts at `at` is drawn with the line settings. Those of a path MuPDF writes itself, unless a graphics
	// state set some, but not those of one it removes.
	const setLines = (at: number, isPath: boolean): void => {
		const { drawn, written, overset } = state
		const unwritten = unwrittenLines(drawn, written)

		if (unwritten.length === 0) return

		if (isPath && !overset) {
			state = { ...state, written: new Map([...written, ...unwritten.map(operator => [operator, null] as const)]) }

			return
		}

		const settings = lineSettings(drawn)
		const key = stateKey(settings)
		const name = lineStates.get(key) ?? nameIn("ExtGState", lineStateDict(document, settings))

		lineStates.set(key, name)
		edits.push({ start: at, end: at, replacement: writeOperation("gs", [{ kind: "name", value: name }]) })
		state = { ...state, written: drawn, overset: true }
	}
	const copyOf = (form: Mupdf.PDFObject, within: TextState): Mupdf.PDFObject | null => {
		const lacking = !form.get("Resources").isDictionary()
		const content = streamBytes(form)
		const split = splitIn(context, content, lacking ? resources : form.get("Resources"), within, new Set([...open, form.asIndirect()]))
		const set = writeState(within.drawn)

		if (split.shows) shows = true
		else context.textless.add(form.asIndirect())
		if (split.font !== null) set.push(selectFont(split.font, within.size))
		if (split.bytes === null && split.resources === null && set.length === 0 && !lacking) return null

		const shown = split.bytes ?? content
		const clone = cloneForm(
			document,
			form,
			set.length === 0 ? shown : joinLines([...set, shown]),
			split.resources ?? (lacking ? resources : null)
		)

		context.scratch.push(clone)

		return clone
	}
	const form = (operation: PdfOperation, operand: PdfOperand | undefined): void => {
		const object = operand?.kind === "name" ? resources.get("XObject", operand.value) : null

		if (object?.isStream() !== true || object.get("Subtype").asName() !== "Form") return

		const number = object.asIndirect()

		if (open.has(number) || open.size >= MAX_FORM_DEPTH) return

		// Followed whatever its box: MuPDF redacts what a box hides too.
		const within = {
			...state,
			borrowed: true,
			transform: concatMatrix(matrixOf(object.get("Matrix")), state.transform),
			written: INITIAL_STATE,
			overset: false
		}
		let clone = context.copies.get(copyKey(number, within, context.textless.has(number)))

		if (clone === undefined) {
			clone = copyOf(object, within)

			// One without resources of its own reads differently under each stream that draws it, and a font written inline
			// has no number to know it by.
			if (object.get("Resources").isDictionary() && state.font?.isIndirect() !== false)
				context.copies.set(copyKey(number, within, context.textless.has(number)), clone)
		} else shows ||= !context.textless.has(number)

		if (clone === null) return

		// Under a name for this draw alone: another one may be nowhere near.
		const name = nameIn("XObject", clone)

		edits.push({ start: operation.start, end: operation.end, replacement: writeOperation("Do", [{ kind: "name", value: name }]) })
	}

	// One at a time: a large drawing's operations take many times its bytes.
	for (const operation of contentOperations(bytes)) {
		const { operator, operands } = operation
		const [first] = operands
		const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = numbers(operands)
		const drawn = drawnState(state.drawn, operation)

		if (drawn !== state.drawn) state = { ...state, drawn }

		if (operator === "q") saved.push(state)
		else if (operator === "Q") {
			const last = saved.pop()

			// But it redacts it as though each did, and forms too.
			if (last === undefined) edits.push({ start: operation.start, end: operation.end })
			else state = last
		} else if (operator === "cm") state = { ...state, transform: concatMatrix([a, b, c, d, e, f], state.transform) }
		else if (operator === "BT") line = IDENTITY_MATRIX
		else if (operator === "Tm") line = [a, b, c, d, e, f]
		else if (operator === "Td" || operator === "TD") move(a, b)
		else if (operator === "T*") move(0, -stateValue(drawn, "TL"))
		else if (operator === "Tf")
			state = { ...state, font: first?.kind === "name" ? resources.get("Font", first.value) : null, size: b, borrowed: false }
		else if (operator === "gs" && first?.kind === "name") {
			const { lines, font } = graphicsState(first.value)

			if (lines.size > 0)
				state = {
					...state,
					drawn: new Map([...state.drawn, ...lines]),
					written: new Map([...state.written, ...lines]),
					overset: true
				}
			if (font !== null) {
				state = { ...state, font: font.object, size: font.size, borrowed: false }
				// MuPDF would write its text with a font of no such name.
				edits.push({ start: operation.end, end: operation.end, replacement: selectFont(font.name, font.size) })
			}
		} else if (PATH_BUILD.has(operator)) path ??= operation.start
		else if (PATH_PAINT.has(operator)) {
			if (STROKE.has(operator)) setLines(path ?? operation.start, true)

			path = null
		} else if (operator === "Do") form(operation, first)
		else if (TEXT_SHOW.has(operator)) {
			shows = true

			if (operator === "'" || operator === '"') move(0, -stateValue(drawn, "TL"))
			if (state.borrowed && state.font?.isDictionary() === true) borrowed ??= nameIn("Font", state.font)

			const codes = codesOf(context, state.font)

			// The glyphs of a Type 3 font are drawings.
			if (OUTLINED.has(stateValue(drawn, "Tr")) || codes?.unbounded === true) setLines(operation.start, false)

			const scaled = stateValue(drawn, "Tz") !== 100
			const near = codes !== null && isNear(line, state, codes, regions)
			const replacement = (near ? splitShow(operation, codes.ranges, scaled) : null) ?? splitShow(operation, null, scaled)

			if (replacement !== null) edits.push({ start: operation.start, end: operation.end, replacement })
		}
	}

	let listed = resources

	for (const map of ["XObject", "Font", "ExtGState"] as const)
		if (added[map].size > 0) listed = withEntries(document, listed, map, added[map])

	return {
		bytes: edits.length === 0 ? null : spliceContent(bytes, edits),
		resources: listed === resources ? null : listed,
		shows,
		font: borrowed
	}
}

// Prepares a page for a redaction of `regions` (page space). It draws the same. `scratch`: given the streams made
// for it (discardScratch).
export function splitGlyphs(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFPage,
	regions: readonly RedactRect[],
	scratch: Mupdf.PDFObject[]
): void {
	const object = page.getObject()
	const resources = object.getInheritable("Resources")

	if (!resources.isDictionary()) return

	const context: Splitting = { document, scratch, regions, fonts: new Map(), copies: new Map(), textless: new Set(), count: 0 }
	const start: TextState = {
		transform: page.getTransform(),
		font: null,
		size: 0,
		borrowed: false,
		drawn: INITIAL_STATE,
		written: INITIAL_STATE,
		overset: false
	}

	setPage(document, object, splitIn(context, pageContent(object), resources, start, new Set()), scratch)
}
