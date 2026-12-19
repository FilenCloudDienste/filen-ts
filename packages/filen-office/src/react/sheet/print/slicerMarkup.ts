import type { SheetSlicer, SheetTimeline } from "../../../core/xlsx/slicers/feature"
import { TIMELINE_PERIOD_WIDTH, periodLabel, periodSelected, timelinePeriods, type TimelineText } from "../../../core/xlsx/slicers/periods"
import { escapeSvgText } from "./svgCanvas"

// A slicer and a timeline as a printed page draws them (SVG at their box's size, px at 100 %): what the view shows,
// without its buttons. A slicer's caption and its items in its columns, selected ones filled; a timeline's caption,
// its selection's periods marked on its scale.

const FONT = "11pt Calibri, Carlito, sans-serif"
const PAD = 7
const HEADER = 24

function hex(color: number): string {
	return `#${color.toString(16).padStart(6, "0")}`
}

// The colour a quarter of the way from white (a light style's selected item).
function tint(color: number): string {
	const channel = (shift: number): number => Math.round(255 + (((color >> shift) & 0xff) - 255) * 0.25)

	return hex((channel(16) << 16) | (channel(8) << 8) | channel(0))
}

// The text cut to fit `width` (with an ellipsis): the longest prefix that fits, found by halving (a file's label can
// be any length).
function fitted(text: string, width: number, measure: (font: string, text: string) => number): string {
	if (measure(FONT, text) <= width) return text

	// The first n code units, one fewer when the nth is a high surrogate (never half a pair).
	const head = (n: number): string => {
		const unit = text.charCodeAt(n - 1)

		return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? n - 1 : n)
	}
	let low = 0
	let high = text.length - 1

	while (low < high) {
		const mid = Math.ceil((low + high) / 2)

		if (measure(FONT, `${head(mid)}…`) <= width) low = mid
		else high = mid - 1
	}

	const kept = head(low)

	return kept === "" ? "" : `${kept}…`
}

function textAt(x: number, y: number, text: string, fill: string, extra = ""): string {
	return `<text x="${String(x)}" y="${String(y)}" fill="${fill}"${extra}>${escapeSvgText(text)}</text>`
}

function frame(
	width: number,
	height: number,
	caption: string,
	color: number,
	dark: boolean,
	measure: (font: string, text: string) => number
): string {
	const header = dark ? `<rect x="0" y="0" width="${String(width)}" height="${String(HEADER)}" fill="${hex(color)}"/>` : ""

	return (
		`<rect x="0.5" y="0.5" width="${String(Math.max(0, width - 1))}" height="${String(Math.max(0, height - 1))}" fill="#ffffff" stroke="#c8c8c8"/>` +
		header +
		textAt(PAD, 17, fitted(caption, width - 2 * PAD, measure), dark ? "#ffffff" : "#000000", ' font-weight="bold"')
	)
}

export function slicerMarkup(slicer: SheetSlicer, width: number, height: number, measure: (font: string, text: string) => number): string {
	const columns = Math.max(1, slicer.columns)
	const gap = 4
	const button = Math.max(12, slicer.buttonHeight / 9525)
	const cell = (width - 2 * PAD - (columns - 1) * gap) / columns
	const color = hex(slicer.look.color)
	let out = frame(width, height, slicer.showCaption ? slicer.caption : "", slicer.look.color, slicer.look.dark, measure)

	for (const [k, item] of slicer.items.entries()) {
		const x = PAD + (k % columns) * (cell + gap)
		const y = HEADER + 4 + Math.floor(k / columns) * (button + gap)

		if (y + button > height - 2) break

		const fill = item.selected ? (slicer.look.dark ? color : tint(slicer.look.color)) : "#ffffff"
		const ink = !item.data ? "#a6a6a6" : item.selected && slicer.look.dark ? "#ffffff" : "#000000"

		out +=
			`<rect x="${String(x)}" y="${String(y)}" width="${String(cell)}" height="${String(button)}" rx="2" fill="${fill}" stroke="${item.selected ? color : "#d9d9d9"}"/>` +
			textAt(x + cell / 2, y + button / 2 + 5, fitted(item.label, cell - 8, measure), ink, ' text-anchor="middle"')
	}

	return `<g style="font:${FONT}">${out}</g>`
}

export function timelineMarkup(
	timeline: SheetTimeline,
	width: number,
	height: number,
	text: TimelineText,
	measure: (font: string, text: string) => number
): string {
	let out = frame(width, height, timeline.showHeader ? timeline.caption : "", timeline.look.color, timeline.look.dark, measure)
	const bounds = timeline.bounds

	if (bounds !== null) {
		const periods = timelinePeriods(bounds, timeline.level, timeline.date1904)
		const cell = TIMELINE_PERIOD_WIDTH[timeline.level]
		// The selection's first period at the start, else the first.
		const first = Math.max(
			0,
			periods.findIndex(period => periodSelected(period, timeline.selection))
		)
		const top = HEADER + 22

		for (let k = first; k < periods.length; k++) {
			const period = periods[k]
			const x = PAD + (k - first) * cell

			if (period === undefined || x + cell > width - PAD) break

			out +=
				textAt(x + cell / 2, top, periodLabel(period, timeline.level, text), "#595959", ' text-anchor="middle"') +
				`<rect x="${String(x + 1)}" y="${String(top + 6)}" width="${String(cell - 2)}" height="14" fill="${periodSelected(period, timeline.selection) ? hex(timeline.look.color) : "#d9d9d9"}"/>`
		}
	}

	return `<g style="font:${FONT}">${out}</g>`
}
