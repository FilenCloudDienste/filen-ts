import { Fragment, Slice, type Mark, type Node, type NodeType, type ResolvedPos } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"
import { ReplaceStep, Transform } from "prosemirror-transform"
import { bytesSource } from "../../opc/index"
import { openDocxPackage } from "../package"
import { Item, RevisionView, buildDocxModel, revisionHidden, type StoryPart } from "../model/index"
import { NO_SOURCE, REVISION_MARKS, docxSchema, tableEdge } from "../edit/schema"
import type { FormatResolver } from "../edit/formats"
import type { DocxEditorSession } from "../edit/session"
import { shownFieldText } from "../layout/fields"
import { MAX_COMPARE_PARAGRAPHS, MAX_COMPARE_TEXT, comparableText } from "../edit/commands/review"
import { MAX_COPIED_SLOTS, RebuildStep, type Replace } from "../edit/invariants/core"
import { MARK_FLAGS, isDeleted, prebuiltTracking, splitParagraphMark, trackedDeletionOf, withParagraphChange } from "./track"
import type { Slicing } from "../../slicing"

// Compare Documents (Word's Review > Compare, Writer's Edit > Track Changes > Compare Document): the body of the
// open document (the original) becomes the revised version's, every difference recorded as a tracked change of
// the author's, in one undo step. Documents are compared as text, paragraph by paragraph and then word by word
// inside the paragraphs that differ; what is no text of its own (pictures, notes, fields, rubies, bookmarks) is kept
// as it is, and inserted text takes the formatting where it goes. The revised version is a list of paragraphs (tabs as
// "\t", line breaks as "\n", page and column breaks as "\f"), as compareParagraphs reads them from a .docx.
// Tables keep their cells (a cell ends in a paragraph, and the revised version has no cells to add): a row whose
// text all goes is deleted whole, paragraphs added before the first one of a table or content control go before it,
// those after a table ending the body go after it, and paragraphs a cell loses otherwise leave it empty. A content
// control keeps its last paragraph (a tracked deletion cannot take its mark), so one whose text all goes leaves an
// empty paragraph. Locked blocks stay; what follows one goes in paragraphs of its own.

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// Pairs of sequences compared by a table of common lengths (2 bytes per pair) up to this many pairs; longer ones
// align on the items unique to both first.
const TABLE_LIMIT = 1_000_000

// The paragraph end, a token of its own.
const PARAGRAPH_END = 0

// Entries of the alignment's work stack besides ranges.
const RUN = -1
const PAIRS = -2

// `text` without what comparableText refuses (a carriage return is dropped: a line break is "\n").
function comparable(text: string): string {
	if (comparableText(text)) return text

	let out = ""

	for (const char of text) if (comparableText(char)) out += char

	return out
}

// ---- the revised version --------------------------------------------------------------------------------------

// The paragraphs of a .docx's body as the document shows them with every tracked change accepted (table cells'
// paragraphs in order), for compareTransaction; undefined when the file cannot be opened. `slicing`: the package
// is inflated, parsed and built in slices (a pause that throws ends the read there).
export async function compareParagraphs(bytes: Uint8Array, options: { readonly slicing?: Slicing } = {}): Promise<string[] | undefined> {
	const opened = await openDocxPackage(bytesSource(bytes))

	if (!opened.ok) return undefined

	const model = await buildDocxModel(opened.package, options.slicing === undefined ? {} : { slicing: options.slicing })
	const body = model.body
	const part = body === undefined ? undefined : model.parts[body.part]

	if (body === undefined || part === undefined) return undefined

	const reading = newReading()

	if (!collect(part, body.item, reading)) return undefined

	endOpen(reading, true)

	return reading.out
}

// The paragraphs of plain text (its lines), for compareTransaction; undefined past the limits.
export function compareTextParagraphs(text: string): string[] | undefined {
	if (text.length > MAX_COMPARE_TEXT * 2) return undefined

	const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\n|\r/u).map(comparable)

	// A last line break ends the last line.
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()

	let total = 0

	for (const line of lines) total += line.length

	return lines.length > MAX_COMPARE_PARAGRAPHS || total > MAX_COMPARE_TEXT ? undefined : lines
}

// Paragraphs as read so far. `open`: the last one's mark is deleted, so it goes on in the next paragraph.
interface Reading {
	readonly out: string[]
	pending: string
	open: boolean
	total: number
}

function newReading(): Reading {
	return { out: [], pending: "", open: false, total: 0 }
}

// Ends the open paragraph where no paragraph follows: a deleted mark joins nothing over the edge of a table, cell or
// content control. Left empty, the paragraph goes (`dropped`) before a block and last in the body, as Accept All
// takes it out; a cell or content control keeps its last one. (Next to a table Accept All may leave one empty:
// both sides leave it out.)
function endOpen(reading: Reading, dropped: boolean): void {
	if (reading.open && !(dropped && reading.pending === "")) reading.out.push(reading.pending)

	reading.pending = ""
	reading.open = false
}

// Block-level wrappers whose children are read in order (an AlternateContent's choices are one block each: none
// is read).
const BLOCK_CONTAINERS: ReadonlySet<number> = new Set([
	Item.Table,
	Item.Row,
	Item.Cell,
	Item.Sdt,
	Item.CustomXml,
	Item.SmartTag,
	Item.Insertion,
	Item.Deletion,
	Item.MoveFrom,
	Item.MoveTo
])

// Appends the paragraphs inside `item`; false past the limits.
function collect(part: StoryPart, item: number, reading: Reading): boolean {
	for (let child = part.firstChild(item); child >= 0; child = part.nextSibling(child))
		if (!collectBlock(part, child, reading)) return false

	return true
}

// Appends the paragraphs of the block `item` (a paragraph's own); false past the limits.
function collectBlock(part: StoryPart, item: number, reading: Reading): boolean {
	const kind = part.kinds[item] ?? 0

	if (kind === Item.Paragraph) {
		const text = comparable(part.paragraphText(item, RevisionView.Final, undefined, true))

		reading.total += text.length
		reading.pending += text
		reading.open = true

		// A deleted paragraph mark joins the paragraph to the next one.
		if (!part.paragraphMarkHidden(item, RevisionView.Final)) endOpen(reading, false)

		return reading.out.length <= MAX_COMPARE_PARAGRAPHS && reading.total <= MAX_COMPARE_TEXT
	}

	// Range markers and the section's properties stand between paragraphs without parting them.
	if ((kind >= Item.BookmarkStart && kind <= Item.CustomXmlRangeMarker) || kind === Item.SectionProperties) return true
	if (kind === Item.Table && !showsRows(part, item)) return true

	endOpen(reading, true)

	if (!BLOCK_CONTAINERS.has(kind) || part.hidden(item, RevisionView.Final)) return true
	if (!collect(part, item, reading)) return false

	endOpen(reading, false)

	return true
}

// Whether table `item` (or a wrapper of rows in one) has a row left: Accept All takes out one with none, joining
// the paragraphs around it.
function showsRows(part: StoryPart, item: number): boolean {
	for (let child = part.firstChild(item); child >= 0; child = part.nextSibling(child)) {
		if (part.hidden(child, RevisionView.Final)) continue
		if (part.kinds[child] === Item.Row || (BLOCK_CONTAINERS.has(part.kinds[child] ?? 0) && showsRows(part, child))) return true
	}

	return false
}

// ---- the open document ----------------------------------------------------------------------------------------

// A paragraph as compared: one or more paragraph nodes (a deleted paragraph mark joins a node to the next), or one
// of locked content (compared by its text, never changed): of a locked block (the node of each of its paragraphs),
// or joined of nodes some of which are locked paragraphs.
interface Group {
	readonly paragraphs: { readonly node: Node; readonly pos: number }[]
	readonly locked: boolean
	readonly text: string
}

function paragraphShownText(node: Node, part: StoryPart): string {
	let out = ""

	node.forEach(child => {
		out += shownText(child, part)
	})

	return out
}

// What an inline node shows as compared text: text not deleted, tabs, breaks, hyphens, symbols, field results, the
// text of what is kept as its bytes. `part` holds the sources of the document.
function shownText(child: Node, part: StoryPart): string {
	if (isDeleted(child)) return ""
	if (child.isText) return child.text ?? ""

	switch (child.type) {
		case nodes.tab:
			return "\t"
		case nodes.break:
			return child.attrs["type"] === "textWrapping" || child.attrs["cr"] === true ? "\n" : "\f"
		case nodes.hyphen:
			return child.attrs["soft"] === true ? "\u00ad" : "\u2011"
		case nodes.symbol: {
			const char = child.attrs["char"] as number

			return char > 0 && char <= 0x10ffff && (char < 0xd800 || char > 0xdfff) ? String.fromCodePoint(char) : ""
		}
		case nodes.field:
			return comparable(fieldText(child, part))
		case nodes.run_object:
		case nodes.opaque_inline:
			return comparable(child.attrs["text"] as string)
		default:
			return ""
	}
}

// A field's text as paragraphText reads it: its result, else a MACROBUTTON's display text (read from the source, which
// may hold other fields in it).
function fieldText(field: Node, part: StoryPart): string {
	const result = field.attrs["result"] as string
	const src = field.attrs["src"] as number
	const index = result !== "" || src === NO_SOURCE || field.attrs["simple"] === true ? -1 : part.fieldOf(src + 1)

	return (index < 0 ? undefined : part.macroButtonDisplay(index)) ?? shownFieldText(result, field.attrs["instruction"] as string)
}

function markDeleted(node: Node): boolean {
	return revisionHidden(node.attrs["revision"] as number, RevisionView.Final)
}

// The body's paragraphs in order (inside tables and content controls too), rows and cells deleted left out, as
// collect reads them from a file: `part` holds the sources of the document.
function groupsOf(doc: Node, part: StoryPart): Group[] {
	const out: Group[] = []
	let open: { node: Node; pos: number }[] = []

	// As endOpen. Locked paragraphs with text lock what is joined to them; ones without leave it as it is.
	const close = (dropped: boolean): void => {
		const free = open.filter(({ node }) => node.type !== nodes.locked_block)
		let text = ""
		let held = free.length === 0

		for (const { node } of open) {
			const own = node.type === nodes.locked_block ? lockedText(node) : paragraphShownText(node, part)

			text += own
			held ||= own !== "" && node.type === nodes.locked_block
		}

		if (open.length > 0 && (!dropped || text !== "")) out.push({ paragraphs: held ? open : free, locked: held, text })

		open = []
	}

	// A locked paragraph's text.
	const lockedText = (node: Node): string =>
		comparable(part.paragraphText(node.attrs["src"] as number, RevisionView.Final, undefined, true))

	const locked = (node: Node, pos: number): void => {
		const src = node.attrs["src"] as number

		if (src !== NO_SOURCE && part.kinds[src] === Item.Paragraph) {
			open.push({ node, pos })

			if (!part.paragraphMarkHidden(src, RevisionView.Final)) close(false)

			return
		}

		if (src !== NO_SOURCE && part.kinds[src] === Item.Table && !showsRows(part, src)) return

		close(true)

		if (src === NO_SOURCE) {
			out.push({ paragraphs: [{ node, pos }], locked: true, text: comparable(node.attrs["text"] as string) })

			return
		}

		const reading = newReading()

		collectBlock(part, src, reading)
		endOpen(reading, false)

		for (const text of reading.out) out.push({ paragraphs: [{ node, pos }], locked: true, text })
	}

	const walk = (parent: Node, start: number): void => {
		parent.forEach((child, offset) => {
			const pos = start + offset

			if (child.type === nodes.paragraph) {
				open.push({ node: child, pos })

				if (!markDeleted(child)) close(false)
			} else if (child.type === nodes.locked_block) locked(child, pos)
			else if (!child.isLeaf) {
				if ((child.type === nodes.table_row || child.type === nodes.table_cell) && markDeleted(child)) return
				if (child.type === nodes.table && child.children.every(markDeleted)) return

				close(true)
				walk(child, pos + 1)
				close(false)
			}
		})
	}

	walk(doc, 0)
	close(true)

	return out
}

// ---- alignment -------------------------------------------------------------------------------------------------

// Pairs of equal items of `a` and `b` (flat: index in a, index in b), in order: a longest common subsequence
// where the table allows, else anchored on items unique to both sides (patience), the rest left unpaired.
export function alignSequences(a: Int32Array, b: Int32Array): number[] {
	const out: number[] = []
	// Work left, last first: a range to align [a0, a1, b0, b1], a run of pairs [RUN, i, j, n] or pairs found
	// [PAIRS, i, j, i, j, ...].
	const stack: number[][] = [[0, a.length, 0, b.length]]

	for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
		const [kind = 0, second = 0, third = 0, fourth = 0] = entry

		if (kind === RUN) {
			for (let k = 0; k < fourth; k++) out.push(second + k, third + k)

			continue
		}

		if (kind === PAIRS) {
			for (let k = 1; k < entry.length; k++) out.push(entry[k] ?? 0)

			continue
		}

		let a0 = kind
		let a1 = second
		let b0 = third
		let b1 = fourth
		const headA = a0
		const headB = b0

		while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
			a0++
			b0++
		}

		let tail = 0

		while (a1 > a0 && b1 > b0 && a[a1 - 1] === b[b1 - 1]) {
			a1--
			b1--
			tail++
		}

		if (tail > 0) stack.push([RUN, a1, b1, tail])
		if (a1 > a0 && b1 > b0) {
			if ((a1 - a0) * (b1 - b0) <= TABLE_LIMIT) stack.push(tablePairs(a, b, a0, a1, b0, b1))
			else pushAnchored(a, b, a0, a1, b0, b1, stack)
		}
		if (a0 > headA) stack.push([RUN, headA, headB, a0 - headA])
	}

	return out
}

// A longest common subsequence of a[a0, a1) and b[b0, b1) as a PAIRS entry.
function tablePairs(a: Int32Array, b: Int32Array, a0: number, a1: number, b0: number, b1: number): number[] {
	const n = a1 - a0
	const m = b1 - b0
	const width = m + 1
	// Lengths fit: n * m is at most TABLE_LIMIT, so the shorter side is under 65536.
	const lengths = new Uint16Array((n + 1) * width)

	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			lengths[i * width + j] =
				a[a0 + i] === b[b0 + j]
					? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
					: Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0)
		}
	}

	const pairs: number[] = [PAIRS]
	let i = 0
	let j = 0

	while (i < n && j < m) {
		if (a[a0 + i] === b[b0 + j]) {
			pairs.push(a0 + i, b0 + j)
			i++
			j++
		} else if ((lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0)) i++
		else j++
	}

	return pairs
}

// Anchors a[a0, a1) and b[b0, b1) on the items occurring once in each, in an order both keep (the longest
// increasing run of their positions in b), and queues the ranges between them.
function pushAnchored(a: Int32Array, b: Int32Array, a0: number, a1: number, b0: number, b1: number, stack: number[][]): void {
	const inA = new Map<number, number>()
	const inB = new Map<number, number>()

	for (let i = a0; i < a1; i++) {
		const id = a[i] ?? 0

		inA.set(id, inA.has(id) ? -1 : i)
	}

	for (let j = b0; j < b1; j++) {
		const id = b[j] ?? 0

		inB.set(id, inB.has(id) ? -1 : j)
	}

	// Unique in both, in a's order: their positions in b.
	const anchorA: number[] = []
	const anchorB: number[] = []

	for (let i = a0; i < a1; i++) {
		const at = inA.get(a[i] ?? 0) ?? -1
		const j = at === i ? (inB.get(a[i] ?? 0) ?? -1) : -1

		if (j >= 0) {
			anchorA.push(i)
			anchorB.push(j)
		}
	}

	const chosen = increasingRun(anchorB)

	if (chosen.length === 0) return

	// Last range first: the stack pops in order.
	let nextA = a1
	let nextB = b1

	for (let k = chosen.length - 1; k >= 0; k--) {
		const index = chosen[k] ?? 0
		const i = anchorA[index] ?? 0
		const j = anchorB[index] ?? 0

		stack.push([i + 1, nextA, j + 1, nextB])
		stack.push([RUN, i, j, 1])
		nextA = i
		nextB = j
	}

	stack.push([a0, nextA, b0, nextB])
}

// Indices into `values` of a longest strictly increasing subsequence (patience sorting, O(n log n)).
function increasingRun(values: readonly number[]): number[] {
	const tails: number[] = []
	const previous = new Int32Array(values.length).fill(-1)

	for (let k = 0; k < values.length; k++) {
		const value = values[k] ?? 0
		let low = 0
		let high = tails.length

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((values[tails[mid] ?? 0] ?? 0) < value) low = mid + 1
			else high = mid
		}

		if (low > 0) previous[k] = tails[low - 1] ?? -1

		tails[low] = k
	}

	const out: number[] = []

	for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = previous[k] ?? -1) out.push(k)

	return out.reverse()
}

// ---- tokens -------------------------------------------------------------------------------------------------

const WORD = /[\p{L}\p{N}\p{M}_]/u

// Text split into words, runs of spaces and single other characters.
function tokenize(text: string, each: (start: number, end: number) => void): void {
	let k = 0

	while (k < text.length) {
		const start = k
		const char = text.codePointAt(k) ?? 0
		const size = char > 0xffff ? 2 : 1
		const symbol = text.slice(k, k + size)

		k += size

		if (WORD.test(symbol)) {
			while (k < text.length) {
				const next = text.codePointAt(k) ?? 0
				const width = next > 0xffff ? 2 : 1

				if (!WORD.test(text.slice(k, k + width))) break

				k += width
			}
		} else if (symbol === " ") while (text.charCodeAt(k) === 0x20) k++

		each(start, k)
	}
}

class Interner {
	private readonly ids = new Map<string, number>()
	private fresh = 0

	id(text: string): number {
		let id = this.ids.get(text)

		if (id === undefined) {
			id = this.ids.size + 1
			this.ids.set(text, id)
		}

		return id
	}

	// An id equal to nothing else.
	unique(): number {
		this.fresh++

		return -this.fresh
	}
}

// A token of the open document: its text's id and where it is. `deletable` when all of it is text a deletion may
// take (a field's result is not); a paragraph end is deletable when the next paragraph can join it, or before a
// table (the paragraph goes when its text does).
interface Token {
	readonly id: number
	readonly from: number
	readonly to: number
	readonly deletable: boolean
	// The text a deletion may take of a token that is not all such text: [from, to] pairs.
	readonly parts?: readonly number[]
	// A paragraph end: the group it ends.
	readonly group?: number
	// Locked text (`to` is the end of its last block): what follows it goes in paragraphs of its own.
	readonly locked?: boolean
	// A paragraph end before a table: where its group starts, deleted whole with it when all its text goes.
	readonly whole?: number
}

// Where text goes: inside a paragraph (as it is), at a paragraph's end (its paragraph end first), or between
// blocks (in paragraphs of its own).
interface Cursor {
	readonly pos: number
	readonly at: "inline" | "end" | "block"
}

// The open document's tokens of group `index` and its paragraph end.
function groupTokens(work: Work, index: number, out: Token[]): void {
	const { doc, part, groups, interner } = work
	const group = groups[index]

	if (group === undefined) return

	const last = group.paragraphs[group.paragraphs.length - 1]

	if (group.locked) {
		const pos = group.paragraphs[0]?.pos ?? 0

		out.push({
			id: interner.unique(),
			from: pos,
			to: last === undefined ? pos : last.pos + last.node.nodeSize,
			deletable: false,
			locked: true
		})
		out.push({ id: PARAGRAPH_END, from: pos, to: pos, deletable: false, group: index })

		return
	}

	let text = ""
	const from: number[] = []
	const to: number[] = []
	const editable: boolean[] = []

	for (const { node, pos } of group.paragraphs) {
		node.forEach((child, offset) => {
			const at = pos + 1 + offset
			const shown = shownText(child, part)

			if (shown === "") return

			const atom = child.type === nodes.field || child.type === nodes.run_object || child.type === nodes.opaque_inline

			for (let k = 0; k < shown.length; k++) {
				text += shown.charAt(k)
				// A field's characters (or those of content kept as its bytes) are one place: text goes before or after it.
				from.push(atom ? at : at + k)
				to.push(atom ? (k === shown.length - 1 ? at + 1 : at) : at + k + 1)
				editable.push(!atom)
			}
		})
	}

	tokenize(text, (start, end) => {
		pushToken(text, start, end, from, to, editable, interner, out)
	})

	const end = last === undefined ? 0 : last.pos + last.node.nodeSize - 1
	const next = groups[index + 1]?.paragraphs[0]
	const joins =
		next !== undefined && !(groups[index + 1]?.locked ?? true) && last !== undefined && next.pos === last.pos + last.node.nodeSize

	if (joins) out.push({ id: PARAGRAPH_END, from: end, to: next.pos + 1, deletable: true, group: index })
	else {
		const start = group.paragraphs[0]?.pos ?? end

		if (tableFollows(doc, end + 1)) out.push({ id: PARAGRAPH_END, from: end, to: end + 1, deletable: true, group: index, whole: start })
		else out.push({ id: PARAGRAPH_END, from: end, to: end, deletable: false, group: index })
	}
}

// Whether a table follows at `pos`, over paragraphs left empty by deletions (no groups: they go with their marks).
function tableFollows(doc: Node, pos: number): boolean {
	const $pos = doc.resolve(pos)
	let index = $pos.index()
	let next = $pos.nodeAfter

	while (next?.type === nodes.paragraph && markDeleted(next)) next = $pos.parent.maybeChild(++index)

	return next?.type === nodes.table
}

// Text [start, end) as tokens: split where its places break (text broken by something without text, a picture,
// a bookmark, deleted text, is two tokens).
function pushToken(
	text: string,
	start: number,
	end: number,
	from: readonly number[],
	to: readonly number[],
	editable: readonly boolean[],
	interner: Interner,
	out: Token[]
): void {
	let first = start

	for (let k = start + 1; k <= end; k++) {
		if (k < end && from[k] === to[k - 1]) continue

		let deletable = true

		for (let q = first; q < k; q++) if (editable[q] !== true) deletable = false

		const token = { id: interner.id(text.slice(first, k)), from: from[first] ?? 0, to: to[k - 1] ?? 0, deletable }

		out.push(deletable ? token : { ...token, parts: editableParts(first, k, from, to, editable) })
		first = k
	}
}

function editableParts(
	start: number,
	end: number,
	from: readonly number[],
	to: readonly number[],
	editable: readonly boolean[]
): readonly number[] {
	const out: number[] = []

	for (let q = start; q < end; q++) {
		if (editable[q] !== true) continue
		if (q > start && editable[q - 1] === true) out[out.length - 1] = to[q] ?? 0
		else out.push(from[q] ?? 0, to[q] ?? 0)
	}

	return out
}

// ---- applying -----------------------------------------------------------------------------------------------

type Piece = string | typeof PARAGRAPH_END

interface Edit {
	readonly pos: number
	// A deletion's end; -1 for an insertion.
	readonly to: number
	readonly pieces: readonly Piece[]
	// An insertion between blocks: its pieces are paragraphs of their own.
	readonly block?: boolean
}

// What the comparison of the body works with and gathers.
interface Work {
	readonly doc: Node
	// The sources of the document.
	readonly part: StoryPart
	readonly formats: FormatResolver
	readonly groups: readonly Group[]
	readonly paragraphs: readonly string[]
	readonly interner: Interner
	readonly edits: Edit[]
	// Positions in the open document of what stays (text kept, insertions): a table row holding one stays.
	readonly held: number[]
}

// Last first, so the positions before each edit stay as found; at one position a deletion first, then the
// insertions last to first (each goes before the one made after it).
function editOrder(x: Edit & { readonly order: number }, y: Edit & { readonly order: number }): number {
	return y.pos - x.pos || y.to - x.to || y.order - x.order
}

// Text pieces of a revised paragraph range: each paragraph's text then its end.
function revisedTokens(paragraphs: readonly string[], from: number, to: number, interner: Interner, ids: number[], pieces: Piece[]): void {
	for (let k = from; k < to; k++) {
		const text = paragraphs[k] ?? ""

		tokenize(text, (start, end) => {
			const piece = text.slice(start, end)

			ids.push(interner.id(piece))
			pieces.push(piece)
		})

		ids.push(PARAGRAPH_END)
		pieces.push(PARAGRAPH_END)
	}
}

// Where text goes once the open document's groups before `index` are passed: the start of group `index` (a
// paragraph), else the end of the paragraph before it in the same container, else between blocks: before the
// locked block `index`, or after what ends the body (a locked block, or a table or content control ending it whole).
function cursorBefore(work: Work, index: number): Cursor {
	const { doc, groups } = work
	const group = groups[index]
	const first = group?.paragraphs[0]

	if (group !== undefined && !group.locked && first !== undefined) return { pos: first.pos + 1, at: "inline" }

	const before = groups[index - 1]
	const last = before?.paragraphs[before.paragraphs.length - 1]

	if (before === undefined || last === undefined) return { pos: first?.pos ?? doc.content.size, at: "block" }

	const $last = doc.resolve(last.pos)
	const end = last.pos + last.node.nodeSize

	if (first === undefined) {
		// A locked block nothing is read of has no group.
		for (let k = doc.childCount - 1, at = doc.content.size; k >= 0 && at > end; at -= doc.child(k).nodeSize, k--)
			if (doc.child(k).type === nodes.locked_block) return { pos: at, at: "block" }
	}

	if (first !== undefined ? doc.resolve(first.pos).start() !== $last.start() : $last.depth > 0) {
		return { pos: first !== undefined ? first.pos : $last.after(1), at: "block" }
	}

	// Right before a locked block the paragraph there may keep its properties to itself.
	return before.locked || (first !== undefined && ownParagraph(last.node, work.formats))
		? { pos: end, at: "block" }
		: { pos: end - 1, at: "end" }
}

// Whether paragraphs going after paragraph `node` must not take its properties: a section break, a heading's, a list
// item's, or a style's that another one follows (a title).
function ownParagraph(node: Node, formats: FormatResolver): boolean {
	return (
		node.attrs["sectPr"] !== NO_SOURCE ||
		formats.paragraph(node).props.outlineLevel !== undefined ||
		formats.listOf(node) !== undefined ||
		formats.nextStyle(node) !== undefined
	)
}

// Where whole paragraphs going before group `index` go when it starts a table or content control: before the
// outermost one it starts (at the end of the paragraph there, whose properties they take, or in paragraphs of
// their own). Undefined when it starts none, and where the paragraphs would not be told apart again: between two
// tables (a paragraph parts them), after a paragraph whose mark is deleted.
function cursorOutside(work: Work, index: number): Cursor | undefined {
	const { doc, groups, edits } = work
	const first = groups[index]?.paragraphs[0]

	if (first === undefined) return undefined

	const before = groups[index - 1]
	const last = before?.paragraphs[before.paragraphs.length - 1]
	const end = last === undefined ? 0 : last.pos + last.node.nodeSize

	// Right after the paragraph before it, in the same container.
	if (last !== undefined && first.pos <= end) return undefined

	const $first = doc.resolve(first.pos)
	let depth = 0

	for (let d = $first.depth; d > 0 && $first.before(d) >= end; d--)
		if ($first.node(d).type === nodes.table || $first.node(d).type === nodes.sdt) depth = d

	if (depth === 0) return undefined

	const pos = $first.before(depth)

	if (tableEdge(doc.resolve(pos).nodeBefore, true) && tableEdge($first.node(depth), false)) return undefined
	if (last === undefined || end !== pos || before?.locked === true) return { pos, at: "block" }
	if (markDeleted(last.node)) return undefined
	if (ownParagraph(last.node, work.formats)) return { pos, at: "block" }

	// Edits must not overlap: nothing goes into a paragraph deleted with its mark.
	const start = before?.paragraphs[0]?.pos ?? last.pos

	for (let k = edits.length - 1; k >= 0 && (edits[k]?.pos ?? -1) >= start; k--) if (edits[k]?.to === pos) return { pos, at: "block" }

	return { pos: pos - 1, at: "end" }
}

// Paragraphs of a region differing in both versions are paired with the ones of the other version sharing most of
// their words (in order) up to this many pairs, and compared pair by pair: a paragraph edited stays one
// paragraph's change, not words matched across its neighbours. Larger regions are compared as one text.
const PAIRING_LIMIT = 10_000
// The share of words (2 × common / both) that pairs two paragraphs.
const SIMILAR = 0.4

// The words of `text` (spaces left out) as counts by id, and their total.
interface Words {
	readonly counts: Map<number, number>
	readonly total: number
}

function wordCounts(text: string, interner: Interner): Words {
	const counts = new Map<number, number>()
	let total = 0

	tokenize(text, (start, end) => {
		if (text.charCodeAt(start) === 0x20) return

		const id = interner.id(text.slice(start, end))

		counts.set(id, (counts.get(id) ?? 0) + 1)
		total++
	})

	return { counts, total }
}

function similar(a: Words, b: Words): boolean {
	const sum = a.total + b.total

	if (sum === 0) return true

	// The words in common counted over the smaller map.
	const [small, large] = a.counts.size <= b.counts.size ? [a.counts, b.counts] : [b.counts, a.counts]
	let common = 0

	for (const [id, count] of small) common += Math.min(count, large.get(id) ?? 0)

	return (2 * common) / sum >= SIMILAR
}

// The edits making groups [g0, g1) of the open document revised paragraphs [p0, p1): paragraphs paired by their
// words compared pair by pair, the rest deleted or inserted.
function regionEdits(work: Work, g0: number, g1: number, p0: number, p1: number): void {
	const k = g1 - g0
	const m = p1 - p0

	if (k === 0 || m === 0 || (k === 1 && m === 1) || k * m > PAIRING_LIMIT) {
		textEdits(work, g0, g1, p0, p1)

		return
	}

	const ours = work.groups.slice(g0, g1).map(group => wordCounts(group.text, work.interner))
	const theirs = work.paragraphs.slice(p0, p1).map(text => wordCounts(text, work.interner))
	// A longest run of similar pairs in order (lengths of the best from each pair of positions).
	const width = m + 1
	const lengths = new Uint16Array((k + 1) * width)
	const paired = new Uint8Array(k * m)

	for (let i = k - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			const a = ours[i]
			const b = theirs[j]

			if (a !== undefined && b !== undefined && similar(a, b)) {
				paired[i * m + j] = 1
				lengths[i * width + j] = (lengths[(i + 1) * width + j + 1] ?? 0) + 1
			} else lengths[i * width + j] = Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0)
		}
	}

	let i = 0
	let j = 0
	let gi = 0
	let pj = 0

	while (i < k && j < m) {
		if (paired[i * m + j] === 1) {
			// Paired: what is before it on both sides, then the pair.
			if (i > gi || j > pj) textEdits(work, g0 + gi, g0 + i, p0 + pj, p0 + j)

			textEdits(work, g0 + i, g0 + i + 1, p0 + j, p0 + j + 1)
			i++
			j++
			gi = i
			pj = j
		} else if ((lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0)) i++
		else j++
	}

	if (k > gi || m > pj) textEdits(work, g0 + gi, g1, p0 + pj, p1)
}

// The edits making groups [g0, g1) of the open document revised paragraphs [p0, p1), compared word by word as one
// text.
function textEdits(work: Work, g0: number, g1: number, p0: number, p1: number): void {
	const { groups, interner, edits, held } = work
	const tokens: Token[] = []

	for (let g = g0; g < g1; g++) groupTokens(work, g, tokens)

	const revisedIds: number[] = []
	const pieces: Piece[] = []

	revisedTokens(work.paragraphs, p0, p1, interner, revisedIds, pieces)

	const pairs = alignSequences(
		Int32Array.from(tokens, token => token.id),
		Int32Array.from(revisedIds)
	)
	const paired = new Uint8Array(tokens.length)
	let cursor = cursorBefore(work, g0)
	let i = 0
	let j = 0
	// Whether none of the group read so far is kept, and the group.
	let clean = true
	let group = g0

	// Past token `token` (kept or deleted): text goes right after it, or at the start of the next paragraph.
	const pass = (token: Token): void => {
		if (token.group !== undefined) {
			clean = true
			group = token.group + 1
		}

		cursor =
			token.group !== undefined
				? cursorBefore(work, token.group + 1)
				: { pos: token.to, at: token.locked === true ? "block" : "inline" }
	}

	const insert = (at: Cursor, added: Piece[]): void => {
		// At a paragraph's end the paragraph end comes first.
		if (at.at === "end") {
			if (added[added.length - 1] === PARAGRAPH_END) added.pop()

			added.unshift(PARAGRAPH_END)
		}

		edits.push({ pos: at.pos, to: -1, pieces: added, block: at.at === "block" })
		held.push(at.pos)
	}

	const gap = (iEnd: number, jEnd: number): void => {
		for (; i < iEnd; i++) {
			const token = tokens[i]

			if (token === undefined) continue
			if (token.whole !== undefined) {
				// In place of the deletions of its text (edits must not overlap); not over text inserted in it.
				let k = edits.length

				while (k > 0 && (edits[k - 1]?.pos ?? -1) >= token.whole) k--

				if (clean && edits.slice(k).every(edit => edit.to >= 0)) {
					edits.length = k
					edits.push({ pos: token.whole, to: token.to, pieces: [] })
				}
			} else if (token.deletable && token.to > token.from) edits.push({ pos: token.from, to: token.to, pieces: [] })
			else if (token.parts !== undefined)
				for (let k = 0; k < token.parts.length; k += 2)
					edits.push({ pos: token.parts[k] ?? 0, to: token.parts[k + 1] ?? 0, pieces: [] })

			pass(token)
		}

		if (j < jEnd) {
			const added = pieces.slice(j, jEnd)
			// Whole paragraphs before anything kept of the group.
			const whole = clean ? added.lastIndexOf(PARAGRAPH_END) + 1 : 0
			const outside = whole > 0 ? cursorOutside(work, group) : undefined

			if (outside !== undefined) insert(outside, added.splice(0, whole))
			if (added.length > 0) insert(cursor, added)
		}

		j = jEnd
	}

	for (let k = 0; k < pairs.length; k += 2) {
		const ai = pairs[k] ?? 0
		const bj = pairs[k + 1] ?? 0

		gap(ai, bj)

		const token = tokens[ai]

		if (token !== undefined) {
			held.push(token.from)
			clean = false
			pass(token)
		}

		paired[ai] = 1
		i = ai + 1
		j = bj + 1
	}

	gap(tokens.length, pieces.length)
	endingRuns(groups, tokens, paired, edits)
}

// A run of paragraphs deleted whole that ends its container keeps its last paragraph mark (no paragraph follows
// for it to join): the mark of the paragraph before the run goes instead, so the run leaves no empty paragraph.
function endingRuns(groups: readonly Group[], tokens: readonly Token[], paired: Uint8Array, edits: Edit[]): void {
	// The first group of the run so far (-1: none), whether the group read so far is all deleted, and whether
	// the paragraph end before the run already goes.
	let run = -1
	let clean = true
	let gone = false
	let goneBefore = false

	for (let t = 0; t < tokens.length; t++) {
		const token = tokens[t]

		if (token === undefined) continue
		if (paired[t] === 1) clean = false

		const g = token.group

		if (g === undefined) continue

		const deleted = paired[t] !== 1 && token.deletable && token.to > token.from

		// A paragraph before a table goes with its own mark; the first cell is another container.
		if (!clean || groups[g]?.locked !== false || token.whole !== undefined) run = -1
		else {
			if (run < 0) {
				run = g
				goneBefore = gone
			}

			if (!token.deletable) {
				const before = groups[run - 1]
				const last = before?.paragraphs[before.paragraphs.length - 1]
				const first = groups[run]?.paragraphs[0]

				if (
					!goneBefore &&
					before?.locked === false &&
					last !== undefined &&
					first !== undefined &&
					last.pos + last.node.nodeSize === first.pos
				)
					edits.push({ pos: first.pos - 1, to: first.pos + 1, pieces: [] })

				run = -1
			}
		}

		gone = deleted
		clean = true
	}
}

// Inline content a table row may hold and still be deleted whole: text and what compares as text.
const ROW_TEXT: ReadonlySet<NodeType> = new Set([nodes.text, nodes.tab, nodes.break, nodes.hyphen, nodes.symbol])

// Table rows whose text the edits delete all of, nothing kept or inserted in them, holding nothing else: each is
// deleted whole (Word's deleted row) in place of the edits inside it, not left as a row of empty cells; a table
// all of whose rows go is deleted whole (a table keeps a row). `held` is sorted.
function rowEdits(doc: Node, edits: readonly Edit[], held: Int32Array): Edit[] {
	// Whether a held position is inside (from, to).
	const holds = (from: number, to: number): boolean => {
		let low = 0
		let high = held.length

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((held[mid] ?? 0) <= from) low = mid + 1
			else high = mid
		}

		return low < held.length && (held[low] ?? 0) < to
	}

	const plain = (row: Node): boolean => {
		let only = true

		row.descendants(child => {
			if (!only) return false
			if (child.type === nodes.table_cell || child.type === nodes.paragraph) return true
			if (!ROW_TEXT.has(child.type)) only = false

			return false
		})

		return only
	}

	// Ranges deleted whole, in order.
	const ranges: number[] = []

	doc.descendants((node, pos) => {
		if (node.type !== nodes.table) return !node.isTextblock && node.type !== nodes.locked_block

		const rows: number[] = []
		let all = true

		node.forEach((row, offset) => {
			if (markDeleted(row)) return

			const from = pos + 1 + offset
			const to = from + row.nodeSize

			if (!holds(from, to) && plain(row)) rows.push(from, to)
			else all = false
		})

		if (all && rows.length > 0) ranges.push(pos, pos + node.nodeSize)
		else for (const at of rows) ranges.push(at)

		return false
	})

	if (ranges.length === 0) return [...edits]

	const out: Edit[] = []
	const count = ranges.length / 2

	for (const edit of edits) {
		// The last range starting before the edit (ranges are in order and apart).
		let low = 0
		let high = count

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((ranges[mid * 2] ?? 0) < edit.pos) low = mid + 1
			else high = mid
		}

		if (low === 0 || edit.pos >= (ranges[low * 2 - 1] ?? 0)) out.push(edit)
	}

	for (let k = 0; k < ranges.length; k += 2) out.push({ pos: ranges[k] ?? 0, to: ranges[k + 1] ?? 0, pieces: [] })

	return out
}

function insertionMarks(tr: Transform, pos: number): readonly Mark[] {
	return tr.doc
		.resolve(pos)
		.marks()
		.filter(mark => !REVISION_MARK_TYPES.has(mark.type) && mark.type !== marks.format_change)
}

const REVISION_MARK_TYPES = new Set(REVISION_MARKS.map(name => marks[name]))

// The inline nodes of `piece`, appended to `out`.
function pieceNodes(piece: string, runMarks: readonly Mark[], out: Node[]): void {
	let text = ""

	const flush = (): void => {
		if (text === "") return

		out.push(docxSchema.text(text, runMarks))
		text = ""
	}

	for (const char of piece) {
		const atom =
			char === "\t"
				? nodes.tab.create(null, null, runMarks)
				: char === "\n"
					? nodes.break.create(null, null, runMarks)
					: char === "\f"
						? nodes.break.create({ type: "page" }, null, runMarks)
						: char === "­"
							? nodes.hyphen.create({ soft: true }, null, runMarks)
							: char === "‑"
								? nodes.hyphen.create({ soft: false }, null, runMarks)
								: undefined

		if (atom === undefined) text += char
		else {
			flush()
			out.push(atom)
		}
	}

	flush()
}

// Inserts `edit`'s pieces in one step (so tracking records all of it as one insertion, paragraph marks with the
// text): in a paragraph as its text, split where a paragraph ends (the new paragraphs take its properties), or
// between blocks as paragraphs of their own.
function insertPieces(tr: Transform, edit: Edit): void {
	const host = edit.block === true ? undefined : tr.doc.resolve(edit.pos).parent
	const runMarks = host === undefined ? [] : insertionMarks(tr, edit.pos)
	const lines: Node[][] = [[]]

	for (const piece of edit.pieces) {
		if (piece === PARAGRAPH_END) lines.push([])
		else pieceNodes(piece, runMarks, lines[lines.length - 1] ?? [])
	}

	if (host === undefined) {
		// A paragraph end closes its paragraph; text after the last one is a paragraph too.
		if (lines.length > 1 && lines[lines.length - 1]?.length === 0) lines.pop()

		tr.insert(
			edit.pos,
			lines.map(content => nodes.paragraph.create(null, content))
		)
	} else if (lines.length === 1) {
		const content = lines[0] ?? []

		if (content.length > 0) tr.insert(edit.pos, content)
	} else {
		const content = Fragment.from(lines.map(line => host.copy(Fragment.from(line))))

		tr.replace(edit.pos, edit.pos, new Slice(content, 1, 1))
	}
}

// Whether the body of `session` already reads as `paragraphs` (nothing to compare).
export function documentReadsAs(session: DocxEditorSession, paragraphs: readonly string[]): boolean {
	const groups = groupsOf(session.state.doc, session.story.part)

	return groups.length === paragraphs.length && groups.every((group, k) => group.text === paragraphs[k])
}

// What comparing the body with a revised version does: nothing (the same text), nothing it can record (every
// difference is in what compare keeps), tracked changes, or nothing because the changes are too many to build.
export type CompareOutcome = "same" | "kept" | "changes" | "tooLarge"

// A comparison compareOutcome made, kept with the state it was made on for the compareTransaction that follows on
// that state: the documents are compared once. A later state misses it and lets it go.
const checked = new WeakMap<
	EditorState,
	{ readonly paragraphs: readonly string[]; readonly tr: Transaction; readonly author: string | undefined }
>()

function sameParagraphs(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true
	if (a.length !== b.length) return false

	for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false

	return true
}

// What review.compare with `paragraphs` would do to the body of `session` now, told before it runs.
export function compareOutcome(session: DocxEditorSession, paragraphs: readonly string[]): CompareOutcome {
	if (documentReadsAs(session, paragraphs)) return "same"

	const state = session.state
	const tr = comparison(session, paragraphs)

	if (tr === null) return "kept"
	if (tr === "tooLarge") return "tooLarge"
	if (!unrecorded.has(tr)) checked.set(state, { paragraphs, tr, author: session.context.identity.author })

	return "changes"
}

// The transaction making the body of `session` (the open document) read as `paragraphs`, or null when nothing
// changes (the same text, or differences only in what compare keeps); "tooLarge" when it cannot be built in few
// steps and step by step would copy past MAX_COPIED_SLOTS. Applied with tracking on, its edits are recorded as
// tracked changes.
export function compareTransaction(session: DocxEditorSession, paragraphs: readonly string[]): Transaction | "tooLarge" | null {
	const state = session.state
	const held = checked.get(state)

	if (held !== undefined) {
		checked.delete(state)

		if (held.author === session.context.identity.author && sameParagraphs(held.paragraphs, paragraphs)) return held.tr
	}

	return comparison(session, paragraphs)
}

// A deletion of [from, to] (`edit` undefined), or `edit`'s insertion at `from`, positions in the open document.
interface Op {
	readonly from: number
	readonly to: number
	readonly edit: Edit | undefined
}

function comparison(session: DocxEditorSession, paragraphs: readonly string[]): Transaction | "tooLarge" | null {
	const state = session.state
	const groups = groupsOf(state.doc, session.story.part)
	const paragraphIds = new Interner()
	const pairs = alignSequences(
		Int32Array.from(groups, group => paragraphIds.id(group.text)),
		Int32Array.from(paragraphs, text => paragraphIds.id(text))
	)
	const work: Work = {
		doc: state.doc,
		part: session.story.part,
		formats: session.formats,
		groups,
		paragraphs,
		interner: new Interner(),
		edits: [],
		held: []
	}
	let g = 0
	let p = 0

	for (let k = 0; k <= pairs.length; k += 2) {
		const gEnd = k < pairs.length ? (pairs[k] ?? 0) : groups.length
		const pEnd = k < pairs.length ? (pairs[k + 1] ?? 0) : paragraphs.length

		if (gEnd > g || pEnd > p) regionEdits(work, g, gEnd, p, pEnd)

		// A paragraph equal in both stays.
		const kept = groups[gEnd]?.paragraphs[0]

		if (k < pairs.length && kept !== undefined) work.held.push(kept.pos)

		g = gEnd + 1
		p = pEnd + 1
	}

	// With no edits too: a row of empty cells has no text to delete and still goes.
	const edits = rowEdits(state.doc, work.edits, Int32Array.from(work.held).sort())
	const ordered = edits.map((edit, order) => ({ ...edit, order })).sort(editOrder)
	const ops: Op[] = []
	// A deletion waiting for the one ending where it starts, to go as one range (a paragraph with the table
	// after it is one step).
	let from = -1
	let to = -1

	for (const edit of ordered) {
		if (edit.to >= 0 && from >= 0 && edit.to === from) {
			from = edit.pos

			continue
		}

		if (from >= 0) ops.push({ from, to, edit: undefined })

		from = -1

		if (edit.to >= 0) {
			from = edit.pos
			to = edit.to
		} else ops.push({ from: edit.pos, to: edit.pos, edit })
	}

	if (from >= 0) ops.push({ from, to, edit: undefined })

	if (ops.length === 0) return null

	const tr = trackedComparison(session, ops) ?? stepwise(state, ops)

	return tr === "tooLarge" ? tr : tr.setMeta("uiEvent", "compare")
}

// `ops` (last first) each on its own step, the change tracker recording each: what the few steps of
// trackedComparison cannot build. "tooLarge" when the steps would copy past MAX_COPIED_SLOTS.
function stepwise(state: EditorState, ops: readonly Op[]): Transaction | "tooLarge" {
	const doc = state.doc
	let copied = 0

	for (const op of ops) {
		const $from = doc.resolve(op.from)

		for (let depth = 0; depth <= $from.depth; depth++) copied += $from.node(depth).childCount

		if (copied > MAX_COPIED_SLOTS) return "tooLarge"
	}

	const tr = state.tr

	for (const op of ops) {
		if (op.edit === undefined) tr.delete(op.from, op.to)
		else insertPieces(tr, op.edit)
	}

	return tr
}

// A part of the document the edits of a comparison change: the children [i, j) of the container whose content
// starts at `start` (`depth` deep), [from, to] in the document, and the edits inside it (indices into the ops).
interface Unit {
	readonly depth: number
	readonly start: number
	i: number
	j: number
	readonly from: number
	to: number
	readonly ops: number[]
	// Where the unit starts, inside its container (or a child of it).
	readonly place: Place
}

// A position of the document as ResolvedPos tells it, resolved inside the top-level block holding it (a document's
// resolve walks its blocks from the first, which a resolve per difference of a long document makes quadratic).
interface Place {
	readonly pos: number
	readonly depth: number
	// The top-level block's index (the one after a position between blocks), and whether the position is between.
	readonly top: number
	readonly between: boolean
	readonly inner: ResolvedPos | undefined
}

class Places {
	private readonly doc: Node
	// Where each top-level block starts, and the content's end.
	private readonly starts: Float64Array

	constructor(doc: Node) {
		this.doc = doc
		this.starts = new Float64Array(doc.childCount + 1)

		let pos = 0

		doc.forEach((child, _offset, index) => {
			this.starts[index] = pos
			pos += child.nodeSize
		})
		this.starts[doc.childCount] = pos
	}

	at(pos: number): Place {
		const starts = this.starts
		let low = 0
		let high = this.doc.childCount

		// The last block starting at or before `pos`.
		while (low < high) {
			const mid = (low + high + 1) >>> 1

			if ((starts[mid] ?? 0) <= pos) low = mid
			else high = mid - 1
		}

		const child = this.doc.maybeChild(low)

		if (child === null || pos === (starts[low] ?? 0)) return { pos, depth: 0, top: low, between: true, inner: undefined }

		const inner = child.resolve(pos - (starts[low] ?? 0) - 1)

		return { pos, depth: inner.depth + 1, top: low, between: false, inner }
	}

	node(place: Place, depth: number): Node {
		return depth === 0 ? this.doc : (place.inner as ResolvedPos).node(depth - 1)
	}

	index(place: Place, depth: number): number {
		return depth === 0 ? place.top : (place.inner as ResolvedPos).index(depth - 1)
	}

	indexAfter(place: Place, depth: number): number {
		return depth === 0 ? place.top + (place.between ? 0 : 1) : (place.inner as ResolvedPos).indexAfter(depth - 1)
	}

	start(place: Place, depth: number): number {
		return depth === 0 ? 0 : (this.starts[place.top] ?? 0) + 1 + (place.inner as ResolvedPos).start(depth - 1)
	}

	posAtIndex(place: Place, index: number, depth: number): number {
		return depth === 0
			? (this.starts[index] ?? 0)
			: (this.starts[place.top] ?? 0) + 1 + (place.inner as ResolvedPos).posAtIndex(index, depth - 1)
	}

	sharedDepth(a: Place, b: Place): number {
		if (a.between || b.between || a.top !== b.top) return 0

		return (a.inner as ResolvedPos).sharedDepth(b.pos - (this.starts[a.top] ?? 0) - 1) + 1
	}
}

// The unit an edit of [a, b] changes: the paragraph it is inside of (taken with its container, which a split adds
// paragraphs to), else the children of the innermost container holding it; an insertion between blocks takes the
// block after it (or before it, at a container's end) along. Undefined at the document's own level of inline
// content, which a body never has.
function unitOf(places: Places, a: number, b: number, op: number): Unit | undefined {
	const $a = places.at(a)
	const $b = a === b ? $a : places.at(b)
	let depth = places.sharedDepth($a, $b)
	let i: number
	let j: number

	if (places.node($a, depth).inlineContent) {
		if (depth === 0) return undefined

		depth--
		i = places.index($a, depth)
		j = i + 1
	} else {
		const count = places.node($a, depth).childCount

		i = places.index($a, depth)
		j = places.indexAfter($b, depth)

		if (j <= i) {
			if (i < count) j = i + 1
			else if (i > 0) {
				i--
				j = i + 1
			} else return undefined
		}
	}

	return {
		depth,
		start: places.start($a, depth),
		i,
		j,
		from: places.posAtIndex($a, i, depth),
		to: places.posAtIndex($a, j, depth),
		ops: [op],
		place: $a
	}
}

// The units of `ops`, in document order and apart: one inside another is part of it, two over the same children
// one.
function unitsOf(places: Places, ops: readonly Op[]): Unit[] | undefined {
	const units: Unit[] = []

	for (const [k, op] of ops.entries()) {
		const unit = unitOf(places, op.from, op.to, k)

		if (unit === undefined) return undefined

		units.push(unit)
	}

	units.sort((x, y) => x.from - y.from || y.to - x.to)

	const merged: Unit[] = []

	for (const unit of units) {
		const last = merged[merged.length - 1]

		if (last === undefined || unit.from >= last.to) {
			merged.push(unit)

			continue
		}

		if (unit.to > last.to) {
			// Overlapping children of one container only.
			if (unit.start !== last.start || unit.depth !== last.depth) return undefined

			last.j = unit.j
			last.to = unit.to
		}

		for (const op of unit.ops) last.ops.push(op)
	}

	for (const unit of merged) unit.ops.sort((x, y) => x - y)

	return merged
}

// What the change tracker records of the edits, by final position.
interface Recorded {
	// [from, to] pairs in the open document (marked deleted), in the order recorded.
	readonly marked: number[]
	// The ends of the content of the paragraphs whose mark is deleted.
	readonly paragraphEnds: number[]
	readonly rows: number[]
	readonly equations: number[]
	// The replaces inserting content, in the order recorded.
	readonly insertions: Replace[]
}

// Gives the paragraph holding `pos` the paragraph mark of `tail`, joined to it (as the change tracker does): its
// revisions are the ones of the mark that is left.
function takeMark(transform: Transform, pos: number, tail: Node, session: DocxEditorSession): void {
	const $pos = transform.doc.resolve(pos)
	const paragraph = $pos.parent

	if (paragraph.type !== nodes.paragraph) return

	const own = splitParagraphMark(paragraph, session, undefined).first
	const { revision, change } = splitParagraphMark(tail, session, undefined).later

	transform.setNodeMarkup(
		$pos.before(),
		null,
		{ ...paragraph.attrs, revision: own.revision | (revision & MARK_FLAGS) },
		withParagraphChange(paragraph.marks, {
			...own.change,
			...(change.inserted === undefined ? {} : { inserted: change.inserted }),
			...(change.deleted === undefined ? {} : { deleted: change.deleted })
		})
	)
}

// A unit's edits applied as the change tracker records them, on a copy of only the unit, its container's children
// next to it and the containers above it with theirs (so the content a replace fits against reads as in the
// document): the replaces it makes in the document (in order) and the unit's new children; undefined when they
// cannot be told so.
function unitReplaces(
	places: Places,
	unit: Unit,
	ops: readonly Op[],
	author: string,
	session: DocxEditorSession,
	recorded: Recorded
): { readonly replaces: Replace[]; readonly content: Node[] } | undefined {
	const $s = unit.place
	const depth = unit.depth
	const container = places.node($s, depth)
	const lo = Math.max(0, unit.i - 1)
	const hi = Math.min(container.childCount, unit.j + 1)
	const keptStart = places.posAtIndex($s, lo, depth)
	const children: Node[] = []

	for (let c = lo; c < hi; c++) children.push(container.child(c))

	let mini = container.copy(Fragment.fromArray(children))
	// Where the container's copied children start in the copy.
	let prefix = 0
	const chain: number[] = []

	for (let k = depth - 1; k >= 0; k--) {
		const parent = places.node($s, k)
		const index = places.index($s, k)
		const first = Math.max(0, index - 1)
		const kept: Node[] = []

		for (let c = first; c < Math.min(parent.childCount, index + 2); c++) {
			if (c === index) kept.push(mini)
			else {
				kept.push(parent.child(c))

				if (c < index) prefix += parent.child(c).nodeSize
			}
		}

		prefix++
		chain.unshift(index - first)
		mini = parent.copy(Fragment.fromArray(kept))
	}

	const toMini = (pos: number): number => prefix + pos - keptStart
	const toDoc = (pos: number): number => pos - prefix + keptStart
	const transform = new Transform(mini)
	const made: { readonly step: number; readonly insertion: boolean }[] = []

	for (const index of unit.ops) {
		const op = ops[index] as Op
		const before = transform.steps.length
		// The paragraph a real deletion joins to the one it starts in.
		let joined: Node | undefined

		if (op.edit !== undefined) insertPieces(transform, { ...op.edit, pos: toMini(op.edit.pos) })
		else {
			const from = toMini(op.from)
			const to = toMini(op.to)
			const deletion = trackedDeletionOf(transform.doc, from, to, author, session)

			if (deletion.refused) return undefined

			if (!deletion.kept) {
				const tail = transform.doc.resolve(to).parent

				if (tail.isTextblock && tail !== transform.doc.resolve(from).parent) joined = tail

				transform.delete(from, to)
			} else {
				for (const [a, b] of deletion.marked) recorded.marked.push(toDoc(a), toDoc(b))
				for (const at of deletion.paragraphs) recorded.paragraphEnds.push(toDoc(at + (transform.doc.nodeAt(at)?.nodeSize ?? 1) - 1))
				for (const at of deletion.rows) recorded.rows.push(toDoc(at))
				for (const at of deletion.equations) recorded.equations.push(toDoc(at))
				for (const [a, b] of [...deletion.real].reverse()) transform.delete(a, b)
			}
		}

		for (let k = before; k < transform.steps.length; k++) made.push({ step: k, insertion: op.edit !== undefined })

		// After its steps are told: it moves nothing.
		if (joined !== undefined) takeMark(transform, toMini(op.from), joined, session)
	}

	// Each step before the one made before it (edits go last first), inside the unit, so each reads the document
	// as it was.
	const replaces: Replace[] = []
	let floor = Number.POSITIVE_INFINITY

	for (const { step: index, insertion } of made) {
		const step = transform.steps[index]

		if (!(step instanceof ReplaceStep) || step.to > floor) return undefined

		const replace: Replace = { from: toDoc(step.from), to: toDoc(step.to), slice: step.slice }

		if (replace.from < unit.from || replace.to > unit.to) return undefined

		floor = step.from
		replaces.push(replace)

		if (insertion) recorded.insertions.push(replace)
	}

	let node = transform.doc

	for (const index of chain) node = node.child(index)

	if (node.type !== container.type) return undefined

	const content: Node[] = []
	const end = node.childCount - (hi > unit.j ? 1 : 0)

	// The children next to the unit stay as they were.
	if ((unit.i > lo && node.firstChild !== container.child(lo)) || (hi > unit.j && node.lastChild !== container.child(hi - 1)))
		return undefined

	for (let c = unit.i > lo ? 1 : 0; c < end; c++) content.push(node.child(c))

	return { replaces: replaces.reverse(), content }
}

// `node` (content at `start`) with the units [lo, hi) inside it given their new children.
function rebuilt(node: Node, start: number, units: readonly Unit[], contents: readonly (readonly Node[])[], lo: number, hi: number): Node {
	const out: Node[] = []
	let k = lo
	let pos = start
	let c = 0

	while (c < node.childCount) {
		const unit = units[k]

		if (k < hi && unit !== undefined && unit.start === start && unit.i === c) {
			for (const child of contents[k] ?? []) out.push(child)
			for (; c < unit.j; c++) pos += node.child(c).nodeSize

			k++

			continue
		}

		const child = node.child(c)
		const end = pos + child.nodeSize
		let m = k

		while (m < hi && (units[m]?.to ?? Number.POSITIVE_INFINITY) <= end) m++

		out.push(m > k ? rebuilt(child, pos + 1, units, contents, k, m) : child)
		k = m
		pos = end
		c++
	}

	return node.copy(Fragment.fromArray(out))
}

// `ops` (last first) built as the change tracker records them, in one step over the blocks they change (each edit
// on its own step copies the document's spine: a comparison of a long document with many differences would copy
// and keep the spine once per difference), recorded by prebuiltTracking. Undefined when that cannot be told (an
// edit the tracker refuses, a replace whose fitting reaches past what it changes): the edits then go step by step.
function trackedComparison(session: DocxEditorSession, ops: readonly Op[]): Transaction | undefined {
	const state = session.state
	const doc = state.doc
	// Without the author's name (asked for after compareOutcome) nothing is anyone's own insertion yet.
	const author = session.context.identity.author ?? ""
	const places = new Places(doc)
	const units = unitsOf(places, ops)

	if (units === undefined || units.length === 0) return undefined

	// Recorded last first, as the change tracker records the edits.
	const recorded: Recorded = { marked: [], paragraphEnds: [], rows: [], equations: [], insertions: [] }
	const byUnit: Replace[][] = []
	const contents: Node[][] = []

	for (let u = units.length - 1; u >= 0; u--) {
		const made = unitReplaces(places, units[u] as Unit, ops, author, session, recorded)

		if (made === undefined) return undefined

		byUnit[u] = made.replaces
		contents[u] = made.content
	}

	const replaces = byUnit.flat()

	const first = units[0] as Unit
	const last = units[units.length - 1] as Unit
	const $head = places.at(first.from)
	const $tail = places.at(last.to)
	const head = places.posAtIndex($head, $head.top, 0)
	const tail = places.posAtIndex($tail, places.indexAfter($tail, 0), 0)
	let shift = 0

	for (const replace of replaces) shift += replace.slice.size - (replace.to - replace.from)

	const whole = rebuilt(doc, 0, units, contents, 0, units.length)

	if (whole.content.size !== doc.content.size + shift) return undefined

	const pairs: [number, number][] = []
	const touched: number[] = []

	for (let k = 0; k < recorded.marked.length; k += 2) pairs.push([recorded.marked[k] ?? 0, recorded.marked[k + 1] ?? 0])
	for (const [a, b] of [...pairs].sort((x, y) => x[0] - y[0])) touched.push(a, b)

	const tr = state.tr

	if (
		tr.maybeStep(new RebuildStep(head, tail, new Slice(whole.content.cut(head, tail + shift), 0, 0), replaces, touched)).failed !== null
	)
		return undefined

	const mapping = tr.mapping
	const deleted: number[] = []
	const inserted: number[] = []

	for (const [a, b] of pairs) {
		const from = mapping.map(a, 1)
		const to = mapping.map(b, -1)

		if (to > from) deleted.push(from, to)
	}

	// Where each insertion's content is in the final document, in the order recorded.
	const finals = new Map<Replace, number>()
	let moved = 0

	for (const replace of replaces) {
		finals.set(replace, replace.from + moved)
		moved += replace.slice.size - (replace.to - replace.from)
	}

	for (const replace of recorded.insertions) {
		const from = finals.get(replace) ?? 0

		if (replace.slice.size > 0) inserted.push(from, from + replace.slice.size)
	}

	const after = new Places(tr.doc)
	const blocks = {
		// A paragraph split by an insertion keeps its mark on its last part.
		paragraphs: recorded.paragraphEnds.flatMap(pos => {
			const $end = after.at(mapping.map(pos, 1))

			return after.node($end, $end.depth).isTextblock ? [after.start($end, $end.depth) - 1] : []
		}),
		rows: recorded.rows.map(pos => mapping.map(pos, 1)),
		equations: recorded.equations.map(pos => mapping.map(pos, 1))
	}

	if (!prebuiltTracking(tr, session, deleted, inserted, blocks)) unrecorded.add(tr)

	return tr
}

// Comparisons built before the author's name was known: told, not applied (dispatched, the change tracker refuses
// them for the name).
const unrecorded = new WeakSet<Transaction>()
