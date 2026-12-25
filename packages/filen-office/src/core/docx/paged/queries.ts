import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { SliceClock, runSliced } from "../../slicing"
import { LINE_INTS, LineFlag, LineInt } from "../../text/index"
import { NO_SOURCE, docxSchema, type DocxEditorSession } from "../edit/index"
import { hiddenTypes, nodeHidden } from "../edit/hidden"
import { Item, RevisionView, type Story, type StoryPart } from "../model/index"
import { shownFieldText } from "../layout/fields"
import { Region, SOURCE_INTS, SourceInt, type PageDisplayList } from "../layout/index"
import { Ns } from "../model/namespaces"
import { sectionStories } from "../stories/sections"
import { MAX_STYLE_DEPTH, canonicalStyleName, headingLevelOfName } from "../styles/styles"
import { heldBy, heldSessions, heldSteps, holds, orphanedNotes } from "../write/parts/notes"
import type { PagedEditor } from "./editor"
import type { OverlayRecord } from "./edits"

export { hiddenTypes }

// Questions an app asks about the whole document now and then (a word count, the headings to navigate by):
// computed on demand, never per keystroke. A count is kept per document state (and per block, so counting
// again after an edit reads only the blocks it changed); the outline per document state.

const nodes = docxSchema.nodes

export interface DocxTextCount {
	readonly words: number
	// Characters (code points) with and without spaces.
	readonly characters: number
	readonly charactersNoSpaces: number
	// Paragraphs holding something other than spaces.
	readonly paragraphs: number
}

export interface DocxWordCount extends DocxTextCount {
	// Pages laid out so far (all of them once the editor settled).
	readonly pages: number
	// Lines laid out on those pages (docxLineCount).
	readonly lines: number
}

export interface DocxWordCountOptions {
	// Word's "Include textboxes, footnotes and endnotes".
	readonly notesAndTextBoxes?: boolean
}

// Gives the host a turn between slices of a long count (no long task on a UI thread).
export interface DocxQuerySlicing {
	readonly pause: () => Promise<void>
	readonly sliceMs: number
	readonly now: () => number
}

// Word separates words by spaces; East Asian characters count one word each.
function isSpace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x2000 && code <= 0x200a) || code === 0x3000
}

function isEastAsian(code: number): boolean {
	return (
		(code >= 0x3040 && code <= 0x30ff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xff66 && code <= 0xff9f) ||
		(code >= 0x20000 && code <= 0x3ffff)
	)
}

class Counter {
	words = 0
	characters = 0
	charactersNoSpaces = 0
	paragraphs = 0
	private inWord = false
	private filled = false

	text(text: string): void {
		for (let k = 0; k < text.length; k++) {
			let code = text.charCodeAt(k)

			if (code >= 0xd800 && code <= 0xdbff && k + 1 < text.length) {
				const low = text.charCodeAt(k + 1)

				if (low >= 0xdc00 && low <= 0xdfff) {
					code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
					k++
				}
			}

			// An optional hyphen is invisible unless it breaks a line.
			if (code === 0xad) continue

			this.characters++

			if (isSpace(code)) {
				this.inWord = false

				continue
			}

			this.charactersNoSpaces++
			this.filled = true

			if (isEastAsian(code)) {
				this.words++
				this.inWord = false
			} else if (!this.inWord) {
				this.words++
				this.inWord = true
			}
		}
	}

	// A break between words that is no character (a line break, the end of a paragraph).
	gap(): void {
		this.inWord = false
	}

	endParagraph(): void {
		if (this.filled) this.paragraphs++

		this.filled = false
		this.inWord = false
	}

	add(count: DocxTextCount): void {
		this.words += count.words
		this.characters += count.characters
		this.charactersNoSpaces += count.charactersNoSpaces
		this.paragraphs += count.paragraphs
	}

	result(): DocxTextCount {
		return Object.freeze({
			words: this.words,
			characters: this.characters,
			charactersNoSpaces: this.charactersNoSpaces,
			paragraphs: this.paragraphs
		})
	}
}

// The view whose text counts in `view`: Markup shows deletions but does not count them.
function countedView(view: RevisionView): RevisionView {
	return view === RevisionView.Markup ? RevisionView.Final : view
}

// The text inline node `node` shows ("" for none; a line break is no character either).
export function inlineText(node: Node): string {
	switch (node.type) {
		case nodes.text:
			return node.text ?? ""
		case nodes.tab:
			return "\t"
		case nodes.hyphen:
			return node.attrs["soft"] === true ? "" : "‑"
		case nodes.symbol: {
			const char = node.attrs["char"] as number

			// A w:sym without a valid w:char shows nothing (as layout draws it).
			return char > 0 && char <= 0x10ffff ? String.fromCodePoint(char) : ""
		}
		// What it shows: a MACROBUTTON without a result its display text.
		case nodes.field:
			return shownFieldText(node.attrs["result"] as string, node.attrs["instruction"] as string)
		case nodes.run_object:
		case nodes.opaque_inline:
			return node.attrs["text"] as string
		default:
			return ""
	}
}

function countInline(counter: Counter, node: Node): void {
	if (node.type === nodes.break) counter.gap()
	else counter.text(inlineText(node))
}

// The paragraphs inside source item `item` (a block, or a story's container) as the file has them; wrappers, rows and
// cells a tracked change hides in `view` (a countedView) are left out whole, as layout leaves them out.
function countItem(counter: Counter, part: StoryPart, item: number, view: RevisionView): void {
	if (part.hidden(item, view)) return

	const end = part.end(item)
	const paragraph = (at: number): void => {
		for (const line of part.paragraphText(at, view).split("\n")) {
			counter.text(line)
			counter.gap()
		}

		counter.endParagraph()
	}

	if (part.kinds[item] === Item.Paragraph) {
		paragraph(item)

		return
	}

	for (let at = item + 1; at < end; at++) {
		if (part.kinds[at] !== Item.Paragraph) {
			if (part.hidden(at, view)) at = part.end(at) - 1

			continue
		}

		paragraph(at)
		at = part.end(at) - 1
	}
}

// `view` is a countedView, here and in countRangeOf.
function countBlock(counter: Counter, part: StoryPart, node: Node, view: RevisionView): void {
	if (nodeHidden(node, view)) return

	if (node.type === nodes.paragraph) {
		node.forEach(child => {
			if (!nodeHidden(child, view)) countInline(counter, child)
		})
		counter.endParagraph()

		return
	}

	// Kept as its source bytes: counted from the file.
	if (node.type === nodes.locked_block) {
		const src = node.attrs["src"] as number

		if (src >= 0) countItem(counter, part, src, view)

		return
	}

	node.forEach(child => countBlock(counter, part, child, view))
}

// Counts per top-level block and view, kept while the block is (blocks an edit did not touch keep theirs).
const BLOCK_COUNTS: readonly WeakMap<Node, DocxTextCount>[] = [new WeakMap(), new WeakMap(), new WeakMap()]
const DOC_COUNTS: readonly WeakMap<Node, DocxTextCount>[] = [new WeakMap(), new WeakMap(), new WeakMap()]

function blockCount(part: StoryPart, node: Node, view: RevisionView): DocxTextCount {
	const cache = BLOCK_COUNTS[view] as WeakMap<Node, DocxTextCount>
	let count = cache.get(node)

	if (count === undefined) {
		const counter = new Counter()

		countBlock(counter, part, node, countedView(view))
		count = counter.result()
		cache.set(node, count)
	}

	return count
}

// The words, characters and paragraphs of a session's document as `view` shows it.
export async function countSession(
	session: DocxEditorSession,
	view: RevisionView = RevisionView.Final,
	slicing?: DocxQuerySlicing
): Promise<DocxTextCount> {
	const doc = session.state.doc
	const part = session.story.part
	const done = (DOC_COUNTS[view] as WeakMap<Node, DocxTextCount>).get(doc)

	if (done !== undefined) return done

	const counter = new Counter()
	let sliceStart = slicing?.now() ?? 0

	for (let k = 0; k < doc.childCount; k++) {
		counter.add(blockCount(part, doc.child(k), view))

		if (slicing !== undefined && slicing.now() - sliceStart >= slicing.sliceMs) {
			await slicing.pause()
			sliceStart = slicing.now()
		}
	}

	const count = counter.result()

	;(DOC_COUNTS[view] as WeakMap<Node, DocxTextCount>).set(doc, count)

	return count
}

// Counts of stories never opened, per view: their text is the file's, which does not change.
const STORY_COUNTS: readonly WeakMap<Story, DocxTextCount>[] = [new WeakMap(), new WeakMap(), new WeakMap()]

function countModelStory(story: Story, editor: PagedEditor, view: RevisionView): DocxTextCount {
	const cache = STORY_COUNTS[view] as WeakMap<Story, DocxTextCount>
	let count = cache.get(story)

	if (count === undefined) {
		const counter = new Counter()

		if (story.item >= 0) countItem(counter, editor.edits.model.partOf(story), story.item, countedView(view))

		count = counter.result()
		cache.set(story, count)
	}

	return count
}

const NOTE_KINDS = new Set(["footnote", "endnote", "textbox"])

function drawingsOf(block: Node | null): Node[] {
	const out: Node[] = []

	block?.descendants(node => {
		if (node.type === nodes.drawing) out.push(node)
	})

	return out
}

// Whether text box `item` of a block laid out from an overlay part is in a drawing the editor made: the block as read
// from that part has its drawings in the document's order.
function inNewDrawing(record: OverlayRecord, item: number): boolean {
	const at = drawingsOf(record.story.shadowOf(record)).findIndex(node => {
		const src = node.attrs["src"] as number

		return src <= item && item < record.part.end(src)
	})

	return at >= 0 && drawingsOf(record.node)[at]?.attrs["src"] === NO_SOURCE
}

// Whether a story is shown in `view` (a countedView) as the documents are now: a note while a reference to it is, a text
// box while its drawing and the story holding it are, a header or footer while a section refers to it. What the documents
// hold is what the save goes by (write/parts/notes.ts, stories/sections.ts); every other story is shown.
async function shownStories(
	editor: PagedEditor,
	view: RevisionView,
	clock: SliceClock | undefined
): Promise<(story: Story | undefined) => boolean> {
	const { edits, sessions } = editor
	const model = edits.model
	const docs = sessions.map(session => session.state.doc)
	const owners = new Map(sessions.map((session, k) => [session.story.story, docs[k] ?? session.state.doc]))

	// Every note reference shown ("kind:id").
	const references = new Set<string>()
	const held = heldSessions(sessions, docs, view)

	for (const [k, session] of sessions.entries()) {
		const { ids } = await runSliced(heldSteps(docs[k] ?? session.state.doc, session.story.part, view), clock)

		if (ids.size > 0 && held(k)) for (const key of ids) references.add(key)
	}

	const orphans = new Map(
		[...orphanedNotes(editor.body.session.context, sessions, docs, view)].map(([part, items]) => [part, new Set(items)])
	)
	const headers = sectionStories(editor.body.session.context, docs)
	const shown = (story: Story | undefined): boolean => {
		const part = story === undefined ? undefined : model.parts[story.part]

		if (story === undefined || part === undefined) return false

		if (story.kind === "footnote" || story.kind === "endnote")
			return edits.addedStory(story.index)
				? references.has(`${story.kind}:${story.id ?? ""}`)
				: orphans.get(part)?.has(story.item) !== true

		if (story.kind === "header" || story.kind === "footer") return headers.has(story.index)
		if (story.kind !== "textbox") return true

		const parent = model.stories[story.parent]

		// One of an overlay part: that part holds the block as the document has it now.
		if (story.index >= edits.storyCount && !edits.addedStory(story.index)) {
			if (part.hiddenByAncestor(story.item, view)) return false
			if (parent?.kind === "textbox") return shown(parent)

			const record = edits.recordAt(story.part, story.item)
			const owner = record?.story.story.story

			if (record === undefined || owner === undefined) return false
			// A block of a copied header or note has the copy's own text boxes too, which are stories themselves.
			if (owner.item >= 0 && edits.addedStory(owner.index) && !inNewDrawing(record, story.item)) return false

			return shown(owner)
		}

		const doc = parent === undefined ? undefined : owners.get(parent)

		return (
			(doc === undefined ? !part.hiddenByAncestor(story.item, view) : holds(part, heldBy(doc, part, view), [story.item], view)) &&
			shown(parent)
		)
	}

	return shown
}

// Word's word count of the body (and, with the option, of text boxes, footnotes and endnotes), in the
// revision view the editor shows. Stories open in the editor count as edited; the others as the file has them.
export async function docxWordCount(
	editor: PagedEditor,
	options: DocxWordCountOptions = {},
	slicing?: DocxQuerySlicing
): Promise<DocxWordCount> {
	const view = editor.edits.view
	const counter = new Counter()

	counter.add(await countSession(editor.body.session, view, slicing))

	if (options.notesAndTextBoxes === true) {
		const edits = editor.edits
		const open = new Map<Story, DocxEditorSession>()

		for (const session of editor.sessions) open.set(session.story.story, session)

		let shown: ((story: Story) => boolean) | undefined

		for (const story of edits.model.stories) {
			if (story === undefined || !NOTE_KINDS.has(story.kind) || (story.noteType !== undefined && story.noteType !== "normal"))
				continue

			// Stories of overlay parts lay out edited blocks of the document's own (counted there), except text
			// boxes no source story stands for.
			if (story.index >= edits.storyCount && !edits.addedStory(story.index) && !edits.overlayTextbox(story.index)) continue

			shown ??= await shownStories(editor, countedView(view), slicing === undefined ? undefined : new SliceClock(slicing))

			if (!shown(story)) continue

			const session = open.get(story)

			counter.add(session === undefined ? countModelStory(story, editor, view) : await countSession(session, view, slicing))
		}
	}

	return { ...counter.result(), pages: editor.pageCount, lines: docxLineCount(editor, options) }
}

function countRangeOf(counter: Counter, part: StoryPart, node: Node, pos: number, from: number, to: number, view: RevisionView): void {
	const end = pos + node.nodeSize

	if (end <= from || pos >= to || nodeHidden(node, view)) return

	if (pos >= from && end <= to) {
		countBlock(counter, part, node, view)

		return
	}

	if (node.type === nodes.paragraph) {
		node.forEach((child, offset) => {
			const start = pos + 1 + offset
			const stop = start + child.nodeSize

			if (stop <= from || start >= to || nodeHidden(child, view)) return

			if (child.isText) counter.text((child.text ?? "").slice(Math.max(from, start) - start, Math.min(to, stop) - start))
			else countInline(counter, child)
		})
		counter.endParagraph()

		return
	}

	// An atom reached in part is counted whole.
	if (node.type === nodes.locked_block) {
		countBlock(counter, part, node, view)

		return
	}

	node.forEach((child, offset) => countRangeOf(counter, part, child, pos + 1 + offset, from, to, view))
}

// The words, characters and paragraphs between positions `from` and `to` of a session's document as `view`
// shows it (Word's count of a selection): blocks wholly inside are read from the counts kept per block.
export function countRange(session: DocxEditorSession, from: number, to: number, view: RevisionView = RevisionView.Final): DocxTextCount {
	const counter = new Counter()
	const doc = session.state.doc
	const part = session.story.part

	if (from >= to) return counter.result()

	doc.forEach((child, offset) => {
		const end = offset + child.nodeSize

		if (end <= from || offset >= to) return

		if (offset >= from && end <= to) counter.add(blockCount(part, child, view))
		else countRangeOf(counter, part, child, offset, from, to, countedView(view))
	})

	return counter.result()
}

// ---- lines ----------------------------------------------------------------------------------------------

// Lines a page shows of the body, and of notes and text boxes: kept per layout of a page (PageDisplayList.content, which
// an evicted page keeps).
const PAGE_LINES = new WeakMap<object, PageLines>()

interface PageLines {
	readonly body: number
	readonly notes: number
}

// Evicted pages laid out again at once to count their lines.
const COUNT_BATCH = 16

// The region line `line` of `page` is in, or -1 (no source, or a segment continuing the same row past a float).
function lineRegion(page: PageDisplayList, line: number): number {
	const i = line * LINE_INTS

	if (((page.text.lineInts[i + LineInt.FLAGS] ?? 0) & LineFlag.CONTINUES) !== 0) return -1

	const source = page.text.lineInts[i + LineInt.SOURCE] ?? -1

	return source < 0 ? -1 : (page.sourceInts[source * SOURCE_INTS + SourceInt.REGION] ?? -1)
}

function isNoteRegion(region: number): boolean {
	return region === Region.FOOTNOTE || region === Region.ENDNOTE || region === Region.TEXTBOX
}

// The lines of a page showing what it shows (an evicted one has none to count).
function pageLines(page: PageDisplayList): PageLines {
	let lines = PAGE_LINES.get(page.content)

	if (lines === undefined) {
		let body = 0
		let notes = 0

		for (let line = 0; line < page.text.lineCount; line++) {
			const region = lineRegion(page, line)

			if (region === Region.BODY) body++
			else if (isNoteRegion(region)) notes++
		}

		lines = { body, notes }
		PAGE_LINES.set(page.content, lines)
	}

	return lines
}

// Each of pages [first, last] with its lines, counted once per layout of the page: evicted pages not counted yet are
// laid out again for it, a few at a time (one the layout has not laid out again yet is passed over).
function eachPageLines(editor: PagedEditor, first: number, last: number, each: (lines: PageLines) => void): void {
	for (let index = first; index <= last; index++) {
		const info = editor.pageInfo(index)

		if (info === undefined) continue

		const kept = PAGE_LINES.get(info.content)

		if (kept !== undefined || info.resident) {
			each(kept ?? pageLines(info))

			continue
		}

		let end = index

		while (end < last && end - index < COUNT_BATCH - 1) {
			const next = editor.pageInfo(end + 1)

			if (next === undefined || next.resident || PAGE_LINES.has(next.content)) break

			end++
		}

		for (const page of editor.peekPages(index, end)) if (page?.resident === true) each(pageLines(page))

		index = end
	}
}

// Word's line count: the lines laid out of the body (headers, footers and line numbers left out), and with the
// option, of text boxes, footnotes and endnotes. A page laid out again is read again; the others keep theirs.
export function docxLineCount(editor: PagedEditor, options: DocxWordCountOptions = {}): number {
	let count = 0

	eachPageLines(editor, 0, editor.pageCount - 1, lines => {
		count += lines.body + (options.notesAndTextBoxes === true ? lines.notes : 0)
	})

	return count
}

// The pages and body lines positions `from` to `to` of the body are laid out on (Word's count of a selection), or
// undefined while either end is not laid out.
export function docxRangeLayout(
	editor: PagedEditor,
	from: number,
	to: number
): { readonly pages: number; readonly lines: number } | undefined {
	const geometry = editor.body.geometry
	const start = geometry.locate(from, 1)
	const end = geometry.locate(Math.max(from, to), -1)

	if (start === undefined || end === undefined || end.page < start.page) return undefined

	let lines = 0

	// The pages between the ends are counted whole.
	eachPageLines(editor, start.page + 1, end.page - 1, counted => {
		lines += counted.body
	})

	for (const index of start.page === end.page ? [start.page] : [start.page, end.page]) {
		const page = editor.page(index)

		if (page === undefined) continue

		const first = index === start.page ? start.line : 0
		let last = index === end.page ? end.line : page.text.lineCount - 1

		// The end's row goes on past a float: it counts at its last segment.
		while (last + 1 < page.text.lineCount && ((page.text.lineInts[last * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.CONTINUES) !== 0)
			last++

		for (let line = first; line <= last; line++) if (lineRegion(page, line) === Region.BODY) lines++
	}

	return { pages: end.page - start.page + 1, lines }
}

// ---- outline --------------------------------------------------------------------------------------------

export interface DocxOutlineEntry {
	// Outline level, 0 (Heading 1) to 8.
	readonly level: number
	readonly text: string
	// The heading paragraph's position in the body's document (`doc`).
	readonly pos: number
}

export interface DocxOutline {
	// The body's document the positions are in.
	readonly doc: Node
	readonly entries: readonly DocxOutlineEntry[]
}

// Characters of a heading an outline shows.
const MAX_HEADING = 255
const OUTLINES: readonly WeakMap<Node, DocxOutline>[] = [new WeakMap(), new WeakMap(), new WeakMap()]

// A resolver of paragraphs' outline levels (w:outlineLvl, 0–8; 9 or undefined: body text) in a session's story,
// from their style or direct formatting; it keeps the levels of the styles it read, so make one per pass.
export function outlineLevels(session: Pick<DocxEditorSession, "formats" | "story" | "context">): (node: Node) => number | undefined {
	const formats = session.formats
	const part = session.story.part
	const styleLevels = new Map<string | null, number | undefined>()
	// The outline level Word gives a built-in heading style (heading N, or a style based on one) whose definition
	// sets none, or one an edit added that the file does not define yet: N − 1, fixed for those styles in Word. A
	// style that sets a level itself has it, whatever heading it is based on: only body text (9) gets here.
	const headingStyleLevel = (styleId: string | null): number | undefined => {
		const { styles, newStyles } = session.context
		let id = styleId

		for (let depth = 0; id !== null && depth < MAX_STYLE_DEPTH; depth++) {
			const style = styles.byId(id)
			const added = newStyles.get(id)
			const name = style?.canonicalName ?? (added === undefined ? undefined : canonicalStyleName(added))
			const heading = name === undefined ? undefined : headingLevelOfName(name)

			if (heading !== undefined) return heading - 1
			if (style?.paragraph.outlineLevel !== undefined) return undefined

			id = style?.basedOn ?? null
		}

		return undefined
	}
	// A paragraph's outline level: its style's, unless its own properties or a list may set one (then it is
	// resolved in full). Most paragraphs are resolved by their style alone.
	const levelOf = (node: Node): number | undefined => {
		const src = node.attrs["src"] as number
		const row = src === NO_SOURCE ? -1 : (part.aux[src] ?? -1)
		const pPr = row < 0 ? -1 : (part.paragraphs.pPr[row] ?? -1)
		const styleId = node.attrs["styleId"] as string | null

		// Its own w:outlineLvl decides (9: body text).
		if (pPr >= 0 && part.reader.child(pPr, Ns.W, "outlineLvl") >= 0) return formats.paragraph(node).props.outlineLevel

		if (node.attrs["numId"] !== null) return formats.paragraph(node).props.outlineLevel ?? headingStyleLevel(styleId)

		if (!styleLevels.has(styleId)) {
			const style = formats.styleParagraph(styleId)

			styleLevels.set(styleId, style.props.numbering === undefined ? (style.props.outlineLevel ?? headingStyleLevel(styleId)) : -1)
		}

		const level = styleLevels.get(styleId)

		return level === -1 ? (formats.paragraph(node).props.outlineLevel ?? headingStyleLevel(styleId)) : level
	}

	return levelOf
}

// The body's headings (paragraphs with an outline level, from their style or direct formatting), in document
// order: Word's navigation pane.
export function docxOutline(editor: PagedEditor): DocxOutline {
	const session = editor.body.session
	const doc = session.state.doc
	const view = editor.edits.view
	const cache = OUTLINES[view] as WeakMap<Node, DocxOutline>
	let outline = cache.get(doc)

	if (outline !== undefined) return outline

	const hidden = hiddenTypes(view)
	const entries: DocxOutlineEntry[] = []
	const levelOf = outlineLevels(session)

	doc.descendants((node, pos) => {
		if (node.type !== nodes.paragraph) return node.type !== nodes.locked_block

		const level = levelOf(node)

		if (level !== undefined && level < 9) {
			let text = ""

			// A tab or line break reads as a space.
			node.forEach(child => {
				if (!hidden.some(type => type.isInSet(child.marks) !== undefined))
					text += child.type === nodes.break ? " " : inlineText(child)
			})

			text = text.replace(/\s+/g, " ").trim()

			if (text !== "") entries.push(Object.freeze({ level, text: text.slice(0, MAX_HEADING), pos }))
		}

		return false
	})

	outline = Object.freeze({ doc, entries: Object.freeze(entries) })
	cache.set(doc, outline)

	return outline
}

// Puts the caret at the start of an outline entry's heading (in the body, which it enters). After edits the
// heading is found again by its level and text, the nearest to where it was; false when it is gone.
export function goToOutlineEntry(editor: PagedEditor, outline: DocxOutline, entry: DocxOutlineEntry): boolean {
	const session = editor.body.session
	const current = docxOutline(editor)
	let target: DocxOutlineEntry | undefined = current === outline ? entry : undefined

	if (target === undefined) {
		const index = outline.entries.indexOf(entry)
		let best = Number.POSITIVE_INFINITY

		current.entries.forEach((candidate, at) => {
			const distance = Math.abs(at - index)

			if (candidate.level === entry.level && candidate.text === entry.text && distance < best) {
				best = distance
				target = candidate
			}
		})
	}

	if (target === undefined) return false

	editor.exitStory()

	return editor.dispatch(session.state.tr.setSelection(TextSelection.create(current.doc, target.pos + 1)).scrollIntoView())
}

// The index of the entry whose heading governs position `pos` (the last one at or before it), or -1.
export function outlineEntryAt(outline: DocxOutline, pos: number): number {
	const entries = outline.entries
	let low = 0
	let high = entries.length - 1
	let found = -1

	while (low <= high) {
		const middle = (low + high) >> 1

		if ((entries[middle]?.pos ?? 0) <= pos) {
			found = middle
			low = middle + 1
		} else high = middle - 1
	}

	return found
}

// The index of the first entry after entry `index`'s subheadings (the next of its level or a higher one), or the
// entry count: entries `index` to it are what collapsing or moving that heading takes.
export function outlineSectionEnd(outline: DocxOutline, index: number): number {
	const entries = outline.entries
	const level = entries[index]?.level ?? -1

	for (let next = index + 1; next < entries.length; next++) if ((entries[next]?.level ?? 0) <= level) return next

	return entries.length
}

// Where the top-level block holding `pos` starts.
function topStart(doc: Node, pos: number): number {
	const resolved = doc.resolve(pos)

	return resolved.depth === 0 ? pos : resolved.before(1)
}

// Whether entry `index` can be moved with its content (Word's drag in the navigation pane): its heading is a
// paragraph of the body itself, not of a table.
export function canMoveOutlineEntry(outline: DocxOutline, index: number): boolean {
	const entry = outline.entries[index]

	return entry !== undefined && outline.doc.resolve(entry.pos).depth === 0
}

// Moves heading `index` with everything under it (to the next heading of its level or a higher one) to before
// heading `before`, or to the end of the document for the entry count, as Word's navigation pane drags headings.
// The caret goes to the heading moved. False when the outline is not the body's current one, the heading cannot
// move (canMoveOutlineEntry), the place is within what moves, or the editor refuses the edit (protection).
export function moveOutlineEntry(editor: PagedEditor, outline: DocxOutline, index: number, before: number): boolean {
	const entries = outline.entries
	const session = editor.body.session
	const doc = session.state.doc

	if (outline.doc !== doc || docxOutline(editor) !== outline || !canMoveOutlineEntry(outline, index)) return false

	const last = outlineSectionEnd(outline, index)

	if (before >= index && before <= last) return false

	const start = (entries[index] as DocxOutlineEntry).pos
	const endEntry = entries[last]
	const end = endEntry === undefined ? doc.content.size : topStart(doc, endEntry.pos)
	const beforeEntry = entries[before]
	const target = beforeEntry === undefined ? doc.content.size : topStart(doc, beforeEntry.pos)

	if (target >= start && target <= end) return false

	const content = doc.slice(start, end).content
	const tr = session.state.tr
	let at = target

	if (target > end) {
		tr.insert(target, content)
		tr.delete(start, end)
		at = target - (end - start)
	} else {
		tr.delete(start, end)
		tr.insert(target, content)
	}

	editor.exitStory()

	return editor.dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 1)).scrollIntoView())
}
