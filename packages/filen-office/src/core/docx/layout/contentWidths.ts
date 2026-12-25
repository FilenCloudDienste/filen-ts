import { BREAK_NONE, BreakFinder, clusterCount, kinsokuLists, kinsokuOf, naturalWidth, type StyleTable } from "../../text/index"
import { Item, RevisionView } from "../model/kinds"
import { Ns } from "../model/namespaces"
import type { StoryPart } from "../model/part"
import { EMPTY_RUN } from "../props/parse"
import type { ResolvedRunProps } from "../props/types"
import { marginTwips } from "../styles/cellMargins"
import type { ParagraphFormat } from "../styles/resolve"
import { ref, refItem, refPart } from "./edits"
import type { Engine } from "./flow"
import { inlineObjectWidth } from "./objects"
import { twips } from "./units"

// The widths a cell's content needs, for sizing an autofit table's columns by their content (ECMA-376 Part 1
// §17.4.64, w:tblLayout autofit): the narrowest it can take (its widest word, or part of one lines can break, picture
// or nested table), the narrowest that keeps its short text whole where lines could break it (KEPT_EMS), and the width
// it takes unwrapped (its widest line). Each paragraph is measured in its first shown run's font, its text as the view
// shows it, its indents added; an inline picture or object is as wide as it is drawn, and a nested table as its grid,
// or as its cells' content where its grid gives no width. Nothing is laid out and nothing of the layout's state changes
// but that hidden text was met (ContentBuilder.runHidden).

export interface ContentWidths {
	readonly min: number
	readonly kept: number
	readonly max: number
}

export const NO_CONTENT: ContentWidths = { min: 0, kept: 0, max: 0 }
// A tab advances to the next default tab stop at most (½ inch, Word's default).
const TAB = 720
// Paragraphs measured per cell at most: a cell's first ones decide well enough.
const MAX_PARAGRAPHS = 64
// Rows of a nested table measured at most, and tables nested in one another.
const MAX_ROWS = 32
const MAX_DEPTH = 8
// Text without spaces up to this wide (em) is kept whole where there is room for it, though lines can break it, as
// between ideographs: a short label beside long text stays on one line. Wider text keeps the less the wider it is
// (KEPT_EMS²/width, a character at least): a slightly longer label takes a few lines, not one per character, and long
// text, whose widest lines get it most of the room, asks for next to nothing.
const KEPT_EMS = 8
// The part of the room beyond the narrowest widths that keeping short text whole may take from the other columns, and
// the part it takes when it needs more and is broken anyway.
const KEPT_SHARE = 1 / 2
const BROKEN_SHARE = 1 / 4
const breakFinder = new BreakFinder()

// A paragraph's text widths and what they were measured from.
interface MeasuredText extends ContentWidths {
	readonly text: string
	readonly table: StyleTable
	readonly style: number
	readonly first: number
	readonly kinsoku: boolean
	readonly wordWrap: boolean
	readonly lang: string | undefined
}

// By part and paragraph: an edit in a table measures the edited paragraph only (it lies in a part of its own).
const measured = new WeakMap<StoryPart, Map<number, MeasuredText>>()

// The widths (px) a table's columns get at least in `room` px, of which the rest is shared out by what they want
// beyond them: those that keep their short text whole while that leaves the others enough (KEPT_SHARE), else their
// narrowest `min` and, up to one width for all, towards `kept` (BROKEN_SHARE): the shortest text stays whole and
// longer labels take a few lines, but long text is not squeezed for them.
export function columnFloors(min: readonly number[], kept: readonly number[], room: number): number[] {
	const beyond = (level: number): number =>
		min.reduce((sum, width, column) => sum + Math.max(0, Math.min(kept[column] ?? 0, level) - width), 0)
	const spare = room - min.reduce((sum, width) => sum + width, 0)
	let low = 0
	let high = Math.max(0, room)

	if (spare <= 0) return [...min]
	if (beyond(Infinity) <= spare * KEPT_SHARE) low = Infinity
	else {
		for (let step = 0; step < 32; step++) {
			const level = (low + high) / 2

			if (beyond(level) <= spare * BROKEN_SHARE) low = level
			else high = level
		}
	}

	return min.map((width, column) => Math.max(width, Math.min(kept[column] ?? 0, low)))
}

// The widths of cell `cell` of `part` (px), without its margins.
export function cellContentWidths(engine: Engine, part: StoryPart, cell: number, depth = 0): ContentWidths {
	const end = part.end(cell)
	let min = 0
	let kept = 0
	let max = 0
	let paragraphs = 0
	const edited = engine.edits?.substitutes
	const substitutes = edited === undefined || edited.size === 0 ? undefined : edited

	for (let item = cell + 1; item < end && paragraphs < MAX_PARAGRAPHS;) {
		const kind = part.kinds[item]

		if (kind !== Item.Table && kind !== Item.Paragraph) {
			item++

			continue
		}

		// An edited block is measured as laid out: from its overlay.
		const substitute = substitutes?.get(ref(part.index, item))
		const from = substitute === undefined ? part : engine.part(refPart(substitute))
		const block = substitute === undefined ? item : refItem(substitute)

		item = part.end(item)

		if (from === undefined) continue

		if (kind === Item.Table) {
			const width = gridWidth(from, block)
			const nested =
				width > 0 || depth >= MAX_DEPTH ? { min: width, kept: width, max: width } : tableWidths(engine, from, block, depth + 1)

			min = Math.max(min, nested.min)
			kept = Math.max(kept, nested.kept)
			max = Math.max(max, nested.max)

			continue
		}

		if (engine.view !== RevisionView.Markup && from.hidden(block, engine.view)) continue

		const widths = paragraphWidths(engine, from, block)

		min = Math.max(min, widths.min)
		kept = Math.max(kept, widths.kept)
		max = Math.max(max, widths.max)
		paragraphs++
	}

	return min === 0 && max === 0 ? NO_CONTENT : { min, kept, max }
}

// A nested table's grid width (w:tblGrid), the width it is laid out with in an autofit cell.
function gridWidth(part: StoryPart, table: number): number {
	const document = part.document
	const tblGrid = part.tables.tblGrid[part.aux[table] ?? -1] ?? -1
	let sum = 0

	if (tblGrid < 0) return 0

	for (let child = document.firstChildElement(tblGrid); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === "gridCol") sum += Math.max(0, part.reader.int(child, Ns.W, "w", 0))

	return twips(sum)
}

// A nested table whose grid gives no width: its rows' cells side by side, each as its content needs with the
// table's cell margins.
function tableWidths(engine: Engine, part: StoryPart, table: number, depth: number): ContentWidths {
	const tblPr = part.tables.tblPr[part.aux[table] ?? -1] ?? -1
	const margins = engine.resolver.table(engine.store.tableLook(part.document, tblPr)).props.cellMargins
	const sides = twips(Math.max(0, marginTwips(margins.start)) + Math.max(0, marginTwips(margins.end)))
	const end = part.end(table)
	let min = 0
	let kept = 0
	let max = 0
	let rows = 0

	for (let row = table + 1; row < end && rows < MAX_ROWS; row = part.end(row)) {
		if (part.kinds[row] !== Item.Row) continue

		const rowEnd = part.end(row)
		let rowMin = 0
		let rowKept = 0
		let rowMax = 0

		for (let cell = row + 1; cell < rowEnd; cell = part.end(cell)) {
			if (part.kinds[cell] !== Item.Cell) continue

			const widths = cellContentWidths(engine, part, cell, depth)

			rowMin += widths.min + sides
			rowKept += widths.kept + sides
			rowMax += widths.max + sides
		}

		min = Math.max(min, rowMin)
		kept = Math.max(kept, rowKept)
		max = Math.max(max, rowMax)
		rows++
	}

	return { min, kept, max }
}

// What a paragraph shows, of its runs: the first shown (undefined without one), the items [from, to) of each hidden
// one, and its widest inline picture or object and all of them together (px).
interface ShownContent {
	readonly run: ResolvedRunProps | undefined
	readonly hidden: readonly number[]
	readonly widest: number
	readonly total: number
}

function shownContent(engine: Engine, part: StoryPart, paragraph: number, format: ParagraphFormat): ShownContent {
	const end = part.end(paragraph)
	const hidden: number[] = []
	let run: ResolvedRunProps | undefined
	let widest = 0
	let total = 0

	for (let item = paragraph + 1; item < end;) {
		const kind = part.kinds[item]
		const next = part.end(item)

		if (kind === Item.Paragraph || kind === Item.Table) break

		if (engine.view !== RevisionView.Markup && part.hidden(item, engine.view)) {
			item = next

			continue
		}

		if (kind === Item.Run) {
			const resolved = engine.resolver.run(format, engine.store.runLook(part.document, part.runs.rPr[part.aux[item] ?? -1] ?? -1))

			if (engine.content.runHidden(resolved)) {
				hidden.push(item, next)
				item = next

				continue
			}

			run ??= resolved
		} else if (kind === Item.Drawing || kind === Item.VmlPicture || kind === Item.EmbeddedObject) {
			const width = inlineObjectWidth(engine.model, part, item)

			widest = Math.max(widest, width)
			total += width
			// Its text boxes are no part of the line.
			item = next

			continue
		} else if (kind === Item.Ruby) {
			// Its annotation's and base text's runs are drawn as the run it lies in shows them.
			item = next

			continue
		}

		item++
	}

	return { run, hidden, widest, total }
}

// A paragraph's text without that of the items `hidden` (see ShownContent).
function shownText(engine: Engine, part: StoryPart, paragraph: number, hidden: readonly number[]): string {
	if (hidden.length === 0) return part.paragraphText(paragraph, engine.view)

	const offsets = new Int32Array(part.end(paragraph) - paragraph + 1)
	const full = part.paragraphText(paragraph, engine.view, offsets)
	let text = ""
	let from = 0

	for (let k = 0; k < hidden.length; k += 2) {
		text += full.slice(from, offsets[(hidden[k] ?? 0) - paragraph])
		from = offsets[(hidden[k + 1] ?? 0) - paragraph] ?? from
	}

	return text + full.slice(from)
}

function paragraphWidths(engine: Engine, part: StoryPart, paragraph: number): ContentWidths {
	const format = engine.content.formatOf(part, paragraph, undefined)
	const props = format.props
	const indent = twips(Math.max(0, props.indent.start) + Math.max(0, props.indent.end))
	const first = twips(props.indent.firstLine)
	const { run, hidden, widest: object, total: objects } = shownContent(engine, part, paragraph, format)
	const text = shownText(engine, part, paragraph, hidden)

	if (text.length === 0) return { min: object + indent, kept: object + indent, max: objects + indent }

	const styles = engine.styles
	const style = styles.style(run ?? engine.resolver.run(format, EMPTY_RUN), "ascii")
	const table = styles.table
	const { kinsoku, wordWrap } = props
	const lang = format.runBase.lang?.eastAsia
	let items = measured.get(part)

	if (items === undefined) {
		items = new Map()
		measured.set(part, items)
	}

	let widths = items.get(paragraph)

	if (
		widths === undefined ||
		widths.text !== text ||
		widths.table !== table ||
		widths.style !== style ||
		widths.first !== first ||
		widths.kinsoku !== kinsoku ||
		widths.wordWrap !== wordWrap ||
		widths.lang !== lang
	) {
		widths = { text, table, style, first, kinsoku, wordWrap, lang, ...textWidths(table, style, text, first, kinsoku, wordWrap, lang) }
		items.set(paragraph, widths)
	}

	// Objects are measured apart from the text (whose words they may stand between): each is a word of its own on
	// the narrowest line, and all of them lie on the widest.
	return { min: Math.max(widths.min, object) + indent, kept: Math.max(widths.kept, object) + indent, max: widths.max + objects + indent }
}

// The widths of a paragraph's text (px) as `style` draws it, its first line starting at `first`.
function textWidths(
	table: StyleTable,
	style: number,
	text: string,
	first: number,
	kinsoku: boolean,
	wordWrap: boolean,
	lang: string | undefined
): ContentWidths {
	const scale = table.scaleX[style] ?? 1
	const spacing = table.letterSpacing[style] ?? 0
	const em = (table.em[style] ?? 0) * scale
	const whole = KEPT_EMS * em
	const measure = (from: number, to: number): number => {
		const raw = naturalWidth(table, style, text, from, to)

		if (!Number.isFinite(raw)) return 0

		return (spacing === 0 ? raw : raw + spacing * clusterCount(text, from, to)) * scale
	}
	const tab = twips(TAB)
	let min = 0
	let kept = 0
	let max = 0
	let line = Math.max(0, first)
	let word = -1

	// The widest part of the text [from, to) between two places lines can break it, as the layout breaks them. A single
	// character, as most parts of long text are, counts as an em without being measured.
	const widestPart = (from: number, to: number): number => {
		const breaks = new Uint8Array(to - from + 1)
		const lists = kinsoku ? kinsokuLists(lang, false) : null
		let widest = 0
		let start = from

		breakFinder.find(text, from, to, breaks, {
			strict: false,
			kinsoku: lists === null ? null : kinsokuOf(lists),
			keepHangul: wordWrap
		})

		for (let k = 1; k < breaks.length; k++) {
			if (breaks[k] === BREAK_NONE) continue

			widest = Math.max(widest, from + k - start > 1 ? measure(start, from + k) : em)
			start = from + k
		}

		return widest
	}

	const endWord = (at: number): void => {
		if (word < 0) return

		const width = measure(word, at)

		if (width > min) min = Math.max(min, Math.min(width, widestPart(word, at)))
		if (width > kept) kept = Math.max(kept, min, width <= whole ? width : (whole * whole) / width)

		line += width
		word = -1
	}

	for (let k = 0; k < text.length; k++) {
		const c = text.charCodeAt(k)

		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c) {
			endWord(k)

			if (c === 0x20) line += measure(k, k + 1)
			else if (c === 0x09) line += tab - (line % tab)
			else {
				max = Math.max(max, line)
				line = 0
			}
		} else if (word < 0) {
			word = k
		}
	}

	endWord(text.length)
	max = Math.max(max, line)

	return { min, kept, max }
}
