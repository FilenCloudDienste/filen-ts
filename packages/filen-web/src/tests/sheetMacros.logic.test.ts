import { describe, expect, it } from "vitest"
import { AxisFlag, type SheetAxisLayout } from "@filen/office/core/sheet"
import {
	DrawingList,
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	convertChart,
	drawingTheme
} from "@filen/office/core/drawingml"
import { parseXml } from "@filen/office/core/xml"
import type { ChartRender } from "@filen/office/react/sheet/charts"
import type { DrawingRender } from "@filen/office/react/sheet/drawings"
import { macroTriggerHidden } from "@/features/office/macros/runController"
import {
	axisSpanSize,
	drawnLooks,
	parseMacroReference,
	triggerShape,
	type SheetDrawingData
} from "@/features/spreadsheet/macros/sheetMacros.logic"

// The workbook's side of macro triggers: which procedure a shape's or a button's reference names (never one of another
// workbook), what a shape shows as drawn (for the hidden or transparent refusal), and row and column sizes.

const FILE = "Budget 2026.xlsm"

describe("macro references of shapes and buttons", () => {
	it("names a procedure of this workbook, by itself or with its module, in any of Excel's spellings", () => {
		expect(parseMacroReference("Fill", FILE)).toEqual({ procedure: "Fill" })
		expect(parseMacroReference(" Module1.Fill ", FILE)).toEqual({ module: "Module1", procedure: "Fill" })
		expect(parseMacroReference("[0]!Fill", FILE)).toEqual({ procedure: "Fill" })
		expect(parseMacroReference("=[0]!Sheet1.Fill", FILE)).toEqual({ module: "Sheet1", procedure: "Fill" })
		expect(parseMacroReference("'Budget 2026.xlsm'!Module1.Fill", FILE)).toEqual({ module: "Module1", procedure: "Fill" })
		expect(parseMacroReference("budget 2026.XLSM!Fill", FILE)).toEqual({ procedure: "Fill" })
		expect(parseMacroReference("VBAProject.Module1.Fill", FILE, "VBAProject")).toEqual({ module: "Module1", procedure: "Fill" })
		expect(parseMacroReference("Módulo1.Rellenar", FILE)).toEqual({ module: "Módulo1", procedure: "Rellenar" })
	})

	it("names nothing for another workbook or project, arguments, or anything that is no procedure name", () => {
		for (const reference of [
			"",
			"[1]!Fill",
			"Other.xlsm!Fill",
			"'C:\\evil\\Other.xlsm'!Fill",
			"Other.Module1.Fill",
			"VBAProject.Module1.Fill",
			"'Fill 5'",
			"'Fill \"x\"'",
			"Fill()",
			"Module1..Fill",
			"A.B.C.D",
			"https://example.com/x",
			"constructor.__proto__.x",
			"'Budget 2026.xlsm!Fill"
		]) {
			expect(parseMacroReference(reference, FILE), reference).toBeNull()
		}
	})
})

interface Item {
	readonly kind: ItemKind
	readonly fill?: number
	readonly stroke?: number
	readonly ref?: number
	readonly flags?: number
	readonly width?: number
	readonly height?: number
	readonly clip?: number
	readonly source?: number
}

function drawing(parts: Partial<SheetDrawingData> & { readonly items?: readonly Item[] }): DrawingRender {
	const { items = [], ...rest } = parts
	const ints = new Int32Array(items.length * ITEM_INTS)
	const floats = new Float32Array(items.length * ITEM_FLOATS)

	items.forEach((item, k) => {
		const i = k * ITEM_INTS
		const f = k * ITEM_FLOATS

		ints[i + ItemInt.KIND] = item.kind
		ints[i + ItemInt.FILL] = item.fill ?? -1
		ints[i + ItemInt.STROKE] = item.stroke ?? -1
		ints[i + ItemInt.REF] = item.ref ?? -1
		ints[i + ItemInt.FLAGS] = item.flags ?? 0
		ints[i + ItemInt.SOURCE] = item.source ?? -1
		floats[f + ItemFloat.A] = 1
		floats[f + ItemFloat.D] = 1
		floats[f + ItemFloat.WIDTH] = item.width ?? 100
		floats[f + ItemFloat.HEIGHT] = item.height ?? 40
	})

	const clipped = items.some(item => item.clip !== undefined)

	return {
		kind: "drawing",
		drawing: {
			width: 100,
			height: 40,
			commands: new Uint8Array(0),
			coords: new Float32Array(0),
			itemCount: items.length,
			itemFloats: floats,
			itemInts: ints,
			paints: [],
			strokes: [],
			images: [],
			texts: [],
			shadows: [],
			...(clipped ? { itemClips: Int32Array.from(items, item => item.clip ?? -1) } : {}),
			...rest
		}
	}
}

function glyphs(text: string, fill: number) {
	return { kind: "glyphs", run: run(text, 0x00000000), fill } as unknown as SheetDrawingData["texts"][number]
}

const CLIP = { matrix: [1, 0, 0, 1, 0, 0], firstCommand: 0, commandCount: 1, firstCoord: 0, evenOdd: false, parent: -1 }

const STROKE = {
	width: 1,
	paint: 1,
	dash: "solid",
	customDash: null,
	cap: "flat",
	join: "miter",
	miterLimit: 8,
	compound: "sng",
	inset: false
} as const

function run(text: string, color: number) {
	return {
		text,
		size: 11,
		bold: false,
		italic: false,
		underline: "none",
		strike: "noStrike",
		color,
		font: "",
		baseline: 0,
		caps: "none",
		spacing: 0,
		lineBreak: false
	} as const
}

function body(text: string, color: number) {
	return {
		kind: "body",
		body: {} as never,
		paragraphs: [
			{
				align: "l",
				level: 0,
				marginLeft: 0,
				indent: 0,
				lineSpacing: 0,
				spaceBefore: 0,
				spaceAfter: 0,
				rtl: false,
				bullet: "",
				bulletFont: "",
				runs: [run(text, color)],
				endSize: 11
			}
		]
	} as const
}

// A chart part drawn as the session's chart.render answers it.
function chartRender(chartSpPr: string, plotArea: string): ChartRender {
	const list = convertChart(
		{ list: new DrawingList(), theme: drawingTheme(undefined, () => undefined), images: () => undefined, effects: false },
		parseXml(
			new TextEncoder().encode(
				'<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
					`<c:roundedCorners val="0"/><c:chart><c:autoTitleDeleted val="1"/>${plotArea}</c:chart>${chartSpPr}</c:chartSpace>`
			)
		),
		200 * 9525,
		100 * 9525
	).list
	const out = list.compact()

	return {
		kind: "drawing",
		stamp: "",
		drawing: {
			width: out.width,
			height: out.height,
			commands: out.commands,
			coords: out.coords,
			itemCount: out.itemCount,
			itemFloats: out.itemFloats,
			itemInts: out.itemInts,
			paints: out.paints,
			strokes: out.strokes,
			images: out.images,
			texts: out.texts,
			shadows: out.shadows,
			...(out.itemClips === null ? {} : { clips: out.clips, itemClips: out.itemClips })
		}
	}
}

describe("what a shape shows as drawn", () => {
	it("reads its fill, its line and its text, each by its most opaque colour", () => {
		const looks = drawnLooks(
			drawing({
				paints: [
					{ kind: "solid", color: 0x4472c480 },
					{ kind: "solid", color: 0x000000ff }
				],
				strokes: [STROKE],
				texts: [body("Fill", 0xffffffff)],
				items: [
					{ kind: ItemKind.PATH, fill: 0, stroke: 0 },
					{ kind: ItemKind.TEXT, ref: 0 }
				]
			})
		)

		expect(looks.fillAlpha).toBeCloseTo(0x80 / 255)
		expect(looks.lineAlpha).toBe(1)
		expect(looks).toMatchObject({ visibleText: true, picture: false })
	})

	it("finds nothing shown in a transparent shape, blank text, a placeholder or no render", () => {
		const ghost = drawnLooks(
			drawing({
				paints: [{ kind: "solid", color: 0x00000010 }],
				texts: [body("   ", 0x000000ff), body("hidden ink", 0x00000005)],
				items: [
					{ kind: ItemKind.PATH, fill: 0 },
					{ kind: ItemKind.TEXT, ref: 0 },
					{ kind: ItemKind.TEXT, ref: 1 }
				]
			})
		)
		const shape = triggerShape({ left: 0, top: 0, width: 800, height: 600 }, { left: 0, top: 0, width: 800, height: 600 }, false, ghost)

		expect(ghost.visibleText).toBe(false)
		expect(macroTriggerHidden(shape)).toBe(true)
		expect(drawnLooks(null)).toEqual({ fillAlpha: undefined, lineAlpha: undefined, visibleText: false, picture: false })
		expect(drawnLooks({ kind: "placeholder", reason: "failed" }).fillAlpha).toBeUndefined()
	})

	it("reads a group member by its own items only: an opaque sibling never makes a transparent member shown", () => {
		// An opaque member (source 7) without a macro, and a transparent one (source 9) with only blank text.
		const group = drawing({
			paints: [
				{ kind: "solid", color: 0x4472c4ff },
				{ kind: "solid", color: 0x00000000 }
			],
			texts: [body("  ", 0x000000ff)],
			items: [
				{ kind: ItemKind.PATH, fill: 0, source: 7 },
				{ kind: ItemKind.PATH, fill: 1, source: 9 },
				{ kind: ItemKind.TEXT, ref: 0, source: 9 }
			]
		})
		const area = { left: 0, top: 0, width: 800, height: 600 }
		const box = { left: 10, top: 10, width: 400, height: 300 }

		expect(drawnLooks(group).fillAlpha).toBe(1)
		expect(macroTriggerHidden(triggerShape(box, area, false, drawnLooks(group, 9)))).toBe(true)
		expect(macroTriggerHidden(triggerShape(box, area, false, drawnLooks(group, 7)))).toBe(false)
		// A member that drew nothing at all (no items of its own) shows nothing.
		expect(drawnLooks(group, 11)).toEqual({ fillAlpha: undefined, lineAlpha: undefined, visibleText: false, picture: false })
	})

	it("counts a graphic frame's placeholder as shown over its box, never a chart's, an empty or a failed render", () => {
		const area = { left: 0, top: 0, width: 800, height: 600 }
		const box = { left: 10, top: 10, width: 200, height: 100 }
		const graphic = drawnLooks({ kind: "placeholder", reason: "graphic" })

		expect(macroTriggerHidden(triggerShape(box, area, false, graphic))).toBe(false)
		// Its box still has to show.
		expect(macroTriggerHidden(triggerShape({ ...box, width: 0 }, area, false, graphic))).toBe(true)
		expect(macroTriggerHidden(triggerShape(box, area, true, graphic))).toBe(true)

		// A chart frame is measured from its chart's own drawing, never assumed drawn.
		for (const reason of ["chart", "empty", "failed"] as const) {
			expect(macroTriggerHidden(triggerShape(box, area, false, drawnLooks({ kind: "placeholder", reason })))).toBe(true)
		}

		for (const reason of ["missing", "unsupported", "failed"] as const) {
			expect(macroTriggerHidden(triggerShape(box, area, false, drawnLooks({ kind: "placeholder", reason, stamp: "" })))).toBe(true)
		}
	})

	it("measures a chart frame from what its chart draws: a chart with no fill, no line and nothing plotted shows nothing", () => {
		const area = { left: 0, top: 0, width: 800, height: 600 }
		const box = { left: 10, top: 10, width: 200, height: 100 }
		const empty =
			'<c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:axId val="1"/><c:axId val="2"/></c:barChart>' +
			'<c:catAx><c:axId val="1"/><c:delete val="1"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:delete val="1"/><c:crossAx val="1"/></c:valAx></c:plotArea>'
		const clear = "<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>"

		expect(macroTriggerHidden(triggerShape(box, area, false, drawnLooks(chartRender(clear, empty))))).toBe(true)
		// The same chart with its chart area's default fill shows.
		expect(macroTriggerHidden(triggerShape(box, area, false, drawnLooks(chartRender("", empty))))).toBe(false)
	})

	it("counts a picture fill or a picture as shown at its own alpha and its clips' opacity", () => {
		const image = (alpha: number) => ({ alpha }) as SheetDrawingData["images"][number]
		const fill = (alpha: number, clips?: SheetDrawingData["clips"]) =>
			drawnLooks(
				drawing({
					paints: [{ kind: "image", image: 0, stretch: undefined, tile: undefined }],
					images: [image(alpha)],
					items: [{ kind: ItemKind.PATH, fill: 0, ...(clips === undefined ? {} : { clip: 0 }) }],
					...(clips === undefined ? {} : { clips })
				})
			)
		const picture = (alpha: number, clips?: SheetDrawingData["clips"]) =>
			drawnLooks(
				drawing({
					images: [image(alpha)],
					items: [{ kind: ItemKind.IMAGE, ref: 0, ...(clips === undefined ? {} : { clip: 0 }) }],
					...(clips === undefined ? {} : { clips })
				})
			).picture

		expect(fill(1).picture).toBe(true)
		expect(picture(1)).toBe(true)
		// a:alphaModFix amt="0" draws nothing: no picture, no fill.
		expect(fill(0)).toMatchObject({ fillAlpha: 0, picture: false })
		expect(picture(0)).toBe(false)
		expect(picture(Number.NaN)).toBe(false)
		// A group drawn at opacity 0.01 shows nothing of an opaque picture.
		expect(fill(1, [{ ...CLIP, opacity: 0.01 }]).picture).toBe(false)
		expect(picture(1, [{ ...CLIP, opacity: 0.01 }])).toBe(false)
		// A picture fill whose picture is missing shows nothing.
		expect(
			drawnLooks(
				drawing({
					paints: [{ kind: "image", image: 3, stretch: undefined, tile: undefined }],
					items: [{ kind: ItemKind.PATH, fill: 0 }]
				})
			).picture
		).toBe(false)

		const area = { left: 0, top: 0, width: 800, height: 600 }

		expect(macroTriggerHidden(triggerShape({ left: 0, top: 0, width: 800, height: 600 }, area, false, fill(0)))).toBe(true)
	})

	it("counts only fill items as fill: a text's glyph fill is no shape fill, and a fill sharing a line's paint still counts", () => {
		// Blank glyph text with an opaque fill shows nothing.
		const blank = drawnLooks(
			drawing({ paints: [{ kind: "solid", color: 0x000000ff }], texts: [glyphs("  ", 0)], items: [{ kind: ItemKind.TEXT, ref: 0 }] })
		)
		const area = { left: 0, top: 0, width: 800, height: 600 }

		expect(blank).toEqual({ fillAlpha: undefined, lineAlpha: undefined, visibleText: false, picture: false })
		expect(macroTriggerHidden(triggerShape({ left: 10, top: 10, width: 80, height: 30 }, area, false, blank))).toBe(true)

		// The fill's paint equals a 0-width line's (paints are shared): the fill shows.
		const shared = drawnLooks(
			drawing({
				paints: [{ kind: "solid", color: 0x4472c4ff }],
				strokes: [{ ...STROKE, width: 0, paint: 0 }],
				items: [{ kind: ItemKind.PATH, fill: 0, stroke: 0 }]
			})
		)

		expect(shared).toMatchObject({ fillAlpha: 1, lineAlpha: undefined })
		expect(macroTriggerHidden(triggerShape({ left: 10, top: 10, width: 80, height: 30 }, area, false, shared))).toBe(false)
	})

	it("finds nothing drawn by hidden items, items of no area, or items a clip hides or draws at opacity 0", () => {
		const paints = [{ kind: "solid", color: 0x4472c4ff }] as const
		const looks = (items: readonly Item[], clips?: SheetDrawingData["clips"]) =>
			drawnLooks(drawing({ paints: [...paints], items, ...(clips === undefined ? {} : { clips }) })).fillAlpha

		expect(looks([{ kind: ItemKind.PATH, fill: 0, flags: ItemFlag.HIDDEN }])).toBeUndefined()
		expect(looks([{ kind: ItemKind.PATH, fill: 0, width: 0 }])).toBeUndefined()
		expect(looks([{ kind: ItemKind.PATH, fill: 0, clip: 0 }], [{ ...CLIP, opacity: 0 }])).toBeUndefined()
		expect(
			looks(
				[{ kind: ItemKind.PATH, fill: 0, clip: 1 }],
				[
					{ ...CLIP, commandCount: 0 },
					{ ...CLIP, parent: 0 }
				]
			)
		).toBeUndefined()
		expect(looks([{ kind: ItemKind.PATH, fill: 0, clip: 0 }], [{ ...CLIP, opacity: 0.5 }])).toBeCloseTo(0.5)
	})

	it("refuses a shown shape that is hidden, has no size or lies wholly outside the cells", () => {
		const looks = drawnLooks(drawing({ paints: [{ kind: "solid", color: 0x4472c4ff }], items: [{ kind: ItemKind.PATH, fill: 0 }] }))
		const area = { left: 100, top: 100, width: 400, height: 300 }

		expect(macroTriggerHidden(triggerShape({ left: 150, top: 150, width: 80, height: 30 }, area, false, looks))).toBe(false)
		expect(macroTriggerHidden(triggerShape({ left: 150, top: 150, width: 80, height: 30 }, area, true, looks))).toBe(true)
		expect(macroTriggerHidden(triggerShape({ left: 150, top: 150, width: 0, height: 30 }, area, false, looks))).toBe(true)
		expect(macroTriggerHidden(triggerShape({ left: 600, top: 150, width: 80, height: 30 }, area, false, looks))).toBe(true)
	})
})

function axis(
	defaultSize: number,
	entries: readonly (readonly [index: number, size: number, flags?: number, count?: number])[]
): SheetAxisLayout {
	return {
		defaultSize,
		indices: Uint32Array.from(entries, entry => entry[0]),
		sizes: Float32Array.from(entries, entry => entry[1]),
		styles: new Uint32Array(entries.length),
		flags: Uint16Array.from(entries, entry => entry[2] ?? 0),
		counts: Uint32Array.from(entries, entry => entry[3] ?? 1)
	}
}

describe("row and column sizes of spans", () => {
	const rows = axis(20, [
		[2, 30],
		[5, 40, 0, 3],
		[10, 25, AxisFlag.HIDDEN]
	])

	it("gives the one size every index of the spans has, or null when they differ", () => {
		expect(axisSpanSize(rows, [{ at: 0, count: 2 }])).toBe(20)
		expect(axisSpanSize(rows, [{ at: 2, count: 1 }])).toBe(30)
		expect(axisSpanSize(rows, [{ at: 5, count: 3 }])).toBe(40)
		expect(axisSpanSize(rows, [{ at: 6, count: 2 }])).toBe(40)
		expect(axisSpanSize(rows, [{ at: 10, count: 1 }])).toBe(0)
		expect(axisSpanSize(rows, [{ at: 4, count: 2 }])).toBeNull()
		expect(
			axisSpanSize(rows, [
				{ at: 0, count: 1 },
				{ at: 2, count: 1 }
			])
		).toBeNull()
		expect(axisSpanSize(rows, [{ at: 0, count: 1_048_576 }])).toBeNull()
		expect(axisSpanSize(axis(20, []), [{ at: 0, count: 1_048_576 }])).toBe(20)
	})
})
