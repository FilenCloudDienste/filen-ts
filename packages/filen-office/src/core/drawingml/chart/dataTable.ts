import { D } from "../reader"
import { plainParagraph, type TextDefaults } from "../text"
import { categoryBand, categoryPosition, type AxisState } from "./axes"
import { estimateHeight, estimateWidth, labelBody, type ChartBuilder, type Rect } from "./builder"
import type { SeriesData } from "./data"
import { formatNumber } from "./format"
import type { Plot } from "./model"
import { mutedText } from "./palette"
import { appendMarker, seriesName, type SeriesStyle } from "./series"

// The data table under a chart's plot (c:dTable): a column per category, headed by its name in place of the
// category axis's labels, and a row per series of the plots on that axis, its name (after its legend key with
// c:showKeys) in a column on the left. c:showHorzBorder, c:showVertBorder and c:showOutline draw its rules.

// Cells whose text one table places; a table that large is unreadable anyway.
const MAX_TABLE_CELLS = 4096

interface TableRow {
	readonly series: SeriesData
	readonly style: SeriesStyle
	readonly name: string
	readonly line: boolean
	// On a date axis, each point's slot.
	readonly slots: Float64Array | undefined
}

export interface DataTable {
	readonly node: number
	readonly text: TextDefaults
	readonly rows: readonly TableRow[]
	readonly columns: readonly string[]
	// On a date axis, each column's slot.
	readonly slots: Float64Array | undefined
	readonly keys: boolean
	readonly horizontal: boolean
	readonly vertical: boolean
	readonly outline: boolean
	// Row height and the series-name column's width (px).
	readonly row: number
	readonly labelWidth: number
	readonly key: number
	// The header row and the series rows.
	readonly height: number
}

function shown(builder: ChartBuilder, node: number, local: string): boolean {
	const child = builder.reader.child(node, D.C, local)

	return child >= 0 && builder.reader.bool(child, "val", true)
}

// `plots` are the plots on the axis the table stands under, `categories` its columns' names; on a date axis `slots`
// holds each plot's points' slots and `columnSlots` the columns'.
export function readDataTable(
	builder: ChartBuilder,
	node: number,
	plots: readonly Plot[],
	styles: ReadonlyMap<number, SeriesStyle>,
	categories: readonly string[],
	slots: ReadonlyMap<Plot, Float64Array>,
	columnSlots: Float64Array | undefined
): DataTable | undefined {
	const rows: TableRow[] = []
	let position = 0
	let columns = categories.length

	for (const plot of plots) {
		const line = plot.kind === "line"
		const points = slots.get(plot)

		for (const series of plot.series) {
			const style = styles.get(series.node)

			if (style !== undefined)
				rows.push({ series, style, name: seriesName(series, position, builder.chartText), line, slots: points })

			columns = Math.max(columns, series.values.count)
			position++
		}
	}

	if (rows.length === 0 || columns === 0) return undefined

	const text = builder.textProps(builder.reader.child(node, D.C, "txPr"))
	const keys = shown(builder, node, "showKeys")
	const key = text.size * 0.75
	const row = estimateHeight(text.size) + 4
	let widest = 0

	for (const entry of rows) widest = Math.max(widest, estimateWidth(entry.name, text.size))

	return {
		node,
		text,
		rows,
		slots: columnSlots,
		columns:
			categories.length >= columns
				? categories
				: [...categories, ...Array.from({ length: columns - categories.length }, (_, k) => String(categories.length + k + 1))],
		keys,
		horizontal: shown(builder, node, "showHorzBorder"),
		vertical: shown(builder, node, "showVertBorder"),
		outline: shown(builder, node, "showOutline"),
		row,
		labelWidth: widest + 8 + (keys ? key * 2.5 + 4 : 0),
		key,
		height: row * (rows.length + 1)
	}
}

// Draws the table with its data columns spanning `width` px from `left`, its top at `top` (the plot's bottom). Each
// cell stands under its point on `category` (reversed, on the tick marks, or at its date on a date axis).
export function drawDataTable(
	builder: ChartBuilder,
	table: DataTable,
	category: AxisState,
	left: number,
	top: number,
	width: number
): void {
	const { node, rows, columns, row, labelWidth, text } = table
	const reader = builder.reader
	const spPr = reader.child(node, D.C, "spPr")
	// Point `c`'s centre on the axis; NaN for a point without a date.
	const centre = (slots: Float64Array | undefined, c: number): number => {
		const slot = slots === undefined ? c : (slots[c] ?? Number.NaN)

		return Number.isNaN(slot) ? Number.NaN : categoryPosition(category, slot)
	}
	// The columns' centres left to right (NaN last), and a column as wide as the narrowest gap between them.
	const sorted = Float64Array.from(columns, (_, c) => centre(table.slots, c)).sort()
	let column = Math.abs(categoryBand(category))
	let narrowest = Infinity

	for (let c = 1; c < sorted.length; c++) {
		const gap = (sorted[c] ?? Number.NaN) - (sorted[c - 1] ?? Number.NaN)

		if (gap > 0) narrowest = Math.min(narrowest, gap)
	}

	if (table.slots !== undefined && Number.isFinite(narrowest)) column = narrowest
	column = Math.min(width, column)
	const start = left - labelWidth
	const bottom = top + table.height
	const box: Rect = { x: start, y: top, w: width + labelWidth, h: table.height }
	const fill = builder.fill(spPr, undefined)

	if (fill >= 0) {
		builder.begin()
		builder.rect(left, top, width, row)
		builder.rect(start, top + row, width + labelWidth, table.height - row)
		builder.end(fill, -1, box, 0, node)
	}

	const stroke = builder.line(spPr, { color: mutedText(builder.theme, 0.15), width: 1, round: false })

	if (stroke >= 0 && (table.horizontal || table.vertical || table.outline)) {
		builder.begin()

		if (table.horizontal) for (let r = 1; r <= rows.length; r++) builder.segment(start, top + row * r, left + width, top + row * r)
		if (table.vertical) {
			// Rules halfway between neighbouring points, in the order they stand.
			let previous = Number.NaN

			for (const x of sorted) {
				if (Number.isNaN(x)) break

				const rule = (previous + x) / 2

				if (rule > left && rule < left + width && x !== previous) builder.segment(rule, top, rule, bottom)

				previous = x
			}

			builder.segment(left, top, left, bottom)
		}
		if (table.outline) {
			builder.segment(left, top, left + width, top)
			builder.segment(left + width, top, left + width, bottom)
			builder.segment(left + width, bottom, start, bottom)
			builder.segment(start, bottom, start, top + row)
			builder.segment(start, top + row, left, top + row)
			builder.segment(left, top + row, left, top)
		}

		builder.end(-1, stroke, box, 0, node)
	}

	const cell = (label: string, x: number, y: number, w: number, align: "l" | "ctr"): void => {
		if (label !== "") builder.label([plainParagraph(label, text, align)], { x, y, w, h: row }, labelBody("ctr"), node)
	}
	// A column's cell around its point's centre `x`, cut at the table's sides: with points on the tick marks the first
	// and last points stand on them, so their columns reach only to the rules halfway to their neighbours.
	const centred = (label: string, x: number, y: number): void => {
		const from = Math.max(left, x - column / 2)
		const to = Math.min(left + width, x + column / 2)

		if (to > from) cell(label, from, y, to - from, "ctr")
	}
	let budget = MAX_TABLE_CELLS

	for (let c = 0; c < columns.length && budget > 0; c++, budget--) {
		const x = centre(table.slots, c)

		if (!Number.isNaN(x)) centred(columns[c] ?? "", x, top)
	}

	rows.forEach((entry, r) => {
		const y = top + row * (r + 1)
		let x = start + 4

		if (table.keys) {
			const middle = y + row / 2
			const keyWidth = entry.line ? table.key * 2.5 : table.key
			const keyBox: Rect = { x, y: middle - table.key / 2, w: keyWidth, h: table.key }

			builder.begin()

			if (entry.line) builder.segment(x, middle, x + keyWidth, middle)
			else builder.rect(x, middle - table.key / 2, keyWidth, table.key)

			builder.end(entry.line ? -1 : entry.style.fill, entry.style.stroke, keyBox, 0, entry.series.node)

			const marker = entry.style.marker

			if (marker !== undefined) {
				builder.begin()
				appendMarker(builder, marker.symbol, x + keyWidth / 2, middle, Math.min(marker.radius, table.key / 2))
				builder.end(marker.fill, marker.stroke, keyBox, 0, entry.series.node)
			}

			x += table.key * 2.5 + 4
		}

		cell(entry.name, x, y, left - x, "l")

		const values = entry.series.values

		for (let c = 0; c < Math.min(columns.length, values.count) && budget > 0; c++, budget--) {
			const value = values.numbers?.[c] ?? Number.NaN
			const x = centre(entry.slots, c)

			if (!Number.isNaN(x)) centred(formatNumber(value, values.formatCode, builder.date1904), x, y)
		}
	})
}
