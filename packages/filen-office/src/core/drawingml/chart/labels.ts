import type { TextAnchor, TextParagraph, TextRun } from "../displayList"
import { D, type DrawingReader } from "../reader"
import { plainParagraph, readTextBody, type TextDefaults } from "../text"
import { decodeXstring } from "../../xlsx/model/strings"
import { estimateHeight, estimateWidth, labelBody, type ChartBuilder, type Rect } from "./builder"
import { fitTitle } from "./chartTitle"
import { cachedText, pointIndex, type SeriesData } from "./data"
import { mayExceed, textWidth } from "./faceWidth"
import { formatNumber } from "./format"
import { paragraphsHeight, paragraphsWidth } from "./titleText"

// Data labels (c:dLbls, c:dLbl): which parts show, where and how they are formatted.

export interface LabelConfig {
	readonly value: boolean
	readonly category: boolean
	readonly series: boolean
	readonly percent: boolean
	readonly separator: string
	readonly position: string
	readonly format: string | undefined
	readonly text: TextDefaults
	// The point's own text, of a c:dLbl with a c:tx.
	readonly custom?: CustomText
}

interface CustomText {
	readonly tx: number
	// The label shows although no c:showVal and such do: c:showBubbleSize, c15:showDataLabelsRange.
	readonly shown: boolean
	// The c:pt of the cells its CELLRANGE fields show, by point index; undefined where none are cached.
	readonly range: ReadonlyMap<number, number> | undefined
	// The c15:dlblFieldTable of the cells its other fields show, or -1.
	readonly table: number
}

export interface SeriesLabels {
	readonly base: LabelConfig | undefined
	// c:dLbl per point index; undefined for a deleted label.
	readonly points: ReadonlyMap<number, LabelConfig | undefined>
}

function readConfig(builder: ChartBuilder, node: number, inherited: LabelConfig | undefined): LabelConfig | undefined {
	const reader = builder.reader

	if (node < 0) return inherited

	const deleted = reader.child(node, D.C, "delete")

	if (deleted >= 0 && reader.bool(deleted, "val", true)) return undefined

	const shown = (local: string, fallback: boolean): boolean => {
		const child = reader.child(node, D.C, local)

		return child < 0 ? fallback : reader.bool(child, "val", true)
	}
	const numFmt = reader.child(node, D.C, "numFmt")
	const separator = reader.child(node, D.C, "separator")
	const position = reader.attr(reader.child(node, D.C, "dLblPos"), "val")

	return {
		value: shown("showVal", inherited?.value ?? false),
		category: shown("showCatName", inherited?.category ?? false),
		series: shown("showSerName", inherited?.series ?? false),
		percent: shown("showPercent", inherited?.percent ?? false),
		separator: separator >= 0 ? reader.text(separator) : (inherited?.separator ?? ", "),
		position: position ?? inherited?.position ?? "",
		format: numFmt >= 0 && !reader.bool(numFmt, "sourceLinked", false) ? reader.attr(numFmt, "formatCode") : inherited?.format,
		text: builder.textProps(reader.child(node, D.C, "txPr"), inherited?.text ?? builder.text)
	}
}

function visible(config: LabelConfig | undefined): config is LabelConfig {
	return config !== undefined && (config.value || config.category || config.series || config.percent || config.custom?.shown === true)
}

// A child {C15}local of the c:extLst of `node`, or -1.
function extension(reader: DrawingReader, node: number, local: string): number {
	for (const ext of reader.children(reader.child(node, D.C, "extLst"), D.C, "ext")) {
		const child = reader.child(ext, D.C15, local)

		if (child >= 0) return child
	}

	return -1
}

// The cached cells of a series' c15:datalabelsRange, or undefined where it caches none.
function labelRange(reader: DrawingReader, seriesNode: number): ReadonlyMap<number, number> | undefined {
	const cache = reader.child(extension(reader, seriesNode, "datalabelsRange"), D.C15, "dlblRangeCache")

	if (cache < 0) return undefined

	const out = new Map<number, number>()

	reader.children(cache, D.C, "pt").forEach((pt, position) => out.set(pointIndex(reader, pt, position), pt))

	return out
}

// The labels of one series: the plot's c:dLbls under the series' own.
export function seriesLabels(builder: ChartBuilder, plotLabels: number, seriesNode: number): SeriesLabels | undefined {
	const reader = builder.reader
	const own = reader.child(seriesNode, D.C, "dLbls")
	const base = readConfig(builder, own, readConfig(builder, plotLabels, undefined))
	const points = new Map<number, LabelConfig | undefined>()
	let range: ReadonlyMap<number, number> | undefined
	let ranged = false

	for (const dLbl of reader.children(own, D.C, "dLbl")) {
		const index = reader.number(reader.child(dLbl, D.C, "idx"), "val", -1)

		if (index < 0) continue

		const config = readConfig(builder, dLbl, base)
		const tx = reader.child(dLbl, D.C, "tx")

		if (config === undefined || tx < 0) {
			points.set(index, config)

			continue
		}

		if (!ranged) {
			range = labelRange(reader, seriesNode)
			ranged = true
		}

		const flags = [reader.child(dLbl, D.C, "showBubbleSize"), extension(reader, dLbl, "showDataLabelsRange")]
		const shown = flags.some(flag => flag >= 0 && reader.bool(flag, "val", true))

		points.set(index, { ...config, custom: { tx, shown, range, table: extension(reader, dLbl, "dlblFieldTable") } })
	}

	if (!visible(base) && ![...points.values()].some(visible)) return undefined

	return { base, points }
}

// Data labels one chart draws; a label per point of a huge series is unreadable anyway, and each one is a
// text placeholder for layout.
export const MAX_DATA_LABELS = 4096

// The label configuration of one point, or undefined when it shows no label or `pending` (the labels
// collected so far) is full.
export function pointConfig(labels: SeriesLabels, index: number, pending: { readonly length: number }): LabelConfig | undefined {
	if (pending.length >= MAX_DATA_LABELS) return undefined

	const config = labels.points.has(index) ? labels.points.get(index) : labels.base

	return visible(config) ? config : undefined
}

function percentFormat(config: LabelConfig): string {
	return config.format !== undefined && config.format.includes("%") ? config.format : "0%"
}

function labelText(
	config: LabelConfig,
	seriesName: string,
	category: string,
	value: number,
	valueFormat: string,
	share: number,
	date1904: boolean
): string {
	const parts: string[] = []

	if (config.series) parts.push(seriesName)
	if (config.category) parts.push(category)
	if (config.value) parts.push(formatNumber(value, config.format ?? valueFormat, date1904))
	if (config.percent && Number.isFinite(share)) parts.push(formatNumber(share, percentFormat(config), date1904))

	return parts.join(config.separator)
}

// The point a label belongs to; `share` is its part of the whole (NaN where the plot has none).
export interface LabelPoint {
	readonly series: SeriesData
	readonly index: number
	readonly name: string
	// Its category, or its x value in an xy chart.
	readonly category: string
	readonly value: number
	readonly share: number
}

// The text of a label's own.
export interface RichLabel {
	readonly paragraphs: readonly TextParagraph[]
	// Which paragraphs write their alignment; the others take the one of the label's side.
	readonly aligned: readonly boolean[]
}

export type LabelText = string | RichLabel

// The cached cell of the c15:dlblFieldTable entry for the field `id`, or undefined where it has none.
function fieldCell(reader: DrawingReader, table: number, id: string | undefined): string | undefined {
	if (id === undefined) return undefined

	const guid = id.trim().toUpperCase()

	for (const entry of reader.children(table, D.C15, "dlblFTEntry")) {
		if (
			reader
				.text(reader.child(entry, D.C15, "txfldGUID"))
				.trim()
				.toUpperCase() !== guid
		)
			continue

		const cache = reader.child(entry, D.C15, "dlblFieldTableCache")

		return cache < 0 ? undefined : decodeXstring(reader.text(reader.child(reader.child(cache, D.C, "pt"), D.C, "v")))
	}

	return undefined
}

// What a field (a:fld) of a label's own text shows, or undefined where that is not known.
function fieldValue(
	field: number,
	cached: string,
	config: LabelConfig,
	custom: CustomText,
	point: LabelPoint,
	builder: ChartBuilder
): string | undefined {
	const reader = builder.reader
	const { series, index } = point
	const number = (value: number | undefined, format: string): string | undefined =>
		value === undefined || !Number.isFinite(value) ? undefined : formatNumber(value, format, builder.date1904)

	switch (reader.attr(field, "type")) {
		case "SERIESNAME":
			return point.name
		case "CATEGORYNAME":
		case "XVALUE":
			return point.category
		case "VALUE":
		case "YVALUE":
			return number(point.value, config.format ?? series.values.formatCode)
		case "PERCENTAGE":
			return number(point.share, percentFormat(config))
		case "BUBBLESIZE":
			return number(series.sizes?.numbers?.[index], config.format ?? series.sizes?.formatCode ?? "General")
		case "CELLRANGE":
			// The cache leaves empty cells out.
			return custom.range === undefined
				? undefined
				: decodeXstring(reader.text(reader.child(custom.range.get(index) ?? -1, D.C, "v")))
		default:
			// A cell of the field's own (CELLREF): Office keeps its text in the field table, and in the field itself mostly
			// a placeholder such as [CELLREF].
			return fieldCell(reader, custom.table, reader.attr(field, "id")) ?? (/^\[.*\]$/.test(cached.trim()) ? undefined : cached)
	}
}

// A run whose text holds line breaks (a cell's) as one run per line.
function runLines(run: TextRun): readonly TextRun[] {
	if (!run.text.includes("\n")) return [run]

	return run.text.split("\n").flatMap((text, k) => [...(k === 0 ? [] : [{ ...run, text: "", lineBreak: true }]), { ...run, text }])
}

// A label's own text (c:tx), or undefined where it has none or a field of it cannot be resolved.
function customText(builder: ChartBuilder, config: LabelConfig, custom: CustomText, point: LabelPoint): LabelText | undefined {
	const reader = builder.reader
	const rich = reader.child(custom.tx, D.C, "rich")

	if (rich < 0) {
		const text = cachedText(reader, custom.tx)

		if (text !== undefined && text !== "") return { paragraphs: [plainParagraph(text, config.text)], aligned: [false] }

		// A cache without text is an empty cell's.
		const cache = reader.child(reader.child(custom.tx, D.C, "strRef"), D.C, "strCache")

		return reader.child(cache, D.C, "ptCount") >= 0 ? "" : undefined
	}

	let resolved = true
	const body = readTextBody(reader, builder.theme, rich, config.text, {}, [], (field, cached) => {
		const text = fieldValue(field, cached, config, custom, point, builder)

		if (text === undefined) resolved = false

		return text ?? ""
	})

	if (!resolved || body.paragraphs.every(paragraph => paragraph.runs.length === 0)) return undefined
	if (body.paragraphs.every(paragraph => paragraph.runs.every(run => run.text === ""))) return ""

	const listAligned = reader.attr(reader.child(reader.child(rich, D.A, "lstStyle"), D.A, "lvl1pPr"), "algn") !== undefined

	return {
		paragraphs: body.paragraphs.map(paragraph => ({ ...paragraph, runs: paragraph.runs.flatMap(runLines) })),
		aligned: reader.children(rich, D.A, "p").map(p => listAligned || reader.attr(reader.child(p, D.A, "pPr"), "algn") !== undefined)
	}
}

// What a point's label shows: its own text, else the parts its configuration asks for; "" for nothing.
export function pointText(builder: ChartBuilder, config: LabelConfig, point: LabelPoint): LabelText {
	return (
		(config.custom === undefined ? undefined : customText(builder, config, config.custom, point)) ??
		labelText(config, point.name, point.category, point.value, point.series.values.formatCode, point.share, builder.date1904)
	)
}

// A placed label waiting to be emitted after the axes.
export interface PendingLabel {
	readonly paragraphs: readonly TextParagraph[]
	readonly box: Rect
	readonly anchor: TextAnchor
	// The point's own text, kept inside the chart, and whether it is wrapped to the box.
	readonly own?: boolean
	readonly wrap?: boolean
	readonly source: number
}

// How wide (px) a label's own text runs before it wraps: a fifth of the plot, about as in Office, or the `room` it has
// there where that is known (at least half of that fifth), but not less than its longest word needs.
function ownWidth(paragraphs: readonly TextParagraph[], inner: Rect, room: number | undefined): number {
	const share = inner.w / 5
	let word = 0

	for (const paragraph of paragraphs)
		for (const run of paragraph.runs)
			// East Asian text breaks between any two characters.
			for (const part of run.text.split(/\s+|(?=[\u2e80-\uffff])/))
				if (part !== "") word = Math.max(word, textWidth(part, run.size, run.font, run.bold))

	const width = Math.max(room ?? share, share / 2)

	return mayExceed(word, width) ? Math.max(width, Math.min(word * 1.1, share * 2)) : width
}

// A label box beside (x, y): `side` is where the box sits relative to the point. `room`: how wide (px) the place for
// the point's own text is, where the plot says so.
export function placeLabel(
	text: LabelText,
	config: LabelConfig,
	x: number,
	y: number,
	side: "t" | "b" | "l" | "r" | "ctr",
	source: number,
	inner: Rect,
	room?: number
): PendingLabel {
	const size = config.text.size
	let width = (typeof text === "string" ? estimateWidth(text, size) : paragraphsWidth(text.paragraphs)) + 4
	let height = typeof text === "string" ? estimateHeight(size, text.split("\n").length) : paragraphsHeight(text.paragraphs, size)
	let wrap = false

	if (typeof text !== "string") {
		const most = ownWidth(text.paragraphs, inner, room)

		if (width > most) {
			const fit = fitTitle(text.paragraphs, size, 0, most, Infinity)

			width = fit.width
			height = fit.height
			wrap = fit.body.wrap
		}
	}

	const gap = 3
	const box: Rect =
		side === "t"
			? { x: x - width / 2, y: y - gap - height, w: width, h: height }
			: side === "b"
				? { x: x - width / 2, y: y + gap, w: width, h: height }
				: side === "l"
					? { x: x - gap - width, y: y - height / 2, w: width, h: height }
					: side === "r"
						? { x: x + gap, y: y - height / 2, w: width, h: height }
						: { x: x - width / 2, y: y - height / 2, w: width, h: height }
	const align = side === "l" ? "r" : side === "r" ? "l" : "ctr"

	const paragraphs =
		typeof text === "string"
			? [plainParagraph(text, config.text, align)]
			: text.paragraphs.map((paragraph, k) => (text.aligned[k] === true ? paragraph : ({ ...paragraph, align } as const)))

	return { paragraphs, box, anchor: side === "t" ? "b" : side === "b" ? "t" : "ctr", own: typeof text !== "string", wrap, source }
}

// Draws the labels of a chart `width` by `height` px.
export function emitLabels(builder: ChartBuilder, pending: readonly PendingLabel[], width: number, height: number): void {
	for (const { paragraphs, box, anchor, own = false, wrap = false, source } of pending) {
		const x = own ? Math.max(0, Math.min(box.x, width - box.w)) : box.x
		const y = own ? Math.max(0, Math.min(box.y, height - box.h)) : box.y

		builder.label(paragraphs, { ...box, x, y }, { ...labelBody(anchor), wrap }, source)
	}
}
