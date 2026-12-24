import { describe, expect, it } from "vitest"
import {
	canvasColor,
	canvasDrawingImages,
	canvasTextFonts,
	paintDrawingCanvas,
	paintTextPageCanvas,
	patternMask,
	recolorPixels
} from "../core/drawingml/canvas"
import type { DrawingData } from "../core/drawingml/data"
import { uprightPathGradient } from "../core/drawingml/fill"
import {
	DrawingList,
	IDENTITY,
	ItemFlag,
	ItemKind,
	multiply,
	rgba,
	type DrawingImage,
	type DrawingText,
	type ImageTile,
	type Paint,
	type Stroke,
	type TextParagraph,
	type TextRun
} from "../core/drawingml/index"
import { FragmentFlag, FragmentInt, FragmentKind } from "../core/text/index"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { RecordedGradient, RecordedPattern, RecordingCanvas, recordingSurfaces, type RecordedImage } from "./presentationCanvasRecorder"

const LINE: Stroke = {
	width: 2,
	paint: 0,
	dash: "dash",
	customDash: null,
	cap: "round",
	join: "bevel",
	miterLimit: 8,
	compound: "sng",
	inset: false
}

function dataOf(list: DrawingList): DrawingData {
	const c = list.compact()

	return {
		width: c.width,
		height: c.height,
		commands: c.commands,
		coords: c.coords,
		itemCount: c.itemCount,
		itemFloats: c.itemFloats,
		itemInts: c.itemInts,
		paints: c.paints,
		strokes: c.strokes,
		images: c.images,
		texts: c.texts,
		shadows: c.shadows,
		...(c.clips.length > 0 ? { clips: c.clips } : {}),
		...(c.itemClips !== null ? { itemClips: c.itemClips } : {})
	}
}

function rectangle(list: DrawingList, x: number, y: number, width: number, height: number): [number, number] {
	const command = list.commandCount
	const coord = list.coordCount

	list.moveTo(x, y)
	list.lineTo(x + width, y)
	list.lineTo(x + width, y + height)
	list.lineTo(x, y + height)
	list.close()

	return [command, coord]
}

function shape(
	fill: Paint | undefined,
	options: { stroke?: Stroke; flags?: number; matrix?: number[]; shadow?: boolean } = {}
): DrawingData {
	const list = new DrawingList()

	list.width = 100
	list.height = 50

	const fillIndex = fill === undefined ? -1 : list.paint(fill)
	const strokeIndex =
		options.stroke === undefined ? -1 : list.stroke({ ...options.stroke, paint: list.paint({ kind: "solid", color: rgba("FF0000") }) })
	const shadowIndex = options.shadow === true ? list.shadow({ color: rgba("000000", 0.5), blur: 4, dx: 3, dy: 2, sx: 1, sy: 1 }) : -1
	const [command, coord] = rectangle(list, 0, 0, 100, 50)

	list.addItem(
		ItemKind.PATH,
		options.matrix ?? IDENTITY,
		0,
		0,
		100,
		50,
		command,
		coord,
		fillIndex,
		strokeIndex,
		-1,
		shadowIndex,
		options.flags ?? 0,
		0
	)

	return dataOf(list)
}

const NO_IMAGES = { image: (): RecordedImage | undefined => undefined }
const NO_SHADOW = "rgba(0, 0, 0, 0)"

describe("canvas painter: paths", () => {
	it("fills a solid path in the item's space placed by the caller's matrix", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			shape({ kind: "solid", color: rgba("336699") }, { matrix: [1, 0, 0, 1, 10, 5] }),
			[2, 0, 0, 2, 0, 0],
			NO_IMAGES
		)

		const fill = ctx.ops("fill")[0]

		expect(fill?.fill).toBe("#336699ff")
		expect(fill?.transform).toEqual([2, 0, 0, 2, 20, 10])
		expect(ctx.ops("moveTo")[0]?.args).toEqual([0, 0])
		expect(ctx.depth).toBe(0)
	})

	it("blends a fill modifier toward white", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, shape({ kind: "solid", color: rgba("000000") }, { flags: ItemFlag.LIGHTEN }), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		expect(ctx.ops("fill")[0]?.fill).toBe(canvasColor(rgba("666666")))
	})

	it("fills even-odd paths with the even-odd rule", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			shape({ kind: "solid", color: rgba("000000") }, { flags: ItemFlag.EVEN_ODD }),
			[1, 0, 0, 1, 0, 0],
			NO_IMAGES
		)

		expect(ctx.ops("fill")[0]?.args).toEqual(["evenodd"])
	})

	it("draws a linear gradient across the box at its angle", () => {
		const ctx = new RecordingCanvas()
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FF0000"), rgba("0000FF")]) }

		paintDrawingCanvas(ctx, shape({ kind: "linear", stops, angle: 90, scaled: false }), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		const gradient = ctx.ops("fill")[0]?.fill as RecordedGradient

		expect(gradient).toBeInstanceOf(RecordedGradient)
		expect(gradient.args.map(value => Math.round(value * 1000) / 1000)).toEqual([50, 0, 50, 50])
		expect(gradient.stops).toEqual([
			[0, "#ff0000ff"],
			[1, "#0000ffff"]
		])
	})

	it("keeps an unscaled linear angle true in pixels and skews a scaled one with the box (lin@scaled)", () => {
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FF0000"), rgba("0000FF")]) }
		// The gradient line's angle in degrees, its centre and its length.
		const line = (scaled: boolean): number[] => {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, shape({ kind: "linear", stops, angle: 45, scaled }), [1, 0, 0, 1, 0, 0], NO_IMAGES)

			const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = (ctx.ops("fill")[0]?.fill as RecordedGradient).args

			return [(Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI, (x0 + x1) / 2, (y0 + y1) / 2, Math.hypot(x1 - x0, y1 - y0)]
		}
		const [unscaledAngle, unscaledX, unscaledY, unscaledLength] = line(false)
		const [scaledAngle, scaledX, scaledY, scaledLength] = line(true)
		const angle = Math.atan2(100, 50)

		// A 100 x 50 box: 45 degrees in pixels, through the centre, as long as the box's projection onto it.
		expect(unscaledAngle).toBeCloseTo(45, 6)
		expect(unscaledX).toBeCloseTo(50, 6)
		expect(unscaledY).toBeCloseTo(25, 6)
		expect(unscaledLength).toBeCloseTo(150 * Math.SQRT1_2, 6)
		// Scaled: the unit-box 45 degree gradient stretched to the box, its pixel normal along (h cos, w sin).
		expect(scaledAngle).toBeCloseTo((angle * 180) / Math.PI, 6)
		expect(scaledX).toBeCloseTo(50, 6)
		expect(scaledY).toBeCloseTo(25, 6)
		expect(scaledLength).toBeCloseTo(100 * Math.cos(angle) + 50 * Math.sin(angle), 6)
	})

	it("draws a circle path gradient as a true circle through the box's corners, centred on its focus", () => {
		const ctx = new RecordingCanvas()
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FFFFFF"), rgba("000000")]) }

		paintDrawingCanvas(
			ctx,
			shape({ kind: "path", shape: "circle", stops, focus: { left: 0.5, top: 0.5, right: 0.5, bottom: 0.5 } }),
			[1, 0, 0, 1, 0, 0],
			NO_IMAGES
		)

		expect(ctx.ops("clip")).toHaveLength(1)

		const area = ctx.ops("fillRect")[0]

		const radius = Math.hypot(100, 50) / 2

		// A 100 x 50 box: the unit circle scaled to half the diagonal on both axes, at the box's centre.
		expect(area?.transform).toEqual([radius, 0, 0, radius, 50, 25])
		expect((area?.fill as RecordedGradient).kind).toBe("radial")
		expect((area?.fill as RecordedGradient).args).toEqual([0, 0, 0, 0, 0, 1])
	})

	it.each(["circle", "rect"] as const)("draws an upright %s path gradient with no turn as the path gradient itself", kind => {
		const stops = {
			offsets: new Float32Array([0, 0.4, 1]),
			colors: new Uint32Array([rgba("FFFFFF"), rgba("00FF00"), rgba("000000")])
		}
		const path: Extract<Paint, { kind: "path" }> = {
			kind: "path",
			shape: kind,
			stops,
			focus: { left: 0.3, top: 0.2, right: 0.5, bottom: 0.6 }
		}
		const placement = { matrix: IDENTITY, width: 100, height: 50, flipH: false, flipV: false }
		const area = (fill: Paint): { transform: readonly number[]; gradient: RecordedGradient } => {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, shape(fill), [1, 0, 0, 1, 0, 0], NO_IMAGES)

			const rect = ctx.ops("fillRect")[0]

			return { transform: rect?.transform ?? [], gradient: rect?.fill as RecordedGradient }
		}
		const plain = area(path)

		for (const turn of [0, 360]) {
			const upright = area(uprightPathGradient(path, placement, turn))

			expect(upright.gradient.kind).toBe("radial")
			expect(upright.gradient.args).toEqual(plain.gradient.args)
			upright.transform.forEach((value, k) => expect(value).toBeCloseTo(plain.transform[k] ?? NaN, 6))
			expect(upright.gradient.stops.map(([, color]) => color)).toEqual(plain.gradient.stops.map(([, color]) => color))
			upright.gradient.stops.forEach(([offset], k) => expect(offset).toBeCloseTo(plain.gradient.stops[k]?.[0] ?? NaN, 6))
		}
	})

	it("repeats a metafile gradient's stops over every period it covers", () => {
		const ctx = new RecordingCanvas()
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FF0000"), rgba("0000FF")]) }

		paintDrawingCanvas(
			ctx,
			shape({ kind: "gradient", type: "linear", stops, matrix: [25, 0, 0, 25, 0, 0], spread: "repeat" }),
			[1, 0, 0, 1, 0, 0],
			NO_IMAGES
		)

		const gradient = ctx.ops("fillRect")[0]?.fill as RecordedGradient

		// 100 px wide over 25 px periods: four periods, eight stops.
		expect(gradient.args).toEqual([0, 0, 4, 0])
		expect(gradient.stops).toHaveLength(8)
		expect(gradient.stops[2]).toEqual([0.25, "#ff0000ff"])
	})

	it("mirrors a reflected metafile gradient on the odd periods counted from its origin", () => {
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FF0000"), rgba("0000FF")]) }
		const gradient = (origin: number): RecordedGradient => {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(
				ctx,
				shape({ kind: "gradient", type: "linear", stops, matrix: [50, 0, 0, 50, origin, 0], spread: "reflect" }),
				[1, 0, 0, 1, 0, 0],
				NO_IMAGES
			)

			return ctx.ops("fillRect")[0]?.fill as RecordedGradient
		}

		// The box starts half a period before the origin: period -1 runs mirrored, period 0 forward.
		expect(gradient(25).args).toEqual([-1, 0, 2, 0])
		expect(gradient(25).stops.map(([, color]) => color)).toEqual([
			"#0000ffff",
			"#ff0000ff",
			"#ff0000ff",
			"#0000ffff",
			"#0000ffff",
			"#ff0000ff"
		])
		expect(gradient(0).stops.map(([, color]) => color)).toEqual(["#ff0000ff", "#0000ffff", "#0000ffff", "#ff0000ff"])
	})

	it("tiles a preset pattern from an 8x8 scratch canvas of its mask", () => {
		const ctx = new RecordingCanvas()
		const surfaces = recordingSurfaces()

		paintDrawingCanvas(
			ctx,
			shape({ kind: "pattern", pattern: "ltHorz", foreground: rgba("000000"), background: rgba("FFFFFF") }),
			[1, 0, 0, 1, 0, 0],
			{ ...NO_IMAGES, surface: surfaces.surface }
		)

		expect(ctx.ops("fill")[0]?.fill).toBeInstanceOf(RecordedPattern)

		const tile = surfaces.made[0]?.pixels ?? new Uint8ClampedArray()

		// Row 0 is the foreground (black), row 1 the background (white).
		expect([...tile.subarray(0, 4)]).toEqual([0, 0, 0, 255])
		expect([...tile.subarray(32, 36)]).toEqual([255, 255, 255, 255])
		expect(patternMask("ltHorz")?.reduce((sum, value) => sum + value, 0)).toBe(8)
	})

	it("draws a pattern as the blend of its colours without a scratch canvas", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			shape({ kind: "pattern", pattern: "pct50", foreground: rgba("000000"), background: rgba("FFFFFF") }),
			[1, 0, 0, 1, 0, 0],
			NO_IMAGES
		)

		expect(ctx.ops("fill")[0]?.fill).toBe(canvasColor(rgba("808080")))
	})

	it("strokes with width, caps, joins and dashes in multiples of the width", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, shape(undefined, { stroke: LINE }), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		const stroke = ctx.ops("stroke")[0]

		expect(stroke?.stroke).toBe("#ff0000ff")
		expect(stroke?.lineWidth).toBe(2)
		expect(stroke?.dash).toEqual([8, 6])
		expect(stroke).toMatchObject({ lineCap: "round", lineJoin: "bevel", miterLimit: 8 })
	})

	it("maps square and flat caps, miter joins and clamps the miter limit", () => {
		const cases: [Partial<Stroke>, { lineCap: string; lineJoin: string; miterLimit: number }][] = [
			[
				{ cap: "square", join: "miter", miterLimit: 0.5 },
				{ lineCap: "square", lineJoin: "miter", miterLimit: 1 }
			],
			[
				{ cap: "flat", join: "round", miterLimit: 250 },
				{ lineCap: "butt", lineJoin: "round", miterLimit: 100 }
			],
			[
				{ cap: "round", join: "miter", miterLimit: Number.NaN },
				{ lineCap: "round", lineJoin: "miter", miterLimit: 8 }
			]
		]

		for (const [line, expected] of cases) {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, shape(undefined, { stroke: { ...LINE, ...line } }), [1, 0, 0, 1, 0, 0], NO_IMAGES)

			expect(ctx.ops("stroke")[0]).toMatchObject(expected)
		}
	})

	it("draws a straight line's inner bands on its right-hand side alone", () => {
		const list = new DrawingList()

		list.width = 200
		list.height = 100

		const stroke = list.stroke({
			...LINE,
			width: 8,
			dash: "solid",
			compound: "thickThin",
			paint: list.paint({ kind: "solid", color: rgba("FF0000") })
		})

		list.moveTo(10, 20)
		list.lineTo(110, 20)
		list.addItem(ItemKind.PATH, IDENTITY, 10, 20, 100, 0, 0, 0, -1, stroke, -1, -1, 0, 0)

		const ctx = new RecordingCanvas()
		const surfaces = recordingSurfaces()

		paintDrawingCanvas(ctx, dataOf(list), IDENTITY, { ...NO_IMAGES, surface: surfaces.surface })

		const calls = surfaces.made[0]?.calls ?? []
		const clip = calls.findIndex(call => call.op === "clip")
		const side = calls.slice(calls.map(call => call.op).lastIndexOf("beginPath", clip) + 1, clip)

		// The strip under the line, cleared; then the inner bands stroked along the line itself.
		expect(side.map(call => call.op)).toEqual(["moveTo", "lineTo", "lineTo", "lineTo", "closePath"])
		expect(side.slice(0, 4).map(call => call.args[1])).toEqual([20, 20, 28, 28])
		expect(calls[clip + 1]).toMatchObject({ op: "fill", composite: "destination-out" })
		expect(calls.slice(clip + 2).map(call => [call.op, ...call.args])).toEqual([
			["beginPath"],
			["moveTo", 10, 20],
			["lineTo", 110, 20],
			["stroke"],
			["stroke"],
			["stroke"]
		])
	})

	it("casts a shadow offset and blurred in drawing space", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, shape({ kind: "solid", color: rgba("FFFFFF") }, { shadow: true }), [2, 0, 0, 2, 0, 0], NO_IMAGES)

		expect(ctx.ops("fill")[0]?.shadow).toEqual(["#00000080", 8, 6, 4])
	})

	it("casts a scaled shadow from a far-off silhouette through the shadow's own transform", () => {
		const plain = shape({ kind: "solid", color: rgba("FFFFFF") }, { shadow: true })
		const [shadow] = plain.shadows
		const ctx = new RecordingCanvas()

		expect(shadow).toBeDefined()

		// Squashed to half height toward the box's bottom edge.
		paintDrawingCanvas(
			ctx,
			{ ...plain, shadows: shadow === undefined ? [] : [{ ...shadow, matrix: [1, 0, 0, 0.5, 0, 25] }] },
			[2, 0, 0, 2, 0, 0],
			NO_IMAGES
		)

		const [silhouette, item] = ctx.ops("fill")
		// Just past its right edge (device x 200, a pixel of antialiasing) to the left of the canvas, carried back by
		// the shadow's offset (device px).
		const away = 201

		expect(silhouette?.transform).toEqual([2, 0, 0, 1, -away, 50])
		expect(silhouette?.shadow).toEqual(["#00000080", 8, 2 * 3 + away, 4])
		expect(item?.transform).toEqual([2, 0, 0, 2, 0, 0])
		expect(item?.shadow[2]).toBe(0)
		expect(item?.shadow[3]).toBe(0)
		expect(ctx.depth).toBe(0)
	})

	it("casts one shadow under a filled and outlined shape, none of its outline's on its fill", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			shape({ kind: "solid", color: rgba("FFFFFF") }, { shadow: true, stroke: LINE }),
			[2, 0, 0, 2, 0, 0],
			NO_IMAGES
		)

		const drawn = ctx.calls.filter(call => call.op === "fill" || call.op === "stroke")

		// The silhouette's fill and outline, far left of the canvas, then the item's own without a shadow.
		expect(drawn.map(call => [call.op, call.shadow[0]])).toEqual([
			["fill", "#00000080"],
			["stroke", "#00000080"],
			["fill", NO_SHADOW],
			["stroke", NO_SHADOW]
		])

		const away = -(drawn[0]?.transform[4] ?? 0)

		expect(away).toBeGreaterThan(200)
		expect(drawn[0]?.shadow).toEqual(["#00000080", 8, away + 6, 4])
		expect(drawn[2]?.transform).toEqual([2, 0, 0, 2, 0, 0])
	})

	it("casts an inset or compound outline's shadow from the outline itself, not from one pen across it", () => {
		for (const line of [
			{ ...LINE, dash: "solid", inset: true },
			{ ...LINE, dash: "solid", compound: "dbl" }
		] as const) {
			const ctx = new RecordingCanvas()
			const surfaces = recordingSurfaces()

			paintDrawingCanvas(ctx, shape({ kind: "solid", color: rgba("FFFFFF") }, { shadow: true, stroke: line }), [2, 0, 0, 2, 0, 0], {
				...NO_IMAGES,
				surface: surfaces.surface
			})

			const drawn = ctx.calls.filter(call => ["fill", "stroke", "drawImage"].includes(call.op))
			const [fill, outline, , own] = drawn

			// Each outline is placed from the scratch canvas it is masked on: the shadow's left of the canvas, beside its fill.
			expect(drawn.map(call => [call.op, call.shadow[0]])).toEqual([
				["fill", "#00000080"],
				["drawImage", "#00000080"],
				["fill", NO_SHADOW],
				["drawImage", NO_SHADOW]
			])

			const away = -(fill?.transform[4] ?? 0)

			expect(outline?.shadow).toEqual(fill?.shadow)
			expect(Number(outline?.args[5])).toBeCloseTo(Number(own?.args[5]) - away, 6)
			expect(Number(outline?.args[5]) + Number(outline?.args[7])).toBeLessThanOrEqual(0)
		}
	})

	it("keeps the direct shadow of a shape with only an outline, or a fill with no colour", () => {
		for (const fill of [undefined, { kind: "solid", color: rgba("FFFFFF", 0) } as const]) {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, shape(fill, { shadow: true, stroke: LINE }), [2, 0, 0, 2, 0, 0], NO_IMAGES)

			expect(ctx.ops("fill")).toHaveLength(0)
			expect(ctx.ops("stroke").map(call => call.shadow)).toEqual([["#00000080", 8, 6, 4]])
		}
	})

	it("casts the shadow of a fill it clips to the path outside that clip", () => {
		const ctx = new RecordingCanvas()
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FFFFFF"), rgba("000000")]) }

		paintDrawingCanvas(
			ctx,
			shape({ kind: "path", shape: "circle", stops, focus: { left: 0.5, top: 0.5, right: 0.5, bottom: 0.5 } }, { shadow: true }),
			[1, 0, 0, 1, 0, 0],
			NO_IMAGES
		)

		const [cast] = ctx.ops("fill")
		const [area] = ctx.ops("fillRect")

		expect(cast?.shadow[0]).toBe("#00000080")
		expect(cast?.clips).toBe(0)
		expect(cast?.transform[4]).toBeLessThan(-100)
		expect(area?.clips).toBe(1)
		expect(area?.shadow[0]).toBe(NO_SHADOW)
	})

	it("casts a shaped shadow's silhouette left of the canvas wherever the drawing is placed on it", () => {
		// A layer's drawing is only its shape's box, placed far right on the slide by the layer matrix.
		const plain = shape({ kind: "solid", color: rgba("FFFFFF") }, { shadow: true, stroke: { ...LINE, width: 4 } })
		const [shadow] = plain.shadows
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			{ ...plain, shadows: shadow === undefined ? [] : [{ ...shadow, matrix: [1, 0, 0, 0.5, 0, 25] }] },
			[2, 0, 0, 2, 1400, 0],
			NO_IMAGES
		)

		const [silhouette] = ctx.ops("fill")
		const [outline] = ctx.ops("stroke")
		const m = silhouette?.transform ?? []
		// The rectangle's right edge plus the outline's widest reach (device px).
		const right = (m[0] ?? 0) * 100 + (m[4] ?? 0) + 4 * 2 * (outline?.miterLimit ?? 10)

		expect(m[4]).toBeLessThan(1400)
		expect(right).toBeLessThan(0)
		// Carried back exactly onto the drawing's placement plus the shadow's own offset.
		expect((m[4] ?? 0) + (silhouette?.shadow[2] ?? 0)).toBeCloseTo(1400 + 2 * 3, 6)
		expect(ctx.depth).toBe(0)
	})

	it("skips hidden items and hides an item whose clip chain is malformed", () => {
		const list = new DrawingList()
		const [command, coord] = rectangle(list, 0, 0, 10, 10)
		const fill = list.paint({ kind: "solid", color: rgba("000000") })

		list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 10, 10, command, coord, fill, -1, -1, -1, ItemFlag.HIDDEN, 0, 5)
		list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 10, 10, command, coord, fill, -1, -1, -1, 0, 0, 5)

		const data = dataOf(list)
		const broken: DrawingData = {
			...data,
			clips: [{ matrix: [...IDENTITY], firstCommand: 0, commandCount: 5, firstCoord: 0, evenOdd: false, parent: 7 }],
			itemClips: new Int32Array([-1, 0])
		}
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, broken, [1, 0, 0, 1, 0, 0], NO_IMAGES)
		expect(ctx.ops("fill")).toHaveLength(0)

		const shown = new RecordingCanvas()

		paintDrawingCanvas(shown, data, [1, 0, 0, 1, 0, 0], NO_IMAGES)
		expect(shown.ops("fill")).toHaveLength(1)
	})

	it("cuts a subtracted clip out of the plane with the even-odd rule", () => {
		const list = new DrawingList()
		const [outerCommand, outerCoord] = rectangle(list, 0, 0, 100, 100)
		const outer = list.clip(IDENTITY, outerCommand, outerCoord, false, -1, 5)
		const [innerCommand, innerCoord] = rectangle(list, 25, 25, 50, 50)
		const inner = list.clip(IDENTITY, innerCommand, innerCoord, false, -1, 5)
		const region = list.clip(IDENTITY, 0, 0, false, -1, 0, { add: [outer], subtract: [inner] })
		const [command, coord] = rectangle(list, 0, 0, 100, 100)
		const item = list.addItem(
			ItemKind.PATH,
			IDENTITY,
			0,
			0,
			100,
			100,
			command,
			coord,
			list.paint({ kind: "solid", color: rgba("00FF00") }),
			-1,
			-1,
			-1,
			0,
			0
		)

		list.setItemClip(item, region)

		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, dataOf(list), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		expect(ctx.ops("clip").map(call => call.args[0])).toEqual(["nonzero", "evenodd"])
		expect(ctx.ops("fill")).toHaveLength(1)
	})

	// The clips (rule, the rectangles' first points) an item under the clip `made` returns is drawn in, and its fills.
	function clipped(make: (list: DrawingList) => number): { clips: unknown[]; fills: number } {
		const list = new DrawingList()

		list.width = 100
		list.height = 100

		const region = make(list)
		const [command, coord] = rectangle(list, 0, 0, 100, 100)
		const fill = list.paint({ kind: "solid", color: rgba("00FF00") })

		list.setItemClip(list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 100, 100, command, coord, fill, -1, -1, -1, 0, 0), region)

		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, dataOf(list), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		const clips: unknown[] = []
		let points: unknown[] = []

		for (const call of ctx.calls) {
			if (call.op === "beginPath") points = []
			else if (call.op === "moveTo") points.push(call.args)
			else if (call.op === "rect") points.push(call.args)
			else if (call.op === "clip") clips.push([call.args[0], ...points])
		}

		return { clips, fills: ctx.ops("fill").length }
	}

	const plane = [-6400, -6400, 12800, 12800]
	const box = (list: DrawingList, at: number, parent = -1): number => {
		const [command, coord] = rectangle(list, at, at, 10, 10)

		return list.clip(IDENTITY, command, coord, false, parent, 5)
	}
	const region = (list: DrawingList, add: number[], subtract: number[], parent = -1): number =>
		list.clip(IDENTITY, 0, 0, false, parent, 0, { add, subtract })

	it("cuts every rectangle out of a region that is itself a difference", () => {
		const { clips, fills } = clipped(list => {
			const inner = region(list, [box(list, 1)], [box(list, 2)])

			return region(list, [inner], [box(list, 3)])
		})

		expect(clips).toEqual([
			["nonzero", [1, 1]],
			["evenodd", plane, [2, 2]],
			["evenodd", plane, [3, 3]]
		])
		expect(fills).toBe(1)
	})

	it("intersects a region's added clip with that clip's parents, one they share with the region once", () => {
		expect(
			clipped(list => {
				const frame = box(list, 1)

				return region(list, [box(list, 3, box(list, 2, frame))], [box(list, 4, frame)], frame)
			}).clips
		).toEqual([
			["nonzero", [1, 1]],
			["nonzero", [2, 2]],
			["nonzero", [3, 3]],
			["evenodd", plane, [4, 4]]
		])
	})

	it("leaves the opacity of a region's members out of it", () => {
		const list = new DrawingList()
		const [memberCommand, memberCoord] = rectangle(list, 0, 0, 10, 10)
		const member = list.clip(IDENTITY, memberCommand, memberCoord, false, -1, 5, { opacity: 0.5 })
		const outer = list.clip(IDENTITY, 0, 0, false, -1, 0, { add: [member], subtract: [], opacity: 0.25 })
		const [command, coord] = rectangle(list, 0, 0, 100, 100)
		const fill = list.paint({ kind: "solid", color: rgba("00FF00") })

		list.setItemClip(list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 100, 100, command, coord, fill, -1, -1, -1, 0, 0), outer)

		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, dataOf(list), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		expect(ctx.ops("fill")[0]?.alpha).toBe(0.25)
	})

	it("hides what a region whose added clip is malformed or missing clips", () => {
		const list = new DrawingList()
		const [command, coord] = rectangle(list, 0, 0, 10, 10)
		const fill = list.paint({ kind: "solid", color: rgba("000000") })

		list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 10, 10, command, coord, fill, -1, -1, -1, 0, 0, 5)

		const plain = { matrix: [...IDENTITY], firstCommand: 0, commandCount: 5, firstCoord: 0, evenOdd: false }

		for (const clips of [
			[
				{ ...plain, parent: 9 },
				{ ...plain, parent: -1, add: [0] }
			],
			[
				{ ...plain, parent: -1 },
				{ ...plain, parent: -1, add: [1] }
			]
		]) {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, { ...dataOf(list), clips, itemClips: new Int32Array([1]) }, [1, 0, 0, 1, 0, 0], NO_IMAGES)

			expect(ctx.ops("fill")).toHaveLength(0)
			expect(ctx.depth).toBe(0)
		}
	})

	it("bounds the clips regions nested in each other's members and parents add up to", () => {
		const list = new DrawingList()
		let first = box(list, 1)
		let second = region(list, [first], [])

		// Each region's member and parent are the two before it.
		for (let k = 0; k < 60; k++) [first, second] = [second, region(list, [first], [], second)]

		const last = second
		const [command, coord] = rectangle(list, 0, 0, 10, 10)
		const fill = list.paint({ kind: "solid", color: rgba("000000") })

		list.setItemClip(list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 10, 10, command, coord, fill, -1, -1, -1, 0, 0), last)

		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, dataOf(list), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		expect(ctx.ops("clip").length).toBeLessThan(100)
		expect(ctx.ops("fill")).toHaveLength(1)
	})
})

describe("canvas painter: pictures", () => {
	const image = (overrides: Partial<DrawingImage> = {}): DrawingImage => ({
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
	})

	function pictureData(picture: DrawingImage, options: { shadow?: boolean; clipped?: boolean } = {}): DrawingData {
		const list = new DrawingList()

		list.width = 200
		list.height = 100

		const shadow = options.shadow === true ? list.shadow({ color: rgba("000000", 0.5), blur: 4, dx: 3, dy: 2, sx: 1, sy: 1 }) : -1
		const [command, coord] = options.clipped === true ? rectangle(list, 0, 0, 200, 100) : [list.commandCount, list.coordCount]
		const count = options.clipped === true ? 5 : 0

		list.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 200, 100, command, coord, -1, -1, list.image(picture), shadow, 0, 0, count)

		return dataOf(list)
	}

	const decoded: RecordedImage = { width: 400, height: 200, name: "bitmap" }

	it("draws only the cropped source rectangle", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			pictureData(image({ crop: { left: 0.25, top: 0, right: 0.25, bottom: 0.5 }, alpha: 0.5 })),
			[1, 0, 0, 1, 0, 0],
			{
				image: () => decoded
			}
		)

		const draw = ctx.ops("drawImage")[0]

		expect(draw?.args).toEqual(["bitmap", 100, 0, 200, 100, 0, 0, 200, 100])
		expect(draw?.alpha).toBe(0.5)
	})

	it("pads a negative crop inside a clip to the box", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, pictureData(image({ crop: { left: -0.5, top: 0, right: -0.5, bottom: 0 } })), [1, 0, 0, 1, 0, 0], {
			image: () => decoded
		})

		expect(ctx.ops("clip")).toHaveLength(1)
		expect(ctx.ops("drawImage")[0]?.args).toEqual(["bitmap", 50, 0, 100, 100])
	})

	it("casts the shadow of a picture it clips outside that clip, at the picture's opacity", () => {
		const outline = new RecordingCanvas()

		paintDrawingCanvas(outline, pictureData(image({ format: "jpeg", alpha: 0.5 }), { shadow: true, clipped: true }), IDENTITY, {
			image: () => decoded,
			surface: recordingSurfaces().surface
		})

		const [cast] = outline.ops("fill")
		const [own] = outline.ops("drawImage")

		expect(cast).toMatchObject({ clips: 0, alpha: 0.5 })
		expect(cast?.shadow[0]).toBe("#00000080")
		expect(cast?.transform[4]).toBeLessThan(-200)
		expect(own).toMatchObject({ clips: 1, alpha: 0.5 })
		expect(own?.shadow[0]).toBe(NO_SHADOW)
	})

	it("casts the shadow of a padded picture from the part of it in its box, none from the padding", () => {
		const cast = (crop: DrawingImage["crop"]): unknown => {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, pictureData(image({ crop }), { shadow: true }), IDENTITY, { image: () => decoded })

			const [shadow, own] = ctx.ops("drawImage")

			expect(ctx.ops("drawImage")).toHaveLength(2)
			expect(ctx.ops("fillRect")).toHaveLength(0)
			expect(shadow).toMatchObject({ clips: 0 })
			expect(shadow?.shadow[0]).toBe("#00000080")
			expect(shadow?.transform[4]).toBeLessThan(-199)
			expect(own?.shadow[0]).toBe(NO_SHADOW)

			return shadow?.args
		}

		expect(cast({ left: -0.5, top: 0, right: -0.5, bottom: 0 })).toEqual(["bitmap", 0, 0, 400, 200, 50, 0, 100, 100])
		// Padded on the left, cropped on the right: a box of the source's -0.5..0.5.
		expect(cast({ left: -0.5, top: 0, right: 0.5, bottom: 0 })).toEqual(["bitmap", 0, 0, 200, 200, 100, 0, 100, 100])
	})

	it("casts the shadow of a picture in a shape from the picture, whose transparency casts none", () => {
		const ctx = new RecordingCanvas()
		const surfaces = recordingSurfaces()

		paintDrawingCanvas(ctx, pictureData(image({ alpha: 0.5 }), { shadow: true, clipped: true }), IDENTITY, {
			image: () => decoded,
			surface: surfaces.surface
		})

		const [cast, own] = ctx.ops("drawImage")

		// The clipped picture on a scratch layer, which is placed left of the canvas with the shadow.
		expect(surfaces.made[0]?.ops("drawImage").map(call => [call.args[0], call.clips, call.alpha])).toEqual([["bitmap", 1, 0.5]])
		expect(ctx.ops("fill")).toHaveLength(0)
		expect(cast).toMatchObject({ clips: 0, alpha: 1 })
		expect(cast?.args[0]).toBe("surface0")
		expect((cast?.args[5] as number) + (cast?.args[7] as number)).toBeLessThanOrEqual(0)
		expect(cast?.shadow[0]).toBe("#00000080")
		expect(own).toMatchObject({ clips: 1, alpha: 0.5 })
		expect(own?.args[0]).toBe("bitmap")
		expect(own?.shadow[0]).toBe(NO_SHADOW)
	})

	it("casts the shadow of a picture or see-through gradient fill from what it paints, its outline with it", () => {
		const stops = { offsets: new Float32Array([0, 1]), colors: new Uint32Array([rgba("FFFFFF"), rgba("000000", 0)]) }
		const focus = { left: 0.5, top: 0.5, right: 0.5, bottom: 0.5 }

		for (const kind of ["image", "path"] as const) {
			const list = new DrawingList()

			list.width = 200
			list.height = 100

			const [command, coord] = rectangle(list, 0, 0, 200, 100)
			const fill = list.paint(
				kind === "path"
					? { kind, shape: "circle", stops, focus }
					: { kind, image: list.image(image()), stretch: undefined, tile: undefined }
			)
			const shadow = list.shadow({ color: rgba("000000", 0.5), blur: 4, dx: 3, dy: 2, sx: 1, sy: 1 })
			const stroke = list.stroke({ ...LINE, paint: list.paint({ kind: "solid", color: rgba("FF0000") }) })

			list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 200, 100, command, coord, fill, stroke, -1, shadow, 0, 0)

			const ctx = new RecordingCanvas()
			const surfaces = recordingSurfaces()

			paintDrawingCanvas(ctx, dataOf(list), IDENTITY, { image: () => decoded, surface: surfaces.surface })

			const shadowed = ctx.calls.filter(
				call => call.op !== "beginPath" && call.shadow[0] === "#00000080" && /^(fill|stroke|draw)/.test(call.op)
			)

			// One shadow, the layer's, of the clipped fill and the outline over it.
			expect(shadowed.map(call => [call.op, call.args[0], call.clips])).toEqual([["drawImage", "surface0", 0]])
			expect(surfaces.made[0]?.ops(kind === "path" ? "fillRect" : "drawImage").map(call => call.clips)).toEqual([1])
			expect(surfaces.made[0]?.ops("stroke").map(call => call.clips)).toEqual([0])
			expect(ctx.ops("stroke")).toHaveLength(1)
			expect(ctx.depth).toBe(0)
		}
	})

	it("casts no shadow from the part of a shape its opaque picture does not reach", () => {
		for (const kind of ["item", "fill"] as const) {
			for (const bottom of [100, 160]) {
				const list = new DrawingList()

				list.width = 200
				list.height = 200

				const [command, coord] = rectangle(list, 0, 0, 200, bottom)
				const picture = list.image(image({ format: "jpeg" }))
				const fill = kind === "fill" ? list.paint({ kind: "image", image: picture, stretch: undefined, tile: undefined }) : -1
				const shadow = list.shadow({ color: rgba("000000", 0.5), blur: 4, dx: 3, dy: 2, sx: 1, sy: 1 })
				const item = kind === "fill" ? ItemKind.PATH : ItemKind.IMAGE

				list.addItem(item, IDENTITY, 0, 0, 200, 100, command, coord, fill, -1, kind === "fill" ? -1 : picture, shadow, 0, 0, 5)

				const ctx = new RecordingCanvas()
				const surfaces = recordingSurfaces()

				paintDrawingCanvas(ctx, dataOf(list), IDENTITY, { image: () => decoded, surface: surfaces.surface })

				const cast = ctx.calls.filter(call => call.shadow[0] === "#00000080" && /^(fill|draw)/.test(call.op))

				// Past the picture's box, the shadow is the drawn picture's; within it, the shape's.
				expect(cast.map(call => call.op)).toEqual([bottom > 100 ? "drawImage" : "fill"])
				expect(surfaces.made.flatMap(made => made.ops("drawImage")).map(call => call.args[0])).toEqual(
					bottom > 100 ? ["bitmap"] : []
				)
			}
		}
	})

	it("casts an unclipped picture's shadow from the picture itself, drawn once", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, pictureData(image(), { shadow: true }), IDENTITY, { image: () => decoded })

		expect(ctx.ops("drawImage").map(call => call.shadow)).toEqual([["#00000080", 4, 3, 2]])
	})

	it("draws the placeholder for a picture it cannot show", () => {
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, pictureData(image()), [1, 0, 0, 1, 0, 0], NO_IMAGES)

		expect(ctx.ops("fillRect")[0]?.fill).toBe("#f1f1f1")
		expect(ctx.ops("stroke")).toHaveLength(1)
	})

	it("recolours a picture in bounded bands on a scratch canvas", () => {
		const ctx = new RecordingCanvas()
		const surfaces = recordingSurfaces()
		const tall: RecordedImage = { width: 10, height: 300, name: "tall" }

		// Drawn 3x tall, so all 300 decoded rows show.
		paintDrawingCanvas(ctx, pictureData(image({ grayscale: true })), [1, 0, 0, 3, 0, 0], {
			image: () => tall,
			surface: surfaces.surface
		})

		const scratch = surfaces.made[0]

		expect(scratch?.ops("getImageData").map(call => call.args[3])).toEqual([128, 128, 44])
		expect(ctx.ops("drawImage")[0]?.args[0]).toBe("surface0")
	})

	it("recolours a picture once per paint context, at the pixels it is drawn at", () => {
		const surfaces = recordingSurfaces()
		const grey = pictureData(image({ grayscale: true }))
		let current: RecordedImage = decoded
		const context = { image: (): RecordedImage => current, surface: surfaces.surface }
		const paint = (matrix: readonly number[]): RecordingCanvas => {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, grey, matrix, context)

			return ctx
		}

		// A 400x200 decode drawn at 200x100 device pixels is recoloured at 200x100.
		expect(paint([1, 0, 0, 1, 0, 0]).ops("drawImage")[0]?.args[0]).toBe("surface0")
		expect([surfaces.made[0]?.width, surfaces.made[0]?.height]).toEqual([200, 100])

		// Painted again (an effect copy, the next thumbnail) or smaller: the same recoloured canvas, nothing redone.
		expect(paint([1, 0, 0, 1, -5000, 0]).ops("drawImage")[0]?.args[0]).toBe("surface0")
		expect(paint([0.5, 0, 0, 0.5, 0, 0]).ops("drawImage")[0]?.args[0]).toBe("surface0")
		expect(surfaces.made).toHaveLength(1)
		expect(surfaces.made[0]?.ops("getImageData")).toHaveLength(1)

		// Shown larger: recoloured again, at most at the decode's own size.
		expect(paint([4, 0, 0, 4, 0, 0]).ops("drawImage")[0]?.args[0]).toBe("surface1")
		expect([surfaces.made[1]?.width, surfaces.made[1]?.height]).toEqual([400, 200])

		// Another decode of it (a release and decode again): recoloured from that one.
		current = { width: 400, height: 200, name: "again" }
		expect(paint([1, 0, 0, 1, 0, 0]).ops("drawImage")[0]?.args[0]).toBe("surface2")
		expect(surfaces.made[2]?.ops("drawImage")[0]?.args[0]).toBe("again")

		// Another context recolours for itself.
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, grey, [1, 0, 0, 1, 0, 0], { image: () => current, surface: surfaces.surface })
		expect(ctx.ops("drawImage")[0]?.args[0]).toBe("surface3")
	})

	it("reuses a recoloured picture the scratch budget cut below what it shows", () => {
		const surfaces = recordingSurfaces()
		const huge: RecordedImage = { width: 4096, height: 4096, name: "huge" }
		const context = { image: (): RecordedImage => huge, surface: surfaces.surface }
		const grey = pictureData(image({ grayscale: true }))
		const paint = (): unknown => {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(ctx, grey, [30, 0, 0, 30, 0, 0], context)

			return ctx.ops("drawImage")[0]?.args[0]
		}

		// Shown at 6000x3000, held to the decode's 4096 wide, then to the pixel budget.
		expect(paint()).toBe("surface0")
		expect(surfaces.made[0]?.width).toBeLessThan(4096)
		expect((surfaces.made[0]?.width ?? 0) * (surfaces.made[0]?.height ?? 0)).toBeLessThanOrEqual(4096 * 2048)

		// The same paint again: the capped canvas, no new surface.
		expect(paint()).toBe("surface0")
		expect(surfaces.made).toHaveLength(1)
	})

	it("applies grey, contrast, bi-level, duotone and colour change as the SVG filter chain does", () => {
		const pixel = (overrides: Partial<DrawingImage>, rgb: readonly number[]): number[] => {
			const data = new Uint8ClampedArray([...rgb, 255])

			recolorPixels(data, image(overrides))

			return [...data]
		}

		expect(pixel({ grayscale: true }, [255, 0, 0])).toEqual([54, 54, 54, 255])
		expect(pixel({ biLevel: 0.5 }, [200, 200, 200])).toEqual([255, 255, 255, 255])
		expect(pixel({ biLevel: 0.5 }, [60, 60, 60])).toEqual([0, 0, 0, 255])
		expect(pixel({ duotone: [rgba("000000"), rgba("FF0000")] }, [255, 255, 255])).toEqual([255, 0, 0, 255])
		expect(pixel({ contrast: 0.5 }, [191, 128, 64])).toEqual([255, 129, 0, 255])
		expect(pixel({ colorChange: [rgba("00FF00"), rgba("0000FF", 0)] }, [0, 255, 0])).toEqual([0, 0, 255, 0])
	})

	it("draws an implicit tile stretched in the plane its matrix places", () => {
		const paint = (tile: ImageTile): RecordingCanvas => {
			const ctx = new RecordingCanvas()
			const list = new DrawingList()

			list.width = 100
			list.height = 50

			const fill = list.paint({ kind: "image", image: list.image(image()), stretch: undefined, tile })
			const [command, coord] = rectangle(list, 0, 0, 100, 50)

			list.addItem(ItemKind.PATH, [2, 0, 0, 2, 10, 0], 0, 0, 100, 50, command, coord, fill, -1, -1, -1, 0, 0)
			paintDrawingCanvas(ctx, dataOf(list), [1, 0, 0, 1, 0, 0], { image: () => decoded })

			return ctx
		}
		const tile: ImageTile = { tx: 0, ty: 0, sx: 1, sy: 1, flip: "none", align: "tl" }
		// Turned back 90 degrees about the box's centre (50, 25).
		const plane = [0, -1, 1, 0, 25, 75]

		expect(paint(tile).ops("drawImage")[0]?.transform).toEqual([2, 0, 0, 2, 10, 0])

		const turned = paint({ ...tile, matrix: plane }).ops("drawImage")[0]

		expect(turned?.args).toEqual(["bitmap", 0, 0, 100, 50])
		expect(turned?.transform).toEqual(multiply([2, 0, 0, 2, 10, 0], plane))
	})

	it("lists the pictures to decode once each, hidden items skipped", () => {
		const list = new DrawingList()
		const picture = image()
		const ref = list.image(picture)

		list.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 10, 10, 0, 0, -1, -1, ref, -1, 0, 0, 0)
		list.addItem(
			ItemKind.IMAGE,
			IDENTITY,
			0,
			0,
			10,
			10,
			0,
			0,
			-1,
			-1,
			list.image(image({ partName: "/hidden.png" })),
			-1,
			ItemFlag.HIDDEN,
			0,
			0
		)

		const [command, coord] = rectangle(list, 0, 0, 10, 10)

		list.addItem(
			ItemKind.PATH,
			IDENTITY,
			0,
			0,
			10,
			10,
			command,
			coord,
			list.paint({ kind: "image", image: ref, stretch: undefined, tile: undefined }),
			-1,
			-1,
			-1,
			0,
			0
		)

		expect(canvasDrawingImages(dataOf(list)).map(found => found.partName)).toEqual(["/ppt/media/image1.png"])
	})
})

describe("canvas painter: text pages", () => {
	it("draws each fragment on its baseline in its style's font and colour", () => {
		const ctx = new RecordingCanvas()

		paintTextPageCanvas(ctx, fixtureTextPage(["Title", "Body"]), [1, 0, 0, 1, 40, 20])

		const texts = ctx.ops("fillText")

		expect(texts.map(call => call.args)).toEqual([
			["Title", 0, 18],
			["Body", 0, 42]
		])
		expect(texts[0]?.font).toBe('400 20px "fo-carlito", sans-serif')
		expect(texts[0]?.fill).toBe("#1F2937")
		expect(texts[0]?.transform).toEqual([1, 0, 0, 1, 40, 20])
	})

	it("draws small capitals in the smaller face with the combining marks on them", () => {
		const ctx = new RecordingCanvas()
		const page = fixtureTextPage(["Cafe\u0301s"])

		page.page.fragmentInts[FragmentInt.INFO] = FragmentKind.TEXT | FragmentFlag.SMALL_CAPS
		paintTextPageCanvas(ctx, page, [1, 0, 0, 1, 0, 0])

		expect(ctx.ops("fillText").map(call => [call.args[0], call.font])).toEqual([
			["C", '400 20px "fo-carlito", sans-serif'],
			["AFE\u0301S", '400 14px "fo-carlito", sans-serif']
		])
	})

	it("draws the optional paint fields as the DOM painter does: a gradient across the span, outline and glow", () => {
		const ctx = new RecordingCanvas()

		paintTextPageCanvas(ctx, fixtureTextPage(["Decorated"], { decorated: [0] }), [1, 0, 0, 1, 0, 0])

		const fills = ctx.ops("fillText")
		const glyphs = fills[fills.length - 1]

		// The span's box: the fragment's 81 px by the style's ascent and descent; the paint at 90° runs top to bottom.
		expect(glyphs?.fill).toBeInstanceOf(RecordedGradient)
		expect((glyphs?.fill as RecordedGradient).args.map(value => Math.round(value * 1000) / 1000 + 0)).toEqual([40.5, 0, 40.5, 24])
		// A painted style's alpha is its stops' (as the DOM painter applies alpha only to a colour).
		expect(glyphs?.alpha).toBe(1)

		// The glow: two shadows (its radius and half of it) of copies drawn far off the page, then the glyphs.
		const glows = fills.slice(0, 2)

		expect(glows.map(call => call.shadow[1])).toEqual([4, 2])
		expect(glows.map(call => call.shadow[0])).toEqual(["#ffc00099", "#ffc00099"])
		// Each copy moved left of the canvas in device px, carried back by its shadow's offset onto the glyphs.
		expect(
			glows.every(
				call =>
					call.args[1] === glyphs?.args[1] &&
					(call.transform[4] ?? 0) + (call.shadow[2] as number) === glyphs?.transform[4] &&
					(call.transform[4] ?? 0) < (glyphs?.transform[4] ?? 0)
			)
		).toBe(true)

		const outline = ctx.ops("strokeText")

		expect(outline).toHaveLength(1)
		expect(outline[0]?.stroke).toBe("#1f2937ff")
		expect(outline[0]?.dash).toEqual([])
	})

	it("places shadows and reflections of a width-scaled fragment under its scale", () => {
		const ctx = new RecordingCanvas()
		const page = fixtureTextPage(["Decorated"], { decorated: [0] })
		const [plain, decorated] = page.styles

		if (plain === undefined || decorated === undefined) throw new Error("fixture")

		const base = [2, 0, 0, 2, 10, 5] as const

		paintTextPageCanvas(
			ctx,
			{
				...page,
				styles: [plain, { ...decorated, scaleX: 0.8 }],
				textEffects: [
					[
						{ kind: "outerShadow", color: rgba("000000", 0.5), blur: 2, dx: 3, dy: 2 },
						{ kind: "reflection", startAlpha: 0.5, endPos: 1, distance: 0 }
					]
				]
			},
			base
		)

		const fills = ctx.ops("fillText")
		const shadow = fills[0]
		// The fragment at x 0 scaled about it: the base times [0.8, 0, 0, 1, 0, 0].
		const placed = [1.6, 0, 0, 2, 10, 5] as const

		// The copy: under the placed transform moved `away` device px left, the glyphs at their own origin.
		const away = placed[4] - (shadow?.transform[4] ?? 0)

		expect(shadow?.transform).toEqual([1.6, 0, 0, 2, placed[4] - away, 5])
		expect(away).toBeGreaterThan(0)

		const x = (shadow?.args[1] as number) ?? 0

		expect(x).toBe(0)
		expect(shadow?.shadow[2]).toBeCloseTo(away + base[0] * 3 + base[2] * 2, 9)
		expect(shadow?.shadow[3]).toBeCloseTo(base[1] * 3 + base[3] * 2, 9)
		// Where the shadow lands: the glyphs' device origin moved by the shadow's offset in drawing space.
		expect(placed[0] * x + placed[4] - away + (shadow?.shadow[2] ?? 0)).toBeCloseTo(base[4] + base[0] * 3, 9)

		const mirrored = fills.filter(call => (call.transform[3] ?? 0) < 0)

		expect(mirrored.length).toBeGreaterThan(0)
		expect(mirrored.every(call => call.transform[0] === 1.6 && call.transform[3] === -2)).toBe(true)
	})

	it("spaces characters itself where the context has no letterSpacing", () => {
		const ctx = new RecordingCanvas(0, 0, "canvas", false)
		const page = fixtureTextPage(["ab"])
		const fragmentFloats = new Float32Array(page.page.fragmentFloats)

		fragmentFloats[3] = 2

		paintTextPageCanvas(ctx, { ...page, page: { ...page.page, fragmentFloats } }, [1, 0, 0, 1, 0, 0])

		expect(ctx.ops("fillText").map(call => call.args)).toEqual([
			["a", 0, 18],
			["b", 11, 18]
		])
	})

	it("draws a run its layout did not kern without kerning", () => {
		const page = fixtureTextPage(["Kerned"])
		const kerning = (value: boolean): (string | undefined)[] => {
			const ctx = new RecordingCanvas()

			paintTextPageCanvas(ctx, { ...page, styles: page.styles.map(style => ({ ...style, kerning: value })) }, IDENTITY)

			return ctx.ops("fillText").map(call => call.kerning)
		}

		expect(kerning(false)).toEqual(["none"])
		expect(kerning(true)).toEqual(["normal"])
	})

	it("lists the fonts to load before painting", () => {
		expect(canvasTextFonts(fixtureTextPage(["a", "b"], { decorated: [1] }))).toEqual([
			'400 20px "fo-carlito", sans-serif',
			'400 14px "fo-carlito", sans-serif',
			'700 20px "fo-carlito", sans-serif'
		])
	})

	it("falls back to a plain font for one that is not the engine's", () => {
		const ctx = new RecordingCanvas()
		const page = fixtureTextPage(["x"])
		const style = page.styles[0]

		if (style === undefined) throw new Error("fixture")

		paintTextPageCanvas(ctx, { ...page, styles: [{ ...style, font: "20px url(x)" }] }, [1, 0, 0, 1, 0, 0])

		expect(ctx.ops("fillText")[0]?.font).toBe("400 16px serif")
	})
})

describe("canvas painter: drawing text", () => {
	const glyphRun: TextRun = {
		text: "ABC",
		size: 12,
		bold: false,
		italic: false,
		underline: "none",
		strike: "noStrike",
		color: rgba("808080"),
		font: "Arial",
		baseline: 0,
		caps: "none",
		spacing: 0,
		lineBreak: false
	}

	function textData(make: (list: DrawingList) => DrawingText, width = 100, height = 50): DrawingData {
		const list = new DrawingList()

		list.width = 100
		list.height = 50

		const text = list.text(make(list))

		list.addItem(ItemKind.TEXT, IDENTITY, 0, 0, width, height, 0, 0, -1, -1, text, -1, 0, 0)

		return dataOf(list)
	}

	it("fills text painted with a picture in the run's own colour, in a flat box too", () => {
		const texture = (list: DrawingList): number =>
			list.paint({
				kind: "image",
				image: list.image({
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
					colorChange: null
				}),
				stretch: undefined,
				tile: undefined
			})

		for (const [width, height] of [
			[100, 50],
			[0, 0]
		] as const) {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(
				ctx,
				textData(list => ({ kind: "glyphs", run: glyphRun, positions: null, anchor: "start", fill: texture(list) }), width, height),
				IDENTITY,
				NO_IMAGES
			)

			expect(ctx.ops("fillText").map(call => [call.args[0], call.fill])).toEqual([["ABC", "#808080ff"]])
		}
	})

	it("draws each piece of rich text the way it reads, from its left edge", () => {
		const paragraph: TextParagraph = {
			align: "r",
			level: 0,
			marginLeft: 0,
			indent: 0,
			lineSpacing: 0,
			spaceBefore: 0,
			spaceAfter: 0,
			rtl: true,
			bullet: "",
			bulletFont: "",
			runs: [{ ...glyphRun, text: "abc \u05d0\u05d1\u05d2" }],
			endSize: 12
		}
		const ctx = new RecordingCanvas()

		paintDrawingCanvas(
			ctx,
			textData(() => ({
				kind: "body",
				body: {
					vertical: "horz",
					anchor: "t",
					anchorCenter: false,
					insets: { left: 0, top: 0, right: 0, bottom: 0 },
					wrap: true,
					autofit: "none",
					fontScale: 1,
					lineSpacingReduction: 0,
					rotation: 0,
					upright: false,
					columns: 1,
					columnSpacing: 0
				},
				paragraphs: [paragraph]
			})),
			IDENTITY,
			NO_IMAGES
		)

		const texts = ctx.ops("fillText")

		expect(texts.length).toBeGreaterThan(1)
		expect(texts.every(call => call.align === "left")).toBe(true)
		expect(texts.map(call => call.direction)).toEqual(texts.map(call => (/abc/u.test(String(call.args[0])) ? "ltr" : "rtl")))
	})

	it("draws the bars of positioned characters under them, whatever their anchor", () => {
		const positions = new Float32Array([15, 45, 75])
		const width = new RecordingCanvas().measureText("A").width

		for (const [anchor, shift] of [
			["start", 0],
			["middle", width / 2],
			["end", width]
		] as const) {
			const ctx = new RecordingCanvas()

			paintDrawingCanvas(
				ctx,
				textData(() => ({
					kind: "glyphs",
					run: { ...glyphRun, underline: "dbl", strike: "dblStrike" },
					positions,
					anchor
				})),
				IDENTITY,
				NO_IMAGES
			)

			expect(ctx.ops("fillText").map(call => call.args[1])).toEqual([15, 45, 75])
			expect(ctx.ops("fillRect").map(call => [call.args[0], call.args[2]])).toEqual(
				[15, 45, 75].flatMap(x => Array.from({ length: 4 }, () => [x - shift, width]))
			)
		}
	})

	it("sizes underline and strike bars to the measured width where the context spaces letters", () => {
		const run: TextRun = {
			text: "ABCD",
			size: 12,
			bold: false,
			italic: false,
			underline: "sng",
			strike: "sngStrike",
			color: rgba("000000"),
			font: "Arial",
			baseline: 0,
			caps: "none",
			spacing: 3,
			lineBreak: false
		}
		const list = new DrawingList()

		list.width = 100
		list.height = 50
		list.addItem(
			ItemKind.TEXT,
			IDENTITY,
			0,
			0,
			100,
			50,
			0,
			0,
			-1,
			-1,
			list.text({ kind: "glyphs", run, positions: null, anchor: "start" }),
			-1,
			0,
			0
		)

		const ctx = new RecordingCanvas()

		paintDrawingCanvas(ctx, dataOf(list), IDENTITY, NO_IMAGES)

		const measured = ctx.measureText("ABCD").width
		const bars = ctx.ops("fillRect")

		expect(ctx.ops("fillText")[0]?.args[0]).toBe("ABCD")
		expect(bars).toHaveLength(2)
		expect(bars.every(call => call.args[2] === measured)).toBe(true)
	})
})
