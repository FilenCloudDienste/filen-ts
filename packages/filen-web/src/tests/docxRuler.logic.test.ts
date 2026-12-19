import { describe, expect, it } from "vitest"
import type { DocxIndentValue, DocxTabStop } from "@filen/office/core/docx/edit"
import type { DocxRulerGeometry } from "@filen/office/core/docx/paged"
import {
	indentDrag,
	indentMarkers,
	marginDrag,
	nextTabAlignment,
	rulerStep,
	rulerTicks,
	tabAdd,
	tabMarkerX,
	tabMove,
	tabMovePosition,
	tabPositionAt
} from "@/features/preview/components/docxRuler.logic"

// Letter, 1" left and 1.25" right margins: the text from 96 to 696 px (a twip is 1/15 px).
const AREA = { left: 96, right: 696 }
const NONE: DocxIndentValue = { start: 0, end: 0, firstLine: 0, hanging: 0 }
const RULER: DocxRulerGeometry = {
	page: 0,
	width: 816,
	height: 1056,
	left: { at: 96, margin: "left", extra: 0, negative: false },
	right: { at: 696, margin: "right", extra: 0, negative: false },
	top: { at: 96, margin: "top", extra: 0, negative: false },
	bottom: { at: 960, margin: "bottom", extra: 0, negative: false },
	columns: [AREA],
	area: AREA
}
const stop = (position: number, alignment: DocxTabStop["alignment"] = "left"): DocxTabStop => ({ position, alignment, leader: "none" })

describe("ruler ticks", () => {
	it("puts eighths of an inch both ways from the text's start, halves longer, whole inches labelled", () => {
		const ticks = rulerTicks(816, 96, "in", 1)
		const labels = ticks.filter(tick => tick.label !== undefined).map(tick => [tick.at, tick.label])

		// The margin's inch is labelled too (counted from the text's start).
		expect(labels).toEqual([
			[0, 1],
			[192, 1],
			[288, 2],
			[384, 3],
			[480, 4],
			[576, 5],
			[672, 6],
			[768, 7]
		])
		expect(ticks.find(tick => tick.at === 48)).toEqual({ at: 48, kind: "half" })
		expect(ticks.find(tick => tick.at === 84)).toEqual({ at: 84, kind: "minor" })
		expect(ticks.some(tick => tick.at === 96)).toBe(false)
	})

	it("drops the eighths and thins the labels when zoomed far out", () => {
		const ticks = rulerTicks(816, 96, "cm", 0.25)

		expect(ticks.some(tick => tick.kind === "minor")).toBe(false)
		expect(ticks.filter(tick => tick.label !== undefined).every(tick => (tick.label ?? 0) % 2 === 0)).toBe(true)
	})
})

describe("indent markers", () => {
	it("places the first line, hanging and end markers, mirrored for right to left", () => {
		const indent: DocxIndentValue = { start: 720, end: 360, firstLine: 0, hanging: 360 }

		expect(indentMarkers(indent, AREA, false)).toEqual({ firstLine: 120, start: 144, end: 672 })
		expect(indentMarkers(indent, AREA, true)).toEqual({ firstLine: 672, start: 648, end: 120 })
	})

	it("drags the first line marker into a first line or hanging indent, snapped to a sixteenth of an inch", () => {
		expect(indentDrag("firstLine", NONE, AREA, false, 96 + 48.3, "in", false)).toEqual({ type: "paragraph.indent", firstLine: 720 })
		expect(indentDrag("firstLine", { ...NONE, start: 720 }, AREA, false, 96 + 24, "in", false)).toEqual({
			type: "paragraph.indent",
			hanging: 360
		})
		// Alt: off the grid.
		expect(indentDrag("firstLine", NONE, AREA, false, 96 + 10, "in", true)).toEqual({ type: "paragraph.indent", firstLine: 150 })
		expect(indentDrag("firstLine", NONE, AREA, false, 96 + 2, "in", false)).toBeNull()
	})

	it("moves the other lines with the hanging marker, the first line staying put", () => {
		expect(indentDrag("hanging", NONE, AREA, false, 96 + 48, "in", false)).toEqual({
			type: "paragraph.indent",
			start: 720,
			hanging: 720
		})
	})

	it("moves both with the box, and sets the end indent from the right", () => {
		expect(indentDrag("start", { ...NONE, firstLine: 360 }, AREA, false, 96 + 96, "in", false)).toEqual({
			type: "paragraph.indent",
			start: 1440
		})
		expect(indentDrag("end", NONE, AREA, false, 696 - 48, "in", false)).toEqual({ type: "paragraph.indent", end: 720 })
		// Right to left: the start is at the right.
		expect(indentDrag("start", NONE, AREA, true, 696 - 48, "in", false)).toEqual({ type: "paragraph.indent", start: 720 })
	})

	it("keeps the text its least width", () => {
		const command = indentDrag("start", { ...NONE, end: 720 }, AREA, false, 696, "in", true)

		expect(command).toEqual({ type: "paragraph.indent", start: 9000 - 720 - 144 })
	})
})

describe("tab stops", () => {
	it("sets a stop of the chosen alignment where the ruler is pressed, inside the paragraph's area only", () => {
		expect(tabAdd([], 96 + 96, AREA, false, "decimal", "in", false)).toEqual({
			type: "paragraph.tabs",
			set: [{ position: 1440, alignment: "decimal", leader: "none" }]
		})
		expect(tabAdd([stop(1440)], 96 + 96, AREA, false, "left", "in", false)).toBeNull()
		expect(tabAdd([], 50, AREA, false, "left", "in", false)).toBeNull()
		expect(tabPositionAt(696 - 96, AREA, true, "in", false)).toBe(1440)
		expect(tabMarkerX(1440, AREA, true)).toBe(600)
	})

	it("moves a stop keeping its kind, kept within the area: only a drag off the ruler clears it", () => {
		const centred: DocxTabStop = { position: 1440, alignment: "center", leader: "dot" }

		expect(tabMove(centred, 96 + 144, AREA, false, "in", false)).toEqual({
			type: "paragraph.tabs",
			clear: [1440],
			set: [{ position: 2160, alignment: "center", leader: "dot" }]
		})
		expect(tabMove(centred, 96 + 96, AREA, false, "in", false)).toBeNull()
		expect(tabMove(centred, 20, AREA, false, "in", false)).toEqual({
			type: "paragraph.tabs",
			clear: [1440],
			set: [{ position: 0, alignment: "center", leader: "dot" }]
		})
		// A right stop at the right margin stepped past it stays.
		expect(tabMove(stop(9000, "right"), 696 + 6, AREA, false, "in", false)).toBeNull()
		expect(tabMovePosition(stop(8000), 800, AREA, false, "in", false)).toBe(9000)
	})

	it("keeps a stop already outside the area where it may go, never clearing it", () => {
		// Past the area (a style's stop in a narrower cell): a nudge in moves it, a push further out leaves it.
		expect(tabMove(stop(9900), 96 + 650, AREA, false, "in", false)).toEqual({
			type: "paragraph.tabs",
			clear: [9900],
			set: [{ position: 9720, alignment: "left", leader: "none" }]
		})
		expect(tabMove(stop(9900), 816, AREA, false, "in", false)).toBeNull()
		// A negative stop: further left stays, right moves it.
		expect(tabMove(stop(-720), 0, AREA, false, "in", false)).toBeNull()
		expect(tabMove(stop(-720), 96, AREA, false, "in", false)).toEqual({
			type: "paragraph.tabs",
			clear: [-720],
			set: [{ position: 0, alignment: "left", leader: "none" }]
		})
	})

	it("cycles the selector through Word's alignments", () => {
		expect(
			["left", "center", "right", "decimal", "bar"].map(alignment => nextTabAlignment(alignment as DocxTabStop["alignment"]))
		).toEqual(["center", "right", "decimal", "bar", "left"])
	})
})

describe("margins", () => {
	it("sets the margin a boundary stands for, snapped, the gutter left out", () => {
		expect(marginDrag(RULER, "left", 144, "in", false)).toEqual({ type: "page.setup", margins: { left: 2160 } })
		expect(marginDrag(RULER, "right", 720, "in", false)).toEqual({ type: "page.setup", margins: { right: 1440 } })
		expect(marginDrag(RULER, "bottom", 1056 - 48, "in", false)).toEqual({ type: "page.setup", margins: { bottom: 720 } })
		expect(marginDrag(RULER, "left", 97, "in", false)).toBeNull()

		const gutter: DocxRulerGeometry = { ...RULER, left: { at: 120, margin: "left", extra: 24, negative: false } }

		expect(marginDrag(gutter, "left", 144, "in", false)).toEqual({ type: "page.setup", margins: { left: 1800 } })
	})

	it("sets the inside margin from the right boundary of a mirrored even page, and keeps a negative top negative", () => {
		const mirrored: DocxRulerGeometry = { ...RULER, right: { at: 696, margin: "left", extra: 0, negative: false } }

		expect(marginDrag(mirrored, "right", 672, "in", false)).toEqual({ type: "page.setup", margins: { left: 2160 } })

		const fixedTop: DocxRulerGeometry = { ...RULER, top: { at: 96, margin: "top", extra: 0, negative: true } }

		expect(marginDrag(fixedTop, "top", 48, "in", false)).toEqual({ type: "page.setup", margins: { top: -720 } })
	})

	it("never lets the text get narrower than its least width or a margin negative", () => {
		expect(marginDrag(RULER, "left", 800, "in", true)).toEqual({ type: "page.setup", margins: { left: 9000 + 1440 - 144 } })
		expect(marginDrag(RULER, "left", 0, "in", false)).toEqual({ type: "page.setup", margins: { left: 0 } })
	})

	it("snaps centimetre rulers to quarter centimetres", () => {
		expect(rulerStep("cm")).toBeCloseTo(1440 / 2.54 / 4, 6)
		expect(marginDrag(RULER, "left", 96 + 37.8, "cm", false)).toEqual({ type: "page.setup", margins: { left: 1984 } })
	})
})
