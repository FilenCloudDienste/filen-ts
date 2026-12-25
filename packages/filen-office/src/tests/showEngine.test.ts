import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Transition } from "../core/anim/model"
import type { TransitionPatch } from "../core/anim/presets/transitions/patch"
import { compileSource, instantiate } from "../core/anim/timegraph"
import { DrawingList, IDENTITY, ItemKind } from "../core/drawingml/index"
import { bytesSource } from "../core/opc/index"
import { DEFAULT_PRESENTATION_BUDGETS } from "../core/presentation/budget"
import { applyOp } from "../core/presentation/edit/apply"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type Paragraph, type ParaProps, type ShapeNode, type SlideNode } from "../core/presentation/model"
import type { SlideLayer, SlideRender, TextPage } from "../core/presentation/output"
import { layoutBody } from "../core/presentation/text/body"
import { resolveBody } from "../core/presentation/text/resolve"
import { drawingDataOf as compactDrawing, type DrawingData } from "../core/drawingml/data"
import { MeasureCache } from "../core/text/index"
import { SERVICES, type CallContext, type EngineSession } from "../dom/presentation/engine"
import { openOdpCapability } from "../dom/presentation/engine/open/odp"
import { openPptxCapability } from "../dom/presentation/engine/open/pptx"
import {
	drawingExtent,
	layerParents,
	layerScales,
	paragraphPages,
	planRuns,
	planShowLayers,
	showCapability,
	showLayerIndex,
	STATIC_LAYER,
	type PlannedLayer
} from "../dom/presentation/engine/show"
import { FragmentInt, LINE_FLOATS, LINE_INTS, LineFlag, LineFloat, LineInt } from "../core/text/displayList"
import type { LayerPlan, ShowLayer } from "../dom/presentation/protocol"
import { thumbsCapability, thumbsCapabilityOf } from "../dom/presentation/engine/thumbs"
import { presentationTextServices, readPart, renderSlideFor } from "../dom/presentation/engine/view"
import { installPresentationRealm, MAX_CANVAS_SIDE, type RasterCanvas, type RasterImage } from "../dom/presentation/services"
import { TIMING_XML, TimingBuilder } from "./animFixtures"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { HmtxMeasurer, nodeFontAssets, nodeFontHost } from "./layoutFixtures"
import { odpBytes, page } from "./odpFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { context as applyContext } from "./showSettingsFixtures"
import { FakeMeasurer, testFont } from "./textFixtures"

// The worker's side of the show: the layers a slide's timing animates (paragraph ranges split so each target covers
// whole layers, character targets on the whole shape), how they nest, the slide drawn as z-ordered bitmaps (static
// runs between animated shapes, paragraphs apart, the byte budget), and timegraph(): a source the page compiles to the
// same graph the worker checked.

const EMU = 9525
const BUDGETS = DEFAULT_PRESENTATION_BUDGETS.timing

describe("showLayerIndex", () => {
	it("gives each animated shape a whole layer and splits targeted paragraph ranges at every boundary", () => {
		const b = new TimingBuilder()
		const para = (shape: number, start: number, end: number) =>
			b.behavior(
				{
					type: "animEffect",
					common: { target: { kind: "text", shape, unit: "para", start, end }, attrNames: [] },
					transition: "in",
					filter: "fade"
				},
				{ dur: 500 }
			)
		const chars = b.behavior(
			{
				type: "animEffect",
				common: { target: { kind: "text", shape: 9, unit: "char", start: 0, end: 3 }, attrNames: [] },
				filter: "fade"
			},
			{ dur: 500 }
		)
		const timing = b.root([b.mainSeq([b.click([[0, [para(5, 0, 0), para(5, 0, 2), para(5, 4, 4), chars, b.spin(2, "withEffect")]]])])])
		const index = showLayerIndex(timing)

		expect([...index.shapes]).toEqual([2, 5, 5, 5, 5, 9])
		expect(index.ranges).toEqual([
			undefined,
			undefined,
			{ unit: "para", start: 0, end: 0 },
			{ unit: "para", start: 1, end: 2 },
			{ unit: "para", start: 4, end: 4 },
			undefined
		])
	})

	it("has no ranges when nothing is built by paragraph", () => {
		const b = new TimingBuilder()

		expect(showLayerIndex(b.root([b.mainSeq([b.click([[0, [b.flyIn(4, "clickEffect")]]])])]))).toEqual({ shapes: Int32Array.of(4) })
		expect(showLayerIndex(undefined)).toEqual({ shapes: new Int32Array(0) })
	})

	it("nests a paragraph range in its shape and a shape in its nearest animated group", () => {
		const group: ShapeNode = {
			id: 10,
			name: "g",
			hidden: false,
			kind: "grpSp",
			children: [
				{ id: 11, name: "a", hidden: false, kind: "sp" },
				{ id: 12, name: "inner", hidden: false, kind: "grpSp", children: [{ id: 13, name: "b", hidden: false, kind: "sp" }] }
			]
		}
		const layers = {
			shapes: Int32Array.of(10, 13, 13, 20),
			ranges: [undefined, undefined, { unit: "para" as const, start: 0, end: 0 }, undefined]
		}

		expect([...layerParents(layers, [group, { id: 20, name: "c", hidden: false, kind: "sp" }])]).toEqual([-1, 0, 1, -1])
	})
})

function drawn(id: number, x: number, y: number, w: number, h: number, extra: Partial<SlideLayer> = {}): SlideLayer {
	return {
		shape: { slide: slideRef(256), id },
		drawing: drawingDataOf(new DrawingList(), w, h),
		matrix: [1, 0, 0, 1, x, y],
		role: "shape",
		box: { id, xfrm: { x: x * EMU, y: y * EMU, cx: w * EMU, cy: h * EMU, rot: 0, flipH: false, flipV: false } },
		...extra
	}
}

function renderOf(layers: readonly SlideLayer[]): SlideRender {
	return {
		ref: slideRef(256),
		index: 0,
		revision: 0,
		hidden: false,
		background: drawingDataOf(new DrawingList(), 960, 540),
		layers,
		notesText: "",
		animated: true
	}
}

function nodeOf(shapes: readonly ShapeNode[]): SlideNode {
	return {
		ref: slideRef(256),
		kind: "slide",
		part: "",
		showMasterShapes: true,
		hidden: false,
		shapes: [...shapes],
		comments: [],
		revision: 0
	}
}

const SLIDE = { w: 960, h: 540 }

function drawingDataOf(list: DrawingList, width: number, height: number): DrawingData {
	list.width = width
	list.height = height

	return compactDrawing(list)
}

describe("planRuns shape lookup", () => {
	const textShape = (id: number, value: string): ShapeNode => ({
		id,
		name: value,
		hidden: false,
		kind: "sp",
		text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: value, rPr: {} }] }] }
	})
	const byLetter = (shape: number) => {
		const b = new TimingBuilder()

		return b.root([
			b.mainSeq([
				b.click([
					[
						0,
						[
							b.effect(
								0,
								{
									presetID: 10,
									presetClass: "entr",
									nodeType: "clickEffect",
									iterate: { type: "lt", interval: { pct: 10000 }, backwards: false }
								},
								0,
								[
									b.behavior(
										{
											type: "animEffect",
											common: { target: { kind: "shape", shape }, attrNames: [] },
											transition: "in",
											filter: "fade"
										},
										{ dur: 500 }
									)
								]
							)
						]
					]
				])
			])
		])
	}

	it("addresses the first shape of a repeated id, as the editor does", () => {
		const runs = planRuns(byLetter(2), [textShape(2, "ab"), textShape(2, "wxyz")])

		expect(runs[0]?.runs).toHaveLength(2)
	})

	it("finds a shape under deeply nested groups", () => {
		let shapes: ShapeNode[] = [textShape(2, "abc")]

		for (let depth = 0; depth < 2000; depth++)
			shapes = [{ id: 1000 + depth, name: "g", hidden: false, kind: "grpSp", children: shapes }]

		expect(planRuns(byLetter(2), shapes)[0]?.runs).toHaveLength(3)
	})
})

describe("planShowLayers", () => {
	it("keeps z-order: the background run, static runs between animated shapes, master art static", () => {
		const master: SlideLayer = { ...drawn(2, 0, 0, 960, 40), shape: { slide: slideRef(1), id: 2 }, role: "master" }
		const render = renderOf([
			master,
			drawn(3, 10, 10, 100, 50),
			drawn(4, 200, 10, 100, 50),
			drawn(5, 400, 10, 100, 50),
			drawn(6, 600, 10, 100, 50)
		])
		const node = nodeOf([3, 4, 5, 6].map(id => ({ id, name: String(id), hidden: false, kind: "sp" as const })))
		const planned = planShowLayers(render, node, { shapes: [4, 6], dpr: 1 }, SLIDE)

		expect(planned.map(layer => [layer.shape, layer.background, layer.pieces.map(piece => piece.layer.shape.id)])).toEqual([
			[STATIC_LAYER, true, [2, 3]],
			[4, false, [4]],
			[STATIC_LAYER, false, [5]],
			[6, false, [6]]
		])
		expect(planned[0]?.bounds).toEqual([0, 0, 960, 540])
		expect(planned[1]?.bounds).toEqual([200, 10, 300, 60])
	})

	it("puts a group child the timing names in its own layer and the rest of the group in the group's", () => {
		const groupBox = { id: 10, xfrm: { x: 0, y: 0, cx: 170 * EMU, cy: 50 * EMU, rot: 0, flipH: false, flipV: false } }
		const layers = [drawn(11, 0, 0, 50, 50), drawn(12, 60, 0, 50, 50), drawn(13, 120, 0, 50, 50)].map(layer => ({
			...layer,
			box: groupBox
		}))
		const group: ShapeNode = {
			id: 10,
			name: "g",
			hidden: false,
			kind: "grpSp",
			children: [11, 12, 13].map(id => ({ id, name: String(id), hidden: false, kind: "sp" as const }))
		}
		const planned = planShowLayers(renderOf(layers), nodeOf([group]), { shapes: [10, 12], dpr: 1 }, SLIDE)

		expect(planned.map(layer => [layer.shape, layer.pieces.map(piece => piece.layer.shape.id)])).toEqual([
			[STATIC_LAYER, []],
			[10, [11]],
			[12, [12]],
			[10, [13]]
		])
	})

	describe("a body built by paragraph", () => {
		const typed = (text: string, pPr: ParaProps = {}, sz = 1800): Paragraph => ({
			pPr,
			runs: text === "" ? [] : [{ kind: "r", text, rPr: { sz } }]
		})
		const laid = (bodyPr: Record<string, unknown>, paragraphs: readonly (string | Paragraph)[], height = 300) =>
			layoutBody(
				resolveBody(
					{ bodyPr, paragraphs: paragraphs.map(value => (typeof value === "string" ? typed(value) : value)) },
					{ listStyles: [], bodyPr: [], fonts: { color: () => 0xff, typeface: typeface => typeface } }
				),
				{ width: 400, height },
				{ fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
			).page
		const plan = (text: TextPage, animated: readonly number[]) =>
			planShowLayers(
				renderOf([drawn(5, 100, 100, 400, 300, { text })]),
				nodeOf([{ id: 5, name: "5", hidden: false, kind: "sp" }]),
				{ shapes: [5], ranges: [animated.map(k => ({ target: "para" as const, range: [k, k] as const }))], dpr: 1 },
				SLIDE
			)
		const number = (text: TextPage, line: number, at: number) => text.page.lineInts[line * LINE_INTS + at] ?? 0
		const linesIn = (text: TextPage) =>
			Array.from({ length: text.page.lineCount }, (_, line) => ({
				source: number(text, line, LineInt.SOURCE),
				start: number(text, line, LineInt.TEXT_START),
				paints: number(text, line, LineInt.FRAGMENT_COUNT) > 0 && (number(text, line, LineInt.FLAGS) & LineFlag.HANGING) === 0,
				box: [...text.page.lineFloats.subarray(line * LINE_FLOATS, (line + 1) * LINE_FLOATS)]
			}))
		const painting = (texts: readonly TextPage[]) => texts.flatMap(linesIn).filter(line => line.paints)
		// Per output layer of the shape, its range and the lines of text it paints.
		const textIn = (planned: readonly PlannedLayer[]) =>
			planned
				.filter(layer => layer.shape === 5)
				.map(layer => ({
					range: layer.range?.range[0],
					bounds: layer.bounds,
					lines: painting(layer.pieces.flatMap(({ layer: { text }, textOnly }) => (text && textOnly === true ? [text] : [])))
				}))

		it("paints the drawing and the untargeted paragraphs with the shape, the others apart", () => {
			const text = fixtureTextPage(["First", "Second", "Third"])
			const planned = plan(text, [1])

			expect(
				planned.map(entry => [
					entry.shape,
					entry.range?.range,
					entry.pieces.map(piece => [
						piece.textOnly,
						piece.layer.text === undefined ? undefined : linesIn(piece.layer.text).map(line => line.source)
					])
				])
			).toEqual([
				[STATIC_LAYER, undefined, []],
				[
					5,
					undefined,
					[
						[undefined, undefined],
						[true, [0]],
						[true, [2]]
					]
				],
				[5, [1, 1], [[true, [1]]]]
			])
			// Cropped to its own line: a quarter of its height, or the reach of the glow, around it.
			expect(planned[2]?.bounds).toEqual([92, 116, 100 + 6 * 9 + 8, 156])
		})

		it("makes no layer of a paragraph that paints nothing", () => {
			for (const vertical of ["horz", "wordArtVert", "wordArtVertRtl"] as const) {
				for (const blank of ["", " ", "  "]) {
					const text = laid({ vertical }, [blank, "SALE", blank])

					expect(new Set(linesIn(text).map(line => line.source))).toEqual(new Set([0, 1, 2]))
					expect(textIn(plan(text, [0, 1, 2])).map(({ range, lines }) => [range, lines.length > 0])).toEqual([
						[undefined, false],
						[1, true]
					])
				}
			}
		})

		it.each([
			["stacked columns", { vertical: "wordArtVert" }, ["ONE", "TWO", "THREE"], 300],
			["stacked columns from the right", { vertical: "wordArtVertRtl" }, ["ONE", "TWO", "THREE"], 300],
			[
				"stacked text in two text columns, the second below the first",
				{ vertical: "wordArtVert", columns: 2, columnSpacing: 0 },
				Array.from({ length: 20 }, () => "AB"),
				300
			],
			[
				"stacked text whose text columns stand among each other",
				{ vertical: "wordArtVert", columns: 3, columnSpacing: 0 },
				[
					"A",
					...Array.from({ length: 24 }, (_, k) =>
						typed(
							k % 2 === 0 ? "LONGERTHANONECOLUMN" : "AB",
							k % 3 === 0 ? { spcBef: { pct: 50000 }, spcAft: { pts: 1200 } } : {}
						)
					)
				],
				300
			],
			["text columns", { columns: 2, columnSpacing: 20 }, ["ONE", "TWO", "THREE", "FOUR"], 60],
			["a paragraph running on into the next text column", { columns: 2 }, ["ONE", "TWO " + "WORD ".repeat(30), "END"], 100],
			["Mongolian lines, which run from the bottom of the page", { vertical: "mongolianVert" }, ["ONE", "TWO", "THREE"], 300]
		])("shows each paragraph by itself, whole, in %s", (_name, bodyPr, paragraphs, height) => {
			const text = laid(bodyPr, paragraphs, height)
			const [shape, ...layers] = textIn(plan(text, [...paragraphs.keys()]))

			expect(shape?.lines).toEqual([])
			expect(layers.map(layer => layer.range)).toEqual([...paragraphs.keys()])

			for (const { range, lines } of layers) expect(lines).toEqual(painting([text]).filter(line => line.source === range))
		})

		it("keeps a paragraph's layer to its own lines", () => {
			const [, first, second] = textIn(plan(laid({ vertical: "wordArtVert" }, ["ONE", "TWO"]), [0, 1]))

			expect(first?.bounds[2]).toBeLessThan(second?.bounds[2] ?? 0)
			expect(first?.bounds[0]).toBeLessThan(second?.bounds[0] ?? 0)
		})

		it("keeps glyphs taller than their exact line spacing in the layer", () => {
			const text = laid({}, [typed("TALL", { lnSpc: { pts: 400 } }, 4000), "END"])
			const [, layer] = textIn(plan(text, [0]))
			const baseline = text.page.lineFloats[LineFloat.BASELINE] ?? 0
			const ascent = text.styles[text.page.fragmentInts[FragmentInt.STYLE] ?? -1]?.ascent ?? 0

			expect(ascent).toBeGreaterThan(20)
			expect(layer?.bounds[1]).toBeLessThanOrEqual(100 + baseline - ascent)
		})

		it("keeps an equation taller than its exact line spacing in the layer", () => {
			const text = laid({}, [typed("x", { lnSpc: { pts: 400 } }, 1800), "END"])
			// An object of the first paragraph from 30 above its line to 30 below it.
			const [, layer] = textIn(
				plan(
					{
						...text,
						page: {
							...text.page,
							objectCount: 1,
							objectFloats: Float32Array.of(0, -30, 20, 90),
							objectInts: Int32Array.of(0, 0, 0),
							objectKinds: Uint8Array.of(64)
						}
					},
					[0]
				)
			)

			expect(layer?.bounds[1]).toBeLessThanOrEqual(70)
			expect(layer?.bounds[3]).toBeGreaterThanOrEqual(160)
		})
	})

	it("gives the pages of paragraphs their own decorations and objects, neighbours on one page", () => {
		const text = fixtureTextPage(["a", "b", "c", "d"])
		const lineInts = text.page.lineInts.slice()

		// A decoration on each line but the third, an object in each paragraph.
		for (const [line, first] of [0, 1, 2, 2].entries()) lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] = first

		const page: TextPage = {
			...text,
			page: {
				...text.page,
				lineInts,
				decorationCount: 3,
				objectCount: 4,
				objectFloats: Float32Array.from({ length: 16 }, (_, k) => k),
				objectInts: Int32Array.from([0, 1, 3, 1, 1, 1, 2, 1, 0, 3, 1, 2]),
				objectKinds: Uint8Array.from([64, 65, 66, 67])
			}
		}
		const pages = (...wanted: readonly number[]) =>
			paragraphPages(page, paragraph => wanted.includes(paragraph)).map(({ page: data }) => ({
				tops: Array.from({ length: data.lineCount }, (_, line) => data.lineFloats[line * LINE_FLOATS]),
				decorations: [data.lineInts[LineInt.FIRST_DECORATION], data.decorationCount],
				objects: Array.from({ length: data.objectCount }, (_, k) => [
					data.objectKinds[k],
					data.objectInts[k * 3],
					data.objectFloats[k * 4]
				])
			}))

		expect(pages(1, 2)).toEqual([
			{
				tops: [24, 48],
				decorations: [1, 2],
				objects: [
					[65, 1, 4],
					[67, 3, 12]
				]
			}
		])
		expect(pages(0, 3)).toEqual([
			{ tops: [0], decorations: [0, 1], objects: [[66, 2, 8]] },
			{ tops: [72], decorations: [2, 3], objects: [[64, 0, 0]] }
		])
		expect(pages()).toEqual([])
	})

	it("keeps what a drawing paints past its frame (a callout's pointer, half a stroke)", () => {
		const list = new DrawingList()

		list.width = 100
		list.height = 50

		const stroke = list.stroke({
			width: 4,
			paint: -1,
			dash: "solid",
			customDash: null,
			cap: "flat",
			join: "round",
			miterLimit: 8,
			compound: "sng",
			inset: false
		})
		const firstCommand = list.commandCount
		const firstCoord = list.coordCount

		list.moveTo(0, 0)
		list.lineTo(100, 0)
		list.lineTo(-60, 120)
		list.close()
		list.addItem(ItemKind.PATH, IDENTITY, 0, 0, 100, 50, firstCommand, firstCoord, -1, stroke, -1, -1, 0, 0)

		const layer = drawn(7, 300, 100, 100, 50, { drawing: drawingDataOf(list, 100, 50) })
		const planned = planShowLayers(
			renderOf([layer]),
			nodeOf([{ id: 7, name: "7", hidden: false, kind: "sp" }]),
			{ shapes: [7], dpr: 1 },
			SLIDE
		)

		expect(drawingExtent(layer.drawing)).toEqual([-62, -2, 102, 122])
		expect(planned[1]?.bounds).toEqual([238, 98, 402, 222])
	})

	it("lowers every layer's scale together past the byte budget, and one layer's past the canvas side", () => {
		const layer = (w: number, h: number) => ({
			shape: 1,
			background: false,
			pieces: [],
			bounds: [0, 0, w, h] as [number, number, number, number]
		})
		const scales = layerScales([layer(1000, 1000), layer(1000, 1000)], 2, 4 * 1000 * 1000 * 2)

		expect(scales[0]).toBeCloseTo(1, 6)
		expect(layerScales([layer(5000, 10)], 2)[0]).toBeCloseTo(8192 / 5000, 6)
	})
})

// --- timegraph() and layers() over a real pptx ---

class Bitmap implements RasterImage {
	readonly width: number
	readonly height: number
	closed = false

	constructor(width: number, height: number) {
		this.width = width
		this.height = height
	}

	close(): void {
		this.closed = true
	}
}

class Canvas extends RecordingCanvas implements RasterCanvas {
	getContext(): RecordingCanvas {
		return this
	}

	transferToImageBitmap(): RasterImage {
		return new Bitmap(this.width, this.height)
	}

	close(): void {}
}

const canvases: Canvas[] = []

function deck(): Uint8Array {
	const box = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="2563EB"/></a:solidFill>'

	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Spinner", undefined, `${xfrm(914400, 914400, 1828800, 914400)}${box}`) +
					sp(3, "Points", undefined, `${xfrm(914400, 2743200, 4572000, 1828800)}${box}`, body(para("One") + para("Two"))) +
					sp(4, "Flyer", undefined, `${xfrm(5486400, 914400, 1828800, 914400)}${box}`) +
					sp(5, "Still", undefined, `${xfrm(5486400, 2743200, 1828800, 914400)}${box}`),
				after: `<p:transition spd="med"><p:wipe dir="r"/></p:transition>${TIMING_XML}`
			}
		]
	})
}

async function harness(
	bytes: Uint8Array = deck()
): Promise<{ readonly context: CallContext; readonly ref: ReturnType<typeof slideRef>; close(): void }> {
	const outcome = await openPptxCapability.open({
		source: bytesSource(bytes),
		sourceKind: "bytes",
		options: { format: "pptx", fileName: "show.pptx" }
	})

	if (outcome.kind !== "opened") throw new Error(outcome.kind)

	const closers: (() => void)[] = []
	const session: EngineSession = {
		s: 1,
		deck: outcome.deck,
		package: outcome.package,
		options: { format: "pptx", fileName: "show.pptx" },
		services: { ...SERVICES, text: presentationTextServices },
		rangeSource: undefined,
		schedule: () => undefined,
		emit: () => undefined,
		onClose: listener => closers.push(listener)
	}
	const ref = outcome.deck.slides[0]

	if (ref === undefined) throw new Error("no slide")

	return {
		context: {
			session,
			signal: { aborted: false, onAbort: () => undefined },
			lane: "background",
			slicing: { pause: () => Promise.resolve(), sliceMs: 8, now: () => Date.now() }
		},
		ref,
		close: () => {
			for (const closer of closers) closer()
		}
	}
}

beforeAll(() => {
	installPresentationRealm({
		text: {
			fontHost: nodeFontHost,
			replayFonts: true,
			fontAssets: nodeFontAssets,
			measurer: new HmtxMeasurer(),
			yield: () => Promise.resolve()
		},
		canvas: {
			canvas: (width, height) => {
				const made = new Canvas(Math.ceil(width), Math.ceil(height), `canvas${String(canvases.length)}`)

				canvases.push(made)

				return made
			},
			decode: () => Promise.resolve(undefined),
			copy: image => Promise.resolve(new Bitmap(image.width, image.height)),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("showCapability", () => {
	it("answers a source the page compiles to the graph the worker checked, with the slide's transition", async () => {
		const { context, ref, close } = await harness()

		try {
			const graph = await showCapability.timegraph(context, ref)
			const source = graph.source

			if (source === undefined) throw new Error("no source")

			const page = compileSource(ref, structuredClone(source), BUDGETS)

			expect(page.mainSteps).toBe(graph.mainSteps)
			expect(page.mainSteps).toBe(2)
			expect(page.tracks).toEqual(graph.tracks)
			expect([...source.layers.shapes]).toEqual([2, 3, 3, 4])
			expect([...source.parents]).toEqual([-1, -1, 1, -1])
			expect(source.transition).toMatchObject({ kind: "wipe", options: { dir: "r" }, durationMs: 750 })
			// The flyer's box as rendered (EMU).
			expect([...source.geometry.subarray(10, 15)]).toEqual([4, 5486400, 914400, 1828800, 914400])

			// Before the first click the fly-in shape and the faded paragraph are hidden; after both clicks and their
			// effects every layer is shown where it is drawn.
			const instance = instantiate(page)

			instance.fire({ kind: "slideBegin" }, 0)

			const before = instance.sample(0)

			expect(before.find(state => state.layer === 3)?.visible).toBe(false)
			expect(before.find(state => state.layer === 2)?.visible).toBe(false)

			instance.fire({ kind: "next" }, 100)
			instance.fire({ kind: "next" }, 5000)

			const after = instance.sample(60_000)

			for (const state of after) {
				expect(state.visible).toBe(true)
				expect(state.opacity).toBe(1)
				expect(state.matrix.map(value => Math.round(value * 1000) / 1000 + 0)).toEqual([1, 0, 0, 1, 0, 0])
			}
		} finally {
			close()
		}
	})

	it("draws the slide as z-ordered bitmaps at the stage's width, each painted from its own origin", async () => {
		const { context, ref, close } = await harness()

		try {
			const graph = await showCapability.timegraph(context, ref)

			canvases.length = 0

			const layers = await showCapability.layers(context, ref, 480, {
				shapes: [2, 3, 4],
				ranges: [undefined, [{ target: "para", range: [0, 0] }], undefined],
				dpr: 2
			})

			expect(graph.source?.layers.shapes.length).toBe(4)
			expect(layers.map(layer => [layer.shape, layer.range?.range])).toEqual([
				[STATIC_LAYER, undefined],
				[2, undefined],
				[3, undefined],
				[3, [0, 0]],
				[4, undefined],
				[STATIC_LAYER, undefined]
			])

			// The background run covers the 1280 x 720 px slide, drawn 480 px x 2 wide (0.75 device px per slide px).
			expect(layers[0]).toMatchObject({ x: 0, y: 0, width: 1280, height: 720 })
			expect(layers[0]?.bitmap.width).toBe(960)

			// The flyer's canvas: its box, painted from its own origin (its top-left corner at the canvas's).
			const flyer = layers[4]

			expect(flyer).toMatchObject({ x: 576, y: 96, width: 192, height: 96 })
			expect(canvases[4]?.width).toBe(144)
			expect(canvases[4]?.calls.find(call => call.op === "moveTo")?.transform).toEqual([0.75, 0, 0, 0.75, 0, 0])
			expect(canvases[4]?.calls.find(call => call.op === "moveTo")?.args).toEqual([0, 0])
		} finally {
			close()
		}
	})

	it("draws a paragraph's equation in the paragraph's own layer", async () => {
		const math =
			'<a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main">' +
			'<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>7</m:t></m:r></m:oMath></a14:m>'
		const text = body(`${para("One")}<a:p><a:r><a:t>Two </a:t></a:r>${math}</a:p>${para("Three")}`)
		const { context, ref, close } = await harness(
			buildPptx({ slides: [{ shapes: sp(3, "Points", undefined, xfrm(914400, 914400, 4572000, 1828800), text) }] })
		)

		try {
			canvases.length = 0

			const layers = await showCapability.layers(context, ref, 480, {
				shapes: [3],
				ranges: [[{ target: "para", range: [1, 1] }]],
				dpr: 1
			})
			const drawnText = canvases
				.map(canvas => canvas.calls.flatMap(call => (call.op === "fillText" ? [String(call.args[0]).trim()] : [])))
				.filter(texts => texts.length > 0)

			expect(layers.map(layer => [layer.shape, layer.range?.range])).toEqual([
				[STATIC_LAYER, undefined],
				[3, undefined],
				[3, [1, 1]]
			])
			expect(drawnText).toEqual([
				["One", "Three"],
				["Two", "7"]
			])
		} finally {
			close()
		}
	})

	it("packs the layers into shared page bitmaps when asked, each painted at its place in its page", async () => {
		const { context, ref, close } = await harness()

		try {
			await showCapability.timegraph(context, ref)

			canvases.length = 0

			const plan = {
				shapes: [2, 3, 4],
				ranges: [undefined, [{ target: "para" as const, range: [0, 0] as const }], undefined],
				dpr: 2
			}
			const single = await showCapability.layers(context, ref, 480, plan)
			const atlased: LayerPlan = { ...plan, atlas: 1024 }
			const tiny: LayerPlan = { ...plan, atlas: 10 }
			const packed: readonly ShowLayer[] = await showCapability.layers(context, ref, 480, atlased)

			// The same layers in the same order, at the same places on the slide.
			expect(packed.map(layer => [layer.shape, layer.range?.range, layer.x, layer.y, layer.width, layer.height])).toEqual(
				single.map(layer => [layer.shape, layer.range?.range, layer.x, layer.y, layer.width, layer.height])
			)

			// Fewer bitmaps than layers; each layer's place is its own bitmap's size, inside its page.
			const pages = new Set(packed.map(layer => layer.bitmap))

			expect(pages.size).toBeLessThan(packed.length)
			packed.forEach((layer, k) => {
				const own = single[k]?.bitmap

				expect(layer.atlas).toMatchObject({ width: own?.width, height: own?.height })
				expect((layer.atlas?.x ?? -1) + (layer.atlas?.width ?? 0)).toBeLessThanOrEqual(layer.bitmap.width)
				expect((layer.atlas?.y ?? -1) + (layer.atlas?.height ?? 0)).toBeLessThanOrEqual(layer.bitmap.height)
			})

			// The flyer is painted from its place in the page, clipped to it.
			const flyer = packed[4]
			const page = canvases.find(canvas => canvas.calls.some(call => call.op === "rect" && call.args[0] === flyer?.atlas?.x))
			const move = page?.calls.find(call => call.op === "moveTo" && call.transform?.[4] === flyer?.atlas?.x)

			expect(move?.transform).toEqual([0.75, 0, 0, 0.75, flyer?.atlas?.x, flyer?.atlas?.y])

			for (const layer of [...single, ...packed]) layer.bitmap.close()

			await expect(showCapability.layers(context, ref, 480, tiny)).rejects.toMatchObject({ reason: "tooLarge" })

			// The page side runs from 64 px to the largest canvas, in whole px.
			for (const atlas of [63, MAX_CANVAS_SIDE + 1, 100.5, Number.NaN, Number.POSITIVE_INFINITY]) {
				const refusedPlan: LayerPlan = { ...plan, atlas }

				await expect(showCapability.layers(context, ref, 480, refusedPlan)).rejects.toMatchObject({ reason: "tooLarge" })
			}

			for (const atlas of [64, MAX_CANVAS_SIDE]) {
				const edgePlan: LayerPlan = { ...plan, atlas }
				const edge: readonly ShowLayer[] = await showCapability.layers(context, ref, 480, edgePlan)

				expect(edge.map(layer => layer.shape)).toEqual(single.map(layer => layer.shape))
				expect(edge.every(layer => layer.bitmap.width <= Math.max(atlas, layer.atlas?.width ?? 0))).toBe(true)

				for (const layer of edge) layer.bitmap.close()
			}
		} finally {
			close()
		}
	})

	it("describes the slide's objects for morph only in a deck one of whose slides morphs", async () => {
		const box = `${xfrm(914400, 914400, 1828800, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
		const morph =
			'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
			'<mc:Choice xmlns:p159="http://schemas.microsoft.com/office/powerpoint/2015/09/main" Requires="p159">' +
			'<p:transition spd="slow"><p159:morph option="byObject"/></p:transition></mc:Choice>' +
			'<mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>'
		const morphing = await harness(
			buildPptx({ slides: [{ shapes: sp(2, "Box", undefined, box) }, { shapes: sp(2, "Box", undefined, box), after: morph }] })
		)
		const still = await harness()

		try {
			// The first slide's objects are what the second one's morph starts from.
			expect((await showCapability.timegraph(morphing.context, morphing.ref)).source?.morph).toHaveLength(1)
			expect((await showCapability.timegraph(still.context, still.ref)).source?.morph).toBeUndefined()

			// A morph given in this session counts.
			const node = still.context.session.deck.nodes.get(still.ref)

			if (node === undefined) throw new Error("no slide")

			still.context.session.deck.nodes.set(still.ref, {
				...node,
				transition: { kind: "morph", namespace: "morph", options: {}, advance: { onClick: true } }
			})
			expect((await showCapability.timegraph(still.context, still.ref)).source?.morph).toHaveLength(4)
		} finally {
			morphing.close()
			still.close()
		}

		// An ODP deck (not scanned: ODF has no morph) morphs only by an edit.
		const odp = await openOdpCapability.open({
			source: bytesSource(odpBytes({ body: page('<draw:rect svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"/>') })),
			sourceKind: "bytes",
			options: { format: "odp", fileName: "show.odp" }
		})

		if (odp.kind !== "opened") throw new Error(odp.kind)

		const ref = odp.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const context = { ...still.context, session: { ...still.context.session, deck: odp.deck, package: odp.package } }

		expect((await showCapability.timegraph(context, ref)).source?.morph).toBeUndefined()

		const node = odp.deck.nodes.get(ref)

		if (node === undefined) throw new Error("no slide")

		odp.deck.nodes.set(ref, { ...node, transition: { kind: "morph", namespace: "morph", options: {}, advance: { onClick: true } } })
		expect((await showCapability.timegraph(context, ref)).source?.morph).toHaveLength(1)
	})

	it("plays an edited transition of the file with its new advance and duration, not those of the file's Fallback", async () => {
		const mc = (choice: string): string =>
			'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
			'<mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">' +
			`<p:transition spd="slow" advTm="5000" p14:dur="4000">${choice}</p:transition></mc:Choice>` +
			'<mc:Fallback><p:transition spd="slow" advTm="5000"><p:dissolve/></p:transition></mc:Fallback></mc:AlternateContent>'

		// One of the catalog's, and one it does not have.
		for (const choice of ['<p14:vortex dir="r"/>', "<p14:unheard/>"]) {
			const { context, ref, close } = await harness(
				buildPptx({ slides: [{ shapes: sp(2, "Title", undefined, ""), after: mc(choice) }] })
			)
			const played = async (): Promise<Transition | undefined> => (await showCapability.timegraph(context, ref)).source?.transition
			const change = (patch: TransitionPatch): readonly DeckOp[] => {
				const applied = applyOp(context.session.deck, { family: "transition", kind: "patch", slides: [ref], patch }, applyContext)

				if (applied.kind !== "applied") throw new Error(String(applied.detail))

				return applied.inverse.ops
			}

			try {
				const before = await played()

				expect(before).toMatchObject({ kind: "dissolve", durationMs: 1000, advance: { onClick: true, afterMs: 5000 } })

				const undo = change({ afterMs: 1000 })

				expect((await played())?.advance).toEqual({ onClick: true, afterMs: 1000 })

				change({ afterMs: "none" })
				expect((await played())?.advance).toEqual({ onClick: true })

				change({ onClick: false })
				expect((await played())?.advance).toEqual({ onClick: false })

				change({ durationMs: 2000 })
				expect((await played())?.durationMs).toBe(2000)

				for (const op of undo) expect(applyOp(context.session.deck, op, applyContext)).toMatchObject({ kind: "applied" })

				expect(await played()).toEqual(before)

				// Rehearse Timings keeps the file's Fallback, with the new time.
				expect(
					applyOp(
						context.session.deck,
						{ family: "transition", kind: "setAdvance", timings: [{ slide: ref, afterMs: 700 }] },
						applyContext
					)
				).toMatchObject({ kind: "applied" })
				expect(await played()).toEqual({ ...before, advance: { onClick: true, afterMs: 700 } })
			} finally {
				close()
			}
		}
	})

	it("does not keep a render an edit landed in", async () => {
		const { context, ref, close } = await harness()
		const deck = context.session.deck
		const box = (): number | undefined => deck.nodes.get(ref)?.shapes.find(shape => shape.id === 4)?.xfrm?.x
		let now = 0
		// An edit at every pause: the render's last attempt shows the slide before the last of them.
		const editing: CallContext = {
			...context,
			slicing: {
				sliceMs: 8,
				now: () => (now += 100),
				pause: () => {
					const shape = deck.nodes.get(ref)?.shapes.find(candidate => candidate.id === 4)
					const node = deck.nodes.get(ref)

					if (shape?.xfrm !== undefined && node !== undefined) {
						shape.xfrm = { ...shape.xfrm, x: shape.xfrm.x + EMU }
						node.revision++
					}

					return Promise.resolve()
				}
			}
		}
		const flyer = async (call: CallContext): Promise<number | undefined> =>
			(await showCapability.timegraph(call, ref)).source?.geometry[11]

		try {
			expect(await flyer(editing)).toBeLessThan(box() ?? 0)
			expect(await flyer(context)).toBe(box())
		} finally {
			close()
		}
	})

	it("draws a slide anew whose layout, theme or place in the deck was edited", async () => {
		const art = `${xfrm(914400, 914400, 914400, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>`
		const number = body('<a:p><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:t>9</a:t></a:fld></a:p>')
		const shapes = sp(3, "Number", undefined, xfrm(4572000, 914400, 914400, 914400), number)
		const { context, ref, close } = await harness(
			buildPptx({
				slides: [{ shapes }, { shapes }],
				layouts: [{ name: "Art", type: "blank", shapes: sp(2, "Logo", undefined, art) }]
			})
		)
		const deck = context.session.deck
		// Where the layout's art is, and the slide number.
		const painted = async (): Promise<readonly [number | undefined, string | undefined]> => {
			canvases.length = 0

			for (const layer of await showCapability.layers(context, ref, 1280, { shapes: [], dpr: 1 })) layer.bitmap.close()

			const calls = canvases.flatMap(canvas => canvas.calls)

			return [
				// The background starts at the slide's own corner.
				calls.find(call => call.op === "moveTo" && call.transform[4] !== 0)?.transform[4],
				calls.flatMap(call => (call.op === "fillText" ? [String(call.args[0])] : []))[0]
			]
		}

		try {
			await showCapability.timegraph(context, ref)

			const layout = deck.nodes.get(deck.nodes.get(ref)?.parent ?? slideRef(0))
			const master = deck.nodes.get(layout?.parent ?? slideRef(0))
			const logo = layout?.shapes[0]

			if (layout === undefined || master?.theme === undefined || logo?.xfrm === undefined) throw new Error("no layout")

			logo.xfrm = { ...logo.xfrm, x: logo.xfrm.x + 100 * EMU }
			// The render timegraph kept, as no revision tells of the move.
			expect(await painted()).toEqual([96, "1"])

			layout.revision++
			expect(await painted()).toEqual([196, "1"])

			logo.xfrm = { ...logo.xfrm, x: logo.xfrm.x + 100 * EMU }
			master.theme.revision++
			expect(await painted()).toEqual([296, "1"])

			deck.slides = [...deck.slides].reverse()
			expect(await painted()).toEqual([296, "2"])
		} finally {
			close()
		}
	})

	it("keeps no thumbnail of a slide first parsed by a render edits of its layout landed in", async () => {
		const art = `${xfrm(914400, 914400, 914400, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>`
		const { context, ref, close } = await harness(
			buildPptx({
				slides: [{ shapes: "" }],
				layouts: [{ name: "Art", type: "blank", shapes: sp(2, "Logo", undefined, art) }]
			})
		)
		const deck = context.session.deck
		const logo = (): ShapeNode | undefined => [...deck.nodes.values()].find(node => node.kind === "layout")?.shapes[0]
		let now = 0
		const editing: CallContext = {
			...context,
			slicing: {
				sliceMs: 8,
				now: () => (now += 100),
				pause: () => {
					const shape = logo()

					for (const node of deck.nodes.values()) {
						if (node.kind !== "layout" || shape?.xfrm === undefined) continue

						shape.xfrm = { ...shape.xfrm, x: shape.xfrm.x + 10 * EMU }
						node.revision++
					}

					return Promise.resolve()
				}
			}
		}
		// Where a thumbnail at the slide's own size draws the layout's art; undefined when nothing is drawn.
		const drawn = async (call: CallContext): Promise<number | undefined> => {
			canvases.length = 0
			await thumbsCapabilityOf((_, slide) => renderSlideFor(call, slide), readPart).thumbnails(context, [ref], 1280)

			return canvases.flatMap(canvas => canvas.calls).find(entry => entry.op === "moveTo" && entry.transform[4] !== 0)?.transform[4]
		}
		const place = (): number => (logo()?.xfrm?.x ?? 0) / EMU

		try {
			expect(deck.nodes.has(ref)).toBe(false)
			expect(await drawn(editing)).toBeLessThan(place())
			expect(await drawn(context)).toBe(place())
			expect(await drawn(context)).toBeUndefined()
		} finally {
			close()
		}
	})

	it("keeps the thumbnail of a slide its first render parsed", async () => {
		const { context, ref, close } = await harness()
		const drawn = async (): Promise<boolean> => {
			canvases.length = 0
			await thumbsCapability.thumbnails(context, [ref], 192)

			return canvases.length > 0
		}

		try {
			expect(context.session.deck.nodes.has(ref)).toBe(false)
			expect([await drawn(), await drawn()]).toEqual([true, false])
		} finally {
			close()
		}
	})

	it("refuses a stage width outside what it draws", async () => {
		const { context, ref, close } = await harness()

		try {
			await expect(showCapability.layers(context, ref, 8, { shapes: [], dpr: 1 })).rejects.toMatchObject({ reason: "tooLarge" })
			await expect(showCapability.layers(context, ref, 800, { shapes: [], dpr: 9 })).rejects.toMatchObject({ reason: "tooLarge" })
		} finally {
			close()
		}
	})
})
