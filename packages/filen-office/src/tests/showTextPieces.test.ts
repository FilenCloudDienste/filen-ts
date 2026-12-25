import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { TimeNode } from "../core/anim/model"
import { bytesSource } from "../core/opc/index"
import { SERVICES, type CallContext, type EngineSession } from "../dom/presentation/engine"
import { openPptxCapability } from "../dom/presentation/engine/open/pptx"
import { planRuns, showCapability } from "../dom/presentation/engine/show"
import { presentationTextServices } from "../dom/presentation/engine/view"
import type { LayerPlan, ShowLayer } from "../dom/presentation/protocol"
import { installPresentationRealm, type RasterCanvas, type RasterImage } from "../dom/presentation/services"
import { TimingBuilder } from "./animFixtures"
import { HmtxMeasurer, nodeFontAssets, nodeFontHost } from "./layoutFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { RecordingCanvas, type Recorded } from "./presentationCanvasRecorder"

// Text cut into the show's paragraph and letter layers paints all a whole shape does, each thing in one layer: its
// equations and picture bullets, the effects a shape without fill draws on its text, and the room its effects need.

class Bitmap implements RasterImage {
	readonly width: number
	readonly height: number
	readonly name = "picture"
	readonly canvas: Canvas | undefined

	constructor(width: number, height: number, canvas?: Canvas) {
		this.width = width
		this.height = height
		this.canvas = canvas
	}

	close(): void {}
}

class Canvas extends RecordingCanvas implements RasterCanvas {
	getContext(): RecordingCanvas {
		return this
	}

	transferToImageBitmap(): RasterImage {
		return new Bitmap(this.width, this.height, this)
	}

	close(): void {}
}

const PNG = Uint8Array.from(
	Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
)
const equation = (text: string): string =>
	'<a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main">' +
	`<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>${text}</m:t></m:r></m:oMath></a14:m>`
const run = (text: string, rPr = ""): string => `<a:r><a:rPr lang="en-GB">${rPr}</a:rPr><a:t>${text}</a:t></a:r>`
const BULLET = '<a:pPr marL="342900" indent="-342900"><a:buBlip><a:blip r:embed="rId9"/></a:buBlip></a:pPr>'
const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
// The shape's box (px): 96, 96, 480 x 192.
const FRAME = `${xfrm(914400, 914400, 4572000, 1828800)}${RECT}`
const SHADOW = '<a:effectLst><a:outerShdw blurRad="0" dist="190500" dir="5400000"><a:srgbClr val="FF0000"/></a:outerShdw></a:effectLst>'
const REFLECTION = '<a:effectLst><a:reflection stA="60000" endPos="90000" dist="95250" dir="5400000" sy="-100000" algn="bl"/></a:effectLst>'

interface Opened {
	// `timed`: a behaviour the slide's timing holds; `atlas`: the plan's.
	readonly plan: (
		ranges: "whole" | "paragraphs" | "letters",
		timed?: (builder: TimingBuilder) => TimeNode,
		atlas?: number
	) => Promise<readonly ShowLayer[]>
	close(): void
}

async function open(spPr: string, text: string, frame = FRAME): Promise<Opened> {
	const outcome = await openPptxCapability.open({
		source: bytesSource(
			buildPptx({
				slides: [{ shapes: sp(3, "Text", undefined, `${frame}${spPr}`, text), rels: [["rId9", "image", "../media/image1.png"]] }],
				parts: { "ppt/media/image1.png": { data: PNG, type: "image/png" } }
			})
		),
		sourceKind: "bytes",
		options: { format: "pptx", fileName: "pieces.pptx" }
	})

	if (outcome.kind !== "opened") throw new Error(outcome.kind)

	const closers: (() => void)[] = []
	const session: EngineSession = {
		s: 1,
		deck: outcome.deck,
		package: outcome.package,
		options: { format: "pptx", fileName: "pieces.pptx" },
		services: { ...SERVICES, text: presentationTextServices },
		rangeSource: undefined,
		schedule: () => undefined,
		emit: () => undefined,
		onClose: listener => closers.push(listener)
	}
	const context: CallContext = {
		session,
		signal: { aborted: false, onAbort: () => undefined },
		lane: "background",
		slicing: { pause: () => Promise.resolve(), sliceMs: 8, now: () => Date.now() }
	}
	const ref = outcome.deck.slides[0]

	if (ref === undefined) throw new Error("no slide")

	await showCapability.timegraph(context, ref)

	const slide = outcome.deck.nodes.get(ref)
	const shapes = slide?.shapes ?? []

	return {
		plan: async (kind, timed, atlas) => {
			const b = new TimingBuilder()

			if (slide !== undefined) {
				if (timed === undefined) delete slide.timing
				else slide.timing = b.root([b.mainSeq([b.click([[0, [timed(b)]]])])])
			}

			const letters = b.effect(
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
							common: { target: { kind: "shape", shape: 3 }, attrNames: [] },
							transition: "in",
							filter: "fade"
						},
						{ dur: 500 }
					)
				]
			)
			const ranges: NonNullable<LayerPlan["ranges"]>[number] =
				kind === "whole"
					? undefined
					: kind === "paragraphs"
						? (shapes[0]?.text?.paragraphs ?? []).map((_, k) => ({ target: "para" as const, range: [k, k] as const }))
						: (planRuns(b.root([b.mainSeq([b.click([[0, [letters]]])])]), shapes)[0]?.runs ?? []).map(({ start, end }) => ({
								target: "char" as const,
								range: [start, end] as const
							}))

			return showCapability.layers(context, ref, 1280, {
				shapes: [3],
				ranges: [ranges],
				dpr: 1,
				...(atlas === undefined ? {} : { atlas })
			})
		},
		close: () => {
			for (const closer of closers) closer()
		}
	}
}

const callsOf = (layer: ShowLayer): readonly Recorded[] => (layer.bitmap instanceof Bitmap ? (layer.bitmap.canvas?.calls ?? []) : [])
const textOf = (layer: ShowLayer): string =>
	callsOf(layer)
		.filter(call => call.op === "fillText")
		.map(call => String(call.args[0]))
		.join("")
const own = (layers: readonly ShowLayer[]): readonly ShowLayer[] => layers.filter(layer => layer.shape === 3 && layer.range !== undefined)
const SHADOWED = "#ff0000ff"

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
			canvas: (width, height) => new Canvas(Math.ceil(width), Math.ceil(height), "canvas"),
			decode: () => Promise.resolve(new Bitmap(10, 10)),
			copy: image => Promise.resolve(new Bitmap(image.width, image.height)),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("the equations and picture bullets of a split text", () => {
	const text = body(
		`<a:p>${BULLET}${run("Ab")}</a:p>` +
			// Lines closer than the equations on them are high.
			`<a:p><a:pPr><a:lnSpc><a:spcPts val="500"/></a:lnSpc></a:pPr>${equation("7")}<a:br/>${equation("8")}${run("z")}</a:p>`
	)

	it.each([
		["paragraph", "paragraphs", [[0, 0]], [[1, 1]], [[1, 1]]],
		// Offsets: "Ab" 0 to 1, its end 2, the equations 3 and 5 around a line break.
		["letter", "letters", [[0, 0]], [[3, 3]], [[5, 5]]]
	] as const)("are drawn once each, in the layer of their %s", async (_name, kind, bullets, sevens, eights) => {
		const { plan, close } = await open("", text)

		try {
			const layers = own(await plan(kind))
			const holding = (match: (call: Recorded) => boolean) =>
				layers.flatMap(layer => callsOf(layer).flatMap(call => (match(call) ? [layer.range?.range] : [])))

			expect(holding(call => call.op === "drawImage")).toEqual(bullets)
			expect(holding(call => call.op === "fillText" && call.args[0] === "7")).toEqual(sevens)
			expect(holding(call => call.op === "fillText" && call.args[0] === "8")).toEqual(eights)
		} finally {
			close()
		}
	})

	it("fit an equation taller than its line in its letter's layer", async () => {
		const { plan, close } = await open("", text)

		try {
			const [seven] = own(await plan("letters")).filter(layer => textOf(layer) === "7")
			const glyph = callsOf(seven as ShowLayer).find(call => call.op === "fillText")
			// The glyph's baseline in the layer, its size above it.
			const baseline = (glyph?.transform[3] ?? 0) * Number(glyph?.args[2]) + (glyph?.transform[5] ?? 0)

			expect(baseline).toBeGreaterThan(15)
			expect(seven?.height).toBeGreaterThan(baseline)
		} finally {
			close()
		}
	})
})

describe("the effects of a shape without fill on its split text", () => {
	const text = body(para("One") + para("Two"))

	it("are cast by each paragraph in its own layer, whole, and by nothing else", async () => {
		const { plan, close } = await open(SHADOW, text)

		try {
			const layers = await plan("paragraphs")
			const casting = layers.filter(layer => callsOf(layer).some(call => call.shadow[0] === SHADOWED))

			expect(casting.map(layer => layer.range?.range)).toEqual([
				[0, 0],
				[1, 1]
			])

			for (const [k, layer] of casting.entries()) {
				const texts = callsOf(layer).filter(call => call.op === "fillText")
				const [copy, glyphs] = texts

				expect(texts.map(call => String(call.args[0]))).toEqual(
					[
						["One", "One"],
						["Two", "Two"]
					][k]
				)
				expect(copy?.clips).toBe(0)
				// Cast 20 px below the text from a copy left of the canvas.
				expect((copy?.transform[4] ?? 0) + (copy?.shadow[2] ?? 0)).toBeCloseTo(glyphs?.transform[4] ?? Number.NaN)
				expect(copy?.shadow[3]).toBeCloseTo(20)
				expect(copy?.transform[4]).toBeLessThan(-layer.width)
				expect(glyphs?.shadow[0]).not.toBe(SHADOWED)

				const baseline = Number(glyphs?.args[2]) + (glyphs?.transform[5] ?? 0)

				expect(layer.height).toBeGreaterThanOrEqual(baseline + 20)
			}
		} finally {
			close()
		}
	})

	it("are cast by each letter alone, from its glyph drawn apart", async () => {
		const { plan, close } = await open(SHADOW, text)

		try {
			const layers = own(await plan("letters"))

			expect(layers).toHaveLength(6)

			for (const layer of layers) {
				const casts = callsOf(layer).filter(call => call.shadow[0] === SHADOWED)

				expect(casts.map(call => call.op)).toEqual(["drawImage"])
				// No clip of the line's cuts the shadow.
				expect(casts[0]?.clips).toBe(0)
				expect((casts[0]?.transform[4] ?? 0) + (casts[0]?.shadow[2] ?? 0)).toBeCloseTo(0)
				expect(casts[0]?.shadow[3]).toBeCloseTo(20)
			}

			// A letter's glyph and its shadow both fit across the layer.
			expect(layers[0]?.height).toBeGreaterThan(40)
		} finally {
			close()
		}
	})

	it("mirror each paragraph about the shape's bottom edge", async () => {
		const { plan, close } = await open(REFLECTION, text)

		try {
			const [, second] = own(await plan("paragraphs"))
			const mirrored = callsOf(second as ShowLayer).find(call => call.op === "fillText" && (call.transform[3] ?? 0) < 0)
			const glyphs = callsOf(second as ShowLayer).find(call => call.op === "fillText" && (call.transform[3] ?? 0) > 0)
			const y = (call: Recorded | undefined): number =>
				(call?.transform[3] ?? 0) * Number(call?.args[2]) + (call?.transform[5] ?? 0) + (second?.y ?? 0)

			// The shape ends at 288; the copy is 10 px below it.
			expect(y(mirrored) + y(glyphs)).toBeCloseTo(2 * 288 + 10)
			expect((second?.y ?? 0) + (second?.height ?? 0)).toBeGreaterThan(y(mirrored))
		} finally {
			close()
		}
	})
})

describe("a shape's effects in its layer", () => {
	it.each([
		["offset", "", 96 + 192 + 20 + 8],
		// 23 % as high, about its bottom edge.
		["flattened below the shape", ' sy="-23000"', 96 + 192 + 0.23 * 192 + 20 + 8]
	])("fit with its shadow, %s", async (_name, shape, bottom) => {
		const { plan, close } = await open(
			`<a:solidFill><a:srgbClr val="2563EB"/></a:solidFill><a:effectLst><a:outerShdw blurRad="38100" dist="190500" dir="5400000"${shape} algn="b"><a:srgbClr val="FF0000"/></a:outerShdw></a:effectLst>`,
			body(para("One"))
		)

		try {
			const layer = (await plan("whole")).find(({ shape: id }) => id === 3)

			expect((layer?.y ?? 0) + (layer?.height ?? 0)).toBe(Math.ceil(bottom))
		} finally {
			close()
		}
	})

	it("are cast from a copy that lands wholly off the canvas", async () => {
		const { plan, close } = await open(
			'<a:solidFill><a:srgbClr val="2563EB"/></a:solidFill><a:effectLst><a:glow rad="95250"><a:srgbClr val="FF0000"/></a:glow></a:effectLst>',
			body(para("One"))
		)

		try {
			const layer = (await plan("whole")).find(({ shape }) => shape === 3)
			const copy = callsOf(layer as ShowLayer).find(call => call.shadow[0] === SHADOWED)

			expect(copy?.transform[4]).toBeLessThan(-(layer?.width ?? 0))
		} finally {
			close()
		}
	})
})

describe("a split text whose colour animates", () => {
	const text = body(`<a:p>${BULLET}${run("Ab")}</a:p><a:p>${equation("7")}</a:p>`)
	const colors = (b: TimingBuilder, attribute = "style.color") =>
		b.behavior(
			{
				type: "animClr",
				common: { target: { kind: "shape", shape: 3 }, attrNames: [attribute] },
				clrSpc: "rgb",
				to: { kind: "srgb", rgb: "808080" }
			},
			{ dur: 1 }
		)

	it.each(["paragraphs", "letters"] as const)("has its effects and picture bullets apart from its glyphs (%s)", async kind => {
		const { plan, close } = await open(SHADOW, text)

		try {
			const together = own(await plan(kind))

			expect(together.some(layer => layer.untinted === true)).toBe(false)

			const layers = own(await plan(kind, colors))
			const apart = layers.filter(layer => layer.untinted === true)
			const glyphs = layers.filter(layer => layer.untinted !== true)
			const casts = (layer: ShowLayer): boolean => callsOf(layer).some(call => call.shadow[0] === SHADOWED)
			const drawsPicture = (layer: ShowLayer): boolean =>
				callsOf(layer).some(call => call.op === "drawImage" && call.shadow[0] !== SHADOWED)

			// A layer of each kind per range, what is apart under its glyphs, both where the one was.
			expect(layers.map(layer => layer.range)).toEqual(together.flatMap(({ range }) => [range, range]))
			expect(layers.map(layer => layer.untinted === true)).toEqual(together.flatMap(() => [true, false]))
			expect(glyphs.map(layer => [layer.x, layer.width])).toHaveLength(together.length)

			expect(apart.every(casts)).toBe(true)
			expect(apart.map(drawsPicture)).toEqual(apart.map((_, k) => k === 0))
			expect(glyphs.some(casts)).toBe(false)
			expect(glyphs.some(drawsPicture)).toBe(false)
			expect(glyphs.map(textOf).join("")).toBe(kind === "paragraphs" ? "Ab7" : "AbAb7")
			// The only glyphs apart are the copy a shadow is cast from.
			expect(
				apart.flatMap(callsOf).filter(call => call.op === "fillText" && call.shadow[0] !== SHADOWED && call.shadow[0] !== undefined)
			).toEqual([])
		} finally {
			close()
		}
	})

	it("has them apart when the shape is dimmed too", async () => {
		const { plan, close } = await open(SHADOW, text)

		try {
			const layers = own(await plan("paragraphs", b => colors(b, "ppt_c")))

			expect(layers.map(layer => layer.untinted === true)).toEqual([true, false, true, false])
		} finally {
			close()
		}
	})

	it.each(["paragraphs", "letters"] as const)("keeps its reflection with what it mirrors (%s)", async kind => {
		const both = SHADOW.replace("</a:effectLst>", REFLECTION.replace("<a:effectLst>", ""))
		const { plan, close } = await open(both, text)

		try {
			const layers = own(await plan(kind, colors))
			const apart = layers.filter(layer => layer.untinted === true)
			const glyphs = layers.filter(layer => layer.untinted !== true)
			const mirrored = (layer: ShowLayer): readonly Recorded[] =>
				callsOf(layer).filter(call => (call.transform[3] ?? 0) < 0 && call.shadow[0] !== SHADOWED)

			// Beside the text, only the bullet has a mirror image that keeps its colours.
			expect(glyphs.every(layer => mirrored(layer).length > 0)).toBe(true)
			expect(glyphs.some(layer => callsOf(layer).some(call => call.shadow[0] === SHADOWED))).toBe(false)
			expect(apart.every(layer => callsOf(layer).some(call => call.shadow[0] === SHADOWED))).toBe(true)
			expect(apart.map(layer => mirrored(layer).length > 0)).toEqual(apart.map((_, k) => k === 0))
			expect(apart.flatMap(mirrored).some(call => call.op === "fillText")).toBe(false)
		} finally {
			close()
		}
	})

	it("stays in one layer per range with a reflection alone", async () => {
		const { plan, close } = await open(REFLECTION, body(para("One") + para("Two")))

		try {
			const layers = own(await plan("paragraphs", colors))

			expect(layers.map(layer => layer.untinted)).toEqual([undefined, undefined])
			expect(layers.every(layer => callsOf(layer).some(call => (call.transform[3] ?? 0) < 0))).toBe(true)
		} finally {
			close()
		}
	})

	it("stays in one layer per range without either", async () => {
		const { plan, close } = await open("", body(para("One") + para("Two")))

		try {
			expect(own(await plan("letters", colors)).map(layer => layer.untinted)).toEqual(own(await plan("letters")).map(() => undefined))
		} finally {
			close()
		}
	})

	it("is not split for the shared pages of a morph", async () => {
		const { plan, close } = await open(SHADOW, text)

		try {
			expect(own(await plan("letters", colors, 1024)).every(layer => layer.untinted === undefined)).toBe(true)
		} finally {
			close()
		}
	})
})

describe("the layer of a text with a reflection", () => {
	it.each(["whole", "paragraphs", "letters"] as const)("holds all of it (%s)", async kind => {
		const text = body(
			`<a:p>${`<a:r><a:rPr lang="en-GB" sz="9600">${REFLECTION}</a:rPr><a:t>Wo</a:t></a:r>`}</a:p>`,
			'<a:bodyPr anchor="b"/>'
		)
		const { plan, close } = await open("", text)

		try {
			const layers = await plan(kind)
			let checked = 0

			for (const layer of kind === "whole" ? layers.filter(({ shape }) => shape === 3) : own(layers)) {
				for (const [k, call] of callsOf(layer).entries()) {
					if (call.op !== "rect" || !((call.transform[3] ?? 0) < 0)) continue

					const [, y, , height] = call.args as number[]
					const ends = [y ?? 0, (y ?? 0) + (height ?? 0)].map(at => (call.transform[3] ?? 0) * at + (call.transform[5] ?? 0))

					expect(Math.max(...ends), `band ${String(k)}`).toBeLessThanOrEqual(layer.height)
					checked++
				}
			}

			expect(checked).toBeGreaterThan(0)
		} finally {
			close()
		}
	})
})

describe("the frame of a letter's layer", () => {
	const WITH_REFLECTION = `<a:p><a:r><a:rPr lang="en-GB">${REFLECTION}</a:rPr><a:t>One</a:t></a:r></a:p>`

	it("is its line's box, whatever effects reach past it and however high its shape is", async () => {
		const framed = async (spPr: string, text: string, height = 1828800) => {
			const { plan, close } = await open(spPr, body(text), `${xfrm(914400, 914400, 4572000, height)}${RECT}`)

			try {
				return own(await plan("letters")).map(layer => ({
					frame: "frame" in layer ? layer.frame : undefined,
					height: layer.height
				}))
			} finally {
				close()
			}
		}
		const plain = await framed("", para("One"))
		const others = await Promise.all([
			framed(REFLECTION, para("One")),
			framed(REFLECTION, para("One"), 609600),
			framed("", WITH_REFLECTION),
			framed(SHADOW, para("One"))
		])

		expect(plain).toHaveLength(3)

		for (const { frame, height } of plain) {
			expect(frame).toMatchObject({ width: expect.any(Number) as number, height: expect.any(Number) as number })
			expect((frame as { height: number }).height).toBeLessThan(height)
		}

		for (const other of others) {
			expect(other.map(({ frame }) => frame)).toEqual(plain.map(({ frame }) => frame))
			expect(other[0]?.height).toBeGreaterThan(plain[0]?.height ?? Number.POSITIVE_INFINITY)
		}
	})
})
