import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { addEffectsOp, effectNodes, effectTimingOp, slideEffects } from "../core/presentation/edit/commands/timing"
import type { SlideNode } from "../core/presentation/model"
import { odpBytes } from "./odpFixtures"
import { entriesOf, odpApplier, openOdpDeck, saveDeck, slideAt, text } from "./odpWriteFixtures"
import { freshFromPptx } from "./odpWriteFreshFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"

// The colours of animations in ODP, which has no theme: an effect authored in an ODP deck, and a pptx deck's effects
// converted to ODP by the slide's own theme and colour map.

const PAGE =
	'<draw:page draw:name="a" draw:master-page-name="M"><draw:custom-shape draw:name="Box" svg:x="18cm" svg:y="15cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape></draw:page>'

function colorsOf(slide: SlideNode): unknown[] {
	return effectNodes(slide.timing).flatMap(effect =>
		effect.ctn.children.flatMap(child =>
			child.kind === "behavior" && child.behavior.type === "animClr" ? [child.behavior.to ?? child.behavior.by] : []
		)
	)
}

async function authored(id: number, options: { readonly color?: { readonly kind: "scheme"; readonly slot: "accent3" } } = {}) {
	const opened = await openOdpDeck(odpBytes({ body: PAGE }))
	const slide = slideAt(opened, 0)
	const preset = effectPreset("emph", id)
	const op =
		preset === undefined
			? undefined
			: addEffectsOp(slide.ref, [], [{ id: slide.shapes[0]?.id ?? -1 }], { preset, aspect: 4 / 3, ...options })

	if (op === undefined) throw new Error("no op")

	expect(odpApplier(opened)(op)).toBeUndefined()

	const saved = await saveDeck(opened)

	expect(saved.outcome.kind).toBe("written")

	return { content: text((await entriesOf(saved.bytes)).get("content.xml")), reopened: await openOdpDeck(saved.bytes) }
}

describe("the colours of effects in an ODP", () => {
	it("holds the colour of each coloured emphasis after a save, its default and one picked", async () => {
		for (const [id, count] of [
			[1, 1],
			[3, 1],
			[7, 1],
			[19, 2],
			[28, 1]
		] as const) {
			expect(colorsOf(slideAt((await authored(id)).reopened, 0)), String(id)).toEqual(
				Array.from({ length: count }, () => ({ kind: "srgb", rgb: "F97316" }))
			)
			expect(colorsOf(slideAt((await authored(id, { color: { kind: "scheme", slot: "accent3" } })).reopened, 0)), String(id)).toEqual(
				Array.from({ length: count }, () => ({ kind: "srgb", rgb: "6B7280" }))
			)
		}
	})

	it("holds what Darken, Lighten, Desaturate and the complementary colours add, and an edit of its duration keeps it", async () => {
		for (const [id, by, held] of [
			[21, "hsl(180,0%,0%)", { h: 10_800_000, s: 0, l: 0 }],
			[22, "hsl(120,0%,0%)", { h: 7_200_000, s: 0, l: 0 }],
			[23, "hsl(180,50%,0%)", { h: 10_800_000, s: 50_000, l: 0 }],
			[24, "hsl(0,0%,-30%)", { h: 0, s: 0, l: -30_000 }],
			[25, "hsl(0,-100%,0%)", { h: 0, s: -100_000, l: 0 }],
			[30, "hsl(0,0%,30%)", { h: 0, s: 0, l: 30_000 }]
		] as const) {
			const { content, reopened } = await authored(id)
			const slide = slideAt(reopened, 0)

			expect(content, String(id)).toContain(`smil:by="${by}"`)
			expect(colorsOf(slide), String(id)).toEqual([held])

			const effects = slideEffects(slide.timing)
			const row = effects.kind === "effects" ? effects.rows[0]?.id : undefined
			const op = row === undefined ? undefined : effectTimingOp(slide.ref, [row], { durationMs: 4000 })

			if (op === undefined) throw new Error("no op")

			expect(odpApplier(reopened)(op)).toBeUndefined()

			const again = text((await entriesOf((await saveDeck(reopened)).bytes)).get("content.xml"))

			expect(again).toMatch(/<anim:animateColor[^>]*smil:dur="4s"/u)
			expect(again).toContain(`smil:by="${by}"`)
		}
	})

	// One click effect of `behaviors` on shape 2.
	const timing = (behaviors: string): string =>
		'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>' +
		'<p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="4" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>' +
		`<p:par><p:cTn id="5" presetID="19" presetClass="emph" presetSubtype="0" fill="hold" nodeType="clickEffect"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${behaviors}</p:childTnLst></p:cTn></p:par>` +
		"</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"
	const common = (id: number, name: string): string =>
		`<p:cBhvr><p:cTn id="${String(id)}" dur="2000" fill="hold"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>${name}</p:attrName></p:attrNameLst></p:cBhvr>`
	const converted = async (behaviors: string, map = "") => {
		const fresh = await freshFromPptx(
			buildPptx({
				slides: [
					{
						shapes: sp(
							2,
							"A",
							undefined,
							`${xfrm(914400, 914400, 1371600, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
						),
						after: map + timing(behaviors)
					}
				]
			})
		)

		if ("kind" in fresh) throw new Error(fresh.reason)

		return { report: fresh.report, content: text((await entriesOf(fresh.bytes)).get("content.xml")) }
	}

	it("converts a pptx's theme colours, at every place a behaviour holds one, to what they stand for on the slide", async () => {
		const behaviors =
			`<p:animClr clrSpc="rgb">${common(6, "fillcolor")}<p:from><a:schemeClr val="bg1"/></p:from><p:to><a:schemeClr val="accent2"><a:lumMod val="50000"/></a:schemeClr></p:to></p:animClr>` +
			`<p:animClr clrSpc="hsl">${common(7, "stroke.color")}<p:by><p:hsl h="0" s="-12549" l="-25098"/></p:by></p:animClr>` +
			`<p:set>${common(8, "style.color")}<p:to><p:clrVal><a:schemeClr val="tx1"/></p:clrVal></p:to></p:set>` +
			`<p:anim calcmode="discrete" valueType="clr">${common(9, "style.color")}<p:tavLst><p:tav tm="0"><p:val><p:clrVal><a:schemeClr val="accent1"/></p:clrVal></p:val></p:tav><p:tav tm="50000"><p:val><p:clrVal><a:srgbClr val="102030"/></p:clrVal></p:val></p:tav></p:tavLst></p:anim>`
		const { report, content } = await converted(behaviors)

		expect(content.match(/smil:(?:from|to|by|values)="[^"]*"/gu)).toEqual([
			'smil:from="#ffffff"',
			'smil:to="#843c0b"',
			'smil:by="hsl(0,-12.549%,-25.098%)"',
			'smil:to="#000000"',
			'smil:values="#4472c4;#102030"'
		])
		expect(report.omitted).toEqual({})

		// The slide's own colour map: its bg1 is the theme's dk1.
		const swapped = await converted(
			behaviors,
			'<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>'
		)

		expect(swapped.content).toContain('smil:from="#000000"')
		expect(swapped.content).toContain('smil:to="#ffffff"')
	})

	it("counts a colour that stands for none as lost", async () => {
		const { report, content } = await converted(
			`<p:animClr clrSpc="rgb">${common(6, "fillcolor")}<p:to><a:schemeClr val="phClr"/></p:to></p:animClr>`
		)

		expect(content).toContain("<anim:animateColor")
		expect(content).not.toContain("smil:to=")
		expect(report.omitted).toEqual({ "animation colour": 1 })
	})
})
