import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { AnimTarget, Behavior, LayerState, TimeNode, TimegraphSource, TimingTree } from "../core/anim/model"
import { byHsl, byRgb, lerpHsl, lerpRgb } from "../core/anim/attributes"
import { EFFECT_PRESETS } from "../core/anim/presets/effects/index"
import { compile, compileSource, instantiate } from "../core/anim/timegraph"
import { bytesSource } from "../core/opc/index"
import type { ColorModel, SlideNode } from "../core/presentation/model"
import { DEFAULT_THEME_COLORS } from "../core/presentation/edit/ops"
import { SERVICES, type CallContext, type EngineSession } from "../dom/presentation/engine"
import { openOdpCapability } from "../dom/presentation/engine/open/odp"
import { openPptxCapability } from "../dom/presentation/engine/open/pptx"
import { showCapability } from "../dom/presentation/engine/show"
import { presentationTextServices, viewParts } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { BUDGETS, TimingBuilder, animatedSlide, layersOf, shape } from "./animFixtures"
import { HmtxMeasurer, nodeFontAssets, nodeFontHost } from "./layoutFixtures"
import { odpBytes, page } from "./odpFixtures"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"

// A colour animation without p:from (ECMA-376 Part 1 §19.5.6) starts from the colour the shape shows: its own as the slide
// draws it, or the one an effect before it left.

const BLUE = 0x2563ebff
const RED = 0xff0000ff
const srgb = (rgb: string): ColorModel => ({ kind: "srgb", rgb })
const LIGHTER = { h: 0, s: 0, l: 30000 }

type Change = { readonly to: ColorModel } | { readonly by: NonNullable<Extract<Behavior, { type: "animClr" }>["by"]> }

function recolor(
	b: TimingBuilder,
	target: AnimTarget,
	attribute: string,
	change: Change,
	clrSpc: "rgb" | "hsl" = "rgb",
	dur = 1000
): TimeNode {
	return b.effect(0, { nodeType: "clickEffect" }, 0, [
		b.behavior({ type: "animClr", common: { target, attrNames: [attribute] }, clrSpc, ...change }, { dur })
	])
}

describe("a colour animation without a start", () => {
	const TARGET = { kind: "shape", shape: 2 } as const
	const played = (timing: TimingTree, paints: Float64Array | undefined): ((at: number) => LayerState["dom"]) => {
		const t = instantiate(
			compile(
				animatedSlide(
					timing,
					[2, 3, 4].map(id => shape(id))
				),
				layersOf([2, 3, 4]),
				BUDGETS,
				{ paints }
			)
		)

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "next" }, 1000)
		t.fire({ kind: "next" }, 5000)

		return at => t.sample(at)[0]?.dom
	}
	const paints = Float64Array.of(BLUE, 0x000000ff, 0xffffffff, ...Array.from({ length: 6 }, () => Number.NaN))

	it("moves from the layer's own colour to its end, or by its offset", () => {
		const b = new TimingBuilder()
		const to = played(b.root([b.mainSeq([b.click([[0, [recolor(b, TARGET, "fillcolor", { to: srgb("FF0000") })]]])])]), paints)

		expect(to(999)).toBeUndefined()
		expect(to(1000)).toEqual({ fill: BLUE })
		expect(to(1500)).toEqual({ fill: lerpRgb(BLUE, RED, 0.5) })
		expect(to(9000)).toEqual({ fill: RED })

		const h = new TimingBuilder()
		const hsl = played(h.root([h.mainSeq([h.click([[0, [recolor(h, TARGET, "stroke.color", { by: LIGHTER }, "hsl")]]])])]), paints)

		expect(hsl(1500)).toEqual({ stroke: byHsl(0x000000ff, LIGHTER, 0.5) })
		expect(hsl(9000)).toEqual({ stroke: byHsl(0x000000ff, LIGHTER, 1) })

		const c = new TimingBuilder()
		const color = played(c.root([c.mainSeq([c.click([[0, [recolor(c, TARGET, "fillcolor", { by: srgb("402010") })]]])])]), paints)

		expect(color(1500)).toEqual({ fill: byRgb(BLUE, 0x402010ff, 0.5) })
		expect(color(9000)).toEqual({ fill: 0x6583fbff })
	})

	it("applies its end at once to a layer of no one colour, and leaves it as drawn for an offset", () => {
		const b = new TimingBuilder()
		const to = played(b.root([b.mainSeq([b.click([[0, [recolor(b, TARGET, "fillcolor", { to: srgb("FF0000") })]]])])]), undefined)

		expect(to(1000)).toEqual({ fill: RED })

		for (const by of [LIGHTER, srgb("402010")]) {
			const c = new TimingBuilder()

			expect(
				played(c.root([c.mainSeq([c.click([[0, [recolor(c, TARGET, "fillcolor", { by })]]])])]), undefined)(1500)
			).toBeUndefined()
		}
	})

	it("starts each colour of a shape from its own when it dims them all", () => {
		const b = new TimingBuilder()
		const dim = played(b.root([b.mainSeq([b.click([[0, [recolor(b, TARGET, "ppt_c", { to: srgb("FF0000") })]]])])]), paints)

		expect(dim(1500)).toEqual({
			fill: lerpRgb(BLUE, RED, 0.5),
			stroke: lerpRgb(0x000000ff, RED, 0.5),
			textColor: lerpRgb(0xffffffff, RED, 0.5)
		})
	})

	it("goes on from the colour an effect before it holds, wherever that stands in the file", () => {
		const b = new TimingBuilder()
		const chained = played(
			b.root([
				b.mainSeq([
					b.click([[0, [recolor(b, TARGET, "fillcolor", { to: srgb("FF0000") })]]]),
					b.click([[0, [recolor(b, TARGET, "fillcolor", { by: LIGHTER }, "hsl")]]])
				])
			]),
			paints
		)

		expect(chained(5000)).toEqual({ fill: RED })
		expect(chained(9000)).toEqual({ fill: byHsl(RED, LIGHTER, 1) })

		const c = new TimingBuilder()
		const t = instantiate(
			compile(
				animatedSlide(
					c.root([
						c.mainSeq([]),
						c.interactive(3, [recolor(c, TARGET, "fillcolor", { to: srgb("00FF00") }, "hsl")]),
						c.interactive(4, [recolor(c, TARGET, "fillcolor", { to: srgb("FF0000") })])
					]),
					[2, 3, 4].map(id => shape(id))
				),
				layersOf([2, 3, 4]),
				BUDGETS,
				{ paints }
			)
		)
		const fill = (at: number): number | undefined => t.sample(at)[0]?.dom?.fill

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "click", shape: 4 }, 1000)
		expect(fill(1500)).toBe(lerpRgb(BLUE, RED, 0.5))
		t.fire({ kind: "click", shape: 3 }, 3000)
		expect(fill(3000)).toBe(RED)
		expect(fill(3500)).toBe(lerpHsl(RED, 0x00ff00ff, 0.5, "cw"))
		t.fire({ kind: "click", shape: 4 }, 5000)
		expect(fill(5000)).toBe(0x00ff00ff)
		expect(fill(6000)).toBe(RED)
	})

	it("plays in every colour emphasis of the gallery", () => {
		const names: string[] = []

		for (const preset of EFFECT_PRESETS) {
			const b = new TimingBuilder()
			const behaviors = preset
				.build({ target: TARGET, subtype: preset.subtypes[0] ?? 0, durationMs: 1000, color: srgb("00B050"), aspect: 4 / 3 })
				.map(node => (node.kind === "behavior" ? b.behavior(node.behavior, { ...node.ctn, id: 1000 + b.ctn().id }) : node))
			const start = behaviors.find(node => node.kind === "behavior" && node.behavior.type === "animClr")

			if (start === undefined) continue

			const dom = played(b.root([b.mainSeq([b.click([[0, [b.effect(2, { nodeType: "clickEffect" }, 0, behaviors)]]])])]), paints)
			const field = (["fill", "stroke", "textColor"] as const).filter(each => dom(1250)?.[each] !== undefined)

			names.push(preset.name)
			expect(field.length, preset.name).toBeGreaterThan(0)

			for (const each of field)
				expect(dom(1250)?.[each], preset.name).not.toBe({ fill: BLUE, stroke: 0x000000ff, textColor: 0xffffffff }[each])
		}

		expect(names).toHaveLength(11)
	})
})

describe("the colours the worker sends for it", () => {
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
				canvas: () => undefined,
				decode: () => Promise.resolve(undefined),
				copy: image => Promise.resolve(image),
				fontsReady: () => Promise.resolve()
			}
		})
	})

	afterAll(() => {
		installPresentationRealm(undefined)
	})

	async function sourceOf(
		format: "pptx" | "odp",
		bytes: Uint8Array,
		timing: (b: TimingBuilder, slide: SlideNode) => TimingTree
	): Promise<{ readonly source: TimegraphSource; readonly slide: SlideNode }> {
		const outcome = await (format === "pptx" ? openPptxCapability : openOdpCapability).open({
			source: bytesSource(bytes),
			sourceKind: "bytes",
			options: { format, fileName: `show.${format}` }
		})

		if (outcome.kind !== "opened") throw new Error(outcome.kind)

		const closers: (() => void)[] = []
		const session: EngineSession = {
			s: 1,
			deck: outcome.deck,
			package: outcome.package,
			options: { format, fileName: `show.${format}` },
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
		const slide = ref === undefined ? undefined : await viewParts(outcome.deck)?.slide(ref, context.slicing)

		if (ref === undefined || slide === undefined) throw new Error("no slide")

		const animated = { ...slide, timing: timing(new TimingBuilder(), slide) }

		outcome.deck.nodes.set(ref, animated)

		const { source } = await showCapability.timegraph(context, ref)

		for (const close of closers) close()

		if (source === undefined) throw new Error("no source")

		return { source, slide: animated }
	}

	const rect = (fill: string, line = "", preset = "rect"): string =>
		`${xfrm(914400, 914400, 1828800, 914400)}<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom>${fill}${line}`
	const solid = (rgb: string): string => `<a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill>`
	const run = (rgb: string, text: string): string => `<a:r><a:rPr lang="en-US">${solid(rgb)}</a:rPr><a:t>${text}</a:t></a:r>`
	const steps = (b: TimingBuilder, effects: readonly TimeNode[]): TimingTree => b.root([b.mainSeq([b.click([[0, effects]])])])
	const paintsOf = (source: TimegraphSource, layer: number): (number | undefined)[] =>
		[0, 1, 2].map(channel => {
			const paint = source.paints?.[layer * 3 + channel] ?? Number.NaN

			return Number.isNaN(paint) ? undefined : paint
		})

	it("are a shape's one fill, line and text colour where it is asked for, and none for several", async () => {
		const gradient =
			'<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>'
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						sp(
							2,
							"Plain",
							undefined,
							rect('<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>', `<a:ln w="38100">${solid("102030")}</a:ln>`),
							body(`<a:p>${run("AABBCC", "One")}</a:p><a:p>${run("AABBCC", "Two")}</a:p>`)
						) +
						sp(3, "Gradient", undefined, rect(gradient), body(`<a:p>${run("AABBCC", "One")}${run("DDEEFF", "Two")}</a:p>`)) +
						sp(4, "Can", undefined, rect(solid("00FF00"), "", "can")) +
						sp(5, "Unasked", undefined, rect(solid("00FF00")))
				}
			]
		})
		const all = ["fillcolor", "stroke.color", "style.color"]
		const { source, slide } = await sourceOf("pptx", bytes, b =>
			steps(b, [
				...[2, 3, 4].flatMap(id =>
					all.map(attribute => recolor(b, { kind: "shape", shape: id }, attribute, { to: srgb("FF0000") }))
				),
				b.spin(5, "withEffect")
			])
		)

		expect([...source.layers.shapes]).toEqual([2, 3, 4, 5])
		expect(paintsOf(source, 0)).toEqual([0x4472c4ff, 0x102030ff, 0xaabbccff])
		expect(paintsOf(source, 1)).toEqual([undefined, undefined, undefined])
		expect(paintsOf(source, 2)[0]).toBeUndefined()
		expect(paintsOf(source, 3)).toEqual([undefined, undefined, undefined])

		const t = instantiate(compileSource(slide.ref, structuredClone(source), BUDGETS))

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "next" }, 0)
		expect(t.sample(500)[0]?.dom).toEqual({
			fill: lerpRgb(0x4472c4ff, RED, 0.5),
			stroke: lerpRgb(0x102030ff, RED, 0.5),
			textColor: lerpRgb(0xaabbccff, RED, 0.5)
		})
	})

	// The page draws a fill's and a line's transparency beside their colour (fill-opacity), a letter's in it.
	it("leave the transparency of a fill and a line to the shape, and keep a text's", async () => {
		const half = (rgb: string): string => `<a:solidFill><a:srgbClr val="${rgb}"><a:alpha val="50000"/></a:srgbClr></a:solidFill>`
		const bytes = buildPptx({
			slides: [
				{
					shapes: sp(
						2,
						"Glass",
						undefined,
						rect(half("2563EB"), `<a:ln w="38100">${half("102030")}</a:ln>`),
						body(`<a:p><a:r><a:rPr lang="en-US">${half("AABBCC")}</a:rPr><a:t>One</a:t></a:r></a:p>`)
					)
				}
			]
		})

		for (const change of [{ to: srgb("FF0000") }, { by: LIGHTER }]) {
			const { source, slide } = await sourceOf("pptx", bytes, b =>
				steps(
					b,
					["fillcolor", "stroke.color", "style.color"].map(attribute =>
						recolor(b, { kind: "shape", shape: 2 }, attribute, change, "to" in change ? "rgb" : "hsl")
					)
				)
			)

			expect(paintsOf(source, 0)).toEqual([BLUE, 0x102030ff, 0xaabbcc80])

			const t = instantiate(compileSource(slide.ref, structuredClone(source), BUDGETS))

			t.fire({ kind: "slideBegin" }, 0)
			t.fire({ kind: "next" }, 0)

			for (const at of [0, 500, 5000]) {
				const dom = t.sample(at)[0]?.dom

				expect([(dom?.fill ?? 0) & 255, (dom?.stroke ?? 0) & 255]).toEqual([255, 255])
			}

			expect((t.sample(0)[0]?.dom?.textColor ?? 0) & 255).toBe(0x80)
		}
	})

	it("are a paragraph's or a run's own text colour, and left out of a slide that needs none", async () => {
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						sp(2, "Lines", undefined, rect(""), body(`<a:p>${run("AABBCC", "One")}</a:p><a:p>${run("DDEEFF", "Two")}</a:p>`)) +
						sp(3, "Words", undefined, rect(""), body(`<a:p>${run("AABBCC", "ab")}${run("DDEEFF", "cd")}</a:p>`))
				}
			]
		})
		const { source } = await sourceOf("pptx", bytes, b => {
			const letters = recolor(b, { kind: "shape", shape: 3 }, "style.color", { to: srgb("FF0000") })

			return steps(b, [
				recolor(b, { kind: "text", shape: 2, unit: "para", start: 0, end: 0 }, "style.color", { by: LIGHTER }, "hsl"),
				recolor(b, { kind: "text", shape: 2, unit: "para", start: 1, end: 1 }, "style.color", { by: LIGHTER }, "hsl"),
				{ ...letters, ctn: { ...letters.ctn, iterate: { type: "lt", interval: { ms: 100 }, backwards: false } } } as TimeNode
			])
		})
		const colors = Array.from(source.layers.shapes, (id, k) => [id, source.layers.ranges?.[k]?.start, paintsOf(source, k)[2]])

		expect(colors).toEqual([
			[2, undefined, undefined],
			[2, 0, 0xaabbccff],
			[2, 1, 0xddeeffff],
			[3, undefined, undefined],
			[3, -1, undefined],
			[3, 0, 0xaabbccff],
			[3, 1, 0xaabbccff],
			[3, 2, 0xddeeffff],
			[3, 3, 0xddeeffff]
		])

		const none = await sourceOf("pptx", bytes, b => steps(b, [b.spin(2, "clickEffect")]))

		expect(none.source.paints).toBeUndefined()
	})

	it("resolves a theme colour of the timing in a deck without a theme against the package's own", async () => {
		const bytes = odpBytes({
			automatic:
				'<style:style style:name="g" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#2563eb"/></style:style>',
			body: page('<draw:rect draw:style-name="g" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"/>')
		})
		const { source, slide } = await sourceOf("odp", bytes, (b, own) =>
			steps(b, [
				recolor(b, { kind: "shape", shape: own.shapes[0]?.id ?? -1 }, "fillcolor", {
					to: { kind: "scheme", slot: "accent2" }
				})
			])
		)
		const t = instantiate(compileSource(slide.ref, structuredClone(source), BUDGETS))
		const accent = (Number.parseInt(DEFAULT_THEME_COLORS.accent2, 16) * 256 + 255) >>> 0

		t.fire({ kind: "slideBegin" }, 0)
		t.fire({ kind: "next" }, 0)
		expect(t.sample(0)[0]?.dom).toEqual({ fill: BLUE })
		expect(t.sample(500)[0]?.dom).toEqual({ fill: lerpRgb(BLUE, accent, 0.5) })
		expect(t.sample(5000)[0]?.dom).toEqual({ fill: accent })
	})
})
