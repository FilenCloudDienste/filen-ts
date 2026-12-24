import { type DocxParagraphStyle, PARAGRAPH_STYLE_NAMES } from "../../docx/edit/commands/base"
import type { MacroBridgeClient } from "../bridge/client"
import { MACRO_DOCX_READ_CHARS, type MacroParagraphPatch, type MacroRunInit, type MacroRunPatch } from "../bridge/protocol"
import { sanitizeDisplay } from "../display"
import type { MacroConstValue, MacroModuleCode } from "../lang/bytecode"
import {
	bindArgs,
	chargeBuilt,
	longArg,
	numberArg,
	optionalBoolean,
	optionalLong,
	required,
	TextBuilder,
	textArg,
	type MacroArgs
} from "../lang/builtins/convert"
import { notSupported, raise, terminate } from "../lang/errors"
import { checkStringChars, type MacroLedger, objectCost, stringCost } from "../lang/ledger"
import {
	booleanValue,
	EMPTY,
	FALSE,
	type MacroArgNames,
	type MacroEnumerator,
	type MacroNativeContext,
	type MacroNativeResult,
	type MacroObjectValue,
	type MacroValue,
	NOTHING,
	numberValue,
	sliceText,
	stringValue,
	TRUE
} from "../lang/variant"
import type { MacroNative } from "../lang/vm"
import { MACRO_BRIDGE_LIMITS, MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS } from "../limits"
import {
	booleanArg,
	colorArg,
	createMacroCommonNatives,
	hostError,
	hostProtocolError,
	MACRO_APPLICATION_VERSION,
	MACRO_OPERATING_SYSTEM,
	MacroHostObject,
	noArgs
} from "./common"
import { MACRO_COMMON_INTRINSICS } from "./constants"

// The Word object model, main story only, in the sandbox. Document, Range, Paragraphs,
// Paragraph, Words, Characters, Find (with Replacement), Font, ParagraphFormat, Selection, Documents and Application
// do their own position arithmetic; every document read or change is one primitive bridge call (docx.read,
// docx.replace, docx.format, docx.find) through the client. A proxy holds only positions.
//
// Positions are story positions of the page's text projection: paragraph marks are "\r" and an inline object counts
// as one character. The story always ends with its final paragraph mark, which no edit removes or passes: an edit is
// clamped to end before it, as Word keeps that mark. A character of two code units (a surrogate pair) takes two
// positions, and Len counts two; Characters counts it once and gives it whole, and Delete takes it whole, since the
// page refuses to change half of one.
//
// Ranges are live, as in Word. Every edit the run makes is logged (from, to, inserted length); a Range replays the
// edits made since it last looked when it is used, so a Range held across edits elsewhere still covers its text. A
// Paragraph is always the whole paragraph, with text inserted at its start. The log, the story length and the
// indexes are per run: the user may edit the document between runs, so a Range kept in a module variable from an
// earlier run is refused (error 1004) instead of pointing at whatever text is now at its old positions.
//
// What the model knows about the story, per run, all held on the heap ledger:
// - its length, from the page at run start (else from the run's first read), then kept by the model's own edits.
//   Every read reply must agree (a reply that does not means the page applied an edit differently, so positions could
//   point at the wrong text): the run ends as a protocol violation.
// - the paragraph index (the start of every paragraph), built from one pass over the story when Paragraphs is first
//   used and patched by each edit, so a loop that adds paragraphs never reads the story again.
// - the characters of two code units, kept the same way once Characters or a Delete at an insertion point needs them.
// - the words of the longest range split since the last edit, so Words(i) does not split the story each time.
// - a cache of text read, in aligned chunks; an edit drops the cached text from its start on.
//
// Documented deviations (each raises "Not supported in Filen" rather than doing something else):
// - Formatting is written, never read: Font, ParagraphFormat.Alignment, Style and the Range.Bold shortcuts raise 438
//   when read, since the bridge has no formatting read. Bold and Italic as wdToggle, underline styles other than none
//   and single, automatic colour and alignments other than left, centre, right and justify are not supported. A
//   character format of a collapsed range (formatting for the next typing) does nothing.
// - Find: wildcards, sounds-like, all word forms, backward search, finding by formatting, empty Find text and the ^
//   codes other than ^p, ^t, ^l, ^^ (and ^& in the replacement) are not supported. wdFindContinue goes on past
//   the end of the range or selection and then from the story start, once; wdFindAsk stops. After a ReplaceAll the
//   Range keeps its text, adjusted by the replacements.
// - Selection starts where the page says the caret is (the start of the story when it says nothing), and moving it
//   (Range.Select, TypeText, a Selection.Find) does not move the editor's selection.
// - Text a macro inserts: CR LF and LF become paragraph marks; other control characters but tab and the manual line
//   break (vbVerticalTab) are not supported. Delete with a unit or count is not supported.
// - Tables, fields, headers, footers, footnotes, endnotes, comments, sections, shapes and revisions are scope cuts.

// ---------------------------------------------------------------------------------------------------------------
// Constants

const STORY = "main"

// Text is read in chunks aligned to this many characters, at most READ_CHARS per docx.read, and at most CACHE_CHARS
// are kept between reads (the oldest chunk goes first).
const CHUNK_CHARS = 4096
const READ_CHARS = MACRO_DOCX_READ_CHARS
const CACHE_CHARS = 2 * READ_CHARS
// The longest story the model works on: positions stay Longs.
const MAX_STORY = 2_147_483_647
// Word's longest Find and Replacement text.
const FIND_CHARS = 255
// Word's font sizes (points, in halves) and longest font name.
const MIN_FONT_SIZE = 1
const MAX_FONT_SIZE = 1638
const FONT_NAME_CHARS = 255
// A file name and a codeName the page sends; longer ones are ignored.
const FILE_NAME_CHARS = 255

// Numbers per edit in the log: from, to, inserted length, and 1 when the inserted text ends with a paragraph mark.
const LOG_STRIDE = 4
// Ledger bytes: one edit of the log, a cached chunk's entry, a position (or word bound) while an index (or the word
// list) is built, a position in an index and a find match kept for a ReplaceAll.
const LOG_ENTRY_BYTES = LOG_STRIDE * MACRO_LEDGER_COSTS.variantSlot
const SPAN_BYTES = MACRO_LEDGER_COSTS.objectEntry
const BUILD_START_BYTES = 8
const INDEX_START_BYTES = 4
const MATCH_BYTES = 8
// Word bounds being collected are charged in steps of this many entries.
const WORD_STEP_ELEMENTS = 65_536

const CR = 13
const LF = 10
const TAB = 9
const VT = 11
const SPACE = 32

const BUDGET_MESSAGE = "This macro was stopped: it asked the document for too much"
const STALE_MESSAGE = "This range is from an earlier run of the macro; the document may have changed since"
const DRIFT_MESSAGE = "The document did not change the way the macro expected"

// The values the Word model reads, by name, so the code and the table cannot disagree.
const WD = Object.freeze({
	replaceNone: 0,
	replaceOne: 1,
	replaceAll: 2,
	findStop: 0,
	findContinue: 1,
	findAsk: 2,
	collapseEnd: 0,
	collapseStart: 1,
	alignLeft: 0,
	alignCenter: 1,
	alignRight: 2,
	alignJustify: 3,
	underlineNone: 0,
	underlineSingle: 1,
	toggle: 9_999_998,
	undefined: 9_999_999,
	colorAutomatic: -16_777_216,
	mainTextStory: 1,
	alertsNone: 0,
	alertsMessageBox: -2,
	alertsAll: -1
})

// Built-in paragraph styles by WdBuiltinStyle.
const STYLE_IDS: ReadonlyMap<number, DocxParagraphStyle> = new Map<number, DocxParagraphStyle>([
	[-1, "normal"],
	[-2, "heading1"],
	[-3, "heading2"],
	[-4, "heading3"],
	[-5, "heading4"],
	[-6, "heading5"],
	[-7, "heading6"],
	[-8, "heading7"],
	[-9, "heading8"],
	[-10, "heading9"],
	[-63, "title"],
	[-75, "subtitle"],
	[-181, "quote"]
])

// Built-in paragraph styles by lower-case English name ("heading 1").
const STYLE_NAMES: ReadonlyMap<string, DocxParagraphStyle> = new Map(
	(Object.keys(PARAGRAPH_STYLE_NAMES) as DocxParagraphStyle[]).map(style => [PARAGRAPH_STYLE_NAMES[style], style])
)

const ALIGNMENTS: ReadonlyMap<number, NonNullable<MacroParagraphPatch["alignment"]>> = new Map<
	number,
	NonNullable<MacroParagraphPatch["alignment"]>
>([
	[WD.alignLeft, "left"],
	[WD.alignCenter, "center"],
	[WD.alignRight, "right"],
	[WD.alignJustify, "justify"]
])

// wdAlignParagraphDistribute, JustifyMed, JustifyHi, JustifyLow and ThaiJustify.
const UNSUPPORTED_ALIGNMENTS: ReadonlySet<number> = new Set([4, 5, 7, 8, 9])

type Entry = readonly [name: string, value: number]

const WORD_LONG: readonly Entry[] = [
	["wdReplaceNone", WD.replaceNone],
	["wdReplaceOne", WD.replaceOne],
	["wdReplaceAll", WD.replaceAll],
	["wdFindStop", WD.findStop],
	["wdFindContinue", WD.findContinue],
	["wdFindAsk", WD.findAsk],
	["wdCollapseEnd", WD.collapseEnd],
	["wdCollapseStart", WD.collapseStart],
	["wdAlignParagraphLeft", WD.alignLeft],
	["wdAlignParagraphCenter", WD.alignCenter],
	["wdAlignParagraphRight", WD.alignRight],
	["wdAlignParagraphJustify", WD.alignJustify],
	["wdAlignParagraphDistribute", 4],
	["wdAlignParagraphJustifyMed", 5],
	["wdAlignParagraphJustifyHi", 7],
	["wdAlignParagraphJustifyLow", 8],
	["wdAlignParagraphThaiJustify", 9],
	["wdUnderlineNone", WD.underlineNone],
	["wdUnderlineSingle", WD.underlineSingle],
	["wdUnderlineWords", 2],
	["wdUnderlineDouble", 3],
	["wdUnderlineDotted", 4],
	["wdUnderlineThick", 6],
	["wdToggle", WD.toggle],
	["wdUndefined", WD.undefined],
	["wdColorAutomatic", WD.colorAutomatic],
	["wdColorBlack", 0],
	["wdColorWhite", 0xffffff],
	["wdColorRed", 0x0000ff],
	["wdColorGreen", 0x008000],
	["wdColorBrightGreen", 0x00ff00],
	["wdColorBlue", 0xff0000],
	["wdColorYellow", 0x00ffff],
	["wdColorGray50", 0x808080],
	["wdStyleNormal", -1],
	["wdStyleHeading1", -2],
	["wdStyleHeading2", -3],
	["wdStyleHeading3", -4],
	["wdStyleHeading4", -5],
	["wdStyleHeading5", -6],
	["wdStyleHeading6", -7],
	["wdStyleHeading7", -8],
	["wdStyleHeading8", -9],
	["wdStyleHeading9", -10],
	["wdStyleTitle", -63],
	["wdStyleSubtitle", -75],
	["wdStyleQuote", -181],
	["wdMainTextStory", WD.mainTextStory],
	["wdAlertsNone", WD.alertsNone],
	["wdAlertsMessageBox", WD.alertsMessageBox],
	["wdAlertsAll", WD.alertsAll],
	["wdCharacter", 1],
	["wdWord", 2],
	["wdSentence", 3],
	["wdParagraph", 4],
	["wdLine", 5],
	["wdStory", 6]
]

// The Word host's intrinsics: the common ones and Word's.
export const MACRO_WORD_INTRINSICS: ReadonlyMap<string, MacroConstValue> = new Map<string, MacroConstValue>([
	...MACRO_COMMON_INTRINSICS,
	...WORD_LONG.map(([name, value]): [string, MacroConstValue] => [
		name.toLowerCase(),
		Object.freeze({ type: "number", value, numberType: "long" })
	])
])

// Collections outside the main story: every one is a scope cut.
const LATER_MEMBERS: ReadonlyMap<string, string> = new Map([
	["tables", "Word tables"],
	["cells", "Word tables"],
	["rows", "Word tables"],
	["columns", "Word tables"],
	["fields", "Word fields"],
	["formfields", "Word fields"],
	["sections", "Word sections"],
	["headers", "Word headers and footers"],
	["footers", "Word headers and footers"],
	["headersfooters", "Word headers and footers"],
	["storyranges", "Word stories other than the main text"],
	["footnotes", "Word footnotes"],
	["endnotes", "Word endnotes"],
	["comments", "Word comments"],
	["inlineshapes", "Word shapes"],
	["shapes", "Word shapes"],
	["revisions", "Word revisions"],
	["bookmarks", "Word bookmarks"],
	["styles", "the Styles collection"]
])

// ---------------------------------------------------------------------------------------------------------------
// Helpers

function laterMember(name: string): MacroNativeResult | undefined {
	const what = LATER_MEMBERS.get(name)

	return what === undefined ? undefined : notSupported(what)
}

// A position argument: a Long from 0 (Word's "Value out of range" otherwise).
function positionArg(ctx: MacroNativeContext, value: MacroValue): number {
	const position = longArg(ctx, value)

	return position < 0 ? raise(4608, "Value out of range") : position
}

// The text of source from at, of length characters, as a VBA String holding only its own characters.
function textValue(ctx: MacroNativeContext, source: string, at: number, length: number): MacroValue {
	ctx.allocString(length)
	ctx.chargeSteps(length)

	return stringValue(sliceText(source, at, at + length))
}

// Whether a story position is indexed, by the code units before it: a paragraph start (after a paragraph mark), or
// the end of a character of two code units.
type Boundary = (code: number, previous: number) => boolean

function startsParagraph(code: number): boolean {
	return code === CR
}

function endsPair(code: number, previous: number): boolean {
	return (code & 0xfc00) === 0xdc00 && (previous & 0xfc00) === 0xd800
}

// Every paragraph's start (or every pair's end), ascending. An edit that keeps their count rewrites its own in place
// and moves the ones after it lazily: one pending shift applies to every start from a position on, and the next edit
// moves that position by only the distance between the two edits. A loop that edits paragraph after paragraph
// (forward or backward) then costs O(1) per edit instead of O(paragraphs).
class StoryIndex {
	private starts: Uint32Array
	// starts[from …] are stored without the pending shift by (modulo 2^32, as the array stores them).
	private from: number
	private by = 0
	// A For Each holds this array as its snapshot: the next edit copies it first.
	shared = false

	constructor(starts: Uint32Array) {
		this.starts = starts
		this.from = starts.length
	}

	get length(): number {
		return this.starts.length
	}

	// Start k, or 0 past the last.
	at(k: number): number {
		if (k < 0 || k >= this.starts.length) {
			return 0
		}

		const stored = this.starts[k] ?? 0

		return k >= this.from ? (stored + this.by) >>> 0 : stored
	}

	// The first index whose start is greater than value.
	upperBound(value: number): number {
		let low = 0
		let high = this.starts.length

		while (low < high) {
			const middle = (low + high) >>> 1

			if (this.at(middle) <= value) {
				low = middle + 1
			} else {
				high = middle
			}
		}

		return low
	}

	has(value: number): boolean {
		const k = this.upperBound(value) - 1

		return k >= 0 && this.at(k) === value
	}

	// Sets start k (an edit that keeps the count; never while shared).
	set(k: number, value: number): void {
		this.starts[k] = k >= this.from ? value - this.by : value
	}

	// The entries shift(k, …) passes over (its cost in steps).
	shiftCost(k: number): number {
		return this.by === 0 ? 0 : Math.abs(k - this.from)
	}

	// Moves every start from k on by delta.
	shift(k: number, delta: number): void {
		if (delta === 0) {
			return
		}

		this.move(k)
		this.by += delta
	}

	// A copy no later edit changes, for a For Each: the array itself, copied on the next edit.
	snapshot(): StoryIndex {
		this.move(this.starts.length)
		this.shared = true

		return new StoryIndex(this.starts)
	}

	// The pending shift applied to the starts between from and k, so it starts at k.
	private move(k: number): void {
		const starts = this.starts
		const by = this.by

		if (by !== 0) {
			if (k > this.from) {
				for (let i = this.from; i < k; i++) {
					starts[i] = (starts[i] ?? 0) + by
				}
			} else {
				for (let i = k; i < this.from; i++) {
					starts[i] = (starts[i] ?? 0) - by
				}
			}
		}

		this.from = k

		if (k >= starts.length) {
			this.by = 0
		}
	}
}

function pageName(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= FILE_NAME_CHARS ? value : undefined
}

// Positions of a range after one edit replaced [f, t) with n characters (Word's rules for a range elsewhere): text
// inserted at a range's start is outside it, as is text inserted at a non-collapsed range's end; a collapsed range at
// the insertion point moves past it; a position inside the replaced text moves to its start, an end at its end to
// the end of the new text.
function adjusted(start: number, end: number, f: number, t: number, n: number): readonly [number, number] {
	const delta = n - (t - f)
	const collapsed = start === end
	const s = start < f ? start : start >= t ? start + delta : f
	let e: number

	if (end < f) {
		e = end
	} else if (end === f && t === f) {
		e = collapsed ? end + n : end
	} else if (end >= t) {
		e = end + delta
	} else {
		e = f
	}

	return [s, Math.max(s, e)]
}

// Positions of a paragraph after the same edit: text inserted at its start becomes part of it, unless that text ends
// with a paragraph mark (whole paragraphs put before it).
function adjustedParagraph(start: number, end: number, f: number, t: number, n: number, marked: boolean): readonly [number, number] {
	return f === t && f === start && start < end && !marked ? [start, end + n] : adjusted(start, end, f, t, n)
}

// Word's word breaks: a run of letters, digits and marks (with apostrophes inside), then the spaces after it; any
// other character on its own, then the spaces after it; a paragraph mark, line break or page break on its own; and
// spaces at the start on their own.
const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u

function isWordUnit(text: string, at: number): boolean {
	const code = text.charCodeAt(at)

	if (code < 0x80) {
		return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
	}

	const point = text.codePointAt(at) ?? code

	return WORD_CHAR.test(String.fromCodePoint(point))
}

function unitLength(text: string, at: number): number {
	const code = text.charCodeAt(at)

	return code >= 0xd800 && code <= 0xdbff && at + 1 < text.length ? 2 : 1
}

// The words of source.slice(at, at + count), as start, end pairs from base. The pairs being collected are held on
// the ledger in steps and capped at the per-value array cap (error 7) as they grow, so a story of short words cannot
// build a large list before the cap applies.
function segmentWords(ctx: MacroNativeContext, text: string, at: number, count: number, base: number): Uint32Array {
	const bounds: number[] = []
	const length = at + count
	let held = 0

	ctx.chargeSteps(count)

	try {
		collectWords(ctx, text, at, length, base, bounds, bytes => {
			ctx.ledger.hold(bytes)
			held += bytes
		})
	} finally {
		ctx.ledger.drop(held)
	}

	ctx.allocArray(bounds.length)

	return Uint32Array.from(bounds)
}

function collectWords(
	ctx: MacroNativeContext,
	text: string,
	at: number,
	length: number,
	base: number,
	bounds: number[],
	hold: (bytes: number) => void
): void {
	let charged = 0
	let i = at

	const spaces = (): void => {
		while (i < length && text.charCodeAt(i) === SPACE) {
			i++
		}
	}

	while (i < length) {
		const start = i
		const code = text.charCodeAt(i)

		if (code === CR || code === VT || code === 12) {
			i++
		} else if (code === SPACE) {
			spaces()
		} else if (isWordUnit(text, i)) {
			while (i < length) {
				if (isWordUnit(text, i)) {
					i += unitLength(text, i)
				} else if ((text.charCodeAt(i) === 39 || text.charCodeAt(i) === 0x2019) && i + 1 < length && isWordUnit(text, i + 1)) {
					i++
				} else {
					break
				}
			}

			spaces()
		} else {
			i += unitLength(text, i)
			spaces()
		}

		bounds.push(base + start - at, base + i - at)

		if (bounds.length - charged >= WORD_STEP_ELEMENTS) {
			if (bounds.length > MACRO_HEAP_LIMITS.arrayElements) {
				ctx.allocArray(bounds.length)
			}

			hold((bounds.length - charged) * BUILD_START_BYTES)
			charged = bounds.length
		}
	}
}

// Find text with Word's ^ codes: ^p a paragraph mark, ^t a tab, ^l (or ^11) a manual line break, ^^ a caret.
function findText(ctx: MacroNativeContext, text: string): string {
	if (!text.includes("^")) {
		return text
	}

	return caretCodes(ctx, text, false).parts.join("")
}

interface Replacement {
	// Literal pieces, and undefined for each ^& (the found text).
	readonly parts: readonly (string | undefined)[]
	readonly literal: number
	readonly found: boolean
}

function caretCodes(ctx: MacroNativeContext, text: string, replacement: boolean): Replacement {
	const parts: (string | undefined)[] = []
	let literal = ""
	let literalLength = 0
	let found = false

	ctx.chargeSteps(text.length)

	for (let i = 0; i < text.length; i++) {
		const char = text.charAt(i)

		if (char !== "^") {
			literal += char
			continue
		}

		const code = text.charAt(i + 1)
		let piece: string | undefined

		if (code === "p" || code === "P") {
			piece = "\r"
			i++
		} else if (code === "t" || code === "T") {
			piece = "\t"
			i++
		} else if (code === "l" || code === "L") {
			piece = "\v"
			i++
		} else if (code === "^") {
			piece = "^"
			i++
		} else if (text.startsWith("11", i + 1)) {
			piece = "\v"
			i += 2
		} else if (text.startsWith("13", i + 1)) {
			piece = "\r"
			i += 2
		} else if (code === "&" && replacement) {
			i++
			parts.push(literal)
			literalLength += literal.length
			literal = ""
			parts.push(undefined)
			found = true
			continue
		} else {
			return notSupported(`the Find code ^${code}`)
		}

		literal += piece
	}

	parts.push(literal)
	literalLength += literal.length

	return { parts, literal: literalLength, found }
}

// ---------------------------------------------------------------------------------------------------------------
// The host

interface Span {
	readonly from: number
	readonly text: string
}

// The words of [start, end), as start, end pairs.
interface WordList {
	readonly start: number
	readonly end: number
	readonly bounds: Uint32Array
}

// Bytes one operation holds on the ledger while it runs (WordHost.scoped).
interface Scratch {
	bytes: number
}

class WordHost {
	readonly client: MacroBridgeClient
	readonly application: Application
	readonly document: Document
	readonly documents: Documents
	readonly selection: Selection

	// Per run: what beginRun reset, then what the macro learnt and changed.
	epoch = 0
	private length: number | undefined
	// Edits of this run, LOG_STRIDE numbers each.
	private log: number[] = []
	private index: StoryIndex | undefined
	private pairs: StoryIndex | undefined
	private wordList: WordList | undefined
	private spans: Span[] = []
	private spanChars = 0
	// Find matches the page returned this run, across every Execute and ReplaceAll (capped per run).
	private findResults = 0
	// Bytes this host holds on the ledger (released on the next run, or with endRun).
	private held = 0
	private ledger: MacroLedger | undefined
	// Scratch holds of operations still in progress (see scoped), and how deep the host is in running one.
	private scratch = new Set<Scratch>()
	private inside = 0

	name: string | undefined
	statusBar: string | undefined
	readonly flags = { screenUpdating: true, displayAlerts: WD.alertsAll as number }

	constructor(client: MacroBridgeClient) {
		this.client = client
		this.application = new Application(this)
		this.document = new Document(this)
		this.documents = new Documents(this)
		this.selection = new Selection(this)
	}

	beginRun(init: MacroRunInit, selection: MacroWordSelection | undefined, storyLength: number | undefined): void {
		this.endRun()
		this.epoch++

		// The page's story length saves the run its first, empty read. Every read reply is still checked against it.
		if (storyLength !== undefined && Number.isSafeInteger(storyLength) && storyLength >= 1 && storyLength <= MAX_STORY) {
			this.length = storyLength
		}
		this.name = pageName(init.workbookName)
		this.statusBar = undefined
		this.flags.screenUpdating = true
		this.flags.displayAlerts = WD.alertsAll

		const valid =
			selection !== undefined &&
			Number.isSafeInteger(selection.from) &&
			Number.isSafeInteger(selection.to) &&
			selection.from >= 0 &&
			selection.from <= selection.to &&
			selection.to <= MAX_STORY

		this.selection.restart(this.epoch, valid ? selection.from : 0, valid ? selection.to : 0)
	}

	// Drops what the run learnt (its positions are stale once the user can edit again) and its ledger holds.
	endRun(): void {
		for (const scratch of this.scratch) {
			scratch.bytes = 0
		}

		this.scratch.clear()
		this.ledger?.drop(this.held)
		this.held = 0
		this.length = undefined
		this.log = []
		this.index = undefined
		this.pairs = undefined
		this.wordList = undefined
		this.spans = []
		this.spanChars = 0
		this.findResults = 0
	}

	get edits(): number {
		return this.log.length / LOG_STRIDE
	}

	// The run's edits, LOG_STRIDE numbers each (read-only).
	get editLog(): readonly number[] {
		return this.log
	}

	private hold(ctx: MacroNativeContext, bytes: number): void {
		if (this.inside === 0 && this.scratch.size > 0) {
			this.sweep()
		}

		ctx.ledger.hold(bytes)
		this.ledger = ctx.ledger
		this.held += bytes
	}

	private drop(bytes: number): void {
		const released = Math.min(bytes, this.held)

		this.ledger?.drop(released)
		this.held -= released
	}

	// body's chain (it and every continuation it suspends on) with a scratch hold: bytes an operation holds only
	// while it runs (find matches, a paragraph index being built, a long read's pieces). body releases it when it is
	// done; it is also released when the chain raises (a VBA error the macro may resume past, or a termination), and
	// when the chain is abandoned without raising in it (the VM's charge of a reply raised, so its decode never ran):
	// the VM then enters the host afresh, outside any chain, which the next scoped operation or hold sweeps.
	scoped(body: (scratch: Scratch) => MacroNativeResult): MacroNativeResult {
		if (this.inside === 0 && this.scratch.size > 0) {
			this.sweep()
		}

		const scratch: Scratch = { bytes: 0 }

		this.scratch.add(scratch)

		return this.guard(scratch, () => body(scratch))
	}

	holdScratch(ctx: MacroNativeContext, scratch: Scratch, bytes: number): void {
		this.hold(ctx, bytes)
		scratch.bytes += bytes
	}

	releaseScratch(scratch: Scratch): void {
		this.drop(scratch.bytes)
		scratch.bytes = 0
		this.scratch.delete(scratch)
	}

	private guard(scratch: Scratch, run: () => MacroNativeResult): MacroNativeResult {
		let result: MacroNativeResult

		this.inside++

		try {
			result = run()
		} catch (error) {
			this.releaseScratch(scratch)

			throw error
		} finally {
			this.inside--
		}

		if (result.type !== "suspend" || !this.scratch.has(scratch)) {
			return result
		}

		const { request, decode } = result

		return { type: "suspend", request, decode: reply => this.guard(scratch, () => decode(reply)) }
	}

	// Releases the scratch of chains the VM abandoned. Only outside every chain: while one runs, the others are
	// its own (nested) ones.
	private sweep(): void {
		for (const scratch of this.scratch) {
			this.releaseScratch(scratch)
		}
	}

	requireLength(): number {
		return this.length ?? terminate("internal", "The story length is not known")
	}

	// -----------------------------------------------------------------------------------------------------------
	// Ranges

	range(ctx: MacroNativeContext, start: number, end: number): WordRange {
		ctx.ledger.charge(objectCost(4))

		return new WordRange(this, start, end, this.epoch, this.edits)
	}

	// The whole story, whatever the edits: what the document's Paragraphs, Words and Characters cover.
	story(ctx: MacroNativeContext): WordRange {
		const range = this.range(ctx, 0, this.requireLength())

		range.wholeStory = true

		return range
	}

	// Brings a range up to date with the edits made since it last looked, within the story. Only inside withLength.
	sync(ctx: MacroNativeContext, range: WordRange): void {
		if (range.epoch !== this.epoch) {
			hostError(STALE_MESSAGE)
		}

		const length = this.requireLength()
		const log = this.log
		const edits = this.edits

		if (range.wholeStory) {
			range.start = 0
			range.end = length
			range.synced = edits

			return
		}

		if (range.synced < edits) {
			ctx.chargeSteps(edits - range.synced)

			let start = range.start
			let end = range.end

			for (let i = range.synced * LOG_STRIDE; i < log.length; i += LOG_STRIDE) {
				const f = log[i] ?? 0
				const t = log[i + 1] ?? 0
				const n = log[i + 2] ?? 0

				;[start, end] = range.wholeParagraph
					? adjustedParagraph(start, end, f, t, n, log[i + 3] === 1)
					: adjusted(start, end, f, t, n)
			}

			range.start = start
			range.end = end
			range.synced = edits
		}

		range.start = Math.min(range.start, length)
		range.end = Math.min(Math.max(range.end, range.start), length)

		// Edits may have joined or split the paragraph; one deleted whole stays collapsed. Its run built the index.
		if (range.wholeParagraph && range.start < range.end && this.index !== undefined) {
			;[range.start, range.end] = this.paragraphBounds(this.index, this.paragraphAt(this.index, range.start), length)
		}
	}

	// fn with the story's length: at once when this run knows it (from the page at run start, or a read), else after
	// one empty read.
	withLength(ctx: MacroNativeContext, fn: (length: number) => MacroNativeResult): MacroNativeResult {
		const length = this.length

		if (length !== undefined) {
			return fn(length)
		}

		return this.client.call(ctx, { op: "docx.read", story: STORY, from: 0, to: 0 }, result => {
			this.checkRead(result, 0, 0)

			return fn(this.requireLength())
		})
	}

	// fn with the paragraph index (every paragraph's start), built in one pass over the story the first time.
	withIndex(ctx: MacroNativeContext, fn: (index: StoryIndex) => MacroNativeResult): MacroNativeResult {
		const index = this.index

		if (index !== undefined) {
			return fn(index)
		}

		return this.scoped(scratch =>
			this.buildIndex(ctx, scratch, [0], startsParagraph, built => {
				this.index = built

				return fn(built)
			})
		)
	}

	// fn with the ends of the characters of two code units, built like the paragraph index.
	withPairs(ctx: MacroNativeContext, fn: (pairs: StoryIndex) => MacroNativeResult): MacroNativeResult {
		const pairs = this.pairs

		if (pairs !== undefined) {
			return fn(pairs)
		}

		return this.scoped(scratch =>
			this.buildIndex(ctx, scratch, [], endsPair, built => {
				this.pairs = built

				return fn(built)
			})
		)
	}

	// The positions after which a boundary lies, added to starts in one pass over the story, held on the ledger.
	private buildIndex(
		ctx: MacroNativeContext,
		scratch: Scratch,
		starts: number[],
		boundary: Boundary,
		fn: (index: StoryIndex) => MacroNativeResult
	): MacroNativeResult {
		return this.withLength(ctx, length => {
			let previous = 0

			const consume = (source: string, at: number, from: number, to: number): void => {
				const before = starts.length

				ctx.chargeSteps(to - from)

				for (let i = 0; i < to - from; i++) {
					const position = from + i + 1
					const code = source.charCodeAt(at + i)

					if (boundary(code, previous) && position < length) {
						starts.push(position)
					}

					previous = code
				}

				this.holdScratch(ctx, scratch, (starts.length - before) * BUILD_START_BYTES)
			}

			const finish = (): MacroNativeResult => {
				const bytes = MACRO_LEDGER_COSTS.arrayBase + INDEX_START_BYTES * starts.length

				this.hold(ctx, bytes)

				const built = new StoryIndex(Uint32Array.from(starts))

				this.releaseScratch(scratch)

				return fn(built)
			}

			const scan = (start: number): MacroNativeResult => {
				let from = start

				while (from < length) {
					const to = Math.min(from + READ_CHARS, length)
					const span = this.cached(from, to)

					if (span === undefined) {
						return this.fetch(ctx, from, to, text => {
							this.cache(ctx, from, text)
							consume(text, 0, from, to)

							return scan(to)
						})
					}

					consume(span.text, from - span.from, from, to)
					from = to
				}

				return finish()
			}

			return scan(0)
		})
	}

	// The index of the paragraph that holds position.
	paragraphAt(index: StoryIndex, position: number): number {
		return Math.max(0, index.upperBound(position) - 1)
	}

	paragraphBounds(index: StoryIndex, k: number, length: number): readonly [number, number] {
		return [index.at(k), k + 1 < index.length ? index.at(k + 1) : length]
	}

	// The paragraph index as it is now, for a For Each (later edits do not change it), when this run built it.
	paragraphSnapshot(): StoryIndex | undefined {
		return this.index?.snapshot()
	}

	// The same for the characters of two code units.
	pairSnapshot(): StoryIndex | undefined {
		return this.pairs?.snapshot()
	}

	// [start, end) with a character of two code units it holds half of taken whole.
	wholeCharacters(pairs: StoryIndex, start: number, end: number): readonly [number, number] {
		return start === end ? [start, end] : [pairs.has(start + 1) ? start - 1 : start, pairs.has(end + 1) ? end + 1 : end]
	}

	// -----------------------------------------------------------------------------------------------------------
	// Reads

	// The reply of a docx.read of [from, to): its text. The story's length must be the one this run expects.
	private checkRead(result: unknown, from: number, to: number): string {
		if (typeof result !== "object" || result === null) {
			return hostProtocolError("Invalid read reply")
		}

		const { text, paragraphs, length } = result as { readonly text?: unknown; readonly paragraphs?: unknown; readonly length?: unknown }

		if (
			typeof length !== "number" ||
			!Number.isSafeInteger(length) ||
			length < 1 ||
			length > MAX_STORY ||
			to > length ||
			typeof text !== "string" ||
			text.length !== to - from ||
			!(paragraphs instanceof Uint32Array)
		) {
			return hostProtocolError("Invalid read reply")
		}

		// The story ends with its final paragraph mark.
		if (to === length && to > from && text.charCodeAt(text.length - 1) !== CR) {
			return hostProtocolError("Invalid read reply")
		}

		if (this.length === undefined) {
			this.length = length
		} else if (this.length !== length) {
			return hostProtocolError(DRIFT_MESSAGE)
		}

		return text
	}

	private fetch(ctx: MacroNativeContext, from: number, to: number, fn: (text: string) => MacroNativeResult): MacroNativeResult {
		return this.client.call(ctx, { op: "docx.read", story: STORY, from, to }, result => fn(this.checkRead(result, from, to)))
	}

	private cached(from: number, to: number): Span | undefined {
		for (const span of this.spans) {
			if (span.from <= from && to <= span.from + span.text.length) {
				return span
			}
		}

		return undefined
	}

	// Keeps a read's text, dropping chunks it covers and the oldest past the cache's size.
	private cache(ctx: MacroNativeContext, from: number, text: string): void {
		const length = text.length

		if (length === 0 || length > CACHE_CHARS) {
			return
		}

		this.hold(ctx, stringCost(length) + SPAN_BYTES)

		const end = from + length
		const kept: Span[] = []

		for (const span of this.spans) {
			if (span.from >= from && span.from + span.text.length <= end) {
				this.forget(span)
			} else {
				kept.push(span)
			}
		}

		while (kept.length > 0 && this.spanChars + length > CACHE_CHARS) {
			const oldest = kept.shift()

			if (oldest !== undefined) {
				this.forget(oldest)
			}
		}

		kept.push({ from, text })
		this.spans = kept
		this.spanChars += length
	}

	private forget(span: Span): void {
		this.drop(stringCost(span.text.length) + SPAN_BYTES)
		this.spanChars -= span.text.length
	}

	// fn with the story text of [from, to) as source.slice(at, at + to - from). Reads the chunks around it when it is
	// not cached; text longer than one read is read in pieces and joined (error 7 over the string cap).
	read(ctx: MacroNativeContext, from: number, to: number, fn: (source: string, at: number) => MacroNativeResult): MacroNativeResult {
		if (from >= to) {
			return fn("", 0)
		}

		checkStringChars(to - from)

		const span = this.cached(from, to)

		if (span !== undefined) {
			return fn(span.text, from - span.from)
		}

		const length = this.requireLength()
		const a = from - (from % CHUNK_CHARS)
		const b = Math.min(to + ((CHUNK_CHARS - (to % CHUNK_CHARS)) % CHUNK_CHARS), length)

		if (b - a <= READ_CHARS) {
			return this.fetch(ctx, a, b, text => {
				this.cache(ctx, a, text)

				return fn(text, from - a)
			})
		}

		return this.scoped(scratch => this.readPieces(ctx, scratch, from, to, fn))
	}

	// fn with the words of [from, to), as start, end pairs: at once for the list held, else split from its text.
	words(ctx: MacroNativeContext, from: number, to: number, fn: (bounds: Uint32Array) => MacroNativeResult): MacroNativeResult {
		const list = this.wordList

		if (list !== undefined && list.start === from && list.end === to) {
			return fn(list.bounds)
		}

		return this.read(ctx, from, to, (source, at) => {
			const bounds = segmentWords(ctx, source, at, to - from, from)
			const held = this.wordList

			ctx.ledger.charge(bounds.byteLength)

			// The longest range's, so a loop over the story's words that looks at the words of a part keeps them.
			if (held === undefined || to - from >= held.end - held.start) {
				this.dropWords()
				this.hold(ctx, MACRO_LEDGER_COSTS.arrayBase + bounds.byteLength)
				this.wordList = { start: from, end: to, bounds }
			}

			return fn(bounds)
		})
	}

	private dropWords(): void {
		if (this.wordList !== undefined) {
			this.drop(MACRO_LEDGER_COSTS.arrayBase + this.wordList.bounds.byteLength)
			this.wordList = undefined
		}
	}

	// read of text longer than one read: in pieces, held as scratch until joined.
	private readPieces(
		ctx: MacroNativeContext,
		scratch: Scratch,
		from: number,
		to: number,
		fn: (source: string, at: number) => MacroNativeResult
	): MacroNativeResult {
		const pieces: string[] = []

		const next = (at: number): MacroNativeResult => {
			if (at >= to) {
				chargeBuilt(ctx, to - from)

				const whole = pieces.join("")

				this.releaseScratch(scratch)

				return fn(whole, 0)
			}

			const end = Math.min(at + READ_CHARS, to)

			return this.fetch(ctx, at, end, text => {
				this.holdScratch(ctx, scratch, stringCost(text.length))
				pieces.push(text)

				return next(end)
			})
		}

		return next(from)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Writes

	// An edit's span within the story, never including the final paragraph mark. Only inside withLength.
	clampEdit(from: number, to: number): readonly [number, number] {
		const last = this.requireLength() - 1
		const f = Math.min(from, last)

		return [f, Math.max(f, Math.min(to, last))]
	}

	// Replaces [from, to) with text (clamped, as clampEdit), then done with where the new text starts and its length.
	// The page applies the edit to the run's one transaction; a refusal (protection, view only) is error 1004
	// at this statement.
	replace(
		ctx: MacroNativeContext,
		from: number,
		to: number,
		text: string,
		done: (start: number, length: number) => MacroNativeResult
	): MacroNativeResult {
		const [f, t] = this.clampEdit(from, to)
		const inserted = insertedText(ctx, text)

		if (f === t && inserted.length === 0) {
			return done(f, 0)
		}

		if (this.requireLength() - (t - f) + inserted.length > MAX_STORY) {
			return hostError("The document would be too long")
		}

		return this.client.call(ctx, { op: "docx.replace", story: STORY, from: f, to: t, text: inserted }, () => {
			this.edited(ctx, f, t, inserted)

			return done(f, inserted.length)
		})
	}

	// After the page applied an edit: the length, the log, the indexes and the cache follow it, and the words go.
	private edited(ctx: MacroNativeContext, f: number, t: number, text: string): void {
		const n = text.length
		const delta = n - (t - f)

		this.hold(ctx, LOG_ENTRY_BYTES)
		this.log.push(f, t, n, text.charCodeAt(n - 1) === CR ? 1 : 0)
		this.length = this.requireLength() + delta

		for (const span of this.spans) {
			if (span.from + span.text.length > f) {
				this.forget(span)
			}
		}

		this.spans = this.spans.filter(span => span.from + span.text.length <= f)

		this.dropWords()
		this.index = this.index === undefined ? undefined : this.patched(ctx, this.index, startsParagraph, f, t, text)
		this.pairs = this.pairs === undefined ? undefined : this.patched(ctx, this.pairs, endsPair, f, t, text)
	}

	// index after an edit replaced [f, t) with text: itself, or a new one when the count changes or a loop holds it.
	private patched(ctx: MacroNativeContext, index: StoryIndex, boundary: Boundary, f: number, t: number, text: string): StoryIndex {
		const n = text.length
		const delta = n - (t - f)

		ctx.chargeSteps(n)

		let marks = 0

		for (let i = 0; i < n; i++) {
			if (boundary(text.charCodeAt(i), text.charCodeAt(i - 1))) {
				marks++
			}
		}

		const low = index.upperBound(f)
		const high = index.upperBound(t)

		// The usual edit keeps the count: its own positions are rewritten and the later ones shift lazily.
		if (marks === high - low && !index.shared) {
			ctx.chargeSteps(marks + index.shiftCost(high))

			let k = low

			for (let i = 0; i < n; i++) {
				if (boundary(text.charCodeAt(i), text.charCodeAt(i - 1))) {
					index.set(k++, f + i + 1)
				}
			}

			index.shift(high, delta)

			return index
		}

		const size = low + marks + (index.length - high)

		ctx.chargeSteps(size)

		const bytes = MACRO_LEDGER_COSTS.arrayBase + INDEX_START_BYTES * size

		this.hold(ctx, bytes)

		const next = new Uint32Array(size)

		for (let j = 0; j < low; j++) {
			next[j] = index.at(j)
		}

		let k = low

		for (let i = 0; i < n; i++) {
			if (boundary(text.charCodeAt(i), text.charCodeAt(i - 1))) {
				next[k++] = f + i + 1
			}
		}

		for (let j = high; j < index.length; j++) {
			next[k++] = index.at(j) + delta
		}

		this.drop(MACRO_LEDGER_COSTS.arrayBase + INDEX_START_BYTES * index.length)

		return new StoryIndex(next)
	}

	// Applies run and paragraph formatting to [from, to); text is unchanged. A character format of an empty span does
	// nothing (Word keeps it for the next typing, which a macro's text does not take).
	format(
		ctx: MacroNativeContext,
		range: WordRange,
		run: MacroRunPatch | undefined,
		paragraph: MacroParagraphPatch | undefined
	): MacroNativeResult {
		return this.withLength(ctx, () => {
			this.sync(ctx, range)

			const { start, end } = range

			if (paragraph === undefined && start === end) {
				return EMPTY
			}

			return this.client.call(
				ctx,
				{
					op: "docx.format",
					story: STORY,
					from: start,
					to: end,
					...(run === undefined || start === end ? {} : { run }),
					...(paragraph === undefined ? {} : { paragraph })
				},
				() => EMPTY
			)
		})
	}

	// -----------------------------------------------------------------------------------------------------------
	// Find

	// Matches of text in [from, to) as start, end pairs: at most limit, and whether there are more.
	find(
		ctx: MacroNativeContext,
		query: FindQuery,
		from: number,
		to: number,
		limit: number,
		fn: (matches: Uint32Array, more: boolean) => MacroNativeResult
	): MacroNativeResult {
		if (from >= to) {
			return fn(new Uint32Array(0), false)
		}

		return this.client.call(
			ctx,
			{ op: "docx.find", story: STORY, from, to, text: query.text, matchCase: query.matchCase, wholeWord: query.wholeWord, limit },
			result => {
				if (typeof result !== "object" || result === null) {
					return hostProtocolError("Invalid find reply")
				}

				const { matches, more } = result as { readonly matches?: unknown; readonly more?: unknown }

				if (
					!(matches instanceof Uint32Array) ||
					typeof more !== "boolean" ||
					matches.length % 2 !== 0 ||
					matches.length > 2 * limit
				) {
					return hostProtocolError("Invalid find reply")
				}

				let previous = from

				for (let i = 0; i < matches.length; i += 2) {
					const start = matches[i] ?? 0
					const end = matches[i + 1] ?? 0

					if (start < previous || end <= start || end > to) {
						return hostProtocolError("Invalid find reply")
					}

					previous = end
				}

				if (more && matches.length === 0) {
					return hostProtocolError("Invalid find reply")
				}

				this.findResults += matches.length / 2

				if (this.findResults > MACRO_BRIDGE_LIMITS.findResultsPerRun) {
					return terminate("hostBudget", BUDGET_MESSAGE)
				}

				return fn(matches, more)
			}
		)
	}

	// Every match in [from, to), appended to into (pairs), held on the ledger as scratch.
	findAll(
		ctx: MacroNativeContext,
		query: FindQuery,
		from: number,
		to: number,
		into: number[],
		scratch: Scratch,
		done: () => MacroNativeResult
	): MacroNativeResult {
		const limit = MACRO_BRIDGE_LIMITS.findLimitPerCall

		return this.find(ctx, query, from, to, limit, (matches, more) => {
			this.holdScratch(ctx, scratch, matches.length * MATCH_BYTES)

			for (const position of matches) {
				into.push(position)
			}

			const last = matches[matches.length - 1] ?? from

			return more && last < to ? this.findAll(ctx, query, last, to, into, scratch, done) : done()
		})
	}
}

// Text a macro inserts as the page takes it: CR LF and LF become paragraph marks. Other control characters but tab
// and the manual line break are not supported, so the page inserts exactly these characters and positions stay
// right.
function insertedText(ctx: MacroNativeContext, text: string): string {
	const length = text.length
	let plain = true

	ctx.chargeSteps(length)

	for (let i = 0; i < length; i++) {
		const code = text.charCodeAt(i)

		if (code < SPACE || code === 0x7f) {
			if (code === LF) {
				plain = false
			} else if (code !== CR && code !== TAB && code !== VT) {
				return notSupported("control characters in document text")
			}
		}
	}

	if (plain) {
		return text
	}

	chargeBuilt(ctx, length)

	const builder = new TextBuilder()

	for (let i = 0; i < length; i++) {
		const code = text.charCodeAt(i)

		if (code === LF) {
			if (i === 0 || text.charCodeAt(i - 1) !== CR) {
				builder.code(CR)
			}
		} else {
			builder.code(code)
		}
	}

	return builder.finish()
}

interface FindQuery {
	readonly text: string
	readonly matchCase: boolean
	readonly wholeWord: boolean
}

function sameQuery(a: FindQuery, b: FindQuery | undefined): boolean {
	return a.text === b?.text && a.matchCase === b.matchCase && a.wholeWord === b.wholeWord
}

// ---------------------------------------------------------------------------------------------------------------
// Proxies

abstract class WordObject extends MacroHostObject {
	protected readonly library = "word"
	protected readonly host: WordHost

	constructor(host: WordHost) {
		super()
		this.host = host
	}
}

const RANGE_PARAMS: readonly string[] = ["start", "end"]

// The properties a Let of which replaces the text of the Range they return (`Paragraphs(1).Range = "x"`). A Range's own
// Start and End are numbers.
const DOCUMENT_RANGES: ReadonlySet<string> = new Set(["content", "range", "words", "characters"])
const RANGE_RANGES: ReadonlySet<string> = new Set(["duplicate", "words", "characters"])
// Of the collections Words and Characters.
const TEXT_UNIT_RANGES: ReadonlySet<string> = new Set(["", "item", "first", "last"])

class Application extends WordObject {
	readonly className = "Application"

	protected override returnsRange(name: string): boolean {
		return name === "selection"
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "application":
			case "parent":
				noArgs(args)

				return this
			case "activedocument":
			case "thisdocument":
				noArgs(args)

				return host.document
			case "documents":
				return args.length === 0 ? host.documents : host.documents.member(ctx, "", args, names)
			case "selection":
				noArgs(args)

				return host.selection
			case "name":
				return stringValue("Microsoft Word")
			case "version":
				return stringValue(MACRO_APPLICATION_VERSION)
			case "operatingsystem":
				return stringValue(MACRO_OPERATING_SYSTEM)
			// Identity is never exposed.
			case "username":
			case "userinitials":
			case "useraddress":
			case "path":
			case "startuppath":
				return stringValue("")
			case "statusbar":
				return stringValue(host.statusBar ?? "")
			case "screenupdating":
				return booleanValue(host.flags.screenUpdating)
			case "displayalerts":
				return numberValue(host.flags.displayAlerts, "long")
			case "screenrefresh":
				return EMPTY
			default:
				return laterMember(name) ?? raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		const host = this.host

		noArgs(args)

		switch (name) {
			case "statusbar": {
				// Kept as shown (sanitized and capped): the host holds it outside the heap ledger.
				const text = sanitizeDisplay(textArg(ctx, value), "status")

				host.statusBar = text
				host.client.setStatus(text)

				return EMPTY
			}
			// Accepted as no-ops: the values are kept for reading back.
			case "screenupdating":
				host.flags.screenUpdating = booleanArg(ctx, value)

				return EMPTY
			case "displayalerts":
				host.flags.displayAlerts = alertLevel(ctx, value)

				return EMPTY
			default:
				return raise(438)
		}
	}
}

// The one open document; Open and Add are refused before anything else.
class Documents extends WordObject {
	readonly className = "Documents"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(1, "long")
			case "":
			case "item": {
				const key = required(bindArgs(args, names, ["index"]), 0)

				if (key.type === "string") {
					const name = this.host.name

					return name !== undefined && key.value.toLowerCase() === name.toLowerCase()
						? this.host.document
						: raise(4160, "Bad file name")
				}

				return longArg(ctx, key) === 1 ? this.host.document : raise(5941, "The requested member of the collection does not exist")
			}
			case "application":
				return this.host.application
			case "parent":
				return this.host.application
			default:
				return raise(438)
		}
	}

	enumerate(): MacroEnumerator {
		let done = false

		return {
			next: () => {
				if (done) {
					return undefined
				}

				done = true

				return this.host.document
			},
			visit: fn => {
				fn(this)
			}
		}
	}
}

class Document extends WordObject {
	readonly className = "Document"

	protected override returnsRange(name: string): boolean {
		return DOCUMENT_RANGES.has(name)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "content":
				noArgs(args)

				return host.withLength(ctx, length => host.range(ctx, 0, length))
			case "range": {
				const bound = bindArgs(args, names, RANGE_PARAMS)
				const start = bound[0] === undefined ? undefined : positionArg(ctx, bound[0])
				const end = bound[1] === undefined ? undefined : positionArg(ctx, bound[1])

				return host.withLength(ctx, length => {
					const a = Math.min(start ?? 0, length)
					const b = Math.min(end ?? length, length)

					return host.range(ctx, Math.min(a, b), Math.max(a, b))
				})
			}
			case "paragraphs":
			case "words":
			case "characters":
				return host.withLength(ctx, () => host.story(ctx).member(ctx, name, args, names))
			case "name":
				noArgs(args)

				return stringValue(host.name ?? "")
			// The name without a path.
			case "fullname":
				noArgs(args)

				return stringValue(host.name ?? "")
			case "path":
				return stringValue("")
			case "application":
			case "parent":
				return host.application
			case "storylength":
				return host.withLength(ctx, length => numberValue(length, "long"))
			default:
				return laterMember(name) ?? raise(438)
		}
	}
}

// A live range of the main story.
class WordRange extends WordObject {
	readonly className: string = "Range"
	start: number
	end: number
	epoch: number
	// The edits of its run it has replayed.
	synced: number
	// Always the whole story (a collection of the document), never a span of it.
	wholeStory = false
	// Always the whole paragraph its start is in (a Paragraph's extent).
	wholeParagraph = false
	private findObject: Find | undefined

	constructor(host: WordHost, start: number, end: number, epoch: number, synced: number) {
		super(host)
		this.start = start
		this.end = end
		this.epoch = epoch
		this.synced = synced
	}

	override bytes(): number {
		return objectCost(4)
	}

	visit(fn: (value: MacroValue) => void): void {
		if (this.findObject !== undefined) {
			fn(this.findObject)
		}
	}

	// fn once the range is up to date.
	ready(ctx: MacroNativeContext, fn: (length: number) => MacroNativeResult): MacroNativeResult {
		return this.host.withLength(ctx, length => {
			this.host.sync(ctx, this)

			return fn(length)
		})
	}

	moveTo(start: number, end: number): void {
		this.start = start
		this.end = end
		this.synced = this.host.edits
	}

	protected override returnsRange(name: string): boolean {
		return RANGE_RANGES.has(name)
	}

	copy(ctx: MacroNativeContext): WordRange {
		const range = this.host.range(ctx, this.start, this.end)

		range.wholeStory = this.wholeStory

		return range
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "":
			case "text":
				noArgs(args)

				return this.ready(ctx, () =>
					host.read(ctx, this.start, this.end, (source, at) => textValue(ctx, source, at, this.end - this.start))
				)
			case "start":
				noArgs(args)

				return this.ready(ctx, () => numberValue(this.start, "long"))
			case "end":
				noArgs(args)

				return this.ready(ctx, () => numberValue(this.end, "long"))
			case "storylength":
				return this.ready(ctx, length => numberValue(length, "long"))
			case "storytype":
				return numberValue(WD.mainTextStory, "long")
			case "font":
				noArgs(args)
				ctx.ledger.charge(objectCost(1))

				return new Font(host, this)
			case "paragraphformat":
				noArgs(args)
				ctx.ledger.charge(objectCost(1))

				return new ParagraphFormat(host, this)
			case "find":
				noArgs(args)

				if (this.findObject === undefined) {
					ctx.ledger.charge(Find.BYTES)
					this.findObject = new Find(host, this)
				}

				return this.findObject
			case "style":
			case "bold":
			case "italic":
			case "underline":
				return notSupported("reading formatting")
			case "paragraphs":
				return host.withIndex(ctx, () => {
					this.host.sync(ctx, this)
					ctx.ledger.charge(objectCost(1))

					const paragraphs = new Paragraphs(host, this.copy(ctx))

					return args.length === 0 ? paragraphs : paragraphs.member(ctx, "", args, names)
				})
			case "characters":
				return host.withPairs(ctx, () => {
					host.sync(ctx, this)
					ctx.ledger.charge(objectCost(1))

					const characters = new Characters(host, this.copy(ctx))

					return args.length === 0 ? characters : characters.member(ctx, "", args, names)
				})
			case "words":
				return this.ready(ctx, () =>
					Words.of(ctx, host, this.copy(ctx), words => (args.length === 0 ? words : words.member(ctx, "", args, names)))
				)
			case "insertbefore":
				return this.insert(ctx, textArg(ctx, required(bindArgs(args, names, ["text"]), 0)), true)
			case "insertafter":
				return this.insert(ctx, textArg(ctx, required(bindArgs(args, names, ["text"]), 0)), false)
			case "insertparagraphbefore":
				noArgs(args)

				return this.insert(ctx, "\r", true)
			case "insertparagraphafter":
				noArgs(args)

				return this.insert(ctx, "\r", false)
			case "insertparagraph":
				noArgs(args)

				return this.setText(ctx, "\r")
			case "delete":
				return this.delete(ctx, args)
			case "collapse": {
				const direction = optionalLong(ctx, bindArgs(args, names, ["direction"])[0], WD.collapseStart)

				if (direction !== WD.collapseStart && direction !== WD.collapseEnd) {
					return raise(5)
				}

				return this.ready(ctx, () => {
					const at = direction === WD.collapseStart ? this.start : this.end

					this.moveTo(at, at)

					return EMPTY
				})
			}
			case "setrange": {
				const bound = bindArgs(args, names, RANGE_PARAMS)
				const start = positionArg(ctx, required(bound, 0))
				const end = positionArg(ctx, required(bound, 1))

				return this.ready(ctx, length => {
					const a = Math.min(start, length)
					const b = Math.min(end, length)

					this.moveTo(Math.min(a, b), Math.max(a, b))

					return EMPTY
				})
			}
			case "inrange":
			case "isequal": {
				const other = required(bindArgs(args, names, ["range"]), 0)

				if (!(other instanceof WordRange)) {
					return raise(13)
				}

				return this.ready(ctx, () => {
					host.sync(ctx, other)

					return booleanValue(
						name === "inrange"
							? other.start <= this.start && this.end <= other.end
							: other.start === this.start && other.end === this.end
					)
				})
			}
			case "duplicate":
				noArgs(args)

				return this.ready(ctx, () => this.copy(ctx))
			case "select":
				noArgs(args)

				return this.ready(ctx, () => {
					host.selection.moveTo(this.start, this.end)

					return EMPTY
				})
			case "document":
				return host.document
			case "application":
				return host.application
			case "parent":
				return host.document
			default:
				return laterMember(name) ?? raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "":
			case "text":
				return this.setText(ctx, textArg(ctx, value))
			case "start":
			case "end": {
				const position = positionArg(ctx, value)

				return this.ready(ctx, length => {
					const at = Math.min(position, length)

					if (name === "start") {
						this.moveTo(at, Math.max(at, this.end))
					} else {
						this.moveTo(Math.min(at, this.start), at)
					}

					return EMPTY
				})
			}
			case "style":
				return this.host.format(ctx, this, undefined, { style: styleArg(ctx, value) })
			case "bold":
			case "italic":
			case "underline":
				return fontPut(ctx, this.host, this, name, value)
			default:
				return raise(438)
		}
	}

	// Range.Text = text: the range becomes the new text.
	setText(ctx: MacroNativeContext, text: string): MacroNativeResult {
		return this.ready(ctx, () =>
			this.host.replace(ctx, this.start, this.end, text, (start, length) => {
				this.moveTo(start, start + length)

				return EMPTY
			})
		)
	}

	// InsertBefore and InsertAfter: the range grows to include the new text.
	private insert(ctx: MacroNativeContext, text: string, before: boolean): MacroNativeResult {
		return this.ready(ctx, () => {
			const at = before ? this.start : this.end

			return this.host.replace(ctx, at, at, text, (start, length) => {
				this.host.sync(ctx, this)

				if (before) {
					this.moveTo(start, Math.max(this.end, start + length))
				} else {
					this.moveTo(Math.min(this.start, start), Math.max(this.end, start + length))
				}

				return EMPTY
			})
		})
	}

	// Delete: the range's text, or the character after a collapsed range; the number of characters deleted.
	private delete(ctx: MacroNativeContext, args: readonly MacroValue[]): MacroNativeResult {
		if (args.length > 0) {
			return notSupported("Delete with a unit or count")
		}

		const host = this.host
		const remove = (start: number, end: number): MacroNativeResult => {
			const [from, to] = host.clampEdit(start, end)

			return host.replace(ctx, from, to, "", at => {
				this.moveTo(at, at)

				return numberValue(to > from ? 1 : 0, "long")
			})
		}

		return this.ready(ctx, () =>
			this.start === this.end
				? host.withPairs(ctx, pairs => remove(...host.wholeCharacters(pairs, this.start, this.start + 1)))
				: remove(this.start, this.end)
		)
	}
}

// The insertion point and selection of the editor at run start; moves only in the sandbox.
class Selection extends WordRange {
	override readonly className = "Selection"

	constructor(host: WordHost) {
		super(host, 0, 0, 0, 0)
	}

	protected override returnsRange(name: string): boolean {
		return name === "range" || super.returnsRange(name)
	}

	restart(epoch: number, start: number, end: number): void {
		this.epoch = epoch
		this.start = start
		this.end = end
		this.synced = 0
	}

	protected override get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "range":
				noArgs(args)

				return this.ready(ctx, () => this.copy(ctx))
			case "typetext":
				return this.typeText(ctx, textArg(ctx, required(bindArgs(args, names, ["text"]), 0)))
			case "typeparagraph":
				noArgs(args)

				return this.typeText(ctx, "\r")
			default:
				return super.get(ctx, name, args, names)
		}
	}

	// TypeText replaces the selection and leaves the insertion point after the new text.
	private typeText(ctx: MacroNativeContext, text: string): MacroNativeResult {
		return this.ready(ctx, () =>
			this.host.replace(ctx, this.start, this.end, text, (start, length) => {
				this.moveTo(start + length, start + length)

				return EMPTY
			})
		)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting

function styleArg(ctx: MacroNativeContext, value: MacroValue): string {
	let style: DocxParagraphStyle | undefined

	if (value.type === "string") {
		ctx.chargeSteps(value.value.length)
		style = STYLE_NAMES.get(value.value.trim().toLowerCase())
	} else {
		style = STYLE_IDS.get(longArg(ctx, value))
	}

	return style === undefined ? raise(5941, "The requested member of the collection does not exist") : PARAGRAPH_STYLE_NAMES[style]
}

// A Bold or Italic value: True or False (wdToggle needs the current format, which is never read).
function onOff(ctx: MacroNativeContext, value: MacroValue): boolean {
	if (value.type === "number" && value.value === WD.toggle) {
		return notSupported("wdToggle")
	}

	return booleanArg(ctx, value)
}

function fontPut(ctx: MacroNativeContext, host: WordHost, range: WordRange, name: string, value: MacroValue): MacroNativeResult {
	let run: MacroRunPatch

	switch (name) {
		case "bold":
			run = { bold: onOff(ctx, value) }
			break
		case "italic":
			run = { italic: onOff(ctx, value) }
			break
		case "underline": {
			if (value.type === "boolean") {
				run = { underline: value.value }
				break
			}

			const code = longArg(ctx, value)

			if (code !== WD.underlineNone && code !== WD.underlineSingle && code !== -1) {
				return notSupported("this underline style")
			}

			run = { underline: code !== WD.underlineNone }
			break
		}
		case "size": {
			const size = Math.round(numberArg(ctx, value) * 2) / 2

			if (!(size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE)) {
				return raise(4608, "Value out of range")
			}

			run = { size }
			break
		}
		case "name": {
			const font = textArg(ctx, value)

			ctx.chargeSteps(font.length)

			for (let i = 0; i < font.length; i++) {
				if (font.charCodeAt(i) < SPACE) {
					return raise(5)
				}
			}

			if (font.length === 0 || font.length > FONT_NAME_CHARS) {
				return raise(5)
			}

			run = { font }
			break
		}
		case "color":
			if (value.type === "number" && value.value === WD.colorAutomatic) {
				return notSupported("automatic font colour")
			}

			run = { color: colorArg(ctx, value) }
			break
		default:
			return raise(438)
	}

	return host.format(ctx, range, run, undefined)
}

class Font extends WordObject {
	readonly className = "Font"
	private readonly range: WordRange

	constructor(host: WordHost, range: WordRange) {
		super(host)
		this.range = range
	}

	protected get(_ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "application":
				return this.host.application
			case "parent":
				return this.range
			case "bold":
			case "italic":
			case "underline":
			case "size":
			case "name":
			case "color":
				return notSupported("reading formatting")
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		return fontPut(ctx, this.host, this.range, name, value)
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}
}

function alignmentArg(ctx: MacroNativeContext, value: MacroValue): NonNullable<MacroParagraphPatch["alignment"]> {
	const code = longArg(ctx, value)
	const alignment = ALIGNMENTS.get(code)

	if (alignment !== undefined) {
		return alignment
	}

	return UNSUPPORTED_ALIGNMENTS.has(code) ? notSupported("this paragraph alignment") : raise(5)
}

// ParagraphFormat of a range, and the same members of a Paragraph.
function paragraphFormatPut(ctx: MacroNativeContext, host: WordHost, range: WordRange, name: string, value: MacroValue): MacroNativeResult {
	switch (name) {
		case "alignment":
			return host.format(ctx, range, undefined, { alignment: alignmentArg(ctx, value) })
		case "style":
			return host.format(ctx, range, undefined, { style: styleArg(ctx, value) })
		default:
			return raise(438)
	}
}

class ParagraphFormat extends WordObject {
	readonly className = "ParagraphFormat"
	private readonly range: WordRange

	constructor(host: WordHost, range: WordRange) {
		super(host)
		this.range = range
	}

	protected get(_ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "application":
				return this.host.application
			case "parent":
				return this.range
			case "alignment":
			case "style":
				return notSupported("reading formatting")
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		return paragraphFormatPut(ctx, this.host, this.range, name, value)
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Paragraphs, Words and Characters

const ITEM_PARAMS: readonly string[] = ["index"]

function itemIndex(ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames, count: number): number {
	const index = longArg(ctx, required(bindArgs(args, names, ITEM_PARAMS), 0))

	return index >= 1 && index <= count ? index - 1 : raise(5941, "The requested member of the collection does not exist")
}

// The paragraphs a range touches (the one holding it when it is collapsed), live: they follow the index, which every
// edit of the run patches.
class Paragraphs extends WordObject {
	readonly className = "Paragraphs"
	private readonly range: WordRange

	constructor(host: WordHost, range: WordRange) {
		super(host)
		this.range = range
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}

	// The first and last paragraph index, with the index.
	private span(ctx: MacroNativeContext, fn: (index: StoryIndex, first: number, last: number) => MacroNativeResult): MacroNativeResult {
		const host = this.host

		return host.withIndex(ctx, index => {
			host.sync(ctx, this.range)

			const { start, end } = this.range
			const first = host.paragraphAt(index, start)
			const last = end > start ? host.paragraphAt(index, end - 1) : first

			return fn(index, first, last)
		})
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "count":
				noArgs(args)

				return this.span(ctx, (_index, first, last) => numberValue(last - first + 1, "long"))
			case "":
			case "item":
				return this.span(ctx, (index, first, last) =>
					currentParagraph(ctx, host, index, first + itemIndex(ctx, args, names, last - first + 1))
				)
			case "first":
				noArgs(args)

				return this.span(ctx, (index, first) => currentParagraph(ctx, host, index, first))
			case "last":
				noArgs(args)

				return this.span(ctx, (index, _first, last) => currentParagraph(ctx, host, index, last))
			case "add":
				return this.add(ctx, bindArgs(args, names, ["range"]))
			case "application":
				return host.application
			case "parent":
				return host.document
			default:
				return raise(438)
		}
	}

	// Paragraphs.Add([Range]): a paragraph mark before the range given, else after the collection's last paragraph
	// (before the final mark when that is the story's last); the new paragraph.
	private add(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const host = this.host
		const target = args[0]

		if (target !== undefined && !(target instanceof WordRange)) {
			return raise(13)
		}

		return this.span(ctx, (index, _first, last) => {
			let at: number

			if (target === undefined) {
				at = host.paragraphBounds(index, last, host.requireLength())[1]
			} else {
				host.sync(ctx, target)
				at = target.start
			}

			// The new mark ends the paragraph it lands in: an empty one when that is a paragraph start, else (before the
			// story's final mark) the paragraph after it is the new, empty one.
			return host.replace(ctx, at, at, "\r", start =>
				host.withIndex(ctx, patched =>
					currentParagraph(ctx, host, patched, host.paragraphAt(patched, start < at ? start + 1 : start))
				)
			)
		})
	}

	// The paragraphs as they are when the loop starts; each one then follows the loop's own edits.
	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const host = this.host
		if (this.range.epoch !== host.epoch) {
			return hostError(STALE_MESSAGE)
		}

		const index = host.paragraphSnapshot()

		if (index === undefined) {
			return hostError(STALE_MESSAGE)
		}

		host.sync(ctx, this.range)

		const cursor = new ParagraphCursor(host, index, this.range.start, this.range.end)

		return {
			next: () => cursor.next(ctx),
			visit: fn => {
				fn(this)
			}
		}
	}
}

// A For Each over the paragraphs: the paragraph starts when the loop began, and where they are now. While every edit
// since lay wholly before the next unvisited paragraph (the usual loop edits the paragraph it was handed, or earlier
// ones) or wholly past the loop's last paragraph, all unvisited starts moved by the same distance: one position
// follows them, and each paragraph costs O(1) however many edits the loop made. An edit inside the unvisited part
// pins the map just before it: paragraphs then replay the log from the pin (as any range does), and the pin moves on
// once the loop has passed every such edit.
class ParagraphCursor {
	private readonly host: WordHost
	private readonly index: StoryIndex
	private readonly epoch: number
	// The story's length when the loop began, the last paragraph and the end of the loop's paragraphs, all then.
	private readonly length: number
	private readonly last: number
	private readonly regionEnd: number
	private k: number
	// A start of the snapshot at or before the next unvisited paragraph, and where it is after the first `seen`
	// edits: every snapshot position from base on is then position - base + pos.
	private base: number
	private pos: number
	private seen: number

	constructor(host: WordHost, index: StoryIndex, start: number, end: number) {
		this.host = host
		this.index = index
		this.epoch = host.epoch
		this.length = host.requireLength()
		this.k = host.paragraphAt(index, start)
		this.last = end > start ? host.paragraphAt(index, end - 1) : this.k
		this.regionEnd = host.paragraphBounds(index, this.last, this.length)[1]
		this.base = host.paragraphBounds(index, this.k, this.length)[0]
		this.pos = this.base
		this.seen = host.edits
	}

	next(ctx: MacroNativeContext): Paragraph | undefined {
		const host = this.host

		if (host.epoch !== this.epoch) {
			return hostError(STALE_MESSAGE)
		}

		if (this.k > this.last) {
			return undefined
		}

		const [start, end] = host.paragraphBounds(this.index, this.k++, this.length)
		const synced = this.follow(ctx, start)
		const from = start - this.base + this.pos
		const to = end - this.base + this.pos

		// Followed to the last edit: the next paragraph starts where this one ends.
		if (synced === host.edits) {
			this.base = end
			this.pos = to
		}

		return paragraph(ctx, host, from, to, synced)
	}

	// Moves base to start (a later snapshot start), following the edits since seen while they keep every position
	// from start to the loop's end moving as one; stops before the first edit that does not. The edits followed.
	private follow(ctx: MacroNativeContext, start: number): number {
		const log = this.host.editLog
		let pos = start - this.base + this.pos
		let end = this.regionEnd - this.base + this.pos
		let i = this.seen * LOG_STRIDE

		for (; i < log.length; i += LOG_STRIDE) {
			const f = log[i] ?? 0
			const t = log[i + 1] ?? 0
			const delta = (log[i + 2] ?? 0) - (t - f)

			// Wholly before: everything from pos on moves by delta (an insertion at pos lands before it, as a range's
			// start would have it).
			if (t <= pos) {
				pos += delta
				end += delta
			} else if (f < end) {
				break
			}

			// Otherwise wholly past the loop's last paragraph, which ends at or before f: nothing moves.
		}

		const seen = i / LOG_STRIDE

		ctx.chargeSteps(seen - this.seen + 1)
		this.base = start
		this.pos = pos
		this.seen = seen

		return this.seen
	}
}

// A paragraph over [start, end) as the run's first synced edits left the story, so it follows every later edit.
function paragraph(ctx: MacroNativeContext, host: WordHost, start: number, end: number, synced: number): Paragraph {
	const extent = host.range(ctx, start, end)

	extent.synced = synced
	extent.wholeParagraph = true
	ctx.ledger.charge(objectCost(1))

	return new Paragraph(host, extent)
}

// Paragraph k of the index as it is now.
function currentParagraph(ctx: MacroNativeContext, host: WordHost, index: StoryIndex, k: number): Paragraph {
	const [start, end] = host.paragraphBounds(index, k, host.requireLength())

	return paragraph(ctx, host, start, end, host.edits)
}

class Paragraph extends WordObject {
	readonly className = "Paragraph"
	private readonly extent: WordRange

	constructor(host: WordHost, extent: WordRange) {
		super(host)
		this.extent = extent
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.extent)
	}

	protected override returnsRange(name: string): boolean {
		return name === "range"
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host
		const extent = this.extent

		switch (name) {
			case "range":
				noArgs(args)

				return extent.ready(ctx, () => extent.copy(ctx))
			case "format":
			case "paragraphformat":
				noArgs(args)
				ctx.ledger.charge(objectCost(1))

				return new ParagraphFormat(host, extent)
			case "alignment":
			case "style":
				return notSupported("reading formatting")
			case "next":
			case "previous": {
				const count = optionalLong(ctx, bindArgs(args, names, ["count"])[0], 1)

				if (count < 1) {
					return raise(5)
				}

				return host.withIndex(ctx, index => {
					host.sync(ctx, extent)

					const here = host.paragraphAt(index, extent.start)
					const k = name === "next" ? host.paragraphAt(index, Math.max(extent.start, extent.end - 1)) + count : here - count

					return k >= 0 && k < index.length ? currentParagraph(ctx, host, index, k) : NOTHING
				})
			}
			case "application":
				return host.application
			case "parent":
				return host.document
			default:
				return laterMember(name) ?? raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		return paragraphFormatPut(ctx, this.host, this.extent, name, value)
	}
}

// The words of a range, as they were when it was read; each word is then a live range. Count and Item read the
// range again after the run's edits.
class Words extends WordObject {
	readonly className = "Words"
	private readonly range: WordRange
	private bounds: Uint32Array
	private at: number

	private constructor(host: WordHost, range: WordRange, bounds: Uint32Array, at: number) {
		super(host)
		this.range = range
		this.bounds = bounds
		this.at = at
	}

	static of(ctx: MacroNativeContext, host: WordHost, range: WordRange, fn: (words: Words) => MacroNativeResult): MacroNativeResult {
		return host.words(ctx, range.start, range.end, bounds => {
			ctx.ledger.charge(objectCost(1))

			return fn(new Words(host, range, bounds, host.edits))
		})
	}

	override bytes(): number {
		return objectCost(1) + this.bounds.byteLength
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}

	protected override returnsRange(name: string): boolean {
		return TEXT_UNIT_RANGES.has(name)
	}

	// fn once the words are those of the range now.
	private current(ctx: MacroNativeContext, fn: (bounds: Uint32Array) => MacroNativeResult): MacroNativeResult {
		const host = this.host
		const range = this.range

		return range.ready(ctx, () => {
			if (this.at === host.edits) {
				return fn(this.bounds)
			}

			return host.words(ctx, range.start, range.end, bounds => {
				this.bounds = bounds
				this.at = host.edits

				return fn(bounds)
			})
		})
	}

	private word(ctx: MacroNativeContext, bounds: Uint32Array, k: number, synced: number): WordRange {
		const range = this.host.range(ctx, bounds[2 * k] ?? 0, bounds[2 * k + 1] ?? 0)

		range.synced = synced

		return range
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return this.current(ctx, bounds => numberValue(bounds.length / 2, "long"))
			case "":
			case "item":
				return this.current(ctx, bounds => this.word(ctx, bounds, itemIndex(ctx, args, names, bounds.length / 2), this.at))
			case "first":
				noArgs(args)

				return this.current(ctx, bounds => (bounds.length === 0 ? NOTHING : this.word(ctx, bounds, 0, this.at)))
			case "last":
				noArgs(args)

				return this.current(ctx, bounds => (bounds.length === 0 ? NOTHING : this.word(ctx, bounds, bounds.length / 2 - 1, this.at)))
			case "application":
				return this.host.application
			case "parent":
				return this.host.document
			default:
				return raise(438)
		}
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		if (this.range.epoch !== this.host.epoch) {
			return hostError(STALE_MESSAGE)
		}

		const bounds = this.bounds
		const at = this.at
		let k = 0

		return {
			next: () => (k < bounds.length / 2 ? this.word(ctx, bounds, k++, at) : undefined),
			visit: fn => {
				fn(this)
			}
		}
	}
}

// One range per character of a range, a character of two code units (a surrogate pair) being one: Count and Item count
// them as For Each walks them.
class Characters extends WordObject {
	readonly className = "Characters"
	private readonly range: WordRange

	constructor(host: WordHost, range: WordRange) {
		super(host)
		this.range = range
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.range)
	}

	protected override returnsRange(name: string): boolean {
		return TEXT_UNIT_RANGES.has(name)
	}

	// The range's characters now: their count, and the range of character k.
	private span(ctx: MacroNativeContext, fn: (count: number, item: (k: number) => WordRange) => MacroNativeResult): MacroNativeResult {
		const host = this.host

		return host.withPairs(ctx, pairs => {
			host.sync(ctx, this.range)

			const [start, end] = host.wholeCharacters(pairs, this.range.start, this.range.end)
			const first = pairs.upperBound(start)
			const last = pairs.upperBound(end)

			return fn(end - start - (last - first), k => {
				let low = first
				let high = last

				// The first pair that is not wholly before character k: the pairs before it take one position more each.
				while (low < high) {
					const middle = (low + high) >>> 1

					if (pairs.at(middle) - 2 - start - (middle - first) < k) {
						low = middle + 1
					} else {
						high = middle
					}
				}

				const at = start + k + (low - first)

				return host.range(ctx, at, low < last && pairs.at(low) === at + 2 ? at + 2 : at + 1)
			})
		})
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "count":
				noArgs(args)

				return this.span(ctx, count => numberValue(count, "long"))
			case "":
			case "item":
				return this.span(ctx, (count, item) => item(itemIndex(ctx, args, names, count)))
			case "first":
				noArgs(args)

				return this.span(ctx, (count, item) => (count === 0 ? NOTHING : item(0)))
			case "last":
				noArgs(args)

				return this.span(ctx, (count, item) => (count === 0 ? NOTHING : item(count - 1)))
			case "application":
				return host.application
			case "parent":
				return host.document
			default:
				return raise(438)
		}
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const host = this.host
		const range = this.range

		host.sync(ctx, range)

		const pairs = host.pairSnapshot()

		if (pairs === undefined) {
			return hostError(STALE_MESSAGE)
		}

		const [start, end] = host.wholeCharacters(pairs, range.start, range.end)
		const synced = host.edits
		let k = start
		let pair = pairs.upperBound(start)

		return {
			next: () => {
				if (k >= end) {
					return undefined
				}

				const whole = pairs.at(pair) === k + 2
				const character = host.range(ctx, k, whole ? k + 2 : k + 1)

				character.synced = synced
				k = character.end

				if (whole) {
					pair++
				}

				return character
			},
			visit: fn => {
				fn(this)
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Find

const EXECUTE_PARAMS: readonly string[] = [
	"findtext",
	"matchcase",
	"matchwholeword",
	"matchwildcards",
	"matchsoundslike",
	"matchallwordforms",
	"forward",
	"wrap",
	"format",
	"replacewith",
	"replace",
	"matchkashida",
	"matchdiacritics",
	"matchalefhamza",
	"matchcontrol"
]

// Application.DisplayAlerts: a WdAlertLevel, or a Boolean (True is wdAlertsAll). Kept for reading back; any other
// non-zero value counts as wdAlertsAll.
function alertLevel(ctx: MacroNativeContext, value: MacroValue): number {
	const level = value.type === "boolean" ? (value.value ? WD.alertsAll : WD.alertsNone) : longArg(ctx, value)

	return level === WD.alertsNone || level === WD.alertsMessageBox ? level : WD.alertsAll
}

function findTextArg(ctx: MacroNativeContext, value: MacroValue): string {
	const text = textArg(ctx, value)

	return text.length > FIND_CHARS ? raise(5854, "The string parameter is too long") : text
}

function wrapArg(ctx: MacroNativeContext, value: MacroValue): number {
	const wrap = longArg(ctx, value)

	return wrap === WD.findStop || wrap === WD.findContinue || wrap === WD.findAsk ? wrap : raise(5)
}

class FindReplacement extends WordObject {
	readonly className = "Replacement"
	text = ""

	override bytes(): number {
		return objectCost(1) + stringCost(this.text.length)
	}

	protected get(_ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		switch (name) {
			case "text":
				noArgs(args)

				return stringValue(this.text)
			case "clearformatting":
				return EMPTY
			case "application":
				return this.host.application
			case "font":
			case "style":
			case "paragraphformat":
			case "highlight":
				return notSupported("Replace with formatting")
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		if (name !== "text") {
			return raise(438)
		}

		this.text = findTextArg(ctx, value)

		return EMPTY
	}
}

class Find extends WordObject {
	static readonly BYTES = objectCost(16)

	readonly className = "Find"
	private readonly range: WordRange
	private readonly replacement: FindReplacement
	private text = ""
	private matchCase = false
	private matchWholeWord = false
	private matchWildcards = false
	private matchSoundsLike = false
	private matchAllWordForms = false
	private forward = true
	private wrap: number = WD.findStop
	private format = false
	private found = false
	// The search under way: what it looks for, the last match (a following Execute on the range continues after it),
	// where it began (Wrap goes back to there) and whether it wrapped already. An Execute for anything else begins a
	// new search after the last match.
	private query: FindQuery | undefined
	private last: WordRange | undefined
	private origin: WordRange | undefined
	private wrapped = false

	constructor(host: WordHost, range: WordRange) {
		super(host)
		this.range = range
		this.replacement = new FindReplacement(host)
	}

	override bytes(): number {
		return Find.BYTES + stringCost(this.text.length) + stringCost(this.query?.text.length ?? 0) + 2 * objectCost(4)
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.replacement)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "execute":
				return this.execute(ctx, bindArgs(args, names, EXECUTE_PARAMS))
			case "text":
				noArgs(args)

				return stringValue(this.text)
			case "replacement":
				noArgs(args)

				return this.replacement
			case "found":
				return booleanValue(this.found)
			case "matchcase":
				return booleanValue(this.matchCase)
			case "matchwholeword":
				return booleanValue(this.matchWholeWord)
			case "matchwildcards":
				return booleanValue(this.matchWildcards)
			case "matchsoundslike":
				return booleanValue(this.matchSoundsLike)
			case "matchallwordforms":
				return booleanValue(this.matchAllWordForms)
			case "forward":
				return booleanValue(this.forward)
			case "wrap":
				return numberValue(this.wrap, "long")
			case "format":
				return booleanValue(this.format)
			case "clearformatting":
				return EMPTY
			case "parent":
				return this.range
			case "application":
				return this.host.application
			case "font":
			case "style":
			case "paragraphformat":
			case "highlight":
				return notSupported("Find by formatting")
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "text":
				this.text = findTextArg(ctx, value)
				break
			case "matchcase":
				this.matchCase = booleanArg(ctx, value)
				break
			case "matchwholeword":
				this.matchWholeWord = booleanArg(ctx, value)
				break
			case "matchwildcards":
				this.matchWildcards = booleanArg(ctx, value)
				break
			case "matchsoundslike":
				this.matchSoundsLike = booleanArg(ctx, value)
				break
			case "matchallwordforms":
				this.matchAllWordForms = booleanArg(ctx, value)
				break
			case "forward":
				this.forward = booleanArg(ctx, value)
				break
			case "wrap":
				this.wrap = wrapArg(ctx, value)
				break
			case "format":
				this.format = booleanArg(ctx, value)
				break
			default:
				return raise(438)
		}

		return EMPTY
	}

	// Execute: arguments given override the properties for this call. On a match the range becomes the match (the
	// replacement, with wdReplaceOne); ReplaceAll replaces every match of the search.
	private execute(ctx: MacroNativeContext, args: MacroArgs): MacroNativeResult {
		const text = args[0] === undefined ? this.text : findTextArg(ctx, args[0])
		const matchCase = optionalBoolean(ctx, args[1], this.matchCase)
		const wholeWord = optionalBoolean(ctx, args[2], this.matchWholeWord)
		const wrap = args[7] === undefined ? this.wrap : wrapArg(ctx, args[7])
		const replaceWith = args[9] === undefined ? this.replacement.text : findTextArg(ctx, args[9])
		const mode = optionalLong(ctx, args[10], WD.replaceNone)

		if (optionalBoolean(ctx, args[3], this.matchWildcards)) {
			return notSupported("wildcard Find")
		}

		if (optionalBoolean(ctx, args[4], this.matchSoundsLike) || optionalBoolean(ctx, args[5], this.matchAllWordForms)) {
			return notSupported("Find by sound or word forms")
		}

		if (!optionalBoolean(ctx, args[6], this.forward)) {
			return notSupported("backward Find")
		}

		if (optionalBoolean(ctx, args[8], this.format)) {
			return notSupported("Find by formatting")
		}

		if (mode !== WD.replaceNone && mode !== WD.replaceOne && mode !== WD.replaceAll) {
			return raise(5)
		}

		if (text.length === 0) {
			return notSupported("Find without text")
		}

		const query: FindQuery = { text: findText(ctx, text), matchCase, wholeWord }
		const replacement = mode === WD.replaceNone ? undefined : caretCodes(ctx, replaceWith, true)
		const host = this.host
		const range = this.range

		return range.ready(ctx, length => {
			const last = this.last
			let continuing = false

			if (this.found && last !== undefined && last.epoch === host.epoch) {
				host.sync(ctx, last)
				continuing = last.start === range.start && last.end === range.end
			}

			let origin = this.origin

			if (!continuing || origin === undefined) {
				origin = range.copy(ctx)
				this.origin = origin
				this.wrapped = false
			} else if (!sameQuery(query, this.query)) {
				origin = host.range(ctx, range.end, range.end)
				this.origin = origin
				this.wrapped = false
			}

			this.query = query
			host.sync(ctx, origin)

			if (mode === WD.replaceAll && replacement !== undefined && wrap === WD.findContinue) {
				return this.replaceAll(ctx, query, replacement, 0, length)
			}

			const from = continuing ? range.end : range.start
			// A search of a range stays inside it, unless it wraps; once a match has redefined the range, the next Execute
			// goes on toward the story end, as in Word (so a loop checks InRange against the original range).
			const inside = !continuing && wrap !== WD.findContinue && range.start < range.end
			// Wrap continues from the story start to where the search began, once: up to a match that starts before that
			// point and ends after it.
			const wrapEnd = Math.min(length, origin.start + query.text.length - 1)
			const to = this.wrapped ? Math.max(from, wrapEnd) : inside ? range.end : length
			const wraps = wrap === WD.findContinue && !this.wrapped && origin.start > 0

			if (mode === WD.replaceAll && replacement !== undefined) {
				return this.replaceAll(ctx, query, replacement, from, to)
			}

			return host.find(ctx, query, from, to, 1, matches => {
				if (matches.length > 0) {
					return this.matched(ctx, matches[0] ?? 0, matches[1] ?? 0, replacement)
				}

				if (!wraps) {
					this.found = false

					return FALSE
				}

				return host.find(ctx, query, 0, wrapEnd, 1, wrappedMatches => {
					if (wrappedMatches.length === 0) {
						this.found = false

						return FALSE
					}

					this.wrapped = true

					return this.matched(ctx, wrappedMatches[0] ?? 0, wrappedMatches[1] ?? 0, replacement)
				})
			})
		})
	}

	// A match: the range becomes it, or its replacement.
	private matched(ctx: MacroNativeContext, start: number, end: number, replacement: Replacement | undefined): MacroNativeResult {
		const range = this.range
		const remember = (): MacroNativeResult => {
			this.found = true
			this.last = range.copy(ctx)

			return TRUE
		}

		if (replacement === undefined) {
			range.moveTo(start, end)

			return remember()
		}

		return this.replaceMatch(ctx, start, end, replacement, (from, length) => {
			range.moveTo(from, from + length)

			return remember()
		})
	}

	// Replaces one match with the replacement (^& the text found); done with where the new text is.
	private replaceMatch(
		ctx: MacroNativeContext,
		start: number,
		end: number,
		replacement: Replacement,
		done: (from: number, length: number) => MacroNativeResult
	): MacroNativeResult {
		const host = this.host
		const [from, to] = host.clampEdit(start, end)

		// A match of the final paragraph mark alone: Word keeps that mark, so there is nothing to replace.
		if (from === to) {
			return done(start, end - start)
		}

		if (!replacement.found) {
			return host.replace(ctx, from, to, replacement.parts.join(""), done)
		}

		return host.read(ctx, from, to, (source, at) => {
			const foundLength = to - from
			let total = replacement.literal

			for (const part of replacement.parts) {
				if (part === undefined) {
					total += foundLength
				}
			}

			chargeBuilt(ctx, total)

			const builder = new TextBuilder()

			for (const part of replacement.parts) {
				if (part === undefined) {
					builder.range(source, at, at + foundLength)
				} else {
					builder.text(part)
				}
			}

			return host.replace(ctx, from, to, builder.finish(), done)
		})
	}

	// ReplaceAll: every match in [from, to), replaced from the last to the first so the positions of the others stay;
	// True when there was any.
	private replaceAll(ctx: MacroNativeContext, query: FindQuery, replacement: Replacement, from: number, to: number): MacroNativeResult {
		return this.host.scoped(scratch => this.replaceAllIn(ctx, scratch, query, replacement, from, to))
	}

	private replaceAllIn(
		ctx: MacroNativeContext,
		scratch: Scratch,
		query: FindQuery,
		replacement: Replacement,
		from: number,
		to: number
	): MacroNativeResult {
		const host = this.host
		const matches: number[] = []

		const replaceFrom = (i: number): MacroNativeResult => {
			for (; i >= 0; i--) {
				const [start, end] = host.clampEdit(matches[2 * i] ?? 0, matches[2 * i + 1] ?? 0)

				// The final paragraph mark alone (see replaceMatch).
				if (start === end) {
					continue
				}

				const next = i - 1

				return this.replaceMatch(ctx, start, end, replacement, () => replaceFrom(next))
			}

			const any = matches.length > 0

			host.releaseScratch(scratch)
			this.found = any
			this.last = undefined

			return booleanValue(any)
		}

		return host.findAll(ctx, query, from, to, matches, scratch, () => replaceFrom(matches.length / 2 - 1))
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The model

// Where the editor's selection is at run start, in story positions.
export type MacroWordSelection = NonNullable<NonNullable<MacroRunInit["docx"]>["selection"]>

export interface MacroWordModel {
	// Host globals and built-ins of the Word host, by lower-case name (MacroVmOptions.natives).
	readonly natives: ReadonlyMap<string, MacroNative>
	// Their names, for the compiler (MacroCompileOptions.globals).
	readonly globals: ReadonlySet<string>
	// MacroCompileOptions.intrinsics.
	readonly intrinsics: ReadonlyMap<string, MacroConstValue>
	// MacroVmOptions.documentObject: ThisDocument's `Me` is the Document.
	readonly documentObject: (module: MacroModuleCode) => MacroObjectValue | undefined
	// Before each run, after the client's beginRun: the run's init (the file's name), the editor's selection and the
	// main story's length in the text projection. Without the length, the run's first document access reads it.
	beginRun(init: MacroRunInit, selection?: MacroWordSelection, storyLength?: number): void
	// After each run: drops what the run learnt about the story and releases its ledger holds.
	endRun(): void
}

// Global names that reach Application's members.
const APPLICATION_GLOBALS: readonly string[] = ["activedocument", "thisdocument", "documents", "selection"]

export function createMacroWordModel(client: MacroBridgeClient): MacroWordModel {
	const host = new WordHost(client)
	const application = host.application
	const natives = createMacroCommonNatives(client)

	natives.set("application", { call: () => application, objects: true })

	for (const name of APPLICATION_GLOBALS) {
		natives.set(name, { call: (ctx, args, names) => application.member(ctx, name, args, names) })
	}

	return {
		natives,
		globals: new Set(natives.keys()),
		intrinsics: MACRO_WORD_INTRINSICS,
		documentObject: module => (module.kind === "document" ? host.document : undefined),
		beginRun: (init, selection, storyLength) => {
			host.beginRun(init, selection, storyLength)
		},
		endRun: () => {
			host.endRun()
		}
	}
}
