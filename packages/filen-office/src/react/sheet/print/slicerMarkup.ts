import type { SheetSlicer, SheetTimeline } from "../../../core/xlsx/slicers/feature"
import { TIMELINE_PERIOD_WIDTH, periodLabel, periodSelected, timelinePeriods, type TimelineText } from "../../../core/xlsx/slicers/periods"
import { labelText, type PrintLabels } from "./printLayout"
import { escapeSvgText } from "./svgCanvas"

// A slicer and a timeline as a printed page draws them (at their box's size, px at 100 %): what the view shows, without
// its buttons. A slicer's caption and its items in its columns, selected ones filled; a timeline's caption, its
// selection's periods marked on its scale. Laid out as plain marks, which the SVG print writes as markup
// (controlMarkup) and the PDF export draws.

type Measure = (font: string, text: string) => number

export type ControlMark =
	| {
			readonly kind: "rect"
			readonly x: number
			readonly y: number
			readonly width: number
			readonly height: number
			readonly radius: number
			// 0xRRGGBB; the stroke is 1 px wide.
			readonly fill: number
			readonly stroke: number | null
	  }
	| {
			readonly kind: "text"
			readonly text: string
			// On the baseline: the text's start, or its middle.
			readonly x: number
			readonly y: number
			readonly anchor: "start" | "middle"
			readonly bold: boolean
			readonly color: number
			// Of the font's size.
			readonly scale: number
	  }

export const CONTROL_FONT = "11pt Calibri, Carlito, sans-serif"
export const CONTROL_CAPTION_FONT = `bold ${CONTROL_FONT}`
const FONT_POINTS = 11
const PAD = 7
const HEADER = 24
const WHITE = 0xffffff
const BLACK = 0x000000

function hex(color: number): string {
	return `#${color.toString(16).padStart(6, "0")}`
}

// The colour a quarter of the way from white (a light style's selected item).
function tint(color: number): number {
	const channel = (shift: number): number => Math.round(255 + (((color >> shift) & 0xff) - 255) * 0.25)

	return (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

// The text cut to fit `width` (with an ellipsis): the longest prefix that fits, found by halving (a file's label can
// be any length).
function fitted(text: string, width: number, measure: Measure, font: string = CONTROL_FONT): string {
	if (measure(font, text) <= width) return text

	// The first n code units, one fewer when the nth is a high surrogate (never half a pair).
	const head = (n: number): string => {
		const unit = text.charCodeAt(n - 1)

		return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? n - 1 : n)
	}
	let low = 0
	let high = text.length - 1

	while (low < high) {
		const mid = Math.ceil((low + high) / 2)

		if (measure(font, `${head(mid)}…`) <= width) low = mid
		else high = mid - 1
	}

	const kept = head(low)

	return kept === "" ? "" : `${kept}…`
}

function textMark(x: number, y: number, text: string, color: number, look: Partial<ControlMark & { kind: "text" }> = {}): ControlMark {
	return { kind: "text", text, x, y, anchor: "start", bold: false, color, scale: 1, ...look }
}

// `caption`: null without a header.
function frame(width: number, height: number, caption: string | null, color: number, dark: boolean, measure: Measure): ControlMark[] {
	const out: ControlMark[] = [
		{
			kind: "rect",
			x: 0.5,
			y: 0.5,
			width: Math.max(0, width - 1),
			height: Math.max(0, height - 1),
			radius: 0,
			fill: WHITE,
			stroke: 0xc8c8c8
		}
	]

	if (caption === null) return out
	if (dark) out.push({ kind: "rect", x: 0, y: 0, width, height: HEADER, radius: 0, fill: color, stroke: null })

	out.push(
		textMark(PAD, 17, fitted(caption, width - 2 * PAD, measure, CONTROL_CAPTION_FONT), dark ? WHITE : BLACK, {
			bold: true
		})
	)

	return out
}

export function slicerMarks(slicer: SheetSlicer, width: number, height: number, measure: Measure): ControlMark[] {
	const columns = Math.max(1, slicer.columns)
	const gap = 4
	const button = Math.max(12, slicer.buttonHeight / 9525)
	const cell = (width - 2 * PAD - (columns - 1) * gap) / columns
	const { color, dark } = slicer.look
	// Without its caption a slicer keeps its header, as the view does.
	const out = frame(width, height, slicer.showCaption ? slicer.caption : "", color, dark, measure)

	for (const [k, item] of slicer.items.entries()) {
		const x = PAD + (k % columns) * (cell + gap)
		const y = HEADER + 4 + Math.floor(k / columns) * (button + gap)

		if (y + button > height - 2) break

		out.push(
			{
				kind: "rect",
				x,
				y,
				width: cell,
				height: button,
				radius: 2,
				fill: item.selected ? (dark ? color : tint(color)) : WHITE,
				stroke: item.selected ? color : 0xd9d9d9
			},
			textMark(
				x + cell / 2,
				y + button / 2 + 5,
				fitted(item.label, cell - 8, measure),
				!item.data ? 0xa6a6a6 : item.selected && dark ? WHITE : BLACK,
				{ anchor: "middle" }
			)
		)
	}

	return out
}

// The month and quarter names a print's timelines show, built once per print (its sheets share their labels).
const timelineTexts = new WeakMap<PrintLabels, TimelineText>()

function timelineText(labels: PrintLabels): TimelineText {
	let text = timelineTexts.get(labels)

	if (text === undefined) {
		const months = new Intl.DateTimeFormat(labels.language, { month: "short", timeZone: "UTC" })

		text = {
			month: month => months.format(Date.UTC(2000, month, 1)),
			quarter: quarter => labelText(labels.quarter ?? "Q{quarter}", "quarter", String(quarter + 1))
		}
		timelineTexts.set(labels, text)
	}

	return text
}

export function timelineMarks(
	timeline: SheetTimeline,
	width: number,
	height: number,
	labels: PrintLabels,
	measure: Measure
): ControlMark[] {
	const { bounds, level, selection } = timeline
	const { color, dark } = timeline.look
	// The view heads a timeline without dates whatever its options say.
	const header = timeline.showHeader || bounds === null
	const out = frame(width, height, header ? timeline.caption : null, color, dark, measure)

	if (bounds === null) return out

	const text = timelineText(labels)
	const periods = timelinePeriods(bounds, level, timeline.date1904)
	const cell = TIMELINE_PERIOD_WIDTH[level]
	// The selection's first period at the start, else the first.
	const first = Math.max(
		0,
		periods.findIndex(period => periodSelected(period, selection))
	)
	const top = (header ? HEADER : 0) + 22

	for (let k = first; k < periods.length; k++) {
		const period = periods[k]
		const x = PAD + (k - first) * cell

		if (period === undefined || x + cell > width - PAD) break

		const label = periodLabel(period, level, text)

		out.push(
			// Drawn smaller where it does not fit its cell: cut, a label may lose the number it ends in.
			textMark(x + cell / 2, top, label, 0x595959, {
				anchor: "middle",
				scale: Math.min(1, (cell - 2) / Math.max(1, measure(CONTROL_FONT, label)))
			}),
			{
				kind: "rect",
				x: x + 1,
				y: top + 6,
				width: cell - 2,
				height: 14,
				radius: 0,
				fill: periodSelected(period, selection) ? color : 0xd9d9d9,
				stroke: null
			}
		)
	}

	return out
}

function markMarkup(mark: ControlMark): string {
	if (mark.kind === "rect")
		return (
			`<rect x="${String(mark.x)}" y="${String(mark.y)}" width="${String(mark.width)}" height="${String(mark.height)}"` +
			`${mark.radius === 0 ? "" : ` rx="${String(mark.radius)}"`} fill="${hex(mark.fill)}"${mark.stroke === null ? "" : ` stroke="${hex(mark.stroke)}"`}/>`
		)

	return (
		`<text x="${String(mark.x)}" y="${String(mark.y)}" fill="${hex(mark.color)}"${mark.bold ? ' font-weight="bold"' : ""}` +
		`${mark.scale === 1 ? "" : ` font-size="${String(Math.floor(FONT_POINTS * mark.scale * 100) / 100)}pt"`}` +
		`${mark.anchor === "middle" ? ' text-anchor="middle"' : ""}>${escapeSvgText(mark.text)}</text>`
	)
}

export function controlMarkup(marks: readonly ControlMark[]): string {
	return `<g style="font:${CONTROL_FONT}">${marks.map(markMarkup).join("")}</g>`
}

export function slicerMarkup(slicer: SheetSlicer, width: number, height: number, measure: Measure): string {
	return controlMarkup(slicerMarks(slicer, width, height, measure))
}

export function timelineMarkup(timeline: SheetTimeline, width: number, height: number, labels: PrintLabels, measure: Measure): string {
	return controlMarkup(timelineMarks(timeline, width, height, labels, measure))
}
