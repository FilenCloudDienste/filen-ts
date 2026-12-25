import type { Mark, MarkType, Node, NodeType } from "prosemirror-model"
import { closeHistory, isHistoryTransaction, undoDepth } from "prosemirror-history"
import type { Transaction } from "prosemirror-state"
import { Mapping } from "prosemirror-transform"
import { AttrChanges } from "../../core/docx/edit/attrs"
import { PARAGRAPH_STYLE_NAMES, type DocxParagraphStyle } from "../../core/docx/edit/commands/base"
import { MAX_HALF_POINTS } from "../../core/docx/edit/commands/formatting"
import { applySegments, marksAt } from "../../core/docx/edit/find"
import { builtInStyleId, changeMarkSets, normalStyleId, runPiecesIn } from "../../core/docx/edit/formats"
import { insidePair } from "../../core/docx/edit/invariants/codePoints"
import { formattingRestricted, permissionRanges, protectionOf, styleLocked } from "../../core/docx/edit/protection"
import { NO_SOURCE, docxSchema } from "../../core/docx/edit/schema"
import type { DocxEditorSession } from "../../core/docx/edit/session"
import { controlOf, typeable } from "../../core/docx/forms/controls"
import { controlSpans } from "../../core/docx/forms/positions"
import {
	MACRO_DOCX_READ_CHARS,
	type MacroCallResult,
	type MacroParagraphPatch,
	type MacroRunPatch
} from "../../core/macros/bridge/protocol"
import { foldCase, isWordAfter, isWordBefore } from "../../core/text/caseFold"

// The page side of a Word macro run on the main story of one document: what answers the docx calls of the macro
// bridge (core/macros/bridge/protocol.ts) once the page validated them.
//
// Text projection. Story positions count characters as Word's object model does: every paragraph ends with its
// mark ("\r", so the story ends with the final one), a tab is "\t", a manual line break "\v", a page break "\f", a
// column break "\u000e", an optional hyphen "\u001f", a non-breaking hyphen "\u001e", and any other inline object
// (a picture, a field, a note reference, a symbol, an equation) one object character. Range markers, comment
// references, proofing marks and field characters spanning paragraphs take no character. A locked block counts as
// one object character and its mark. Paragraphs in tables and content controls are projected in document order.
// Per paragraph the projection keeps its ProseMirror content start and story start (its text is cached by node),
// patched after each replace instead of rebuilt.
//
// One transaction. A run edits a transaction on the session's state at run start; reads read the transaction's
// document, so they see the run's own edits. end() applies it through DocxEditorSession.dispatch as one
// non-internal transaction (its own undo step), so the invariants, tracked changes, protection and read-only
// gates judge it as they judge a user's edit, on the session's current selection. Edits the user made meanwhile
// stay: the run's steps are rebased over them, and a run with a step that no longer applies is refused whole.
// Only the main story is projected: a bridge on any other story cannot be made.
//
// Gating. Each write is checked before it is made, so a refusal is error 1004 at the statement that caused it:
// read-only, tracked changes without an author, protection (only within ranges open to everyone; forms are not
// filled by macros), formatting restrictions and locked styles, content controls other than editable rich text,
// tracked deletions, locked blocks, section breaks, fields spanning paragraphs, ranges across tables or controls,
// half of a surrogate pair and the final paragraph mark. The dispatch stays the authority: a run it refuses changes
// nothing.
//
// Text a macro writes takes the formatting where it goes, without hyperlinks and revision marks, so it can never
// spread a link. A run whose steps would copy past MAX_COPIED_SLOTS cannot be one undo step: its writes are
// refused from then on and end() takes everything back ("tooLarge").

// ---------------------------------------------------------------------------------------------------------------
// Results

// Why a call was refused, as a kind the app words in its own language.
export type MacroDocxRefusalKind =
	| "notRunning"
	| "outside"
	| "finalMark"
	| "readTooLong"
	| "readOnly"
	| "authorNeeded"
	| "protected"
	| "formattingRestricted"
	| "styleLocked"
	| "structure"
	| "control"
	| "deleted"
	| "badText"
	| "fontName"
	| "fontSize"
	| "styleUnknown"
	| "tooLarge"

export interface MacroDocxRefusal {
	readonly refused: MacroDocxRefusalKind
}

export type MacroDocxAnswer<T> = T | MacroDocxRefusal

// How a run ended: no change, applied as one undo step, refused by the session as a whole, or taken back because
// it was too large to undo.
export type MacroDocxOutcome = "unchanged" | "committed" | "refused" | "tooLarge"

export interface MacroDocxRange {
	readonly from: number
	readonly to: number
}

export interface MacroDocxReplace extends MacroDocxRange {
	readonly text: string
}

export interface MacroDocxFormat extends MacroDocxRange {
	readonly run?: MacroRunPatch
	readonly paragraph?: MacroParagraphPatch
}

export interface MacroDocxFind extends MacroDocxRange {
	readonly text: string
	readonly matchCase: boolean
	readonly wholeWord: boolean
	readonly limit: number
}

const NOT_RUNNING = "notRunning"
const OUTSIDE = "outside"
const FINAL_MARK = "finalMark"
const READ_TOO_LONG = "readTooLong"
const READ_ONLY = "readOnly"
const AUTHOR_NEEDED = "authorNeeded"
const PROTECTED = "protected"
const FORMATTING_RESTRICTED = "formattingRestricted"
const STYLE_LOCKED = "styleLocked"
const STRUCTURE = "structure"
const CONTROL = "control"
const DELETED = "deleted"
const BAD_TEXT = "badText"
const FONT_NAME = "fontName"
const FONT_SIZE = "fontSize"
const STYLE_UNKNOWN = "styleUnknown"
const TOO_LARGE = "tooLarge"

function refusal(reason: MacroDocxRefusalKind): MacroDocxRefusal {
	return { refused: reason }
}

// ---------------------------------------------------------------------------------------------------------------
// The projection

const nodes = docxSchema.nodes
const marks = docxSchema.marks

const OBJECT = String.fromCharCode(0xfffc)
const CR = "\r"
// Nodes that take no character.
const ZERO_WIDTH: ReadonlySet<NodeType> = new Set([
	nodes.marker,
	nodes.comment_ref,
	nodes.proof_err,
	nodes.rendered_break,
	nodes.field_char
])
// Marks new text does not take from where it goes.
const NOT_INHERITED: ReadonlySet<MarkType> = new Set([
	marks.link,
	marks.insertion,
	marks.deletion,
	marks.move_from,
	marks.move_to,
	marks.format_change
])
// Word keeps at most this many characters of a font name (w:rFonts).
const MAX_FONT_NAME = 31
// Child slots the run's steps may copy (each step copies the spine of what it changes; 8 bytes a slot).
const MAX_COPIED_SLOTS = 8_000_000

const ALIGNMENTS: Readonly<Record<NonNullable<MacroParagraphPatch["alignment"]>, string>> = {
	left: "left",
	center: "center",
	right: "right",
	justify: "both"
}

const STYLES_BY_NAME: ReadonlyMap<string, DocxParagraphStyle> = new Map(
	(Object.keys(PARAGRAPH_STYLE_NAMES) as DocxParagraphStyle[]).map(style => [PARAGRAPH_STYLE_NAMES[style], style])
)

interface ParagraphText {
	readonly text: string
	// Content offsets of the nodes that take no character, ascending; undefined when there are none.
	readonly zeros: readonly number[] | undefined
}

const LOCKED_TEXT: ParagraphText = { text: OBJECT, zeros: undefined }

// Projected text by node (nodes are immutable: an edited paragraph is a new node).
const texts = new WeakMap<Node, ParagraphText>()
const folded = new WeakMap<Node, string>()

function leafText(node: Node): string | undefined {
	if (ZERO_WIDTH.has(node.type)) return undefined

	switch (node.type) {
		case nodes.tab:
			return "\t"
		case nodes.break:
			return node.attrs["type"] === "page" ? "\f" : node.attrs["type"] === "column" ? "\u000e" : "\v"
		case nodes.hyphen:
			return node.attrs["soft"] === true ? "\u001f" : "\u001e"
		default:
			return OBJECT
	}
}

function textOf(node: Node): ParagraphText {
	if (node.type !== nodes.paragraph) return LOCKED_TEXT

	let found = texts.get(node)

	if (found === undefined) {
		const parts: string[] = []
		let zeros: number[] | undefined
		let offset = 0

		node.forEach(child => {
			if (child.isText) parts.push(child.text ?? "")
			else {
				const char = leafText(child)

				if (char === undefined) (zeros ??= []).push(offset)
				else parts.push(char)
			}

			offset += child.nodeSize
		})

		found = { text: parts.join(""), zeros }
		texts.set(node, found)
	}

	return found
}

function foldedOf(node: Node): string {
	let found = folded.get(node)

	if (found === undefined) {
		found = foldCase(textOf(node).text)
		folded.set(node, found)
	}

	return found
}

// The index of the last of `positions` (ascending) at or before `position`; -1 when every one is after it.
function lastAtMost(positions: readonly number[], position: number): number {
	let low = 0
	let high = positions.length

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((positions[mid] ?? 0) <= position) low = mid + 1
		else high = mid
	}

	return low - 1
}

// The child slots a step at `pos` copies: the children of every node on its spine.
function spineSlots(doc: Node, pos: number): number {
	const $pos = doc.resolve(pos)
	let slots = 0

	for (let depth = 0; depth <= $pos.depth; depth++) slots += $pos.node(depth).childCount

	return slots
}

// Text a document can store, tab, paragraph mark and manual line break aside (each becomes its node).
function storableText(text: string): boolean {
	for (let k = 0; k < text.length; k++) {
		const code = text.charCodeAt(k)

		if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(k + 1) & 0xfc00) === 0xdc00) k++
		else if (
			(code < 0x20 && code !== 0x09 && code !== 0x0b && code !== 0x0d) ||
			(code >= 0xd800 && code <= 0xdfff) ||
			code === 0xfffe ||
			code === 0xffff
		)
			return false
	}

	return true
}

// `text` as the contents of the paragraphs it makes (a paragraph mark between each two), in `set`.
function textSegments(text: string, set: readonly Mark[]): Node[][] {
	const segments: Node[][] = [[]]
	let segment = segments[0] as Node[]
	let plain = ""
	const flush = (): void => {
		if (plain.length > 0) segment.push(docxSchema.text(plain, set))

		plain = ""
	}

	for (let k = 0; k < text.length; k++) {
		const char = text.charAt(k)

		if (char === CR) {
			flush()
			segment = []
			segments.push(segment)
		} else if (char === "\t") {
			flush()
			segment.push(nodes.tab.create(null, null, set))
		} else if (char === "\v") {
			flush()
			segment.push(nodes.break.create({ type: "textWrapping" }, null, set))
		} else plain += char
	}

	flush()

	return segments
}

function hexColor(rgb: number): string {
	return (rgb & 0xffffff).toString(16).toUpperCase().padStart(6, "0")
}

// ---------------------------------------------------------------------------------------------------------------
// The bridge

export class MacroDocxBridge {
	private readonly session: DocxEditorSession
	private tr: Transaction | undefined = undefined
	// Per projected paragraph (or locked block): its content start (a locked block's position), its story start
	// and its node.
	private pos: number[] = []
	private starts: number[] = []
	private nodes: Node[] = []
	private length = 0
	// Ranges open to everyone, in the transaction's document, under protection limiting edits to them; else
	// undefined.
	private open: number[] | undefined = undefined
	private slots = 0
	private tooLarge = false
	// What the user changed during the run, from the run's start.
	private foreign = new Mapping()
	private unsubscribe: (() => void) | undefined = undefined
	private stylesAtStart = 0
	// The last committed run, for undoRun: the document just before its step, the steps to undo with it on top, and
	// whether anything but an undo or a redo changed the document since.
	private committed: { readonly before: Node; readonly depth: number; edited: boolean } | undefined = undefined

	constructor(session: DocxEditorSession) {
		if (session.story.story.kind !== "body") throw new Error("A macro bridge needs the main story")

		this.session = session
	}

	get running(): boolean {
		return this.tr !== undefined
	}

	// Whether the run has changed the document so far.
	get changed(): boolean {
		return this.tr?.docChanged === true
	}

	// The run became too large to undo as one step: its writes are refused and end() takes it back.
	get overflowed(): boolean {
		return this.tooLarge
	}

	// Starts a run on the session as it is now (a run already going is dropped); the story's length.
	begin(): number {
		this.abandon()

		const session = this.session
		const state = session.state
		const mode = protectionOf(session.context).mode

		this.tr = state.tr
		this.slots = 0
		this.tooLarge = false
		this.foreign = new Mapping()
		this.committed = undefined
		this.stylesAtStart = session.context.newStyles.size
		this.open =
			mode === "forms" || mode === "readOnly" || mode === "comments" ? [...permissionRanges(session).of(state.doc)] : undefined
		this.unsubscribe = session.onApplied(transactions => {
			for (const tr of transactions) if (tr.docChanged) this.foreign.appendMapping(tr.mapping)
		})
		this.build(state.doc)

		return this.length
	}

	// The session's selection in story positions, before the run's first write. A caret never lies past the final
	// paragraph mark.
	selection(): MacroDocxRange {
		const { from, to } = this.session.state.selection
		const start = this.storyPosition(from)
		const end = this.storyPosition(to)

		return start === end ? { from: Math.min(start, this.length - 1), to: Math.min(end, this.length - 1) } : { from: start, to: end }
	}

	// Ends the run: its edits applied as one undo step, unless it changed nothing, the session refused them, or
	// it overflowed (then nothing is applied).
	end(): MacroDocxOutcome {
		const tr = this.tr
		const foreign = this.foreign
		const tooLarge = this.tooLarge

		this.stop()

		if (tr === undefined || !tr.docChanged) {
			this.restyled()

			return tooLarge ? "tooLarge" : "unchanged"
		}

		if (tooLarge) {
			this.restyled()

			return "tooLarge"
		}

		const session = this.session
		const before = session.state.doc
		// Built on the current state, so the user's selection and stored marks at the end are kept.
		const out = rebase(tr, foreign, session.state.tr)

		if (out === undefined || !out.docChanged || !session.dispatch(closeHistory(out).setMeta("uiEvent", "macro"))) {
			this.restyled()

			return "refused"
		}

		// Editing after the run starts an undo step of its own.
		session.dispatch(closeHistory(session.state.tr))
		this.restyled()
		this.committed = this.watched(before)

		return "committed"
	}

	// Drops the run without applying anything.
	abandon(): void {
		if (this.tr === undefined) return

		this.stop()
		this.restyled()
	}

	// The run just committed, on a document that was `before`. Its listener goes with the first edit after it.
	private watched(before: Node): NonNullable<MacroDocxBridge["committed"]> {
		const run = { before, depth: undoDepth(this.session.state), edited: false }
		const unsubscribe = this.session.onApplied(transactions => {
			if (!transactions.some(tr => tr.docChanged) || transactions.some(tr => isHistoryTransaction(tr))) return

			run.edited = true
			unsubscribe()
		})

		return run
	}

	// Takes back the last committed run while its step is the next to undo; true too, with nothing undone, where the
	// document is already back to what it was before the run. False otherwise: the run can still be taken back later.
	undoRun(): boolean {
		const { committed, session } = this

		if (committed === undefined) return false

		// The depth names the run's step only while nothing but undos and redos moved it.
		const done =
			!committed.edited && undoDepth(session.state) === committed.depth
				? session.execute({ type: "history.undo" })
				: session.state.doc.eq(committed.before)

		if (done) this.committed = undefined

		return done
	}

	// -----------------------------------------------------------------------------------------------------------
	// Calls

	read(request: MacroDocxRange): MacroDocxAnswer<MacroCallResult<"docx.read">> {
		if (this.tr === undefined) return refusal(NOT_RUNNING)

		const { from, to } = request

		if (from < 0 || from > to || to > this.length) return refusal(OUTSIDE)
		if (to - from > MACRO_DOCX_READ_CHARS) return refusal(READ_TOO_LONG)

		const paragraphs: number[] = []
		const length = this.length

		for (let i = this.paragraphAt(from); i < this.nodes.length && (this.starts[i] ?? 0) <= to; i++) {
			const start = this.starts[i] ?? 0

			if (start >= from && start < length) paragraphs.push(start)
		}

		return { text: this.storyText(from, to), paragraphs: Uint32Array.from(paragraphs), length }
	}

	replace(request: MacroDocxReplace): MacroDocxAnswer<object> {
		const tr = this.tr

		if (tr === undefined) return refusal(NOT_RUNNING)

		const { from, to, text } = request

		if (from < 0 || from > to || to > this.length) return refusal(OUTSIDE)
		if (to >= this.length) return refusal(FINAL_MARK)

		const gate = this.writeGate()

		if (gate !== undefined) return gate
		if (!storableText(text)) return refusal(BAD_TEXT)

		const i = this.paragraphAt(from)
		const j = this.paragraphAt(to)
		const first = this.nodes[i]
		const last = this.nodes[j]

		if (first?.type !== nodes.paragraph || last?.type !== nodes.paragraph) return refusal(STRUCTURE)

		const doc = tr.doc
		const a = this.docPosition(from, from === to)
		const b = from === to ? a : this.docPosition(to, true)

		if (i !== j) {
			const $a = doc.resolve(a)
			const $b = doc.resolve(b)
			const depth = $a.depth

			// Consecutive paragraphs of one container, none ending a section.
			if ($b.depth !== depth || $a.node(depth - 1) !== $b.node(depth - 1) || $b.index(depth - 1) - $a.index(depth - 1) !== j - i)
				return refusal(STRUCTURE)

			for (let k = i; k < j; k++) {
				const node = this.nodes[k]

				if (node?.type !== nodes.paragraph || node.attrs["sectPr"] !== NO_SOURCE) return refusal(STRUCTURE)
			}
		}

		// Half a character cannot go or be written into. The sandbox counts what it replaces: never widened here.
		if (insidePair(doc, a) || (b !== a && insidePair(doc, b))) return refusal(STRUCTURE)

		const why = this.contentGate(doc, a, b, i, j, true) ?? this.protectionGate(a, b)

		if (why !== undefined) return refusal(why)

		const set = marksAt(doc, a).filter(mark => !NOT_INHERITED.has(mark.type))
		const segments = textSegments(text, set)

		// One step, made here and again as the run is applied.
		if (!this.charge(2 * (spineSlots(doc, a) + (b - a) + segments.length) + text.length)) return refusal(TOO_LARGE)

		const steps = tr.steps.length
		const before = doc.content.size

		applySegments(
			tr,
			{ from: a, to: b },
			segments.map(content => ({ content })),
			this.session
		)
		this.mapOpen(steps)
		this.patch(i, j, segments.length, tr.doc.content.size - before, text.length - (to - from))

		return {}
	}

	format(request: MacroDocxFormat): MacroDocxAnswer<object> {
		const tr = this.tr

		if (tr === undefined) return refusal(NOT_RUNNING)

		const { from, to, run, paragraph } = request

		if (from < 0 || from > to || to > this.length) return refusal(OUTSIDE)

		const gate = this.writeGate()

		if (gate !== undefined) return gate

		const restricted = formattingRestricted(this.session.context)

		if (restricted && (run !== undefined || paragraph?.alignment !== undefined)) return refusal(FORMATTING_RESTRICTED)

		// The paragraphs the range holds characters of (the one holding it when it is collapsed).
		const i = this.paragraphAt(from)
		const j = this.paragraphAt(from < to ? to - 1 : from)
		const doc = tr.doc
		let a = this.docPosition(from, from === to)
		let b = from === to ? a : this.docPosition(to, true)

		// A character of two code units is formatted whole.
		if (a < b) {
			if (insidePair(doc, a)) a--
			if (insidePair(doc, b)) b++
		}

		const why = this.contentGate(doc, a, b, i, j, false)

		if (why !== undefined) return refusal(why)

		const formatsRun = run !== undefined && a < b
		const changes = new AttrChanges()

		if (paragraph !== undefined) {
			let styleId: string | null | undefined

			if (paragraph.style !== undefined) {
				const style = STYLES_BY_NAME.get(paragraph.style)

				if (style === undefined) return refusal(STYLE_UNKNOWN)

				styleId =
					style === "normal"
						? normalStyleId(this.session.context)
						: builtInStyleId(this.session.context, PARAGRAPH_STYLE_NAMES[style])

				if (restricted && styleLocked(this.session.context, styleId)) return refusal(STYLE_LOCKED)
			}

			const attrs: Record<string, unknown> = {
				...(paragraph.alignment === undefined ? {} : { align: ALIGNMENTS[paragraph.alignment] }),
				...(styleId === undefined ? {} : { styleId })
			}

			for (let k = i; k <= j; k++) {
				const at = (this.pos[k] ?? 0) - 1
				const node = this.nodes[k]?.type === nodes.paragraph ? doc.nodeAt(at) : null

				if (node === null || node.type !== nodes.paragraph) continue

				const blocked = this.protectionGate(at, at + node.nodeSize)

				if (blocked !== undefined) return refusal(blocked)

				changes.set(node, at, attrs)
			}
		}

		if (formatsRun) {
			const blocked = this.protectionGate(a, b)

			if (blocked !== undefined) return refusal(blocked)
		}

		const marksOf = formatsRun ? runMarks(run) : []

		if (typeof marksOf === "string") return refusal(marksOf)

		const stepsWanted = (marksOf.length > 0 ? 1 : 0) + (changes.empty ? 0 : 1)

		if (stepsWanted === 0) return {}
		if (!this.charge(stepsWanted * (spineSlots(doc, a) + (b - a)))) return refusal(TOO_LARGE)

		const steps = tr.steps.length

		const sample = marksOf[0]

		if (sample !== undefined) {
			const set = marksOf.reduce<readonly Mark[]>((held, mark) => mark.addToSet(held), [])

			changeMarkSets(
				tr,
				runPiecesIn(doc, [{ from: a, to: b }]),
				marksOf.map(mark => mark.type),
				() => set,
				sample
			)
		}

		changes.step(tr)
		this.mapOpen(steps)

		return {}
	}

	find(request: MacroDocxFind): MacroDocxAnswer<MacroCallResult<"docx.find">> {
		if (this.tr === undefined) return refusal(NOT_RUNNING)

		const { from, to, text, matchCase, wholeWord, limit } = request

		if (from < 0 || from > to || to > this.length) return refusal(OUTSIDE)

		const matches: number[] = []
		let more = false

		if (text.length === 0 || to - from < text.length) return { matches: new Uint32Array(0), more }

		const needle = matchCase ? text : foldCase(text)
		// Takes a match at [start, end); false once the limit is reached and another was found.
		const take = (start: number, end: number): boolean => {
			if (wholeWord && (this.wordAt(start, isWordBefore) || this.wordAt(end, isWordAfter))) return true

			if (matches.length / 2 >= limit) {
				more = true

				return false
			}

			matches.push(start, end)

			return true
		}

		// Matches of `needle` in haystack[lo, hi), which starts at story position `base`; false once the limit is
		// reached.
		const scan = (haystack: string, base: number, lo: number, hi: number): boolean => {
			for (let at = haystack.indexOf(needle, lo); at >= 0 && at + needle.length <= hi;) {
				const taken = matches.length

				if (!take(base + at, base + at + needle.length)) return false

				at = haystack.indexOf(needle, at + (matches.length > taken ? needle.length : 1))
			}

			return true
		}

		if (text.includes(CR)) {
			// A paragraph mark in the text: the range searched as one.
			const story = this.storyText(from, to)

			scan(matchCase ? story : foldCase(story), from, 0, story.length)
		} else {
			for (let i = this.paragraphAt(from); i < this.nodes.length; i++) {
				const start = this.starts[i] ?? 0

				if (start >= to) break

				const node = this.nodes[i] as Node
				const haystack = matchCase ? textOf(node).text : foldedOf(node)

				if (!scan(haystack, start, Math.max(from - start, 0), Math.min(to - start, haystack.length))) break
			}
		}

		return { matches: Uint32Array.from(matches), more }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Projection

	private build(doc: Node): void {
		const pos: number[] = []
		const starts: number[] = []
		const list: Node[] = []
		let story = 0

		doc.descendants((node, at) => {
			if (node.type === nodes.paragraph) {
				pos.push(at + 1)
			} else if (node.isAtom) {
				pos.push(at)
			} else return true

			starts.push(story)
			list.push(node)
			story += textOf(node).text.length + 1

			return false
		})

		this.pos = pos
		this.starts = starts
		this.nodes = list
		this.length = story
	}

	// After a replace made paragraphs [i, j] into `count` consecutive paragraphs where paragraph i started: their
	// records, and the others' shifted by `docDelta` positions and `storyDelta` characters.
	private patch(i: number, j: number, count: number, docDelta: number, storyDelta: number): void {
		const doc = (this.tr as Transaction).doc
		const start = (this.pos[i] ?? 0) - 1
		const $start = doc.resolve(start)
		const parent = $start.parent
		const index = $start.index()
		const pos: number[] = []
		const starts: number[] = []
		const list: Node[] = []
		let at = start
		let story = this.starts[i] ?? 0

		for (let k = 0; k < count; k++) {
			const node = parent.maybeChild(index + k)

			if (node?.type !== nodes.paragraph) {
				this.build(doc)

				return
			}

			pos.push(at + 1)
			starts.push(story)
			list.push(node)
			at += node.nodeSize
			story += textOf(node).text.length + 1
		}

		const oldEnd = (this.starts[j] ?? 0) + textOf(this.nodes[j] as Node).text.length + 1

		if (story - oldEnd !== storyDelta) {
			this.build(doc)

			return
		}

		this.pos.splice(i, j - i + 1, ...pos)
		this.starts.splice(i, j - i + 1, ...starts)
		this.nodes.splice(i, j - i + 1, ...list)

		for (let k = i + count; k < this.pos.length; k++) {
			this.pos[k] = (this.pos[k] ?? 0) + docDelta
			this.starts[k] = (this.starts[k] ?? 0) + storyDelta
		}

		this.length += storyDelta
	}

	// The record holding story position `position` (the last one starting at or before it).
	private paragraphAt(position: number): number {
		return Math.max(0, lastAtMost(this.starts, position))
	}

	// The document position of story position `position` (the end of the story: the end of the last paragraph's
	// content): before the nodes taking no character there (`early`), else after them.
	private docPosition(position: number, early: boolean): number {
		const i = this.paragraphAt(position)
		const { text, zeros = [] } = textOf(this.nodes[i] as Node)
		let at = Math.min(position - (this.starts[i] ?? 0), text.length)
		let k = 0

		while (k < zeros.length && (zeros[k] ?? 0) < at) {
			at++
			k++
		}

		if (!early) {
			while (k < zeros.length && zeros[k] === at) {
				at++
				k++
			}
		}

		return (this.pos[i] ?? 0) + at
	}

	// The story position of document position `position` (docPosition's inverse): between two paragraphs, or past a
	// locked block, where the next one starts.
	private storyPosition(position: number): number {
		const i = lastAtMost(this.pos, position)

		if (i < 0) return 0

		const node = this.nodes[i] as Node
		const { text, zeros = [] } = textOf(node)
		const start = this.starts[i] ?? 0
		const at = position - (this.pos[i] ?? 0)

		if (at > (node.type === nodes.paragraph ? node.content.size : 0)) return start + text.length + 1

		return start + at - (lastAtMost(zeros, at - 1) + 1)
	}

	private storyText(from: number, to: number): string {
		const parts: string[] = []

		for (let i = this.paragraphAt(from); i < this.nodes.length; i++) {
			const start = this.starts[i] ?? 0

			if (start >= to) break

			const text = textOf(this.nodes[i] as Node).text
			const lo = Math.max(from - start, 0)
			const hi = Math.min(to - start, text.length + 1)

			if (hi <= lo) continue

			parts.push(hi > text.length ? `${text.slice(lo)}${CR}` : text.slice(lo, hi))
		}

		return parts.join("")
	}

	// One side of a story position, tested in its paragraph's text: paragraph ends end words.
	private wordAt(position: number, test: (text: string, index: number) => boolean): boolean {
		const i = this.paragraphAt(position)

		return test(textOf(this.nodes[i] as Node).text, position - (this.starts[i] ?? 0))
	}

	// -----------------------------------------------------------------------------------------------------------
	// Gates

	private writeGate(): MacroDocxRefusal | undefined {
		const session = this.session
		const context = session.context

		if (this.tooLarge) return refusal(TOO_LARGE)
		if (session.readOnly) return refusal(READ_ONLY)
		if ((context.review.tracking || protectionOf(context).forcesTracking) && (context.identity.author ?? "") === "")
			return refusal(AUTHOR_NEEDED)

		return undefined
	}

	// Why [a, b] of `doc` (paragraph records i to j) cannot change: content controls other than editable rich
	// text, and for a replace tracked deletions and fields spanning paragraphs.
	private contentGate(doc: Node, a: number, b: number, i: number, j: number, replacing: boolean): MacroDocxRefusalKind | undefined {
		const part = this.session.story.part

		for (let k = i; k <= j; k++) {
			const node = this.nodes[k]

			if (node?.type !== nodes.paragraph) {
				if (replacing) return STRUCTURE

				continue
			}

			const start = this.pos[k] ?? 0
			const $start = doc.resolve(start)
			const paragraph = $start.parent

			for (let depth = $start.depth - 1; depth > 0; depth--) {
				const holder = $start.node(depth)

				if (holder.type === nodes.sdt && !editableControl(controlOf(part, holder))) return CONTROL
			}

			for (const span of controlSpans(paragraph, start)) {
				if (span.from <= b && span.to >= a && !editableControl(controlOf(part, span.mark))) return CONTROL
			}
		}

		if (!replacing) return undefined

		let why: MacroDocxRefusalKind | undefined

		if (a === b) {
			const $a = doc.resolve(a)

			if (deletedNode($a.nodeBefore) && deletedNode($a.nodeAfter)) return DELETED

			return undefined
		}

		doc.nodesBetween(a, b, node => {
			if (why !== undefined) return false
			if (node.type === nodes.field_char) why = STRUCTURE
			else if (node.isInline && deletedNode(node)) why = DELETED

			return why === undefined
		})

		return why
	}

	private protectionGate(a: number, b: number): MacroDocxRefusalKind | undefined {
		const open = this.open

		if (open === undefined) return undefined

		for (let k = 0; k < open.length; k += 2) if ((open[k] ?? 0) <= a && b <= (open[k + 1] ?? -1)) return undefined

		return PROTECTED
	}

	// The open ranges follow the steps the transaction made from step `from` on.
	private mapOpen(from: number): void {
		const open = this.open
		const tr = this.tr

		if (open === undefined || open.length === 0 || tr === undefined) return

		for (let k = from; k < tr.steps.length; k++) {
			const map = tr.mapping.maps[k]

			if (map === undefined) continue

			for (let n = 0; n < open.length; n++) open[n] = map.map(open[n] ?? 0, n % 2 === 0 ? -1 : 1)
		}
	}

	private charge(slots: number): boolean {
		this.slots += slots

		if (this.slots <= MAX_COPIED_SLOTS) return true

		this.tooLarge = true

		return false
	}

	private stop(): void {
		this.unsubscribe?.()
		this.unsubscribe = undefined
		this.tr = undefined
		this.open = undefined
		this.pos = []
		this.starts = []
		this.nodes = []
		this.length = 0
		this.foreign = new Mapping()
	}

	// A paragraph style the run named before the document defined it is defined now: formatting is resolved again.
	private restyled(): void {
		if (this.session.context.newStyles.size !== this.stylesAtStart) {
			this.stylesAtStart = this.session.context.newStyles.size
			this.session.redefined()
		}
	}
}

// A content control whose content a macro may change: rich text that typing may change, not showing its
// placeholder.
function editableControl(info: ReturnType<typeof controlOf>): boolean {
	return info !== undefined && info.type === "richText" && !info.showingPlaceholder && typeable(info) === undefined
}

function deletedNode(node: Node | null | undefined): boolean {
	return node?.marks.some(mark => mark.type === marks.deletion || mark.type === marks.move_from) === true
}

// The run patch as marks, or why it cannot be applied.
function runMarks(run: MacroRunPatch | undefined): Mark[] | MacroDocxRefusalKind {
	const out: Mark[] = []

	if (run === undefined) return out
	if (run.bold !== undefined) out.push(marks.bold.create({ value: run.bold, cs: run.bold }))
	if (run.italic !== undefined) out.push(marks.italic.create({ value: run.italic, cs: run.italic }))
	if (run.underline !== undefined) out.push(marks.underline.create({ style: run.underline ? "single" : "none" }))

	if (run.size !== undefined) {
		const halfPoints = Math.round(run.size * 2)

		if (!(halfPoints >= 2 && halfPoints <= MAX_HALF_POINTS)) return FONT_SIZE

		out.push(marks.size.create({ value: halfPoints, cs: halfPoints }))
	}

	if (run.font !== undefined) {
		if (run.font.length === 0 || run.font.length > MAX_FONT_NAME || !storableText(run.font) || /[\t\r\v]/.test(run.font))
			return FONT_NAME

		out.push(marks.font.create({ ascii: run.font, hAnsi: run.font, eastAsia: run.font, cs: run.font }))
	}

	if (run.color !== undefined) out.push(marks.color.create({ value: hexColor(run.color) }))

	return out
}

// `tr`'s steps (made on the session's document at run start) applied on `out` over what changed since (`over`,
// mapped from that document): each step mapped past the user's edits. Undefined when one no longer applies.
function rebase(tr: Transaction, over: Mapping, out: Transaction): Transaction | undefined {
	const count = tr.steps.length

	if (out.doc === tr.before) {
		for (const step of tr.steps) if (out.maybeStep(step).failed !== null) return undefined

		return out
	}

	const mapping = new Mapping()

	for (let k = count - 1; k >= 0; k--) {
		const map = tr.mapping.maps[k]

		if (map !== undefined) mapping.appendMap(map.invert())
	}

	mapping.appendMapping(over)

	for (let k = 0; k < count; k++) {
		const mapped = tr.steps[k]?.map(mapping.slice(count - k))

		if (mapped === undefined || mapped === null || out.maybeStep(mapped).failed !== null) return undefined

		// Mirrors the inverted map of the step it was made from.
		mapping.appendMap(mapped.getMap(), count - k - 1)
	}

	return out
}
