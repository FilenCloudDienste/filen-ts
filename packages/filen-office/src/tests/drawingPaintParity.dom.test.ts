// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { paintDrawingCanvas, recolorPixels } from "../core/drawingml/canvas"
import {
	DrawingList,
	IDENTITY,
	ItemKind,
	rgba,
	type DrawingClip,
	type DrawingImage,
	type Stroke,
	type TextBodyProps,
	type TextParagraph
} from "../core/drawingml/displayList"
import { paintDrawingPdf } from "../core/drawingml/pdf"
import type { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import type { PdfPage } from "../core/pdfwrite/page"
import type { DrawingData } from "../dom/docx/protocol"
import { paintDrawing, type DrawingPaintContext } from "../react/docx/paint/drawing"
import { RecordingCanvas } from "./presentationCanvasRecorder"

function data(list: DrawingList): DrawingData {
	const compact = list.compact()

	return {
		width: compact.width,
		height: compact.height,
		commands: compact.commands,
		coords: compact.coords,
		itemCount: compact.itemCount,
		itemFloats: compact.itemFloats,
		itemInts: compact.itemInts,
		paints: compact.paints,
		strokes: compact.strokes,
		images: compact.images,
		texts: compact.texts,
		shadows: compact.shadows
	}
}

const URL = "blob:https://app/1"

function context(): DrawingPaintContext {
	return { document, idPrefix: "p", imageUrl: image => (image.partName === undefined ? undefined : URL) }
}

function list(): DrawingList {
	const out = new DrawingList()

	out.width = 100
	out.height = 50

	return out
}

function stroke(overrides: Partial<Stroke> = {}): Stroke {
	return {
		width: 6,
		paint: 0,
		dash: "solid",
		customDash: null,
		cap: "flat",
		join: "miter",
		miterLimit: 8,
		compound: "sng",
		inset: false,
		...overrides
	}
}

function image(overrides: Partial<DrawingImage> = {}): DrawingImage {
	return {
		partName: "/ppt/media/image1.png",
		format: "png",
		handling: "native",
		svgPartName: undefined,
		crop: { left: 0, top: 0, right: 0, bottom: 0 },
		alpha: 1,
		grayscale: false,
		biLevel: -1,
		duotone: null,
		brightness: 0,
		contrast: 0,
		colorChange: null,
		...overrides
	}
}

// A 40 x 20 rectangle (closed) or a straight line (open), filled with `fill` and outlined with `line`.
function shape(target: DrawingList, fill: number, line: Stroke, closed: boolean = true): void {
	const command = target.commandCount
	const coord = target.coordCount
	const strokeIndex = target.stroke(line)

	target.moveTo(0, 0)
	target.lineTo(40, 0)

	if (closed) {
		target.lineTo(40, 20)
		target.lineTo(0, 20)
		target.close()
	}

	target.addItem(ItemKind.PATH, IDENTITY, 0, 0, 40, closed ? 20 : 0, command, coord, fill, strokeIndex, -1, -1, 0, 0)
}

// The mask's strokes in paint order as [stroke colour, width], and whether it holds an inside-only group.
function maskOf(svg: SVGSVGElement): { strokes: [string, number][]; inside: boolean } {
	const outline = svg.querySelector("path[mask]")
	const id = outline?.getAttribute("mask")?.slice(5, -1)
	const mask = svg.querySelector(`mask[id="${id}"]`)

	expect(mask).not.toBeNull()

	const strokes = Array.from(mask?.querySelectorAll("path[stroke]") ?? []).map(
		path => [path.getAttribute("stroke") ?? "", Number(path.getAttribute("stroke-width"))] as [string, number]
	)

	return { strokes, inside: mask?.querySelector("g[clip-path]") !== null }
}

describe("compound and inset outlines", () => {
	it("keeps a single centred line one plain stroke", () => {
		const target = list()
		const paint = target.paint({ kind: "solid", color: rgba("000000") })

		shape(target, paint, stroke({ paint }))

		const svg = paintDrawing(data(target), context())

		expect(svg.querySelector("mask")).toBeNull()
		expect(svg.querySelectorAll("path").length).toBe(1)
	})

	it("draws a double line as two bands with an unpainted gap, and keeps the fill unmasked", () => {
		const target = list()
		const black = target.paint({ kind: "solid", color: rgba("000000") })
		const red = target.paint({ kind: "solid", color: rgba("FF0000") })

		shape(target, red, stroke({ paint: black, compound: "dbl" }))

		const svg = paintDrawing(data(target), context())
		const fill = svg.querySelector("path[fill='#ff0000']")
		const outline = svg.querySelector("path[mask]")

		expect(fill?.hasAttribute("mask")).toBe(false)
		expect(fill?.hasAttribute("stroke")).toBe(false)
		expect(outline?.getAttribute("fill")).toBe("none")
		expect(outline?.getAttribute("stroke-width")).toBe("6")
		// 6 wide: lines over 2 px either side of the path, a 2 px gap centred on it.
		expect(maskOf(svg)).toEqual({
			strokes: [
				["#fff", 6],
				["#000", 2]
			],
			inside: false
		})
	})

	it("draws a triple line thin, thick, thin", () => {
		const target = list()
		const black = target.paint({ kind: "solid", color: rgba("000000") })

		shape(target, -1, stroke({ paint: black, compound: "tri" }))

		const { strokes, inside } = maskOf(paintDrawing(data(target), context()))

		expect(inside).toBe(false)
		expect(strokes.map(([color]) => color)).toEqual(["#fff", "#000", "#fff"])
		expect(strokes[0]?.[1]).toBeCloseTo(6, 3)
		expect(strokes[1]?.[1]).toBeCloseTo(4, 3)
		expect(strokes[2]?.[1]).toBeCloseTo(2, 3)
	})

	it("puts the thick line of thickThin outside the path and the thin one inside, and the reverse for thinThick", () => {
		const target = list()
		const black = target.paint({ kind: "solid", color: rgba("000000") })

		shape(target, -1, stroke({ paint: black, compound: "thickThin", width: 8 }))

		const thickThin = paintDrawing(data(target), context())
		const outer = thickThin.querySelector("mask > path[stroke]")
		const inner = Array.from(thickThin.querySelectorAll("mask g[clip-path] > path[stroke]")).map(path => [
			path.getAttribute("stroke"),
			path.getAttribute("stroke-width")
		])

		// Outside: the thick half (4 px) runs from the edge to the path; inside: 2 px of line, then a 2 px gap.
		expect(outer?.getAttribute("stroke-width")).toBe("8")
		expect(inner).toEqual([
			["#fff", "8"],
			["#000", "4"]
		])
		expect(thickThin.querySelector("mask g[clip-path] > path[fill='#000']")).not.toBeNull()

		const other = list()
		const ink = other.paint({ kind: "solid", color: rgba("000000") })

		shape(other, -1, stroke({ paint: ink, compound: "thinThick", width: 8 }))

		const thinThick = paintDrawing(data(other), context())

		expect(
			Array.from(thinThick.querySelectorAll("mask > path[stroke]")).map(path => [
				path.getAttribute("stroke"),
				path.getAttribute("stroke-width")
			])
		).toEqual([
			["#fff", "8"],
			["#000", "4"]
		])
		expect(thinThick.querySelector("mask g[clip-path] > path[stroke]")?.getAttribute("stroke-width")).toBe("8")
	})

	it("puts a straight line's thick and thin lines on its two sides", () => {
		const target = list()
		const black = target.paint({ kind: "solid", color: rgba("000000") })

		shape(target, -1, stroke({ paint: black, compound: "thickThin", width: 8 }), false)

		const svg = paintDrawing(data(target), context())
		const group = svg.querySelector("mask g[clip-path]")
		const area =
			svg.querySelector(`clipPath[id="${group?.getAttribute("clip-path")?.slice(5, -1) ?? ""}"] > path`)?.getAttribute("d") ?? ""
		const ys = Array.from(area.matchAll(/[ML](\S+) (-?[\d.]+)/g), match => Number(match[2]))

		// The lower side of the line, not the line itself (which has no inside).
		expect(ys).toHaveLength(4)
		expect(Math.min(...ys)).toBe(0)
		expect(Math.max(...ys)).toBeGreaterThanOrEqual(4)
		expect(group?.querySelector("path[fill='#000']")?.getAttribute("d")).toBe(area)
		expect(group?.querySelector("path[stroke]")?.getAttribute("d")).toBe("M0 0L40 0")
	})

	it("draws an inset pen inside a closed path only, and centres it on an open one", () => {
		const target = list()
		const black = target.paint({ kind: "solid", color: rgba("000000") })

		shape(target, -1, stroke({ paint: black, inset: true }))

		const closed = paintDrawing(data(target), context())

		// A pen twice as wide, kept on its inner half.
		expect(closed.querySelector("path[mask]")?.getAttribute("stroke-width")).toBe("12")
		expect(maskOf(closed)).toEqual({ strokes: [["#fff", 12]], inside: true })
		expect(closed.querySelector("mask > path")).toBeNull()

		const open = list()
		const ink = open.paint({ kind: "solid", color: rgba("000000") })

		shape(open, -1, stroke({ paint: ink, inset: true }), false)

		const line = paintDrawing(data(open), context())

		expect(line.querySelector("mask")).toBeNull()
		expect(line.querySelector("path")?.getAttribute("stroke-width")).toBe("6")
	})

	it("gives the mask a user-space region a flat line's stroke fits in", () => {
		const target = list()
		const black = target.paint({ kind: "solid", color: rgba("000000") })

		shape(target, -1, stroke({ paint: black, compound: "dbl" }), false)

		const mask = paintDrawing(data(target), context()).querySelector("mask")

		expect(mask?.getAttribute("maskUnits")).toBe("userSpaceOnUse")
		expect(Number(mask?.getAttribute("height"))).toBeGreaterThan(6)
		expect(Number(mask?.getAttribute("y"))).toBeLessThan(-3)
	})
})

// The filter's colour change run on one pixel, by the Filter Effects definitions of the primitives it uses.
function filterColorChange(filter: Element, pixel: readonly [number, number, number, number]): number[] {
	const funcs = Array.from(filter.querySelectorAll("feComponentTransfer")[0]?.children ?? [])
	const lookup = (func: Element | undefined, value: number): number => {
		const table = (func?.getAttribute("tableValues") ?? "").split(" ").map(Number)
		const c = value / 255
		const k = c >= 1 ? table.length - 1 : Math.floor(c * table.length)

		return table[k] ?? Number.NaN
	}
	const matrix = (filter.querySelector("feColorMatrix")?.getAttribute("values") ?? "").split(" ").map(Number)
	const matched = [lookup(funcs[0], pixel[0]), lookup(funcs[1], pixel[1]), lookup(funcs[2], pixel[2]), pixel[3] / 255]
	const alphaRow = matrix.slice(15, 20)
	const mask = Math.min(
		1,
		Math.max(
			0,
			alphaRow.slice(0, 4).reduce((sum, weight, k) => sum + weight * (matched[k] ?? 0), alphaRow[4] ?? 0)
		)
	)
	const flood = filter.querySelector("feFlood")
	const color = Number.parseInt((flood?.getAttribute("flood-color") ?? "#000000").slice(1), 16)
	const opacity = Number(flood?.getAttribute("flood-opacity"))

	expect([0, 1]).toContain(mask)

	return mask === 1 ? [(color >>> 16) & 255, (color >>> 8) & 255, color & 255, Math.round(pixel[3] * opacity)] : [...pixel]
}

describe("set transparent colour", () => {
	it("filters an image that only changes a colour, exactly as the canvas painter's recolorPixels", () => {
		for (const [from, to] of [
			["FFFFFF", rgba("FFFFFF", 0)],
			["7F3A01", rgba("00FF00", 0.5)]
		] as const) {
			const target = list()
			const picture = target.image(image({ colorChange: [rgba(from), to] }))

			target.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 40, 20, target.commandCount, target.coordCount, -1, -1, picture, -1, 0, 0)

			const svg = paintDrawing(data(target), context())
			const id = svg.querySelector("image")?.getAttribute("filter")?.slice(5, -1)
			const filter = svg.querySelector(`filter[id="${id}"]`)

			expect(filter).not.toBeNull()

			const f = Number.parseInt(from, 16)
			const r = f >>> 16
			const g = (f >>> 8) & 255
			const b = f & 255
			const pixels: [number, number, number, number][] = [
				[r, g, b, 255],
				[r, g, b, 128],
				[r ^ 1, g, b, 255],
				[r, g ^ 1, b, 255],
				[r, g, b ^ 1, 255],
				[0, 0, 0, 255],
				[255, 255, 254, 255],
				[254, 255, 255, 255]
			]
			const expected = new Uint8ClampedArray(pixels.flat())

			recolorPixels(expected, image({ colorChange: [rgba(from), to] }))

			for (let k = 0; k < pixels.length; k++) {
				const pixel = pixels[k]

				if (pixel === undefined || filter === null) continue

				expect(filterColorChange(filter, pixel)).toEqual(Array.from(expected.subarray(k * 4, k * 4 + 4)))
			}
		}
	})

	it("changes the colour before the grey and brightness steps", () => {
		const target = list()
		const picture = target.image(image({ colorChange: [rgba("FFFFFF"), rgba("FFFFFF", 0)], grayscale: true, brightness: 0.2 }))

		target.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 40, 20, target.commandCount, target.coordCount, -1, -1, picture, -1, 0, 0)

		const filter = paintDrawing(data(target), context()).querySelector("filter")
		const order = Array.from(filter?.children ?? []).map(child => child.tagName)

		expect(order.indexOf("feMerge")).toBeGreaterThan(0)
		expect(order.indexOf("feMerge")).toBeLessThan(order.lastIndexOf("feColorMatrix"))
		expect(filter?.querySelector("feColorMatrix[type='saturate']")).not.toBeNull()
	})
})

describe("symbol-font bullets", () => {
	// One body whose only paragraph carries `bullet` in `bulletFont` before a run "Item".
	function bulleted(bullet: string, bulletFont: string): DrawingData {
		const target = list()
		const paragraph: TextParagraph = {
			align: "l",
			level: 0,
			marginLeft: 0,
			indent: 0,
			lineSpacing: 0,
			spaceBefore: 0,
			spaceAfter: 0,
			rtl: false,
			bullet,
			bulletFont,
			runs: [
				{
					text: "Item",
					size: 12,
					bold: false,
					italic: false,
					underline: "none",
					strike: "noStrike",
					color: rgba("000000"),
					font: "Arial",
					baseline: 0,
					caps: "none",
					spacing: 0,
					lineBreak: false
				}
			],
			endSize: 12
		}
		const text = target.text({
			kind: "body",
			body: {
				insets: { left: 0, top: 0, right: 0, bottom: 0 },
				anchor: "t",
				anchorCenter: false,
				vertical: "horz",
				wrap: false,
				rotation: 0,
				upright: false,
				columns: 1,
				columnSpacing: 0,
				autofit: "none",
				fontScale: 1,
				lineSpacingReduction: 0
			},
			paragraphs: [paragraph]
		})

		target.addItem(ItemKind.TEXT, IDENTITY, 0, 0, 100, 50, target.commandCount, target.coordCount, -1, -1, text, -1, 0, 0)

		return data(target)
	}

	// The bullet text each painter draws: the SVG text's first span, the canvas's first fillText, the PDF's first shaped
	// text (its fonts and page record calls and draw nothing).
	async function bullets(drawing: DrawingData): Promise<[string, string, string]> {
		const svg = paintDrawing(drawing, context()).querySelector("text")?.firstChild?.textContent ?? ""
		const canvas = new RecordingCanvas()

		paintDrawingCanvas(canvas, drawing, IDENTITY, { image: () => undefined })

		return [svg, String(canvas.ops("fillText")[0]?.args[0] ?? ""), (await shapedPdf(drawing))[0] ?? ""]
	}

	// The texts the PDF painter shapes for `drawing` (its fonts and page record calls and draw nothing).
	async function shapedPdf(drawing: DrawingData): Promise<string[]> {
		const shaped: string[] = []
		const fonts = {
			prepare: () => undefined,
			shape: (text: string, start: number, end: number) => {
				shaped.push(text.slice(start, end))

				return { runs: [], width: 0 }
			}
		}
		const page: object = new Proxy({}, { get: () => () => page })
		const { shadows: _shadows, ...pdfData } = drawing

		await paintDrawingPdf(
			{
				page: page as PdfPage,
				fonts: fonts as unknown as PdfFontSet,
				image: () => Promise.resolve(undefined),
				defaultFamily: "Arial"
			},
			pdfData,
			[1, 0, 0, 1, 0, 0]
		)

		return shaped
	}

	it("draws a plain bullet for every symbol face in all three painters", async () => {
		for (const font of ["Webdings", "Symbol MT", "Wingdings 2", "Wingdings", "Symbol"])
			expect(await bullets(bulleted("n", font))).toEqual(["• ", "• ", "• "])
	})

	it("keeps the bullet of any other face in all three painters", async () => {
		expect(await bullets(bulleted("-", "Arial"))).toEqual(["- ", "- ", "- "])
	})

	it("hides an item whose clip entry is null in the canvas and PDF painters instead of throwing", async () => {
		const drawing = { ...bulleted("-", "Arial"), clips: [null as unknown as DrawingClip], itemClips: Int32Array.of(0) }
		const canvas = new RecordingCanvas()

		paintDrawingCanvas(canvas, drawing, IDENTITY, { image: () => undefined })

		expect(canvas.ops("fillText")).toEqual([])
		expect(await shapedPdf(drawing)).toEqual([])
	})
})

describe("WordArt warps on screen", () => {
	// One body "Word" in a 200 x 100 px box at (10, 20), warped by `preset` (none when undefined).
	function warped(preset: string | undefined, vertical: TextBodyProps["vertical"] = "horz"): DrawingData {
		const target = list()
		const text = target.text({
			kind: "body",
			body: {
				insets: { left: 0, top: 0, right: 0, bottom: 0 },
				anchor: "t",
				anchorCenter: false,
				vertical,
				wrap: false,
				rotation: 0,
				upright: false,
				columns: 1,
				columnSpacing: 0,
				autofit: "none",
				fontScale: 1,
				lineSpacingReduction: 0
			},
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
					runs: [
						{
							text: "Word",
							size: 12,
							bold: false,
							italic: false,
							underline: "none",
							strike: "noStrike",
							color: rgba("000000"),
							font: "Arial",
							baseline: 0,
							caps: "none",
							spacing: 0,
							lineBreak: false
						}
					],
					endSize: 12
				}
			],
			...(preset === undefined ? {} : { warp: { preset, adjust: new Map<string, number>() } })
		})

		target.width = 220
		target.height = 120
		target.addItem(ItemKind.TEXT, IDENTITY, 10, 20, 200, 100, target.commandCount, target.coordCount, -1, -1, text, -1, 0, 0)

		return data(target)
	}

	// The warp matrix on the SVG text's group, undefined for none.
	function svgWarp(drawing: DrawingData): number[] | undefined {
		const transform = paintDrawing(drawing, context()).querySelector("text")?.parentElement?.getAttribute("transform") ?? ""
		const match = /matrix\(([^)]*)\)/.exec(transform)

		return match === null
			? undefined
			: (match[1] ?? "")
					.trim()
					.split(/[\s,]+/)
					.map(Number)
	}

	it("draws a body's text through its warp's fit, as the canvas and PDF painters do", () => {
		const matrix = svgWarp(warped("textPlain"))

		expect(matrix).toHaveLength(6)
		// The short word is stretched over the box's width and its glyphs' height over the box's height.
		expect(matrix?.[0] ?? 0).toBeGreaterThan(1)
		expect(matrix?.[3] ?? 0).toBeGreaterThan(1)
		expect(matrix?.[1]).toBe(0)
		expect(matrix?.[2]).toBe(0)
	})

	it("draws text without a warp, or sideways, straight", () => {
		expect(svgWarp(warped(undefined))).toBeUndefined()
		expect(svgWarp(warped("textPlain", "vert"))).toBeUndefined()
	})
})

describe("text laid out in its rectangle", () => {
	// The physical extent of a `length` px line placed at `x` by an SVG text-anchor in `direction`.
	const extentOf = (line: Element | null, length: number): readonly [number, number] => {
		const x = Number(line?.getAttribute("x"))
		const anchor = line?.getAttribute("text-anchor") ?? "start"
		const rtl = line?.getAttribute("direction") === "rtl"

		if (anchor === "middle") return [x - length / 2, x + length / 2]

		return (anchor === "start") === rtl ? [x - length, x] : [x, x + length]
	}

	it.each([
		["start", false, 0],
		["middle", false, 30],
		["end", false, 60],
		["start", true, 0],
		["middle", true, 30],
		["end", true, 60]
	] as const)("places a line at its %s in the rectangle, right to left: %s", (align, rtl, left) => {
		const target = list()
		const text = target.text({
			kind: "block",
			run: {
				text: "abcd",
				size: 10,
				font: "",
				color: rgba("000000"),
				bold: false,
				italic: false,
				underline: "none",
				strike: "noStrike",
				baseline: 0,
				spacing: 0,
				caps: "none",
				lineBreak: false
			},
			width: 80,
			height: 20,
			align,
			lineAlign: "start",
			wrap: false,
			clip: true,
			lineLimit: false,
			trimming: "none",
			lineHeight: 12,
			ascent: 0.9,
			rtl
		})

		target.addItem(ItemKind.TEXT, IDENTITY, 0, 0, 80, 20, 0, 0, -1, -1, text, -1, 0, 0)

		const svg = paintDrawing(data(target), { ...context(), measureText: () => 20 })

		expect(extentOf(svg.querySelector("text"), 20)).toEqual([left, left + 20])
	})
})
