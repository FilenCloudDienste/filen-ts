import { Item, RevisionView } from "../model/kinds"
import { Ns } from "../model/namespaces"
import type { StoryPart } from "../model/part"
import { EMPTY_RUN } from "../props/parse"
import { marginTwips } from "../styles/cellMargins"
import { ref, refItem, refPart } from "./edits"
import type { Engine } from "./flow"
import { inlineObjectWidth } from "./objects"
import { twips } from "./units"

// The widths a cell's content needs, for sizing an autofit table's columns by their content (ECMA-376 Part 1
// §17.4.64, w:tblLayout autofit): the narrowest it can take (its widest word, picture or nested table) and the
// width it takes unwrapped (its widest line). Each paragraph is measured in its first run's font, its text as the
// view shows it, its indents added; an inline picture or object is as wide as it is drawn, and a nested table as
// its grid, or as its cells' content where its grid gives no width. Nothing is laid out and nothing of the
// layout's state changes.

export interface ContentWidths {
	readonly min: number
	readonly max: number
}

const NONE: ContentWidths = { min: 0, max: 0 }
// A tab advances to the next default tab stop at most (½ inch, Word's default).
const TAB = 720
// Paragraphs measured per cell at most: a cell's first ones decide well enough.
const MAX_PARAGRAPHS = 64
// Rows of a nested table measured at most, and tables nested in one another.
const MAX_ROWS = 32
const MAX_DEPTH = 8

// The widths of cell `cell` of `part` (px), without its margins.
export function cellContentWidths(engine: Engine, part: StoryPart, cell: number, depth = 0): ContentWidths {
	const end = part.end(cell)
	let min = 0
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
			const nested = width > 0 || depth >= MAX_DEPTH ? { min: width, max: width } : tableWidths(engine, from, block, depth + 1)

			min = Math.max(min, nested.min)
			max = Math.max(max, nested.max)

			continue
		}

		if (engine.view !== RevisionView.Markup && from.hidden(block, engine.view)) continue

		const widths = paragraphWidths(engine, from, block)

		min = Math.max(min, widths.min)
		max = Math.max(max, widths.max)
		paragraphs++
	}

	return min === 0 && max === 0 ? NONE : { min, max }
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
	let max = 0
	let rows = 0

	for (let row = table + 1; row < end && rows < MAX_ROWS; row = part.end(row)) {
		if (part.kinds[row] !== Item.Row) continue

		const rowEnd = part.end(row)
		let rowMin = 0
		let rowMax = 0

		for (let cell = row + 1; cell < rowEnd; cell = part.end(cell)) {
			if (part.kinds[cell] !== Item.Cell) continue

			const widths = cellContentWidths(engine, part, cell, depth)

			rowMin += widths.min + sides
			rowMax += widths.max + sides
		}

		min = Math.max(min, rowMin)
		max = Math.max(max, rowMax)
		rows++
	}

	return { min, max }
}

// The widest inline picture or object of a paragraph and all of theirs together (px).
function objectWidths(engine: Engine, part: StoryPart, paragraph: number): ContentWidths {
	const end = part.end(paragraph)
	let widest = 0
	let total = 0

	for (let item = paragraph + 1; item < end; item++) {
		const kind = part.kinds[item]

		if (kind === Item.Paragraph || kind === Item.Table) break
		if (kind !== Item.Drawing && kind !== Item.VmlPicture && kind !== Item.EmbeddedObject) continue

		const width = inlineObjectWidth(engine.model, part, item)

		widest = Math.max(widest, width)
		total += width
		// Its text boxes are no part of the line.
		item = part.end(item) - 1
	}

	return { min: widest, max: total }
}

function paragraphWidths(engine: Engine, part: StoryPart, paragraph: number): ContentWidths {
	const format = engine.content.formatOf(part, paragraph, undefined)
	const props = format.props
	const indent = twips(Math.max(0, props.indent.start) + Math.max(0, props.indent.end))
	const first = twips(props.indent.firstLine)
	const text = part.paragraphText(paragraph, engine.view)
	const objects = objectWidths(engine, part, paragraph)

	if (text.length === 0) return { min: objects.min + indent, max: objects.max + indent }

	const run = firstRun(part, paragraph)
	const resolved = engine.resolver.run(
		format,
		run < 0 ? EMPTY_RUN : engine.store.runLook(part.document, part.runs.rPr[part.aux[run] ?? -1] ?? -1)
	)
	const styles = engine.styles
	const style = styles.style(resolved, "ascii")
	const table = styles.table
	const font = table.fontKey[style] ?? 0
	const cache = table.cache
	const scale = table.scaleX[style] ?? 1
	const spacing = table.letterSpacing[style] ?? 0
	const measure = (from: number, to: number): number => {
		const raw = cache.width(font, text, from, to)

		return Number.isFinite(raw) ? (raw + spacing * (to - from)) * scale : 0
	}
	const tab = twips(TAB)
	let min = 0
	let max = 0
	let line = Math.max(0, first)
	let word = -1

	const endWord = (at: number): void => {
		if (word < 0) return

		const width = measure(word, at)

		min = Math.max(min, width)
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

	// Objects are measured apart from the text (whose words they may stand between): each is a word of its own on
	// the narrowest line, and all of them lie on the widest.
	return { min: Math.max(min, objects.min) + indent, max: max + objects.max + indent }
}

// The paragraph's first run (-1 when it has none).
function firstRun(part: StoryPart, paragraph: number): number {
	const end = part.end(paragraph)

	for (let item = paragraph + 1; item < end; item++) {
		const kind = part.kinds[item]

		if (kind === Item.Run) return item
		if (kind === Item.Paragraph || kind === Item.Table) return -1
	}

	return -1
}
