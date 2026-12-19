import { Fragment, Slice, type Mark, type Node, type NodeType } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"
import { bytesSource } from "../../opc/index"
import { openDocxPackage } from "../package"
import { Item, RevisionView, buildDocxModel, revisionHidden, type StoryPart } from "../model/index"
import { REVISION_MARKS, docxSchema } from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import { MAX_COMPARE_PARAGRAPHS, MAX_COMPARE_TEXT, comparableText } from "../edit/commands/review"
import { isDeleted } from "./track"

// Compare Documents (Word's Review > Compare, Writer's Edit > Track Changes > Compare Document): the body of the
// open document (the original) becomes the revised version's, every difference recorded as a tracked change of
// the author's, in one undo step. Documents are compared as text, paragraph by paragraph and then word by word
// inside the paragraphs that differ; what has no text (pictures, notes, fields' codes, bookmarks) is kept as it
// is, and inserted text takes the formatting where it goes. The revised version is a list of paragraphs (tabs as
// "\t", line breaks as "\n", page and column breaks as "\f"), as compareParagraphs reads them from a .docx.
// Tables keep their cells (a cell ends in a paragraph, and the revised version has no cells to add): a row whose
// text all goes is deleted whole, paragraphs after a table ending the body go after it, and paragraphs a cell
// loses otherwise leave it empty. A content control keeps its last paragraph (a tracked deletion cannot take its
// mark), so one whose text all goes leaves an empty paragraph. Locked blocks stay; what follows one goes in
// paragraphs of its own.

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
// paragraphs in order), for compareTransaction; undefined when the file cannot be opened.
export async function compareParagraphs(bytes: Uint8Array): Promise<string[] | undefined> {
	const opened = await openDocxPackage(bytesSource(bytes))

	if (!opened.ok) return undefined

	const model = await buildDocxModel(opened.package)
	const body = model.body
	const part = body === undefined ? undefined : model.parts[body.part]

	if (body === undefined || part === undefined) return undefined

	const out: string[] = []
	const state = { pending: "", total: 0 }

	if (!collect(part, body.item, out, state)) return undefined
	if (state.pending !== "") out.push(state.pending)

	return out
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
function collect(part: StoryPart, item: number, out: string[], state: { pending: string; total: number }): boolean {
	for (let child = part.firstChild(item); child >= 0; child = part.nextSibling(child)) {
		const kind = part.kinds[child] ?? 0

		if (part.hidden(child, RevisionView.Final)) continue

		if (kind === Item.Paragraph) {
			const text = comparable(part.paragraphText(child, RevisionView.Final))

			state.total += text.length

			// A deleted paragraph mark joins the paragraph to the next one.
			if (part.paragraphMarkHidden(child, RevisionView.Final)) state.pending += text
			else {
				out.push(state.pending + text)
				state.pending = ""
			}

			if (out.length > MAX_COMPARE_PARAGRAPHS || state.total > MAX_COMPARE_TEXT) return false
		} else if (BLOCK_CONTAINERS.has(kind) && !collect(part, child, out, state)) return false
	}

	return true
}

// ---- the open document ----------------------------------------------------------------------------------------

// A paragraph as compared: one or more paragraph nodes (a deleted paragraph mark joins a node to the next), or a
// locked block (compared by its text, never changed).
interface Group {
	readonly paragraphs: { readonly node: Node; readonly pos: number }[]
	readonly locked: boolean
	readonly text: string
}

function paragraphShownText(node: Node): string {
	let out = ""

	node.forEach(child => {
		out += shownText(child)
	})

	return out
}

// What an inline node shows as compared text: text not deleted, tabs, breaks, hyphens, symbols, field results.
function shownText(child: Node): string {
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
			return comparable(child.attrs["result"] as string)
		default:
			return ""
	}
}

function markDeleted(node: Node): boolean {
	return revisionHidden(node.attrs["revision"] as number, RevisionView.Final)
}

// The body's paragraphs in order (inside tables and content controls too), rows and cells deleted left out.
function groupsOf(doc: Node): Group[] {
	const out: Group[] = []
	let open: { node: Node; pos: number }[] = []

	const close = (): void => {
		if (open.length === 0) return

		out.push({ paragraphs: open, locked: false, text: open.map(part => paragraphShownText(part.node)).join("") })
		open = []
	}

	const walk = (parent: Node, start: number): void => {
		parent.forEach((child, offset) => {
			const pos = start + offset

			if (child.type === nodes.paragraph) {
				open.push({ node: child, pos })

				if (!markDeleted(child)) close()
			} else if (child.type === nodes.locked_block) {
				close()
				out.push({ paragraphs: [{ node: child, pos }], locked: true, text: comparable(child.attrs["text"] as string) })
			} else if (!child.isLeaf) {
				close()

				if ((child.type === nodes.table_row || child.type === nodes.table_cell) && markDeleted(child)) return

				walk(child, pos + 1)
				close()
			}
		})
	}

	walk(doc, 0)
	close()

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
	// A paragraph end: the group it ends.
	readonly group?: number
	// A locked block's text (`to` is the block's end): what follows it goes in paragraphs of its own.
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
function groupTokens(doc: Node, groups: readonly Group[], index: number, interner: Interner, out: Token[]): void {
	const group = groups[index]

	if (group === undefined) return

	if (group.locked) {
		const block = group.paragraphs[0]
		const pos = block?.pos ?? 0

		out.push({ id: interner.unique(), from: pos, to: pos + (block?.node.nodeSize ?? 0), deletable: false, locked: true })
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
			const shown = shownText(child)

			if (shown === "") return

			const field = child.type === nodes.field

			for (let k = 0; k < shown.length; k++) {
				text += shown.charAt(k)
				// A field's characters are one place: text goes before or after it.
				from.push(field ? at : at + k)
				to.push(field ? (k === shown.length - 1 ? at + 1 : at) : at + k + 1)
				editable.push(!field)
			}
		})
	}

	tokenize(text, (start, end) => {
		pushToken(text, start, end, from, to, editable, interner, out)
	})

	const last = group.paragraphs[group.paragraphs.length - 1]
	const end = last === undefined ? 0 : last.pos + last.node.nodeSize - 1
	const next = groups[index + 1]?.paragraphs[0]
	const joins =
		next !== undefined && !(groups[index + 1]?.locked ?? true) && last !== undefined && next.pos === last.pos + last.node.nodeSize

	if (joins) out.push({ id: PARAGRAPH_END, from: end, to: next.pos + 1, deletable: true, group: index })
	else {
		const start = group.paragraphs[0]?.pos ?? end

		if (doc.resolve(end + 1).nodeAfter?.type === nodes.table)
			out.push({ id: PARAGRAPH_END, from: end, to: end + 1, deletable: true, group: index, whole: start })
		else out.push({ id: PARAGRAPH_END, from: end, to: end, deletable: false, group: index })
	}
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

		out.push({ id: interner.id(text.slice(first, k)), from: from[first] ?? 0, to: to[k - 1] ?? 0, deletable })
		first = k
	}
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
// locked block `index`, or after what ends the body (a table or content control ending it whole).
function cursorBefore(doc: Node, groups: readonly Group[], index: number): Cursor {
	const group = groups[index]
	const first = group?.paragraphs[0]

	if (group !== undefined && !group.locked && first !== undefined) return { pos: first.pos + 1, at: "inline" }

	const before = groups[index - 1]
	const last = before?.paragraphs[before.paragraphs.length - 1]

	if (before === undefined || last === undefined) return { pos: first?.pos ?? 0, at: "block" }

	const $last = doc.resolve(last.pos)
	const end = last.pos + last.node.nodeSize

	if (first !== undefined ? doc.resolve(first.pos).start() !== $last.start() : $last.depth > 0) {
		return { pos: first !== undefined ? first.pos : $last.after(1), at: "block" }
	}

	return before.locked ? { pos: end, at: "block" } : { pos: end - 1, at: "end" }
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
	const { doc, groups, interner, edits, held } = work
	const tokens: Token[] = []

	for (let g = g0; g < g1; g++) groupTokens(doc, groups, g, interner, tokens)

	const revisedIds: number[] = []
	const pieces: Piece[] = []

	revisedTokens(work.paragraphs, p0, p1, interner, revisedIds, pieces)

	const pairs = alignSequences(
		Int32Array.from(tokens, token => token.id),
		Int32Array.from(revisedIds)
	)
	const paired = new Uint8Array(tokens.length)
	let cursor = cursorBefore(doc, groups, g0)
	let i = 0
	let j = 0
	// Whether none of the group read so far is kept.
	let clean = true

	// Past token `token` (kept or deleted): text goes right after it, or at the start of the next paragraph.
	const pass = (token: Token): void => {
		if (token.group !== undefined) clean = true

		cursor =
			token.group !== undefined
				? cursorBefore(doc, groups, token.group + 1)
				: { pos: token.to, at: token.locked === true ? "block" : "inline" }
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

			pass(token)
		}

		if (j < jEnd) {
			const added = pieces.slice(j, jEnd)

			// At a paragraph's end the paragraph end comes first.
			if (cursor.at === "end") {
				if (added[added.length - 1] === PARAGRAPH_END) added.pop()

				added.unshift(PARAGRAPH_END)
			}

			edits.push({ pos: cursor.pos, to: -1, pieces: added, block: cursor.at === "block" })
			held.push(cursor.pos)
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

		if (!clean || groups[g]?.locked !== false) run = -1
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

function insertionMarks(tr: Transaction, pos: number): readonly Mark[] {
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
function insertPieces(tr: Transaction, edit: Edit): void {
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
	const groups = groupsOf(session.state.doc)

	return groups.length === paragraphs.length && groups.every((group, k) => group.text === paragraphs[k])
}

// What comparing the body with a revised version does: nothing (the same text), nothing it can record (every
// difference is in what compare keeps), or tracked changes.
export type CompareOutcome = "same" | "kept" | "changes"

// A comparison compareOutcome made, kept with the state it was made on for the compareTransaction that follows on
// that state: the documents are compared once. A later state misses it and lets it go.
const checked = new WeakMap<EditorState, { readonly paragraphs: readonly string[]; readonly tr: Transaction }>()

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
	const tr = comparison(state, paragraphs)

	if (tr === null) return "kept"

	checked.set(state, { paragraphs, tr })

	return "changes"
}

// The transaction making the body of `session` (the open document) read as `paragraphs`, or null when nothing
// changes (the same text, or differences only in what compare keeps). Applied with tracking on, its edits are
// recorded as tracked changes.
export function compareTransaction(session: DocxEditorSession, paragraphs: readonly string[]): Transaction | null {
	const state = session.state
	const held = checked.get(state)

	if (held !== undefined) {
		checked.delete(state)

		if (sameParagraphs(held.paragraphs, paragraphs)) return held.tr
	}

	return comparison(state, paragraphs)
}

function comparison(state: EditorState, paragraphs: readonly string[]): Transaction | null {
	const groups = groupsOf(state.doc)
	const paragraphIds = new Interner()
	const pairs = alignSequences(
		Int32Array.from(groups, group => paragraphIds.id(group.text)),
		Int32Array.from(paragraphs, text => paragraphIds.id(text))
	)
	const work: Work = { doc: state.doc, groups, paragraphs, interner: new Interner(), edits: [], held: [] }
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
	const tr = state.tr
	// A deletion waiting for the one ending where it starts, to go as one range (a paragraph with the table
	// after it is one step).
	let from = -1
	let to = -1

	for (const edit of ordered) {
		if (edit.to >= 0 && from >= 0 && edit.to === from) {
			from = edit.pos

			continue
		}

		if (from >= 0) tr.delete(from, to)

		from = -1

		if (edit.to >= 0) {
			from = edit.pos
			to = edit.to
		} else insertPieces(tr, edit)
	}

	if (from >= 0) tr.delete(from, to)

	return tr.docChanged ? tr.setMeta("uiEvent", "compare") : null
}
