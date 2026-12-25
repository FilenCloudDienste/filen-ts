import { plainParagraph, type TextDefaults } from "../text"
import { proportionalWidth } from "./axes"
import { PX_PER_PT, estimateHeight, labelBody, type ChartBuilder, type Rect } from "./builder"
import { textWidth, wrappedLineCount } from "./faceWidth"
import { appendMarker, type MarkerStyle } from "./series"

// Chart legends: how entries flow into rows, the box they take and their drawing. A legend's box and its drawing share
// one flow, so the rows drawn are the rows reserved.

export interface LegendEntry {
	readonly text: string
	readonly fill: number
	readonly stroke: number
	// Shown by a piece of its line instead of a filled key.
	readonly line: boolean
	readonly marker?: MarkerStyle | undefined
}

// px inside the box, between a key and its name, and after a name.
const PAD = 4
// px between the entries of a row.
const GAP = 10
// Lines a name too long for the box takes at most, ending in an ellipsis, unless more are written in it.
const MAX_NAME_LINES = 3
// Rows a legend placed by hand may move up by.
const MAX_LIFT = 2

function keySize(text: TextDefaults): number {
	return text.size * PX_PER_PT * 0.75
}

function keyWidth(entry: LegendEntry, text: TextDefaults): number {
	return entry.line ? keySize(text) * 2.5 : keySize(text)
}

function nameWidth(entry: LegendEntry, text: TextDefaults): number {
	return textWidth(entry.text, text.size, text.font, text.bold)
}

// The least height of a row, and the one it has where there is room.
function rowHeights(text: TextDefaults): { tight: number; loose: number } {
	const tight = estimateHeight(text.size)

	return { tight, loose: tight + 2 }
}

// The entries of each row of a box `width` wide: one a row, or as many as fit `across` it.
function legendRows(
	entries: readonly LegendEntry[],
	text: TextDefaults,
	width: number,
	across: boolean
): { rows: LegendEntry[][]; widest: number } {
	const limit = width - PAD + 0.01
	const rows: LegendEntry[][] = []
	let row: LegendEntry[] = []
	let used = 0
	let widest = 0

	for (const entry of entries) {
		const w = keyWidth(entry, text) + PAD + nameWidth(entry, text) + PAD

		if (row.length > 0 && (!across || used + GAP + w > limit)) {
			rows.push(row)
			row = []
		}

		used = row.length === 0 ? w : used + GAP + w
		widest = Math.max(widest, used)
		row.push(entry)
	}

	if (row.length > 0) rows.push(row)

	return { rows, widest }
}

// The lines written in an entry's name.
function nameLines(entry: LegendEntry): number {
	return entry.text.split("\n").length
}

// Lines of a row in a box `width` wide: the most written in a name of it, or those of a name too long for the box, which
// has its row alone.
function rowLines(row: readonly LegendEntry[], text: TextDefaults, width: number): number {
	let lines = 1

	for (const entry of row) lines = Math.max(lines, nameLines(entry))

	const entry = row[0]

	if (entry === undefined || row.length > 1) return lines

	const room = Math.max(1, width - PAD * 2 - keyWidth(entry, text))
	const name = nameWidth(entry, text)

	if (name <= room) return lines

	const wrapped = wrappedLineCount(entry.text, text.size, name / proportionalWidth(entry.text, text.size), room)

	return Math.max(lines, Math.min(MAX_NAME_LINES, wrapped))
}

// The box a legend takes of `room`, leaving the plot a part of it: one above or below the plot takes at most `share` of
// the height.
export function legendSize(
	entries: readonly LegendEntry[],
	text: TextDefaults,
	room: Rect,
	across: boolean,
	share: number = 0.8
): { w: number; h: number } {
	const { rows, widest } = legendRows(entries, text, room.w, across)
	const w = Math.min(across ? room.w : room.w * 0.5, widest + PAD * 2)
	let lines = 0

	for (const row of rows) lines += rowLines(row, text, w)

	return { w, h: Math.min(across ? room.h * share : room.h, lines * rowHeights(text).loose + PAD * 2) }
}

// Whether a box `height` high is too low for the entries below each other.
export function legendColumnOverflows(entries: readonly LegendEntry[], text: TextDefaults, height: number): boolean {
	let lines = 0

	for (const entry of entries) lines += nameLines(entry)

	return lines * rowHeights(text).tight > height
}

// Draws the entries into `box`. Rows that would pass its bottom close up, names keep one line, and rows still past
// it are left out. A legend placed by hand ends at the chart's bottom, `chartBottom`, instead: row heights are
// estimates, so its rows may leave the box, and move up a little, before any is left out.
export function drawLegend(
	builder: ChartBuilder,
	node: number,
	entries: readonly LegendEntry[],
	text: TextDefaults,
	box: Rect,
	across: boolean,
	chartBottom?: number
): void {
	const { rows } = legendRows(entries, text, box.w, across)
	const { tight, loose } = rowHeights(text)
	const key = keySize(text)
	const right = box.x + box.w
	const bottom = chartBottom ?? box.y + box.h
	const room = bottom - box.y - PAD
	let lines = rows.map(row => rowLines(row, text, box.w))
	let total = lines.reduce((sum, count) => sum + count, 0)

	if (total * tight > room) {
		lines = rows.map(() => 1)
		total = rows.length
	}

	// Rows close up to stay in the box before they run on below it.
	const line = Math.min(loose, Math.max(tight, Math.min(room, box.h - PAD) / Math.max(1, total)))
	const lift = chartBottom === undefined ? 0 : Math.min(MAX_LIFT * line, Math.max(0, box.y))
	let y = box.y + PAD

	y = Math.max(y - lift, Math.min(y, bottom - total * line))

	for (const [index, row] of rows.entries()) {
		const height = line * (lines[index] ?? 1)

		if (index > 0 && y + height > bottom + PAD) return

		const middle = y + height / 2
		let x = box.x + PAD

		for (const entry of row) {
			const keyBox: Rect = { x, y: middle - key / 2, w: keyWidth(entry, text), h: key }

			builder.begin()

			if (entry.line) builder.segment(x, middle, x + keyBox.w, middle)
			else builder.rect(x, keyBox.y, key, key)

			builder.end(entry.fill, entry.stroke, keyBox, 0, node)

			if (entry.marker !== undefined) {
				builder.begin()
				appendMarker(builder, entry.marker.symbol, x + keyBox.w / 2, middle, Math.min(entry.marker.radius, key / 2))
				builder.end(entry.marker.fill, entry.marker.stroke, keyBox, 0, node)
			}

			x += keyBox.w + PAD

			const name = nameWidth(entry, text)
			const space = Math.max(key, right - x)
			const long = name > space
			const cut = long || nameLines(entry) > (lines[index] ?? 1)
			const body = labelBody("ctr")

			builder.label(
				[plainParagraph(entry.text, text, "l")],
				{ x, y, w: long || !across ? space : name + PAD, h: height },
				cut ? { ...body, wrap: long, verticalOverflow: "ellipsis" } : body,
				node
			)
			x += name + PAD + GAP
		}

		y += height
	}
}
