import { describe, expect, it } from "vitest"
import { Relationships } from "../core/opc/relationships"
import { readBlipFill, readEffects } from "../core/pptx/read/drawing"
import { partReader } from "../core/pptx/read/xml"
import { DeckTally } from "../core/presentation/budget"
import type { Effect, FillProps, ShapeNode } from "../core/presentation/model"
import { effectsXml, fillXml } from "../core/presentation/render/markup"
import { renderSlide } from "../core/presentation/render/slide"
import type { SlideLayer } from "../core/presentation/output"
import { outerEffectsBox } from "../dom/presentation/thumbs"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { SLIDE, SLIDE_PART, THEME, THEME_PART, deckOf, renderServices, xfrm } from "./fixtures/presentation/renderDeck"

// rotWithShape="0" fills and shadows on a turned slide shape keep the page's orientation (ECMA-376 §20.1.8.14,
// §20.1.8.33, §20.1.8.49), and a skewed outer shadow keeps its kx/ky through the model.

const EMU = 9525
const SLICING = { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 }
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const BLACK = { kind: "srgb", rgb: "000000" } as const

function round(values: ArrayLike<number> | undefined): number[] {
	return Array.from(values ?? [], value => Math.round(value * 1000) / 1000 + 0)
}

// The page offset of a drawing-space offset through a layer's matrix.
function onPage(layer: SlideLayer | undefined, dx: number, dy: number): number[] {
	const [a = 1, b = 0, c = 0, d = 1] = layer?.matrix ?? []

	return round([a * dx + c * dy, b * dx + d * dy])
}

function shadowed(rot: number, effect: Effect, kind: ShapeNode["kind"] = "sp"): ShapeNode {
	return {
		id: 2,
		name: "Shape",
		hidden: false,
		kind,
		xfrm: xfrm(0, 0, 200 * EMU, 100 * EMU, { rot }),
		props: {
			...(kind === "sp" ? { fill: { kind: "solid", color: { kind: "srgb", rgb: "336699" } } } : {}),
			effects: { effects: [effect] }
		},
		...(kind === "grpSp"
			? {
					xfrm: xfrm(0, 0, 200 * EMU, 100 * EMU, { rot, chX: 0, chY: 0, chCx: 200 * EMU, chCy: 100 * EMU }),
					children: [
						{
							id: 3,
							name: "Child",
							hidden: false,
							kind: "sp",
							xfrm: xfrm(0, 0, 200 * EMU, 100 * EMU),
							props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "336699" } } }
						}
					]
				}
			: {})
	}
}

async function layerOf(shape: ShapeNode): Promise<SlideLayer | undefined> {
	const fixture = renderServices({ parts: { [THEME_PART]: THEME } })

	return (await renderSlide(deckOf([], [], [shape]), SLIDE, fixture.services, SLICING)).layers[0]
}

describe("outer shadows of a turned slide shape", () => {
	const shadow = (rotWithShape?: boolean): Extract<Effect, { kind: "outerShdw" | "innerShdw" }> => ({
		kind: "outerShdw",
		color: BLACK,
		blurRad: 0,
		dist: 10 * EMU,
		dir: 0,
		...(rotWithShape === undefined ? {} : { rotWithShape })
	})

	it("turns the shadow with the shape by default and keeps it on the page with rotWithShape off", async () => {
		const turned = await layerOf(shadowed(90 * 60000, shadow()))
		const upright = await layerOf(shadowed(90 * 60000, shadow(false)))
		const turnedShadow = turned?.drawing.shadows[0]
		const uprightShadow = upright?.drawing.shadows[0]

		expect(onPage(turned, turnedShadow?.dx ?? NaN, turnedShadow?.dy ?? NaN)).toEqual([0, 10])
		expect(onPage(upright, uprightShadow?.dx ?? NaN, uprightShadow?.dy ?? NaN)).toEqual([10, 0])
	})

	it("keeps a turned group's own rotWithShape-off shadow on the page, in the thumbnails' box too", async () => {
		const layer = await layerOf(shadowed(90 * 60000, shadow(false), "grpSp"))
		const effect = layer?.effects?.[0]

		expect(effect?.kind).toBe("outerShadow")

		if (effect?.kind !== "outerShadow" || layer === undefined) return

		expect(onPage(layer, effect.dx, effect.dy)).toEqual([10, 0])

		const own = await layerOf(shadowed(90 * 60000, { ...shadow(false), dist: 0 }, "grpSp"))
		const shifted = outerEffectsBox(layer, { width: 1000, height: 1000 })
		const still = own === undefined ? undefined : outerEffectsBox(own, { width: 1000, height: 1000 })

		expect(round([(shifted?.x ?? NaN) + (shifted?.width ?? NaN) - (still?.x ?? NaN) - (still?.width ?? NaN)])).toEqual([10])
	})

	it("skews a shadow by its kx and ky", async () => {
		const plain = await layerOf(shadowed(0, shadow()))
		const skewed = await layerOf(shadowed(0, { ...shadow(), kx: 30 * 60000, ky: -10 * 60000 }))

		expect(plain?.drawing.shadows[0]?.matrix).toBeUndefined()
		expect(skewed?.drawing.shadows[0]?.matrix).toBeDefined()
	})
})

describe("the model's rotWithShape and skew", () => {
	const context = (document: XmlDocument) => ({
		reader: partReader(document),
		part: SLIDE_PART,
		epoch: 0,
		relationships: new Relationships([]),
		tally: new DeckTally(),
		action: () => undefined
	})

	it("reads and writes an outer shadow's kx and ky", () => {
		const document = parseXml(
			new TextEncoder().encode(
				`<a:effectLst ${A}><a:outerShdw blurRad="0" dist="9525" dir="0" sx="90000" sy="-23000" kx="-1200000" ky="600000" algn="bl" rotWithShape="0"><a:srgbClr val="000000"/></a:outerShdw><a:innerShdw dist="9525" dir="0"><a:srgbClr val="000000"/></a:innerShdw></a:effectLst>`
			)
		)
		const effects = readEffects(context(document), document.documentElement())

		expect(effects.effects[0]).toMatchObject({ kind: "outerShdw", kx: -1200000, ky: 600000, algn: "bl", rotWithShape: false })
		expect(effects.effects[1]).not.toHaveProperty("kx")
		expect(effectsXml({ effects: effects.effects })).toContain('kx="-1200000" ky="600000"')
	})

	it("reads and writes a picture fill's rotWithShape", () => {
		const document = parseXml(
			new TextEncoder().encode(`<a:blipFill ${A} ${R} rotWithShape="0"><a:blip/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`)
		)
		const fill = readBlipFill(context(document), document.documentElement())

		expect(fill).toMatchObject({ kind: "picture", rotWithShape: false })
		expect(fillXml(fill, () => "rId1")).toMatch(/^<a:blipFill rotWithShape="0">/)

		const plain: FillProps = { kind: "picture", part: "/ppt/media/image1.png" }

		expect(fillXml(plain, () => "rId1")).toMatch(/^<a:blipFill>/)
	})
})
