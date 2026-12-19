import {
	DOCX_TAB_ALIGNMENTS,
	MAX_TAB_POSITION,
	MAX_TAB_STOPS,
	parseDocxEditorCommand,
	type DocxEditorCommand,
	type DocxIndentValue,
	type DocxTabAlignment,
	type DocxTabStop
} from "@filen/office/core/docx/edit"
import type { DocxRulerArea, DocxRulerEdge, DocxRulerGeometry } from "@filen/office/core/docx/paged"
import type { DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

// The rulers' arithmetic (Word's horizontal and vertical rulers, Writer's): ticks, where the paragraph's indents,
// tab stops and the page's margins sit, and the command a drag or an arrow key gives. Positions are px of the page
// (a twip is 1/15 px), measured from its left (top) edge; a right-to-left paragraph's indents and stops are measured
// from its area's right edge.

const TWIPS_PER_PX = 15
const TWIPS_PER_INCH = 1440
const TWIPS_PER_CM = 1440 / 2.54
// The least text width a drag leaves between indents or margins (the layout's least text width).
export const MIN_TEXT_TWIPS = 144
// A tab stop dragged this far (screen px) off the ruler goes, as in Word.
export const TAB_REMOVE_DISTANCE = 24

// The grid a drag snaps to: a sixteenth of an inch, a quarter of a centimetre.
export function rulerStep(unit: DocxLengthUnit): number {
	return unit === "in" ? TWIPS_PER_INCH / 16 : TWIPS_PER_CM / 4
}

export interface RulerTick {
	// px of the page.
	readonly at: number
	readonly kind: "major" | "half" | "minor"
	// The whole units from the origin, on labelled major ticks.
	readonly label?: number
}

// Ticks over [0, length] px measured both ways from `origin` (the text's start): eighths of an inch or quarter
// centimetres, halves longer, whole units labelled. Ticks closer than a few screen px are left out, and labels
// thinned, at small zooms.
export function rulerTicks(length: number, origin: number, unit: DocxLengthUnit, zoom: number): RulerTick[] {
	const major = (unit === "in" ? TWIPS_PER_INCH : TWIPS_PER_CM) / TWIPS_PER_PX
	const parts = unit === "in" ? 8 : 4
	const minor = major / parts
	const scale = zoom > 0 ? zoom : 1
	const showMinor = minor * scale >= 4
	const showHalf = (major / 2) * scale >= 4
	const labelEvery = Math.max(1, Math.ceil(18 / (major * scale)))
	const ticks: RulerTick[] = []
	const first = Math.ceil(-origin / minor)
	const last = Math.floor((length - origin) / minor)

	for (let k = first; k <= last; k++) {
		const at = origin + k * minor
		const step = ((k % parts) + parts) % parts

		if (step === 0) {
			if (k === 0) continue

			const units = Math.abs(k / parts)

			ticks.push(units % labelEvery === 0 ? { at, kind: "major", label: units } : { at, kind: "major" })
		} else if (step === parts / 2) {
			if (showHalf) ticks.push({ at, kind: "half" })
		} else if (showMinor) {
			ticks.push({ at, kind: "minor" })
		}
	}

	return ticks
}

function snap(twips: number, unit: DocxLengthUnit, free: boolean): number {
	if (free) return Math.round(twips)

	const step = rulerStep(unit)

	return Math.round(Math.round(twips / step) * step)
}

// A length measured from the area's start (its right edge for a right-to-left paragraph) to x, and back.
function fromStart(x: number, area: DocxRulerArea, rtl: boolean): number {
	return (rtl ? area.right - x : x - area.left) * TWIPS_PER_PX
}

function atStart(twips: number, area: DocxRulerArea, rtl: boolean): number {
	return rtl ? area.right - twips / TWIPS_PER_PX : area.left + twips / TWIPS_PER_PX
}

const areaTwips = (area: DocxRulerArea): number => (area.right - area.left) * TWIPS_PER_PX

// The indent markers' x: the first line's, the hanging (start) indent's and the end indent's.
export interface IndentMarkers {
	readonly firstLine: number
	readonly start: number
	readonly end: number
}

export function indentMarkers(indent: DocxIndentValue, area: DocxRulerArea, rtl: boolean): IndentMarkers {
	return {
		firstLine: atStart(indent.start + indent.firstLine - indent.hanging, area, rtl),
		start: atStart(indent.start, area, rtl),
		end: rtl ? area.left + indent.end / TWIPS_PER_PX : area.right - indent.end / TWIPS_PER_PX
	}
}

// Word's four indent markers: the first line's (top), the hanging indent's (moves the other lines, the first
// staying), the box under it (moves both) and the end indent's.
export type IndentHandle = "firstLine" | "hanging" | "start" | "end"

function firstLineArgs(first: number): { readonly firstLine: number } | { readonly hanging: number } {
	return first >= 0 ? { firstLine: first } : { hanging: -first }
}

// What dragging `handle` to x (px of the page, within it) sets: paragraph.indent for the selected paragraphs, or
// null when nothing changes. `free`: not snapped to the grid (Alt held).
export function indentDrag(
	handle: IndentHandle,
	indent: DocxIndentValue,
	area: DocxRulerArea,
	rtl: boolean,
	x: number,
	unit: DocxLengthUnit,
	free: boolean
): DocxEditorCommand | null {
	const width = areaTwips(area)
	const first = indent.firstLine - indent.hanging
	const firstAbsolute = indent.start + first
	// Room the start and first line may take: the text keeps its least width before the end indent.
	const room = width - indent.end - MIN_TEXT_TWIPS
	let args: Record<string, number>

	switch (handle) {
		case "firstLine": {
			const at = Math.min(snap(fromStart(x, area, rtl), unit, free), room)

			if (at === firstAbsolute) return null

			args = firstLineArgs(at - indent.start)
			break
		}
		case "hanging": {
			const start = Math.min(snap(fromStart(x, area, rtl), unit, free), room)

			if (start === indent.start) return null

			args = { start, ...firstLineArgs(firstAbsolute - start) }
			break
		}
		case "start": {
			const start = Math.min(snap(fromStart(x, area, rtl), unit, free), room - Math.max(0, first))

			if (start === indent.start) return null

			args = { start }
			break
		}
		case "end": {
			const end = Math.min(
				snap((rtl ? x - area.left : area.right - x) * TWIPS_PER_PX, unit, free),
				width - Math.max(indent.start, firstAbsolute) - MIN_TEXT_TWIPS
			)

			if (end === indent.end) return null

			args = { end }
			break
		}
	}

	return parseDocxEditorCommand({ type: "paragraph.indent", ...args }) ?? null
}

// A tab stop's x.
export function tabMarkerX(position: number, area: DocxRulerArea, rtl: boolean): number {
	return atStart(position, area, rtl)
}

// The stop position x stands for, or undefined outside the paragraph's area (a press in a margin sets none).
export function tabPositionAt(x: number, area: DocxRulerArea, rtl: boolean, unit: DocxLengthUnit, free: boolean): number | undefined {
	const position = snap(fromStart(x, area, rtl), unit, free)

	return position < 0 || position > areaTwips(area) || position > MAX_TAB_POSITION ? undefined : position
}

// A stop of `alignment` set at x (a press on the ruler); null where there is one already, where x is outside the
// area, or when the paragraphs hold as many stops as Word keeps.
export function tabAdd(
	stops: readonly DocxTabStop[],
	x: number,
	area: DocxRulerArea,
	rtl: boolean,
	alignment: DocxTabAlignment,
	unit: DocxLengthUnit,
	free: boolean
): DocxEditorCommand | null {
	const position = tabPositionAt(x, area, rtl, unit, free)

	if (position === undefined || stops.length >= MAX_TAB_STOPS || stops.some(stop => stop.position === position)) return null

	return parseDocxEditorCommand({ type: "paragraph.tabs", set: [{ position, alignment, leader: "none" }] }) ?? null
}

// Where a stop dragged (or stepped) to x goes: kept within the area, or within where it already lies outside it
// (a style's stop past a narrower cell's edge, a negative one), so only a drag off the ruler or Delete clears it.
export function tabMovePosition(
	stop: DocxTabStop,
	x: number,
	area: DocxRulerArea,
	rtl: boolean,
	unit: DocxLengthUnit,
	free: boolean
): number {
	const position = snap(fromStart(x, area, rtl), unit, free)
	const low = Math.max(-MAX_TAB_POSITION, Math.min(0, stop.position))
	const high = Math.min(MAX_TAB_POSITION, Math.max(Math.floor(areaTwips(area)), stop.position))

	return Math.min(high, Math.max(low, position))
}

// A stop dragged to x: moved there (its alignment and leader kept, one there replaced); null when it stays.
export function tabMove(
	stop: DocxTabStop,
	x: number,
	area: DocxRulerArea,
	rtl: boolean,
	unit: DocxLengthUnit,
	free: boolean
): DocxEditorCommand | null {
	const position = tabMovePosition(stop, x, area, rtl, unit, free)

	if (position === stop.position) return null

	return parseDocxEditorCommand({ type: "paragraph.tabs", clear: [stop.position], set: [{ ...stop, position }] }) ?? null
}

export function tabRemove(stop: DocxTabStop): DocxEditorCommand | null {
	return parseDocxEditorCommand({ type: "paragraph.tabs", clear: [stop.position] }) ?? null
}

// The tab selector's next alignment (a press on it cycles them, as Word's).
export function nextTabAlignment(alignment: DocxTabAlignment): DocxTabAlignment {
	const index = DOCX_TAB_ALIGNMENTS.indexOf(alignment)

	return DOCX_TAB_ALIGNMENTS[(index + 1) % DOCX_TAB_ALIGNMENTS.length] ?? "left"
}

export type RulerMargin = "left" | "right" | "top" | "bottom"

// The margin a boundary dragged to `at` (x for left and right, y for top and bottom; px of the page) sets, in
// twips; the text keeps its least width (height). Null when nothing changes.
export function marginDrag(
	ruler: DocxRulerGeometry,
	side: RulerMargin,
	at: number,
	unit: DocxLengthUnit,
	free: boolean
): DocxEditorCommand | null {
	const edge: DocxRulerEdge = ruler[side]
	const least = MIN_TEXT_TWIPS / TWIPS_PER_PX
	let px: number

	switch (side) {
		case "left":
			px = Math.min(at, ruler.right.at - least) - edge.extra
			break
		case "right":
			px = ruler.width - Math.max(at, ruler.left.at + least) - edge.extra
			break
		case "top":
			px = Math.min(at, ruler.bottom.at - least) - edge.extra
			break
		case "bottom":
			px = ruler.height - Math.max(at, ruler.top.at + least)
			break
	}

	const twips = Math.max(0, snap(px * TWIPS_PER_PX, unit, free))
	const current = Math.round(
		(side === "left" || side === "top" ? edge.at : (side === "right" ? ruler.width : ruler.height) - edge.at) * TWIPS_PER_PX
	)
	const was = Math.round(current - edge.extra * TWIPS_PER_PX)

	if (twips === was) return null

	return parseDocxEditorCommand({ type: "page.setup", margins: { [edge.margin]: edge.negative ? -twips : twips } }) ?? null
}

// A boundary's x (y) on the page.
export function marginAt(ruler: DocxRulerGeometry, side: RulerMargin): number {
	return ruler[side].at
}

// A length as the rulers' value text: two decimals in the unit.
export function rulerValue(twips: number, unit: DocxLengthUnit): number {
	return Math.round((twips / (unit === "in" ? TWIPS_PER_INCH : TWIPS_PER_CM)) * 100) / 100
}
