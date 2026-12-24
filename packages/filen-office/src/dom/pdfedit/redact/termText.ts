import type * as Mupdf from "mupdf"
import { concatMatrix, IDENTITY_MATRIX, invertMatrix, type PdfMatrix, transformPoint } from "../../../core/pdfedit/matrix"
import { contentOperations, contentStrings, nameBytes, type PdfOperand, type PdfOperation } from "../../../core/pdfedit/contentStream"
import { latin1Text, matchedTerm, pdfTextString, searchForm, streamReadings, type RedactionTerm } from "../../../core/pdfedit/redactVerify"
import { isWordAfter, isWordBefore } from "../../../core/text/caseFold"
import type { MupdfModule } from "../protocol"
import { appearanceStreams, TEXT_SHOW } from "./content"
import { structuredText } from "./find"
import { fontWidths, type FontWidths } from "./fontWidths"
import { isCustomStructureType } from "./structure"

// Where the searched terms count as text. The scrub and the verifier share these rules: a term the verifier finds
// where the scrub does not look would refuse every save, and one only the scrub finds would remove what no term is in.

const INDEXED: ReadonlySet<string> = new Set(["Indexed", "I"])
const SIGNATURE_TYPES: ReadonlySet<string> = new Set(["Sig", "DocTimeStamp"])
const PANOSE_BYTES = 12
const PANOSE_MAX_CLASS = 14
const MAX_DEPTH = 64

// Whether the string stored under `key` of `holder` is the format's own (binary or syntax, never a person's text): the
// palette of an indexed colour space, a default appearance, a character collection, a font's PANOSE classification, a
// signature's value.
export function isFormatString(holder: Mupdf.PDFObject, key: string | number): boolean {
	switch (key) {
		case 3:
			return holder.isArray() && INDEXED.has(holder.get(0).asName())
		case "DA":
			return true
		case "Registry":
		case "Ordering":
			return holder.get("Registry").isString() && holder.get("Ordering").isString() && holder.get("Supplement").isNumber()
		case "Panose": {
			// A font descriptor's /Style: a family class (at most 14) and ten classification bytes.
			const bytes = holder.get(key).asByteString()

			return bytes.length === PANOSE_BYTES && (bytes[0] ?? 0) <= PANOSE_MAX_CLASS
		}
		case "Contents":
			return !holder.get("ByteRange").isNull() || SIGNATURE_TYPES.has(holder.get("Type").asName())
		default:
			return false
	}
}

// The objects only an entry referring to them tells what they are, by number.
export interface TextRoles {
	// Streams of drawing operators: page contents, appearances, Type 3 glyphs.
	readonly contents: ReadonlySet<number>
	// Character maps of fonts.
	readonly cmaps: ReadonlySet<number>
	// Strings (or a palette's stream) of the format's own.
	readonly format: ReadonlySet<number>
}

export function textRoles(document: Mupdf.PDFDocument, pageContents: Iterable<number> = []): TextRoles {
	const contents = new Set(pageContents)
	const cmaps = new Set<number>()
	const format = new Set<number>()
	const visit = (object: Mupdf.PDFObject, depth: number): void => {
		if (depth > MAX_DEPTH || !(object.isDictionary() || object.isArray())) return

		object.forEach((value, key) => {
			if (key === "AP") for (const stream of appearanceStreams(object)) contents.add(stream.asIndirect())
			else if (key === "CharProcs") value.forEach(glyph => contents.add(glyph.asIndirect()))

			if (!value.isIndirect()) visit(value, depth + 1)
			else if (key === "ToUnicode" || key === "Encoding") cmaps.add(value.asIndirect())
			// Checked: in a resource map, such a key is the name of a font or picture.
			else if (isFormatString(object, key) && (value.isString() || (key === 3 && value.isStream()))) format.add(value.asIndirect())
		})
	}

	for (let number = 1; number < document.countObjects(); number++) visit(document.newIndirect(number).resolve(), 0)

	return { contents, cmaps, format }
}

// "content": drawing operators. "cmap": a font's character map. "binary": no text a person wrote. "text": anything else,
// read every way a term could hide in it.
export type StreamKind = "content" | "cmap" | "binary" | "text"

// Pictures, font programs, colour profiles, sampled functions, and the file's own cross-reference and object streams
// (whose objects are scanned one by one). Reading their binary as text would only find short terms by chance.
function isBinaryStream(stream: Mupdf.PDFObject): boolean {
	const type = stream.get("Type").asName()
	const subtype = stream.get("Subtype").asName()

	return (
		subtype === "Image" ||
		subtype === "Type1C" ||
		subtype === "CIDFontType0C" ||
		subtype === "OpenType" ||
		type === "XRef" ||
		type === "ObjStm" ||
		!stream.get("Length1").isNull() ||
		!stream.get("Length2").isNull() ||
		!stream.get("FunctionType").isNull() ||
		(!stream.get("N").isNull() && type === "") ||
		(!stream.get("Width").isNull() && !stream.get("Height").isNull())
	)
}

export function streamKind(stream: Mupdf.PDFObject, number: number, roles: TextRoles): StreamKind {
	if (roles.contents.has(number)) return "content"
	if (roles.format.has(number) || isBinaryStream(stream)) return "binary"
	if (roles.cmaps.has(number) || stream.get("Type").asName() === "CMap") return "cmap"

	return stream.get("Subtype").asName() === "Form" || stream.get("PatternType").asNumber() === 1 ? "content" : "text"
}

// ——— Drawing operators ———

const MARKED_CONTENT: ReadonlySet<string> = new Set(["BMC", "BDC", "MP", "DP"])
// Marked-content tags that are no structure type: the format's own, and those Adobe's applications write.
const CONTENT_TAGS: ReadonlySet<string> = new Set([
	"OC",
	"Tx",
	"Clip",
	"ReversedChars",
	"Suspect",
	"PlacedGraphic",
	"PlacedPDF",
	"TouchUp_TextEdit"
])
// Property list entries whose names the format defines (an artifact's, and the owner of an attribute).
const NAMED_PROPERTIES: ReadonlySet<string> = new Set(["Type", "Subtype", "Attached", "O"])
// Shortest term searched in the strings of a font that shows glyph codes: a shorter one is in them by chance.
const MIN_CODED_TERM = 4
// A noncharacter: no term matches across it, and it ends a word.
const SEPARATOR = "\uffff"
const BATCH_LENGTH = 65_536
// Stands beside a shown string whose neighbour carries its word on: a letter (Yi, without case) terms do not hold.
const WORD_GOES_ON = "\ua015"
// Operators that set the font of the strings or their position.
const TEXT_STATE: ReadonlySet<string> = new Set(["q", "Q", "cm", "gs", "Tf", "Tc", "Tw", "Tz", "TL", "Ts", "BT", "Td", "TD", "Tm", "T*"])
// Least gap between two strings that reads as a space, in font sizes, and least step back that starts another line:
// MuPDF's, whose text the terms are searched in.
const WORD_GAP = 0.15
const LINE_STEP = 0.8
// Furthest off its line a string still carries on a word of it, in font sizes.
const SAME_LINE = 0.1
// Cosine of the widest angle between two strings on one line.
const SAME_DIRECTION = 0.99

// Texts searched together, so the many short strings of a page cost one search per batch.
class TermBatch {
	public found: RedactionTerm | null = null
	private readonly terms: readonly RedactionTerm[]
	private texts: string[] = []
	private length = 0

	public constructor(terms: readonly RedactionTerm[]) {
		this.terms = terms
	}

	// Text a person wrote: as its byte order mark says, or every reading of bytes without one.
	public add(bytes: Uint8Array): void {
		this.read(hasByteOrderMark(bytes) ? [pdfTextString(bytes)] : streamReadings(bytes))
	}

	public read(readings: Iterable<string>): void {
		if (this.terms.length === 0 || this.found !== null) return

		for (const reading of readings) {
			this.texts.push(reading)
			this.length += reading.length + 1
		}

		if (this.length >= BATCH_LENGTH) this.finish()
	}

	public finish(): RedactionTerm | null {
		if (this.texts.length > 0) this.found ??= matchedTerm(this.texts.join(SEPARATOR), this.terms)

		this.texts = []
		this.length = 0

		return this.found
	}
}

function hasByteOrderMark(bytes: Uint8Array): boolean {
	const [first, second, third] = bytes

	return (
		(first === 0xfe && second === 0xff) || (first === 0xff && second === 0xfe) || (first === 0xef && second === 0xbb && third === 0xbf)
	)
}

// Whether a shown string holds glyph codes and not characters: a control byte other than white space.
function isCoded(bytes: Uint8Array): boolean {
	return bytes.some(byte => byte < 0x20 && !(byte >= 0x08 && byte <= 0x0d))
}

interface TextState {
	readonly transform: PdfMatrix
	readonly font: string
	readonly size: number
	readonly charSpace: number
	readonly wordSpace: number
	// Horizontal scaling, 1 for none.
	readonly scale: number
	readonly leading: number
	readonly rise: number
}

// The strings shown in one font, and whether any holds glyph codes: then all of them are, also those whose few codes
// read as characters.
interface FontStrings {
	readonly texts: string[]
	coded: boolean
}

// Something that moves the text position: a string, or the kerning (in font sizes) of an array.
interface Shown {
	readonly state: TextState
	readonly string: Uint8Array | null
	readonly kerning: number
}

// The widths of the fonts a stream names, each read once.
class StreamFonts {
	private readonly mupdf: MupdfModule
	private readonly resources: Mupdf.PDFObject
	private readonly known = new Map<string, FontWidths | null>()

	public constructor(mupdf: MupdfModule, resources: Mupdf.PDFObject) {
		this.mupdf = mupdf
		this.resources = resources
	}

	// How far strings shown one after the other move the text position. NaN where the file does not tell.
	public advance(shown: readonly Shown[]): number {
		let sum = 0

		for (const { state, string, kerning } of shown) {
			const { size, charSpace, wordSpace, scale } = state

			sum += kerning * size * scale

			if (string === null) continue

			const widths = this.widths(state.font)

			if (widths === null) return NaN

			for (let at = 0; at < string.length; at += widths.unit) {
				const [first = 0, second = 0] = string.subarray(at, at + widths.unit)
				const code = widths.unit === 1 ? first : first * 256 + second

				sum += (widths.of(code) * size + charSpace + (widths.unit === 1 && code === 0x20 ? wordSpace : 0)) * scale
			}
		}

		return sum
	}

	// Whether a graphics state dictionary sets the font.
	public setsFont(name: string): boolean {
		return !this.resources.get("ExtGState", name, "Font").isNull()
	}

	private widths(name: string): FontWidths | null {
		let widths = this.known.get(name)

		if (widths === undefined) {
			widths = fontWidths(this.mupdf, this.resources.get("Font", name))
			this.known.set(name, widths)
		}

		return widths
	}
}

// The strings a content stream shows, searched one by one: codes of a font, never read as UTF-16, as which two-byte ones
// spell other words than they draw (many fonts number their glyphs as ASCII does, some places on). Kerning and
// positioning split words, so a string's end is a word's only where its neighbour does not carry the word on: one shown
// right after it, or placed where it ends. Where that is, the widths of its font tell; without `widths`, or where those do
// not tell, a string placed on its own is a word on its own.
class ShownStrings {
	private readonly terms: readonly RedactionTerm[]
	private readonly widths: StreamFonts | null
	private readonly fonts = new Map<string, FontStrings>()
	private readonly saved: TextState[] = []
	private state: TextState = { transform: IDENTITY_MATRIX, font: "", size: 0, charSpace: 0, wordSpace: 0, scale: 1, leading: 0, rise: 0 }
	private line: PdfMatrix = IDENTITY_MATRIX
	private moved = false
	// Where the strings since the last move started, and those.
	private start: PdfMatrix = IDENTITY_MATRIX
	private run: Shown[] = []
	// From the last glyph to where the next one goes, in the font size `em`: MuPDF counts character spacing as part of it.
	private gap = 0
	// Width of the font size of the string shown last, or of the one being shown: MuPDF measures the gap before a string in
	// that string's own.
	private em = 0
	private rise = 0
	// The last string, held until the next one tells whether its word goes on.
	private last: { readonly text: string; readonly font: FontStrings; readonly continues: boolean } | null = null

	public constructor(terms: readonly RedactionTerm[], widths: StreamFonts | null) {
		this.terms = terms
		this.widths = widths
	}

	// Follows what sets the font and the position of the strings.
	public follow({ operator, operands }: PdfOperation): void {
		if (!TEXT_STATE.has(operator)) return

		const [first] = operands
		const numbers = operands.flatMap(operand => (operand.kind === "number" ? [operand.value] : []))
		const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = numbers

		switch (operator) {
			case "q":
				this.saved.push(this.state)

				return
			case "Q":
				this.state = this.saved.pop() ?? this.state
				break
			case "cm":
				this.state = { ...this.state, transform: concatMatrix([a, b, c, d, e, f], this.state.transform) }
				break
			case "gs":
				// Its dictionary may set a font, of which no name tells.
				if (this.widths === null) this.state = { ...this.state, size: NaN }
				else if (first?.kind === "name" && this.widths.setsFont(first.value))
					this.state = { ...this.state, font: `gs ${first.value}`, size: NaN }

				return
			case "Tf":
				this.state = { ...this.state, font: first?.kind === "name" ? first.value : "", size: a }

				return
			case "Tc":
				this.state = { ...this.state, charSpace: a }

				return
			case "Tw":
				this.state = { ...this.state, wordSpace: a }

				return
			case "Tz":
				this.state = { ...this.state, scale: a / 100 }

				return
			case "TL":
				this.state = { ...this.state, leading: a }

				return
			case "Ts":
				this.state = { ...this.state, rise: a }

				return
			case "BT":
				this.line = IDENTITY_MATRIX
				break
			case "Td":
			case "TD":
				if (operator === "TD") this.state = { ...this.state, leading: -b }

				this.line = concatMatrix([1, 0, 0, 1, a, b], this.line)
				break
			case "Tm":
				this.line = [a, b, c, d, e, f]
				break
			default:
				// T*
				this.nextLine()
		}

		this.moved = true
	}

	// Takes the strings of a text-showing operation.
	public show({ operator, operands }: PdfOperation, strings: readonly Uint8Array[]): void {
		if (operator !== "Tj" && operator !== "TJ") {
			const [wordSpace, charSpace] = operands

			this.nextLine()

			if (operator === '"' && wordSpace?.kind === "number" && charSpace?.kind === "number")
				this.state = { ...this.state, wordSpace: wordSpace.value, charSpace: charSpace.value }
		}

		const { state } = this
		const em = state.size * state.scale

		if (this.gap !== 0 && !Object.is(em, this.em)) this.gap *= this.em / em

		// Turned round.
		if (this.em * em < 0) this.endWord()

		this.em = em

		if (this.moved) this.arrive()

		// Raised or lowered to another line.
		if (Math.abs(state.rise - this.rise) * this.stretch("height") >= LINE_STEP * Math.abs(state.size)) this.endWord()

		this.rise = state.rise

		const stretch = this.stretch("width")
		// The kerning before each string, and after the last.
		const kernings = [0]

		if (operator === "TJ") {
			for (const item of operands.flatMap(operand => (operand.kind === "array" ? operand.items : [operand]))) {
				if (item.kind === "string") kernings.push(0)
				else if (item.kind === "number") kernings.push((kernings.pop() ?? 0) - item.value / 1000)
			}

			this.run.push({ state, string: null, kerning: kernings.reduce((sum, kerning) => sum + kerning, 0) })
		}

		let font = this.fonts.get(state.font)

		if (font === undefined) {
			font = { texts: [], coded: false }
			this.fonts.set(state.font, font)
		}

		for (const [index, string] of strings.entries()) {
			this.gap += kernings[index] ?? 0

			if (string.length === 0) continue

			const gap = this.gap * stretch

			if (!(gap < WORD_GAP && gap > -LINE_STEP)) this.endWord()

			font.coded ||= isCoded(string)
			this.run.push({ state, string, kerning: 0 })
			this.add(pdfTextString(string), font)
			this.gap = state.charSpace === 0 ? 0 : state.charSpace / state.size
		}

		this.gap += kernings[strings.length] ?? 0
	}

	// The first term in them.
	public finish(): RedactionTerm | null {
		this.endWord()

		let long: readonly RedactionTerm[] | null = null

		for (const { texts, coded } of this.fonts.values()) {
			if (coded) long ??= this.terms.filter(term => searchForm(term.text, term.matchCase).length >= MIN_CODED_TERM)

			const terms = coded ? (long ?? []) : this.terms
			const found = terms.length === 0 ? null : matchedTerm(texts.join(SEPARATOR), terms)

			if (found !== null) return found
		}

		return null
	}

	// The first string after a move.
	private arrive(): void {
		const place = concatMatrix(this.line, this.state.transform)
		const before = this.start
		const { run } = this

		this.moved = false
		this.start = place
		this.run = []
		this.gap = this.last !== null && isWordBefore(this.last.text, this.last.text.length) ? this.gapFrom(before, run) : Infinity
	}

	// The gap from the strings shown since the last move to where the next one starts, which no word crosses where that is
	// off the line, over the last string or not known.
	private gapFrom(before: PdfMatrix, run: readonly Shown[]): number {
		const back = invertMatrix(before)
		const last = run.at(-1)

		if (this.widths === null || back === null || last === undefined) return Infinity

		const [a, b, , , e, f] = this.start
		const [x, y] = transformPoint(back, e, f)
		const [was, now] = [Math.hypot(before[0], before[1]), Math.hypot(a, b)]
		// How much larger the unit of the last string's space is drawn than the next one's.
		const larger = was / now
		const { size, scale } = last.state

		if (!(
			Math.abs(y) <= SAME_LINE * Math.min(Math.abs(size), Math.abs(this.state.size) / larger) &&
			before[0] * a + before[1] * b >= SAME_DIRECTION * was * now
		))
			return Infinity

		const moved = ((x - this.widths.advance(run)) / this.em) * larger

		// By the smaller of the two sizes as well: a small string is soon drawn over.
		const over = WORD_GAP * Math.min(1, Math.abs((size * scale) / this.em) * larger)

		return moved * this.stretch("width") > -over ? this.gap * larger + moved : Infinity
	}

	// How much larger the width or height of a font size is drawn than the mean of the two, in which MuPDF measures.
	private stretch(side: "width" | "height"): number {
		const [a, b, c, d] = this.start
		const { scale } = this.state

		return (side === "width" ? Math.hypot(a, b) * Math.abs(scale) : Math.hypot(c, d)) / Math.sqrt(Math.abs((a * d - b * c) * scale))
	}

	private nextLine(): void {
		this.endWord()
		this.line = concatMatrix([1, 0, 0, 1, 0, -this.state.leading], this.line)
		this.moved = true
	}

	// What follows is apart from what was shown so far.
	private endWord(): void {
		this.release(false)
	}

	private add(text: string, font: FontStrings): void {
		const continues = this.last !== null && isWordBefore(this.last.text, this.last.text.length)

		this.release(isWordAfter(text, 0))
		this.last = { text, font, continues }
	}

	private release(goesOn: boolean): void {
		if (this.last === null) return

		const { text, font, continues } = this.last

		font.texts.push(`${continues ? WORD_GOES_ON : ""}${text}${goesOn ? WORD_GOES_ON : ""}`)
		this.last = null
	}
}

// The names of an operation a person chose: a custom tag, and the names in its property list. A name in place of the
// list is that of a resource.
function chosenNames({ operator, operands }: PdfOperation): string[] {
	if (!MARKED_CONTENT.has(operator)) return []

	const [tag, properties] = operands
	const names: string[] = []
	const collect = (operand: PdfOperand): void => {
		if (operand.kind === "name") names.push(operand.value)
		else if (operand.kind === "array") operand.items.forEach(collect)
		else if (operand.kind === "dict") for (const [key, value] of operand.entries) if (!NAMED_PROPERTIES.has(key)) collect(value)
	}

	if (tag?.kind === "name" && isCustomStructureType(tag.value) && !CONTENT_TAGS.has(tag.value)) names.push(tag.value)
	if (properties?.kind === "dict") collect(properties)

	return names
}

// The first term in the strings, chosen names and comments of a content stream. Operators, numbers, resource names,
// standard tags and property keys are no text. What its glyph codes draw only their font tells: pageText and
// termInAppearances search that. Bytes skipped as an inline image's up to an end that is a guess may be any of it.
function termInContent(bytes: Uint8Array, terms: readonly RedactionTerm[], fonts: StreamFonts | null): RedactionTerm | null {
	const text = new TermBatch(terms)
	const shown = new ShownStrings(terms, fonts)
	let strings: Uint8Array[] = []
	const listener = {
		string: (string: Uint8Array) => {
			strings.push(string)
		},
		comment: (comment: Uint8Array) => {
			text.add(comment)
		}
	}

	for (const operation of contentOperations(bytes, listener)) {
		const { operator } = operation

		if (TEXT_SHOW.has(operator)) {
			shown.show(operation, strings)
		} else if (operator === "BI") {
			// Its only string is its palette.
			if (operation.unsure === true) {
				const skipped = bytes.subarray(operation.start, operation.end)

				text.read(streamReadings(skipped))
				// Without the "BI", which would have it skipped again.
				for (const string of contentStrings(skipped.subarray(2))) text.add(string)
			}
		} else {
			shown.follow(operation)

			for (const string of strings) text.add(string)
			for (const name of chosenNames(operation)) text.add(nameBytes(name))
		}

		if (strings.length > 0) strings = []
		if (text.found !== null) break
	}

	return text.finish() ?? shown.finish()
}

// The first term in bytes that can be anything: in any reading of them, or in a string they write in PDF syntax.
function termInBytes(bytes: Uint8Array, terms: readonly RedactionTerm[]): RedactionTerm | null {
	for (const reading of streamReadings(bytes)) {
		const term = matchedTerm(reading, terms)

		if (term !== null) return term
	}

	for (const string of contentStrings(bytes)) {
		const term = matchedTerm(pdfTextString(string), terms)

		if (term !== null) return term
	}

	return null
}

// The first term in the text of a stream, or null. A stream that cannot be decoded, or that a font names as its
// character map and is none, is searched as bytes. `outer`: the resources of a stream without its own, when known.
export function termInStream(
	mupdf: MupdfModule,
	stream: Mupdf.PDFObject,
	kind: StreamKind,
	terms: readonly RedactionTerm[],
	outer: Mupdf.PDFObject | null = null
): RedactionTerm | null {
	if (terms.length === 0 || kind === "binary") return null

	let buffer: Mupdf.Buffer
	let decoded = true

	try {
		buffer = stream.readStream()
	} catch {
		buffer = stream.readRawStream()
		decoded = false
	}

	// The bytes are a view of the heap. Freed at once: a loop over objects never yields to the finalizers.
	try {
		const bytes = buffer.asUint8Array()

		if (decoded && kind === "content") {
			const found = termInContent(bytes, terms, null)
			const own = stream.get("Resources")
			const resources = own.isDictionary() ? own : outer

			// Only a word's ends are measured, and only here: next to no stream holds a term.
			if (found === null || resources?.isDictionary() !== true || !terms.some(term => term.wholeWord)) return found

			return termInContent(bytes, terms, new StreamFonts(mupdf, resources))
		}

		if (decoded && kind === "cmap" && latin1Text(bytes).includes("begincmap")) return null

		return termInBytes(bytes, terms)
	} finally {
		buffer.destroy()
	}
}

// ——— Appearances ———

// The optional content groups and memberships written in an object, itself included.
function layersIn(document: Mupdf.PDFDocument, number: number): { readonly layer: Mupdf.PDFObject; readonly type: string }[] {
	const layers: { readonly layer: Mupdf.PDFObject; readonly type: string }[] = []
	const visit = (object: Mupdf.PDFObject, depth: number): void => {
		if (depth > MAX_DEPTH || !(object.isDictionary() || object.isArray())) return

		const type = object.isDictionary() ? object.get("Type").asName() : ""

		if (type === "OCG" || type === "OCMD") layers.push({ layer: object, type })

		object.forEach(value => {
			if (!value.isIndirect()) visit(value, depth + 1)
		})
	}

	visit(document.newIndirect(number).resolve(), 0)

	return layers
}

// The numbers of the objects with some.
export function layerHolders(document: Mupdf.PDFDocument): number[] {
	const holders: number[] = []

	for (let number = 1; number < document.countObjects(); number++) if (layersIn(document, number).length > 0) holders.push(number)

	return holders
}

// Makes all optional content visible until the returned function is called: every group and membership becomes a plain
// dictionary (a group's list can be ON while a membership expression still hides content).
export function showAllLayers(document: Mupdf.PDFDocument, holders: readonly number[] = layerHolders(document)): () => void {
	const layers = holders.flatMap(number => layersIn(document, number))

	for (const { layer } of layers) layer.put("Type", document.newName("Visible"))

	return () => {
		for (const { layer, type } of layers) layer.put("Type", document.newName(type))
	}
}

// Annotation flags that keep an annotation off the screen: invisible, hidden, no view.
export const HIDDEN_FLAGS = 1 | 2 | 32

function drawnText(annotation: Mupdf.PDFAnnotation): string {
	const list = annotation.toDisplayList()

	try {
		return structuredText(list.toStructuredText("")).text
	} finally {
		list.destroy()
	}
}

// The first term in the text any appearance of an annotation or widget draws, read through its fonts. MuPDF draws only
// the current state of a visible annotation: the others are shown for the time of reading them.
export function termInAppearances(annotation: Mupdf.PDFAnnotation, terms: readonly RedactionTerm[]): RedactionTerm | null {
	const object = annotation.getObject()
	const streams = appearanceStreams(object)

	if (terms.length === 0 || streams.length === 0) return null

	const visible = (object.get("F").asNumber() & HIDDEN_FLAGS) === 0 && object.get("OC").isNull()

	if (streams.length === 1 && visible && object.get("AP", "N").isStream()) return matchedTerm(drawnText(annotation), terms)

	const appearances = object.get("AP")
	const flags = object.get("F")
	const layer = object.get("OC")

	try {
		if (!flags.isNull()) object.put("F", 0)
		if (!layer.isNull()) object.delete("OC")

		for (const stream of streams) {
			object.put("AP", { N: stream })

			const term = matchedTerm(drawnText(annotation), terms)

			if (term !== null) return term
		}
	} finally {
		object.put("AP", appearances)

		if (!flags.isNull()) object.put("F", flags)
		if (!layer.isNull()) object.put("OC", layer)
	}

	return null
}
