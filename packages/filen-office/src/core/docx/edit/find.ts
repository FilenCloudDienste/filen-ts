import { Fragment, Slice, type Mark, type Node } from "prosemirror-model"
import { closeHistory } from "prosemirror-history"
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state"
import { ReplaceStep } from "prosemirror-transform"
import { nfcWithMap, type NfcText } from "../../text/nfc"
import {
	FindChar,
	findPattern,
	findSpansParagraphs,
	passEmptyMatch,
	replacementPieces,
	type DocxFindPatternOptions,
	type ReplacementPiece
} from "../findPattern"
import { controlAround, controlOf, typeable } from "../forms/controls"
import { controlSpans } from "../forms/positions"
import { sessionOfDoc } from "../forms/sessions"
import { prebuiltTracking, trackedReplace } from "../review/track"
import type { StoryPart } from "../model/index"
import { MAX_COPIED_SLOTS, RANGE_STARTS, RebuildStep, containment, freshSlice, type Replace } from "./invariants/core"
import { permissionRanges, protectionOf } from "./protection"
import { ZERO_WIDTH_ATOMS, docxSchema, survivorsOf } from "./schema"
import type { DocxEditorSession } from "./session"
import { emptyParagraph } from "./split"

// Find and replace in a story being edited, on the editing document itself (the viewer's find runs on laid-out
// pages, whose offsets a replace cannot use). Text is searched paragraph by paragraph: an inline atom counts as
// one character, its FindChar stand-in (a tab, a break, a note reference, a graphic; anything else matched by no
// query), and one of zero width (a bookmark, a comment's marks, Word's bookkeeping) as none: a match goes on past
// it, taking in none at its ends. A pattern that can match a paragraph mark (^p) searches each run of consecutive
// paragraphs in one container as one text, a paragraph mark between each two. Text is compared in NFC (as the
// viewer's find does), matches widened back to whole characters. Locked blocks are not searched (nothing in them can
// be replaced). Replacing leaves matches in content controls whose content cannot be typed into (locked, a
// checkbox...) as they are, as Word does, and those in deleted text (which stays as it is). A replacement's special
// characters insert tabs, breaks and paragraph breaks, its groups the matched content (formatting and objects kept).

export type StoryFindOptions = DocxFindPatternOptions

export { findPattern }

export interface StoryMatch {
	readonly from: number
	readonly to: number
}

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// What an inline atom counts as in a paragraph's text.
function leafChar(node: Node): string {
	if (ZERO_WIDTH_ATOMS.has(node.type)) return ""

	switch (node.type) {
		case nodes.tab:
			return FindChar.tab
		case nodes.break:
			return node.attrs["type"] === "page"
				? FindChar.pageBreak
				: node.attrs["type"] === "column"
					? FindChar.columnBreak
					: FindChar.lineBreak
		case nodes.hyphen:
			return node.attrs["soft"] === true ? FindChar.softHyphen : FindChar.noBreakHyphen
		case nodes.note_ref:
			return node.attrs["kind"] === "endnote" ? FindChar.endnote : FindChar.footnote
		case nodes.drawing:
			return FindChar.graphic
		default:
			return FindChar.other
	}
}

// With the u flag neither matches half of a character outside the BMP.
const END_OBJECTS = /^[\uDFF0-\uDFFF]+|[\uDFF0-\uDFFF]+$/gu
const UNMATCHED = /\uDFFF/u

// The text between two positions of one paragraph for findQuery(): leafChar's stand-ins, without the inline objects
// at either end (they would narrow the search to this place; objects alone read as ""). Undefined when it holds an
// inline object no query matches.
export function findText(doc: Node, from: number, to: number): string | undefined {
	const text = doc.textBetween(from, to, undefined, leafChar).replace(END_OBJECTS, "")

	return UNMATCHED.test(text) ? undefined : text
}

// A paragraph's text in NFC, each code unit's character mapped to its place in the paragraph's content: from its own
// start to its own end, so a match holds no atom of zero width at either end. Null maps where offsets are positions.
function searchedText(node: Node): NfcText {
	const plain = node.textBetween(0, node.content.size, undefined, leafChar)
	const nfc = nfcWithMap(plain)

	// An atom of zero width takes a position but no character.
	if (plain.length === node.content.size) return nfc

	const places = new Int32Array(plain.length)
	let at = 0

	node.forEach((child, offset) => {
		if (ZERO_WIDTH_ATOMS.has(child.type)) return

		for (let k = 0; k < child.nodeSize; k++) places[at++] = offset + k
	})

	return {
		text: nfc.text,
		starts: nfc.starts === null ? places : nfc.starts.map(start => places[start] ?? start),
		ends: nfc.ends === null ? places.map(place => place + 1) : nfc.ends.map(end => (places[end - 1] ?? end - 1) + 1)
	}
}

// Paragraph text by node (nodes are immutable: an edited paragraph is a new node), shared by every search.
const texts = new WeakMap<Node, NfcText>()

function paragraphText(node: Node): NfcText {
	let text = texts.get(node)

	if (text === undefined) {
		text = searchedText(node)
		texts.set(node, text)
	}

	return text
}

function searchKey(query: string, options: StoryFindOptions): string {
	return `${query}\u0000${String(options.caseSensitive === true)}\u0000${String(options.wholeWord === true)}\u0000${options.syntax ?? "literal"}`
}

// Matches a find shows at most (a counter shows "10,000+" beyond).
export const STORY_FIND_LIMIT = 10_000

// Every match of `query` in `doc`, in document order. `limit` bounds the matches returned.
export function findInStory(doc: Node, query: string, options: StoryFindOptions = {}, limit = STORY_FIND_LIMIT): StoryMatch[] {
	const pattern = findPattern(query, options)
	const out: StoryMatch[] = []

	if (pattern !== null) collect(doc, pattern, searchKey(query, options), limit, out, (from, to) => ({ from, to }))

	return out
}

// A story Find goes through: its index and its document as it stands.
export interface StorySearch {
	readonly story: number
	readonly doc: Node
}

// A match in one of the document's stories.
export interface DocumentMatch extends StoryMatch {
	readonly story: number
}

// A search's matches, by what it searched (documents are immutable: an edited story is a new document): a
// story's for its last search, and a list's for its last search, so a search again (each render while typing
// pauses, each keystroke in one story) goes through only the documents that changed, and in those only the
// top-level blocks that changed (blockMatches). `limit`: the bound the
// matches were collected under (fewer than it: all there are).
interface FoundIn<T> {
	readonly key: string
	readonly limit: number
	readonly matches: readonly T[]
}

const foundInStory = new WeakMap<Node, FoundIn<DocumentMatch>>()
const foundInStories = new WeakMap<readonly StorySearch[], FoundIn<DocumentMatch>>()

function foundFor<T>(found: FoundIn<T> | undefined, key: string, limit: number): readonly T[] | undefined {
	return found !== undefined && found.key === key && (found.limit >= limit || found.matches.length < found.limit)
		? found.matches
		: undefined
}

// Every match of `query` in `stories`, story by story in the order given (Word's Search: All goes through the
// main text, then the other stories), each tagged with its story. `limit` bounds the matches returned. The same
// list (never to be changed) is returned for the same stories and search.
export function findInStories(
	stories: readonly StorySearch[],
	query: string,
	options: StoryFindOptions = {},
	limit = STORY_FIND_LIMIT
): readonly DocumentMatch[] {
	const pattern = findPattern(query, options)

	if (pattern === null) return []

	const key = searchKey(query, options)
	const listed = foundInStories.get(stories)

	if (listed !== undefined && listed.key === key && listed.limit === limit) return listed.matches

	const out: DocumentMatch[] = []

	for (const { story, doc } of stories) {
		if (out.length >= limit) break

		const storyKey = `${String(story)}\u0000${key}`
		let matches = foundFor(foundInStory.get(doc), storyKey, limit)

		if (matches === undefined) {
			const collected: DocumentMatch[] = []

			collect(doc, pattern, key, limit, collected, (from, to) => ({ story, from, to }))
			foundInStory.set(doc, { key: storyKey, limit, matches: collected })
			matches = collected
		}

		for (const match of matches) {
			if (out.length >= limit) break

			out.push(match)
		}
	}

	foundInStories.set(stories, { key, limit, matches: out })

	return out
}

// A top-level block's matches for its last search, as (from, to) pairs relative to the block's start (blocks are
// immutable: an edited one is a new node), so a search of an edited document goes through only the blocks the
// edit replaced. `limit`: the bound they were collected under (fewer pairs than it: all there are).
interface BlockFound {
	readonly key: string
	readonly limit: number
	readonly matches: Int32Array
}

const NO_MATCHES = new Int32Array(0)
const foundInBlock = new WeakMap<Node, BlockFound>()

function blockMatches(block: Node, pattern: RegExp, key: string, limit: number): Int32Array {
	const found = foundInBlock.get(block)

	if (found !== undefined && found.key === key && (found.limit >= limit || found.matches.length / 2 < found.limit)) return found.matches

	const pairs: number[] = []
	const scan = (node: Node, at: number): void => {
		const { text, starts, ends } = paragraphText(node)

		pattern.lastIndex = 0

		for (let match = pattern.exec(text); match !== null && pairs.length / 2 < limit; match = pattern.exec(text)) {
			const index = match.index
			const indexEnd = index + match[0].length

			if (indexEnd === index) {
				passEmptyMatch(pattern, match)

				continue
			}

			// Back to the original text, widened to whole characters.
			const start = starts === null ? index : (starts[index] ?? index)
			const end = ends === null ? indexEnd : (ends[indexEnd - 1] ?? indexEnd)

			pairs.push(at + 1 + start, at + 1 + end)
		}
	}

	if (block.isTextblock) scan(block, 0)
	else if (block.type !== nodes.locked_block) {
		block.descendants((node, pos) => {
			if (pairs.length / 2 >= limit) return false
			if (node.type === nodes.locked_block) return false
			if (!node.isTextblock) return true

			scan(node, pos + 1)

			return false
		})
	}

	const matches = pairs.length === 0 ? NO_MATCHES : Int32Array.from(pairs)

	foundInBlock.set(block, { key, limit, matches })

	return matches
}

function collect<T extends StoryMatch>(
	doc: Node,
	pattern: RegExp,
	key: string,
	limit: number,
	out: T[],
	make: (from: number, to: number) => T
): void {
	if (findSpansParagraphs(pattern)) {
		collectAcross(doc, pattern, limit, out, make)

		return
	}

	const count = doc.childCount
	let pos = 0

	for (let index = 0; index < count && out.length < limit; index++) {
		const block = doc.child(index)
		const matches = blockMatches(block, pattern, key, limit - out.length)

		for (let k = 0; k < matches.length && out.length < limit; k += 2) {
			out.push(make(pos + (matches[k] ?? 0), pos + (matches[k + 1] ?? 0)))
		}

		pos += block.nodeSize
	}
}

// Consecutive paragraphs of one container, searched as one text with a paragraph mark between each two.
interface RunPiece {
	readonly text: NfcText
	// Where the paragraph's content starts, and its size.
	readonly start: number
	readonly size: number
	// Where its text starts in the run's.
	readonly base: number
}

interface Run {
	readonly text: string
	readonly pieces: readonly RunPiece[]
}

function runOf(paragraphs: readonly { readonly node: Node; readonly start: number }[]): Run {
	const texts: string[] = []
	const pieces: RunPiece[] = []
	let base = 0

	for (const { node, start } of paragraphs) {
		const text = paragraphText(node)

		pieces.push({ text, start, size: node.content.size, base })
		texts.push(text.text)
		base += text.text.length + 1
	}

	return { text: texts.join(FindChar.paragraph), pieces }
}

// The piece holding run offset `at` (its text or the paragraph mark after it), looked for from piece `hint` on.
function pieceAt(pieces: readonly RunPiece[], at: number, hint: number): number {
	let k = hint

	while (k + 1 < pieces.length && (pieces[k + 1]?.base ?? Number.POSITIVE_INFINITY) <= at) k++

	return k
}

// The document position run offset `at` starts at (the paragraph mark: the end of its paragraph's content).
function startOf(run: Run, k: number, at: number): number {
	const piece = run.pieces[k] as RunPiece
	const local = at - piece.base
	const { text, starts } = piece.text

	return local >= text.length ? piece.start + piece.size : piece.start + (starts === null ? local : (starts[local] ?? local))
}

// The document position just past run offset `at` (a paragraph mark: up to the next paragraph's content).
function endOf(run: Run, k: number, at: number): number {
	const piece = run.pieces[k] as RunPiece
	const local = at - piece.base
	const { text, ends } = piece.text

	if (local >= text.length) return run.pieces[k + 1]?.start ?? piece.start + piece.size

	return piece.start + (ends === null ? local + 1 : (ends[local] ?? local + 1))
}

// The document range of run offsets [start, end).
function rangeOf(run: Run, start: number, end: number, hint = 0): StoryMatch & { readonly first: number; readonly last: number } {
	const first = pieceAt(run.pieces, start, hint)
	const last = pieceAt(run.pieces, end - 1, first)

	return { from: startOf(run, first, start), to: endOf(run, last, end - 1), first, last }
}

function scanRun<T extends StoryMatch>(run: Run, pattern: RegExp, limit: number, out: T[], make: (from: number, to: number) => T): void {
	let k = 0

	pattern.lastIndex = 0

	for (let match = pattern.exec(run.text); match !== null && out.length < limit; match = pattern.exec(run.text)) {
		if (match[0].length === 0) {
			passEmptyMatch(pattern, match)

			continue
		}

		const range = rangeOf(run, match.index, match.index + match[0].length, k)

		k = range.first
		out.push(make(range.from, range.to))
	}
}

// Every match of a pattern that can match a paragraph mark: each container's runs of consecutive paragraphs
// searched as one text (a table, a locked block or anything else not a paragraph ends a run).
function collectAcross<T extends StoryMatch>(
	doc: Node,
	pattern: RegExp,
	limit: number,
	out: T[],
	make: (from: number, to: number) => T
): void {
	const walk = (container: Node, contentStart: number): void => {
		let paragraphs: { node: Node; start: number }[] = []
		const flush = (): void => {
			if (paragraphs.length > 0 && out.length < limit) scanRun(runOf(paragraphs), pattern, limit, out, make)

			paragraphs = []
		}

		container.forEach((child, offset) => {
			if (out.length >= limit) return

			const pos = contentStart + offset

			if (child.isTextblock) {
				paragraphs.push({ node: child, start: pos + 1 })

				return
			}

			flush()

			if (child.type !== nodes.locked_block && !child.isLeaf) walk(child, pos + 1)
		})

		flush()
	}

	walk(doc, 0)
}

// A pattern matching only where it starts, with its groups' ranges.
const stickies = new WeakMap<RegExp, RegExp>()

function stickyOf(pattern: RegExp): RegExp {
	let sticky = stickies.get(pattern)

	if (sticky === undefined) {
		sticky = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}dy`)
		stickies.set(pattern, sticky)
	}

	return sticky
}

// The NFC offset of original offset `offset` in a paragraph's text, or -1 when it falls inside a character.
function nfcOffset(text: NfcText, offset: number, size: number): number {
	if (text.starts === null || offset >= size) return offset >= size ? text.text.length : offset

	const starts = text.starts
	let low = 0
	let high = starts.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((starts[middle] ?? 0) < offset) low = middle + 1
		else high = middle
	}

	return starts[low] === offset ? low : -1
}

// A match as it stands in `doc`: the pattern found exactly over it, with the run it was found in, so what is
// around it is judged as a search does (a pattern within paragraphs: the match's paragraphs, whole; one across
// them: the whole run of consecutive paragraphs holding it, as collectAcross() searched).
interface Matched {
	readonly found: RegExpExecArray
	readonly run: Run
}

// The last run of consecutive paragraphs built for a container (nodes are immutable) with where its first
// paragraph's content starts, so matching the matches of one run (in document order) joins its text once.
const containerRuns = new WeakMap<Node, { readonly first: number; readonly run: Run }>()

// The run of consecutive paragraphs holding child `index` of `container`, which is at `pos`.
function runAround(container: Node, index: number, pos: number): Run {
	const cached = containerRuns.get(container)

	if (cached !== undefined && cached.run.pieces[index - cached.first]?.start === pos + 1) return cached.run

	let first = index
	let start = pos

	while (first > 0 && container.child(first - 1).isTextblock) {
		first--
		start -= container.child(first).nodeSize
	}

	const paragraphs: { node: Node; start: number }[] = []

	for (let k = first; k < container.childCount; k++) {
		const node = container.child(k)

		if (!node.isTextblock) break

		paragraphs.push({ node, start: start + 1 })
		start += node.nodeSize
	}

	const run = runOf(paragraphs)

	containerRuns.set(container, { first, run })

	return run
}

function matchAt(doc: Node, match: StoryMatch, pattern: RegExp): Matched | null {
	if (match.from < 0 || match.to > doc.content.size || match.from >= match.to) return null

	const $from = doc.resolve(match.from)

	if (!$from.parent.isTextblock || $from.depth === 0) return null

	const depth = $from.depth
	const container = $from.node(depth - 1)
	let run: Run
	let k = 0

	if (findSpansParagraphs(pattern)) {
		run = runAround(container, $from.index(depth - 1), $from.before(depth))

		// The match's paragraph's piece.
		const start = $from.start()
		let high = run.pieces.length - 1

		while (k < high) {
			const middle = (k + high) >>> 1

			if ((run.pieces[middle]?.start ?? 0) < start) k = middle + 1
			else high = middle
		}
	} else {
		const paragraphs: { node: Node; start: number }[] = []
		let pos = $from.before(depth)

		for (let index = $from.index(depth - 1); index < container.childCount; index++) {
			const node = container.child(index)

			if (!node.isTextblock || pos + 1 > match.to) break

			paragraphs.push({ node, start: pos + 1 })
			pos += node.nodeSize
		}

		run = runOf(paragraphs)
	}

	const piece = run.pieces[k]

	if (piece === undefined) return null

	const local = nfcOffset(piece.text, match.from - piece.start, piece.size)

	if (local < 0) return null

	const at = piece.base + local
	const sticky = stickyOf(pattern)

	sticky.lastIndex = at

	const found = sticky.exec(run.text)

	if (found === null || found[0].length === 0 || rangeOf(run, at, at + found[0].length, k).to !== match.to) return null

	return { found, run }
}

// Whether a match still covers text the query matches (the document may have changed since it was found).
export function matchHolds(doc: Node, match: StoryMatch, query: string, options: StoryFindOptions = {}): boolean {
	const pattern = findPattern(query, options)

	return pattern !== null && matchAt(doc, match, pattern) !== null
}

// The content of a paragraph a replacement makes; `page`: it starts a new page (true) or not (false), where the
// format has page breaks before paragraphs only (undefined elsewhere: page breaks are content).
export interface Segment {
	readonly content: Node[]
	readonly page?: boolean | undefined
}

// A replacement's text as inline nodes in `set` (stand-ins as tabs, breaks and hyphens; objects it cannot make
// left out), split at its paragraph marks into the paragraphs' contents. `odt`: at its page breaks too, which
// OpenDocument has before paragraphs only.
function textSegments(text: string, set: readonly Mark[], segments: Segment[], odt: boolean): void {
	let plain = ""
	let segment = (segments[segments.length - 1] as Segment).content
	const flush = (): void => {
		if (plain.length > 0) segment.push(docxSchema.text(plain, set))

		plain = ""
	}

	for (const char of text) {
		let atom: Node | undefined

		if (char === FindChar.paragraph || (odt && char === FindChar.pageBreak)) {
			flush()
			segment = []
			segments.push({ content: segment, page: odt ? char === FindChar.pageBreak : undefined })

			continue
		}

		switch (char) {
			case FindChar.tab:
				atom = nodes.tab.create(null, null, set)

				break
			case FindChar.lineBreak:
				atom = nodes.break.create({ type: "textWrapping" }, null, set)

				break
			case FindChar.pageBreak:
				atom = nodes.break.create({ type: "page" }, null, set)

				break
			case FindChar.columnBreak:
				atom = nodes.break.create({ type: "column" }, null, set)

				break
			case FindChar.softHyphen:
				atom = nodes.hyphen.create({ soft: true }, null, set)

				break
			case FindChar.noBreakHyphen:
				atom = nodes.hyphen.create({ soft: false }, null, set)

				break
			default: {
				const code = char.charCodeAt(0)

				// An object's stand-in: nothing a text can give back.
				if (char.length === 1 && code >= 0xdc00 && code <= 0xdfff) continue

				plain += char

				continue
			}
		}

		flush()
		segment.push(atom)
	}

	flush()
}

// The formatting a replacement takes: the match's first character's (its paragraph mark's: what is before it).
export function marksAt(doc: Node, from: number): readonly Mark[] {
	const $from = doc.resolve(from)

	// The node's own: at its end marks() would leave out those not inclusive (a link's, a content control's).
	return ($from.parent.isTextblock && from < $from.end() ? doc.nodeAt(from)?.marks : undefined) ?? $from.marks()
}

// Whether replacing a match (within a paragraph) leaves all of it in the document, marked deleted.
function staysTracked(doc: Node, match: StoryMatch, session: DocxEditorSession | undefined): boolean {
	if (session?.context.review.tracking !== true) return false

	const $from = doc.resolve(match.from)

	if (match.to > $from.end()) return false

	return trackedReplace($from.parent, $from.parentOffset, match.to - $from.start(), session)?.real.length === 0
}

// Text of a match a replacement puts back (document positions), and where the copy stands: its segment, and
// its nodes [start, end) there. `whole`: with the atoms of zero width inside it.
interface GroupCopy {
	readonly from: number
	readonly to: number
	readonly segment: number
	readonly start: number
	readonly end: number
	readonly whole: boolean
}

// Puts the range markers a match holds outside of its copied text into the segments, around the copies of the text
// their range is on: its start before the first, its end (and the comment's reference) after the last. One on no
// copied text is left to the invariants; one with an end in a copy, and text it is on only in copies on the wrong side
// of that end, is taken out of its copies and put around them. `stay`: whether the match stays in the document, its markers with it.
function placeRanges(
	doc: Node,
	match: StoryMatch,
	matched: Matched,
	copies: readonly GroupCopy[],
	segments: Segment[],
	stay: () => boolean
): void {
	const { found, run } = matched
	const { first, last } = rangeOf(run, found.index, found.index + found[0].length)
	const ranges = new Map<string, { start?: number; end?: number; readonly markers: { readonly node: Node; readonly pos: number }[] }>()

	for (const { text, start, size } of run.pieces.slice(first, last + 1)) {
		// Every place its own offset: no atom of zero width.
		if (text.starts === null) continue

		doc.resolve(start).parent.nodesBetween(Math.max(0, match.from - start), Math.min(size, match.to - start), (node, offset) => {
			const marker = ZERO_WIDTH_ATOMS.has(node.type) ? survivorsOf(node)[0] : undefined

			if (marker === undefined || marker.id === null) return

			const key = `${RANGE_STARTS.get(marker.kind) ?? marker.kind}:${marker.id}`
			const pos = start + offset
			let range = ranges.get(key)

			if (range === undefined) ranges.set(key, (range = { markers: [] }))
			if (!RANGE_STARTS.has(marker.kind)) range.start = pos
			else if (marker.kind !== "commentReference") range.end = pos

			range.markers.push({ node, pos })
		})
	}

	if (ranges.size === 0 || stay()) return

	const placed: {
		readonly segment: number
		readonly index: number
		readonly ends: boolean
		readonly pos: number
		readonly node: Node
	}[] = []

	// The first copy holding the marker at `pos`, or -1.
	const holding = (pos: number | undefined): number =>
		pos === undefined ? -1 : copies.findIndex(copy => copy.whole && copy.from < pos && pos < copy.to)
	const taken = new Set<Node>()
	const noText = (from: number, to: number): boolean => from <= to && doc.textBetween(from, to, " ", leafChar) === ""

	for (const { start, end, markers } of ranges.values()) {
		if (start === undefined && end === undefined) continue

		let on: readonly GroupCopy[]
		// A range on no text stays next to a copy it was next to.
		let next: "before" | "after" | undefined

		if (start !== undefined && end !== undefined && noText(start, end)) {
			on = copies.filter(copy => noText(copy.to, start)).slice(-1)
			next = "after"

			if (on.length === 0) {
				on = copies.filter(copy => noText(end, copy.from)).slice(0, 1)
				next = "before"
			}
		} else on = copies.filter(copy => copy.from < (end ?? match.to) && copy.to > (start ?? match.from))

		const before = on[0]
		const after = on[on.length - 1]

		if (before === undefined || after === undefined) continue

		// The copies its ends are around where they stay in the copies holding them.
		const from = Math.max(0, on.indexOf(copies[holding(start)] ?? before))
		const to = on.indexOf(copies[holding(end)] ?? after) + 1
		const between = on.slice(from, to)
		// Text the range is on would be put back outside of it only.
		const reversed =
			next === undefined &&
			[...on.slice(0, from), ...on.slice(to)].some(copy => !between.some(kept => kept.from <= copy.from && kept.to >= copy.to))

		for (const { node, pos } of markers) {
			if (holding(pos) >= 0) {
				if (!reversed) continue

				taken.add(node)
			}

			if (next === undefined ? pos === start : next === "before")
				placed.push({ segment: before.segment, index: before.start, ends: false, pos, node })
			else if (end !== undefined) placed.push({ segment: after.segment, index: after.end, ends: true, pos, node })
		}
	}

	// From the last place on, so the others stay; at one place ends come before starts, each as the document has them.
	placed.sort((a, b) => b.segment - a.segment || b.index - a.index || Number(a.ends) - Number(b.ends) || b.pos - a.pos)

	const out = segments.map(({ content }) => content.map(node => (taken.has(node) ? null : node)))

	for (const { segment, index, node } of placed) out[segment]?.splice(index, 0, node)

	out.forEach((segment, k) => {
		segments[k] = { ...segments[k], content: segment.filter(node => node !== null) }
	})
}

// What a match is replaced with, as the contents of the paragraphs it makes (more than one: paragraph breaks
// between them): text in the match's formatting, a group as the document holds it (within one paragraph: its
// formatting and objects kept; else its text), with the ranges on it. `matched`: the match as it stands (its groups).
// `session`: the one the replacement goes to.
function replacementSegments(
	doc: Node,
	match: StoryMatch,
	pieces: readonly ReplacementPiece[],
	matched: Matched | null,
	session: DocxEditorSession | undefined
): Segment[] {
	const set = marksAt(doc, match.from)
	const odt = session?.context.format === "odt"
	const segments: Segment[] = [{ content: [] }]
	const copies: GroupCopy[] = []
	let stays: boolean | undefined
	const stay = (): boolean => (stays ??= staysTracked(doc, match, session))
	const copy = (from: number, to: number, whole: boolean, add: (segment: Node[]) => void): void => {
		const at = segments.length - 1
		const segment = (segments[at] as Segment).content
		const start = segment.length

		add(segment)
		copies.push({ from, to, segment: at, start, end: segment.length, whole })
	}

	for (const piece of pieces) {
		if (typeof piece === "string") {
			textSegments(piece, set, segments, odt)

			continue
		}

		const span = matched?.found.indices?.[piece]

		if (matched === null || span === undefined || span[1] <= span[0]) continue

		const run = matched.run
		const range = rangeOf(run, span[0], span[1])
		const piece0 = run.pieces[range.first] as RunPiece

		if (range.first === range.last && span[1] - piece0.base <= piece0.text.text.length) {
			copy(range.from, range.to, true, segment => {
				doc.slice(range.from, range.to).content.forEach(node => {
					// Copies of markers that stay would only be taken out again, each on a step of its own.
					if (!ZERO_WIDTH_ATOMS.has(node.type) || !stay()) segment.push(node)
				})
			})

			continue
		}

		for (let k = range.first; k <= range.last; k++) {
			const { base, text } = run.pieces[k] as RunPiece
			const start = Math.max(span[0], base)
			const mark = base + text.text.length
			const end = Math.min(span[1], mark)

			if (end > start) {
				const { from, to } = rangeOf(run, start, end, k)

				copy(from, to, false, () => {
					textSegments(run.text.slice(start, end), set, segments, odt)
				})
			}

			if (span[1] > mark) textSegments(FindChar.paragraph, set, segments, odt)
		}
	}

	if (matched !== null && copies.length > 0) placeRanges(doc, match, matched, copies, segments, stay)

	return segments
}

// The paragraph a match ends in when it starts in a sibling one (the replace joins them), else null.
function endParagraph(doc: Node, match: StoryMatch): Node | null {
	const $from = doc.resolve(match.from)
	const $to = doc.resolve(match.to)

	return $to.parent !== $from.parent &&
		$to.parent.isTextblock &&
		$to.depth === $from.depth &&
		$from.sharedDepth(match.to) === $from.depth - 1
		? $to.parent
		: null
}

// What typing makes (see textSegments()): nothing of it is a source item's alone.
const TYPED: ReadonlySet<Node["type"]> = new Set([nodes.text, nodes.tab, nodes.break, nodes.hyphen])

// A paragraph like `paragraph` holding `segment`, starting a new page or not where the segment says.
function segmentParagraph(paragraph: Node, { content, page }: Segment): Node {
	return (page === undefined ? paragraph : emptyParagraph(paragraph, page ? true : null)).copy(Fragment.from(content))
}

// A paragraph a replacement makes like `paragraph`, holding `segment`. Made new here, not by the invariants: they
// repair each copy of a source paragraph on a step of its own. One holding objects is left to them.
function madeParagraph(paragraph: Node, segment: Segment, session: DocxEditorSession | undefined): Node {
	const copy = segmentParagraph(paragraph, segment)

	if (session === undefined || !segment.content.every(node => TYPED.has(node.type))) return copy

	const part = session.story.part.index

	return freshSlice(new Slice(Fragment.from(copy), 0, 0), session.copies, part, part).content.firstChild ?? copy
}

// Replaces a match with `segments` (see replacementSegments()) in one step: its content, a paragraph for each
// break between them. The last paragraph keeps the properties (attrs and node marks) of the one the match ends
// in, as Word keeps the following paragraph's mark; one split off does not repeat the page break before the one it
// is split from. `session`: the one the transaction goes to.
export function applySegments(
	tr: Transaction,
	match: StoryMatch,
	segments: readonly Segment[],
	session: DocxEditorSession | undefined
): void {
	const first = segments[0]?.content ?? []
	const last = segments.length - 1

	if (last < 1) {
		if (first.length === 0) tr.delete(match.from, match.to)
		else tr.replaceWith(match.from, match.to, first)

		return
	}

	const start = tr.doc.resolve(match.from).parent
	const end = endParagraph(tr.doc, match)
	const made = segments.map((segment, k) => {
		if (k === 0) return start.copy(Fragment.from(first))
		if (k < last) return madeParagraph(start, segment, session)

		return end !== null && segment.page !== true ? end.copy(Fragment.from(segment.content)) : segmentParagraph(end ?? start, segment)
	})

	tr.step(new ReplaceStep(match.from, match.to, new Slice(Fragment.from(made), 1, 1)))
}

// What a node holds, for Replace All: a content control or a block keeping rules of its own (LOCKS: taken out
// and put back, its locks see a change), deleted text (DELETED: left as it is). Cached by node.
const LOCKS = 1
const DELETED = 2
const holdings = new WeakMap<Node, number>()

function inlineHoldings(node: Node): number {
	let flags = 0

	for (const mark of node.marks) {
		if (mark.type === marks.content_control) flags |= LOCKS
		else if (mark.type === marks.deletion || mark.type === marks.move_from) flags |= DELETED
	}

	return flags
}

function holdingsOf(node: Node): number {
	if (node.isInline) return inlineHoldings(node)

	let flags = holdings.get(node)

	if (flags === undefined) {
		flags = node.type === nodes.sdt || node.type === nodes.locked_block ? LOCKS : 0

		for (let k = 0; flags !== (LOCKS | DELETED) && k < node.childCount; k++) flags |= holdingsOf(node.child(k))

		holdings.set(node, flags)
	}

	return flags
}

// Whether a match lies outside deleted text and every content control whose content typing cannot change
// (`part`: the story's, undefined when the state is no session's: no control is known to be locked). `block`
// holds the match, its content starting at `offset`: positions resolve in it, not from the document's root.
function replaceableIn(part: StoryPart | undefined, block: Node, offset: number, match: StoryMatch): boolean {
	const from = match.from - offset
	const to = match.to - offset
	let deleted = false

	block.nodesBetween(from, to, node => {
		deleted ||= node.isInline && !ZERO_WIDTH_ATOMS.has(node.type) && (inlineHoldings(node) & DELETED) !== 0

		return !deleted
	})

	if (deleted) return false
	if (part === undefined) return true

	const $from = block.resolve(from)

	for (let depth = $from.depth; depth >= 0; depth--) {
		const node = $from.node(depth)

		if (node.type === nodes.sdt) {
			const info = controlOf(part, node)

			if (info !== undefined && typeable(info) !== undefined) return false
		}
	}

	for (const span of controlSpans($from.parent, $from.start())) {
		if (from >= span.to || to <= span.from) continue

		const info = controlOf(part, span.mark)

		if (info !== undefined && typeable(info) !== undefined) return false
	}

	return true
}

// Whether a match (perhaps across top-level blocks) is replaceable: each block's part of it.
function replaceable(part: StoryPart | undefined, doc: Node, match: StoryMatch): boolean {
	const { index, offset } = doc.childAfter(match.from)
	let pos = offset

	for (let k = index; k < doc.childCount && pos < match.to; k++) {
		const node = doc.child(k)
		const inner = { from: Math.max(match.from, pos + 1), to: Math.min(match.to, pos + node.nodeSize - 1) }

		if (inner.from < inner.to && !replaceableIn(part, node, pos + 1, inner)) return false

		pos += node.nodeSize
	}

	return index < doc.childCount
}

// Whether a replacement holds a column break, which OpenDocument text has no place for.
function breaksColumn(pieces: readonly ReplacementPiece[]): boolean {
	return pieces.some(piece => typeof piece === "string" && piece.includes(FindChar.columnBreak))
}

// Replaces matches (each keeping the formatting where it starts, see replacementPieces() for what the
// replacement can hold) in one step of the undo history; null when none still holds. Matches are applied from
// the end, so earlier positions stay valid.
export function replaceMatches(
	state: EditorState,
	matches: readonly StoryMatch[],
	query: string,
	replacement: string,
	options: StoryFindOptions = {}
): Transaction | null {
	const pattern = findPattern(query, options)

	if (pattern === null) return null

	const session = sessionOfDoc(state.doc)
	const pieces = replacementPieces(replacement, options.syntax)

	if (session?.context.format === "odt" && breaksColumn(pieces)) return null

	const tr = state.tr
	const sorted = [...matches].sort((a, b) => b.from - a.from)
	let last = Number.POSITIVE_INFINITY

	for (const match of sorted) {
		// Overlapping matches (a query found again inside itself) are replaced once.
		if (match.to > last) continue

		const matched = matchAt(state.doc, match, pattern)

		if (matched === null || !replaceable(session?.story.part, state.doc, match)) continue

		applySegments(tr, match, replacementSegments(state.doc, match, pieces, matched, session), session)
		last = match.from
	}

	return tr.docChanged ? tr : null
}

// Appends `node` to `out`, joined with text before it of the same formatting (as a replace joins them).
function pushInline(out: Node[], node: Node): void {
	const last = out[out.length - 1]

	if (last?.isText === true && node.isText && last.sameMarkup(node))
		out[out.length - 1] = docxSchema.text(`${last.text ?? ""}${node.text ?? ""}`, last.marks)
	else out.push(node)
}

// Unchanged content (positions) between two blocks with matches past which they are replaced apart: a replace
// copies its spine and every check walks what it spans, so a sparse Replace All costs what it changes.
const SPARSE = 4096

export type ReplaceAllResult =
	| { readonly tr: Transaction; readonly count: number }
	// Matches found but none replaced: all in locked controls or deleted text, or paragraph by paragraph
	// replaces that would copy past MAX_COPIED_SLOTS.
	| { readonly refused: "unreplaceable" | "tooLarge" }

interface ChildMatches {
	readonly node: Node
	readonly pos: number
	// The matches [lo, hi) in it.
	readonly lo: number
	readonly hi: number
}

// Under protection limiting edits to ranges (read-only with ranges open to everyone, comments, forms): whether
// this user may change a match (in an open range, or under forms protection in a control typing may change),
// by a binary search over the ranges; undefined when protection limits nothing. Protection's own check of the
// transaction stays the backstop.
function editable(session: DocxEditorSession, doc: Node): ((match: StoryMatch) => boolean) | undefined {
	const mode = protectionOf(session.context).mode

	if (mode === "none" || mode === "trackedChanges" || (mode === "comments" && session.story.story.kind === "comment")) return undefined

	const open = containment(permissionRanges(session).of(doc))
	const part = session.story.part

	return match => {
		if (open(match.from, match.to)) return true
		if (mode !== "forms") return false

		const around = controlAround(part, doc, match.from, match.to)

		return around !== undefined && typeable(around.info) === undefined
	}
}

// How a match is replaced while changes are tracked (document positions): `real` goes, `marked` stays marked
// deleted, and the replacement goes after it (`kept`; else over all of it), as the change tracker records one
// replace of it.
interface TrackedMatch {
	readonly real: readonly (readonly [number, number])[]
	readonly marked: readonly (readonly [number, number])[]
	readonly kept: boolean
}

// The matches (in document order) replaceableIn() keeps, by one walk of the blocks.
function plannedMatches(
	part: StoryPart | undefined,
	doc: Node,
	matches: readonly StoryMatch[],
	session: DocxEditorSession | undefined
): StoryMatch[] {
	const allowed = session === undefined ? undefined : editable(session, doc)
	const out: StoryMatch[] = []
	let k = 0

	doc.forEach((child, pos) => {
		const end = pos + child.nodeSize
		let flags: number | undefined

		for (let match = matches[k]; match !== undefined && match.from < end; match = matches[++k]) {
			flags ??= holdingsOf(child)

			if (match.to > end - 1 ? !replaceable(part, doc, match) : flags !== 0 && !replaceableIn(part, child, pos + 1, match)) continue
			if (allowed !== undefined && !allowed(match)) continue

			out.push(match)
		}
	})

	return out
}

interface Tracking {
	// For each match; undefined for all when one cannot be told so (each replaced on its own, the change
	// tracker recording each).
	readonly tracked: TrackedMatch[] | undefined
	// Child slots the matches replaced on their own copy.
	readonly copied: number
}

// How each match (in document order) is tracked while `session` tracks changes, and the child slots the matches
// replaced on their own copy, by one walk of the blocks.
function trackingOf(doc: Node, matches: readonly StoryMatch[], session: DocxEditorSession): Tracking {
	let tracked: TrackedMatch[] | undefined = []
	// What replacing every match on its own copies (when tracked one by one).
	let each = 0
	let k = 0

	doc.forEach((child, pos) => {
		const end = pos + child.nodeSize

		for (let match = matches[k]; match !== undefined && match.from < end; match = matches[++k]) {
			// Replaced on its own when not told as the change tracker records it: a step copying the children of
			// every node around the match.
			const $from = child.resolve(match.from - pos - 1)

			each += doc.childCount

			for (let depth = 0; depth < $from.depth; depth++) each += $from.node(depth).childCount

			if (tracked === undefined) continue

			const start = pos + 1 + $from.start()
			const how = trackedReplace($from.parent, match.from - start, match.to - start, session)
			const at = (range: readonly [number, number]): [number, number] => [range[0] + start, range[1] + start]

			if (how === undefined) tracked = undefined
			else tracked.push({ real: how.real.map(at), marked: how.marked.map(at), kept: how.kept })
		}
	})

	return { tracked, copied: tracked === undefined ? each : 0 }
}

// The match each replace a plan makes is of.
const replaceMatch = new WeakMap<Replace, number>()

// Text a tracked replace leaves marked deleted (document positions before its step), of match `match`.
interface Kept {
	readonly from: number
	readonly to: number
	readonly match: number
}

// A range a tracked plan records ([from, to] after step `at`).
interface Recorded {
	readonly from: number
	readonly to: number
	readonly at: number
}

// What match `k` is replaced with (`node` the paragraph holding it, its content at `start`); undefined deletes it.
export type ReplacementOf = (k: number, node: Node, start: number) => Node | readonly Node[] | undefined

// Builds Replace All's steps over the matches it was given (in document order, all replaceable).
class ReplaceAllPlan {
	private readonly matches: readonly StoryMatch[]
	private readonly replacement: ReplacementOf
	// How each match is tracked; undefined untracked.
	private readonly tracked: readonly TrackedMatch[] | undefined
	// What each match's tracked replace records (by match).
	private readonly recorded: { deleted: Recorded[]; inserted: Recorded[] }[] = []

	constructor(matches: readonly StoryMatch[], replacement: ReplacementOf, tracked: readonly TrackedMatch[] | undefined) {
		this.matches = matches
		this.replacement = replacement
		this.tracked = tracked
	}

	// Steps for the matches [lo, hi) in `node`'s content (starting at `start`), from the end so earlier positions
	// stay valid (see run()).
	emit(tr: Transaction, node: Node, start: number, lo: number, hi: number): void {
		const children: ChildMatches[] = []
		let k = lo

		node.forEach((child, offset) => {
			const pos = start + offset
			let j = k

			while (j < hi && (this.matches[j]?.from ?? Number.POSITIVE_INFINITY) < pos + child.nodeSize) j++

			children.push({ node: child, pos, lo: k, hi: j })
			k = j
		})

		this.run(tr, children, 0, children.length)
	}

	// The children [first, end), from the end: one rebuild over children with matches no more than SPARSE
	// positions apart (the same nodes put back between them, an undo giving them back), and a child larger than
	// that gone into (its own rebuilds then span only what changed in it).
	private run(tr: Transaction, children: readonly ChildMatches[], first: number, end: number): void {
		let c = end - 1

		while (c >= first) {
			const last = children[c]

			if (last === undefined) return

			if (last.hi === last.lo) {
				c--

				continue
			}

			if (!last.node.isTextblock && last.node.nodeSize > SPARSE) {
				this.emit(tr, last.node, last.pos + 1, last.lo, last.hi)
				c--

				continue
			}

			let from = c
			let gap = 0

			for (let k = c - 1; k >= first; k--) {
				const child = children[k]

				if (child === undefined) break

				if (child.hi === child.lo) {
					gap += child.node.nodeSize

					if (gap > SPARSE) break

					continue
				}

				if (!child.node.isTextblock && child.node.nodeSize > SPARSE) break

				from = k
				gap = 0
			}

			const head = children[from]

			if (head === undefined) return

			const content: Node[] = []
			const replaces: Replace[] = []
			const kept: Kept[] = []

			for (let k = from; k <= c; k++) {
				const child = children[k]

				if (child !== undefined)
					content.push(
						child.hi > child.lo ? this.rebuilt(child.node, child.pos + 1, child.lo, child.hi, replaces, kept) : child.node
					)
			}

			// Read (mapped, judged) as the replaces of the matches it makes.
			tr.step(
				new RebuildStep(
					head.pos,
					last.pos + last.node.nodeSize,
					new Slice(Fragment.from(content), 0, 0),
					replaces,
					kept.flatMap(piece => [piece.from, piece.to])
				)
			)
			this.recordRebuild(replaces, kept, tr.steps.length)
			c = from - 1
		}
	}

	// Records, by match, where a rebuild's replaces and the text they leave marked deleted (`kept`, in order)
	// are in the document after it (step `at`).
	private recordRebuild(replaces: readonly Replace[], kept: readonly Kept[], at: number): void {
		if (this.tracked === undefined) return

		let shift = 0
		let r = 0
		const insertUpTo = (pos: number): void => {
			for (let replace = replaces[r]; replace !== undefined && replace.to <= pos; replace = replaces[++r]) {
				const from = replace.from + shift
				const match = replaceMatch.get(replace) ?? 0

				if (replace.slice.size > 0) this.record(match).inserted.push({ from, to: from + replace.slice.size, at })

				shift += replace.slice.size - (replace.to - replace.from)
			}
		}

		for (const piece of kept) {
			insertUpTo(piece.from)
			this.record(piece.match).deleted.push({ from: piece.from + shift, to: piece.to + shift, at })
		}

		insertUpTo(Number.POSITIVE_INFINITY)
	}

	private record(match: number): { deleted: Recorded[]; inserted: Recorded[] } {
		let entry = this.recorded[match]

		if (entry === undefined) {
			entry = { deleted: [], inserted: [] }
			this.recorded[match] = entry
		}

		return entry
	}

	// What the tracked replaces record, in the order the change tracker records one replace per match (the
	// last match first), in `tr`'s final document.
	finalRanges(tr: Transaction): { readonly deleted: number[]; readonly inserted: number[] } {
		const deleted: number[] = []
		const inserted: number[] = []
		const final = (range: Recorded, out: number[]): void => {
			const later = tr.mapping.slice(range.at)

			out.push(later.map(range.from, 1), later.map(range.to, -1))
		}

		for (let k = this.matches.length - 1; k >= 0; k--) {
			const entry = this.recorded[k]

			for (const range of entry?.deleted ?? []) final(range, deleted)
			for (const range of entry?.inserted ?? []) final(range, inserted)
		}

		return { deleted, inserted }
	}

	// `node` (content at `start`) with the matches [lo, hi) in it replaced, each replace added to `replaces` (and
	// the text it leaves marked deleted to `kept`).
	private rebuilt(node: Node, start: number, lo: number, hi: number, replaces: Replace[], kept: Kept[]): Node {
		if (node.isTextblock) return node.copy(this.paragraphContent(node, start, lo, hi, replaces, kept))

		const content: Node[] = []
		let k = lo

		node.forEach((child, offset) => {
			const pos = start + offset
			let j = k

			while (j < hi && (this.matches[j]?.from ?? Number.POSITIVE_INFINITY) < pos + child.nodeSize) j++

			content.push(j > k ? this.rebuilt(child, pos + 1, k, j, replaces, kept) : child)
			k = j
		})

		return node.copy(Fragment.from(content))
	}

	// The replaces match `k` (in paragraph `node`, content at `start`) makes, in order: over all of it, or
	// (tracked, something staying) its parts going for real and the replacement after it.
	private replacesOf(
		node: Node,
		start: number,
		k: number
	): { readonly replaces: Replace[]; readonly marked: readonly (readonly [number, number])[] } {
		const match = this.matches[k] as StoryMatch
		const text = this.replacement(k, node, start)
		const slice = text === undefined ? Slice.empty : new Slice(Fragment.from(text), 0, 0)
		const how = this.tracked?.[k]

		if (how === undefined || !how.kept) return { replaces: [{ from: match.from, to: match.to, slice }], marked: [] }

		const replaces: Replace[] = how.real.map(([from, to]) => ({ from, to, slice: Slice.empty }))

		replaces.push({ from: match.to, to: match.to, slice })

		return { replaces: replaces.filter(replace => replace.to > replace.from || replace.slice.size > 0), marked: how.marked }
	}

	// A paragraph's content with the matches [lo, hi) in it replaced, each keeping the formatting where it starts.
	private paragraphContent(node: Node, start: number, lo: number, hi: number, replaces: Replace[], kept: Kept[]): Fragment {
		const out: Node[] = []
		let at = 0

		for (let k = lo; k < hi; k++) {
			const made = this.replacesOf(node, start, k)

			for (const replace of made.replaces) {
				const from = replace.from - start

				if (from > at) node.content.cut(at, from).forEach(child => pushInline(out, child))

				replace.slice.content.forEach(child => pushInline(out, child))
				replaces.push(replace)
				replaceMatch.set(replace, k)
				at = Math.max(at, replace.to - start)
			}

			for (const [from, to] of made.marked) kept.push({ from, to, match: k })
		}

		if (at < node.content.size) node.content.cut(at).forEach(child => pushInline(out, child))

		return Fragment.fromArray(out)
	}
}

// Each match replaced on its own step (a tracked edit the change tracker records step by step).
function eachOnItsOwn(state: EditorState, matches: readonly StoryMatch[], replacement: ReplacementOf): Transaction {
	const tr = state.tr

	for (let k = matches.length - 1; k >= 0; k--) {
		const match = matches[k] as StoryMatch
		const $from = state.doc.resolve(match.from)
		const text = replacement(k, $from.parent, $from.start())

		if (text === undefined) tr.delete(match.from, match.to)
		else tr.replaceWith(match.from, match.to, text)
	}

	return tr
}

// Replaces `matches` (in document order, apart, inline content of paragraphs) with what `replacement` gives each.
// Few replace steps rebuild the blocks holding matches (each step copies the document's spine, so a step per
// match grows with the matches times the blocks; the invariants, tracking and protection read each as the
// replaces of its matches). While changes are tracked, each replace is built as the change tracker records one
// of a match (its text marked deleted, the replacement inserted after it); when one cannot be told so, each is
// replaced on its own step, the tracker recording each, refused ("tooLarge") when those steps would copy past
// MAX_COPIED_SLOTS. Null when nothing changes.
export function replaceInFewSteps(
	state: EditorState,
	matches: readonly StoryMatch[],
	replacement: ReplacementOf
): Transaction | "tooLarge" | null {
	const session = sessionOfDoc(state.doc)
	const tracking = session !== undefined && session.context.review.tracking
	const how = tracking ? trackingOf(state.doc, matches, session) : undefined

	if (how !== undefined && how.copied > MAX_COPIED_SLOTS) return "tooLarge"

	if (tracking && how?.tracked === undefined) {
		const tr = eachOnItsOwn(state, matches, replacement)

		return tr.docChanged ? tr : null
	}

	const tr = state.tr
	const plan = new ReplaceAllPlan(matches, replacement, how?.tracked)

	plan.emit(tr, state.doc, 0, 0, matches.length)

	if (session !== undefined && tracking) {
		const ranges = plan.finalRanges(tr)

		if (!tr.docChanged || !prebuiltTracking(tr, session, ranges.deleted, ranges.inserted)) {
			const each = eachOnItsOwn(state, matches, replacement)

			return each.docChanged ? each : null
		}
	}

	return tr.docChanged ? tr : null
}

// Replaces every match of `query` in `state`, however many (find shows at most STORY_FIND_LIMIT), in one step
// of the undo history, each replacement keeping the formatting where its match starts (see
// replaceInFewSteps()). Null when nothing matches.
export function replaceAll(
	state: EditorState,
	query: string,
	replacement: string,
	options: StoryFindOptions = {}
): ReplaceAllResult | null {
	const doc = state.doc
	const session = sessionOfDoc(doc)
	const pattern = findPattern(query, options)
	const found = findInStory(doc, query, options, Number.POSITIVE_INFINITY)

	if (pattern === null || found.length === 0) return null

	const matches = plannedMatches(session?.story.part, doc, found, session)

	if (matches.length === 0) return { refused: "unreplaceable" }

	const odt = session?.context.format === "odt"
	const pieces = replacementPieces(replacement, options.syntax)

	if (odt && breaksColumn(pieces)) return { refused: "unreplaceable" }

	const grouped = pieces.some(piece => typeof piece === "number")
	const segmentsOf = (k: number): Segment[] => {
		const match = matches[k] as StoryMatch

		return replacementSegments(doc, match, pieces, grouped ? matchAt(doc, match, pattern) : null, session)
	}
	const splits =
		findSpansParagraphs(pattern) ||
		pieces.some(
			piece => typeof piece === "string" && (piece.includes(FindChar.paragraph) || (odt && piece.includes(FindChar.pageBreak)))
		)
	const tr = splits
		? replaceApart(state, matches, segmentsOf, session)
		: replaceInFewSteps(state, matches, k => {
				const content = segmentsOf(k)[0]?.content

				return content === undefined || content.length === 0 ? undefined : content
			})

	if (tr === "tooLarge") return { refused: "tooLarge" }

	// Its own undo step: typing after it never joins it.
	return tr === null ? { refused: "unreplaceable" } : { tr: closeHistory(tr), count: matches.length }
}

// Replaces `matches` (in document order, apart) each on a step of its own, from the end: what replaces in few
// steps cannot build (a match across paragraphs, a replacement splitting one). "tooLarge" when the steps would copy
// past MAX_COPIED_SLOTS.
function replaceApart(
	state: EditorState,
	matches: readonly StoryMatch[],
	segmentsOf: (k: number) => Segment[],
	session: DocxEditorSession | undefined
): Transaction | "tooLarge" | null {
	const doc = state.doc
	// Last match first, as applied.
	const all: Segment[][] = []
	// By the container (where its content starts): paragraphs the steps so far add to it (joined ones less).
	const added = new Map<number, number>()
	let copied = 0

	for (let k = matches.length - 1; k >= 0; k--) {
		const match = matches[k] as StoryMatch
		const $from = doc.resolve(match.from)
		const segments = segmentsOf(k)
		const depth = $from.depth - 1

		for (let d = 0; d <= depth; d++) copied += $from.node(d).childCount + (added.get($from.start(d)) ?? 0)

		if (copied > MAX_COPIED_SLOTS) return "tooLarge"

		const container = $from.start(depth)
		const joined = doc.resolve(match.to).index(depth) - $from.index(depth)

		added.set(container, (added.get(container) ?? 0) + segments.length - 1 - joined)
		all.push(segments)
	}

	const tr = state.tr

	for (const [n, segments] of all.entries()) applySegments(tr, matches[matches.length - 1 - n] as StoryMatch, segments, session)

	return tr.docChanged ? tr : null
}

// Selects a match (as Word's find does), or null when it no longer lies in the document.
export function selectMatch(state: EditorState, match: StoryMatch): Transaction | null {
	if (match.from < 0 || match.to > state.doc.content.size || match.from > match.to) return null

	return state.tr.setSelection(TextSelection.create(state.doc, match.from, match.to))
}
