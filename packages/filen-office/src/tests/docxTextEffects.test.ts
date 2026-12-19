import { describe, expect, it } from "vitest"
import { writeDocxPdf } from "../core/docx/pdf/write"
import { runCss, runFilter } from "../core/docx/reflow/css"
import { bytesSource } from "../core/opc/index"
import { DocxEngine } from "../dom/docx/index"
import { docxPdfSnapshot } from "../dom/docx/pdfClient"
import { NAMESPACES, buildDocx } from "./docxSynthetic"
import { pdfAssets } from "./docxPdfFixtures"
import { GLOW, GRADIENT, OUTLINE, REFLECTION, SHADOW, docx } from "./docxTextEffectsFixtures"
import { engineServices } from "./engineFixtures"
import { layOut } from "./layoutFixtures"

// Word's Text Effects and WordArt styles on runs (w14:textFill, w14:textOutline, w14:glow, w14:shadow,
// w14:reflection): resolved with the run through the style cascade, and drawn in the PDF export as far as it can.

async function refused(bytes: Uint8Array): Promise<{ effects: number | undefined; paints: number }> {
	const engine = new DocxEngine(
		bytesSource(bytes),
		engineServices({ yield: () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs: 8 }),
		() => undefined,
		{ retain: true, view: "final" }
	)

	await engine.run()

	const live = engine.pdfSource()

	if (live === undefined) throw new Error("not laid out")

	const snapshot = await docxPdfSnapshot(live, { title: "Effects" })
	const result = await writeDocxPdf(snapshot, { assets: pdfAssets, deterministic: true })

	engine.close()

	return { effects: result.report.refused.get("effects"), paints: snapshot.paints?.length ?? 0 }
}

describe("Word text effects on runs", () => {
	it("resolves a run's fill, outline, shadow, glow and reflection with it", async () => {
		const layout = await layOut(docx(SHADOW + OUTLINE + GRADIENT + GLOW + REFLECTION))
		const effects = layout.styleInfo.find(info => info.run?.textEffects !== undefined)?.run?.textEffects

		expect(effects?.fill).toEqual({
			kind: "gradient",
			stops: [
				[0, 0x0000ffff],
				[1, 0x008000ff]
			],
			angle: 90
		})
		expect(effects?.outline).toEqual({ width: 0.75, fill: { kind: "solid", color: 0xff0000ff } })
		expect(effects?.shadow?.color).toBe(0x00000066)
		expect(effects?.shadow?.dx).toBeCloseTo(1.5 * Math.SQRT1_2, 6)
		expect(effects?.shadow?.dy).toBeCloseTo(1.5 * Math.SQRT1_2, 6)
		expect(effects?.glow).toEqual({ radius: 5, color: 0xffc00099 })
		expect(effects?.reflection?.startAlpha).toBeCloseTo(0.55, 6)
		expect(effects?.reflection?.endPos).toBeCloseTo(0.455, 6)
		// The plain run has none.
		expect(layout.styleInfo.filter(info => info.run !== undefined && info.run.textEffects === undefined).length).toBeGreaterThan(0)
	})

	it("a style's effects cascade per effect into the runs of that style", async () => {
		const layout = await layOut(
			buildDocx({
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data:
							`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NAMESPACES}>` +
							`<w:style w:type="character" w:styleId="Art"><w:name w:val="Art"/><w:rPr>${GLOW}${OUTLINE}</w:rPr></w:style></w:styles>`
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }],
				body:
					'<w:p><w:r><w:rPr><w:rStyle w:val="Art"/>' +
					'<w14:glow w14:rad="25400"><w14:srgbClr w14:val="0000FF"/></w14:glow></w:rPr><w:t>Styled</w:t></w:r></w:p>'
			})
		)
		const effects = layout.styleInfo.find(info => info.run?.textEffects !== undefined)?.run?.textEffects

		expect(effects?.glow).toEqual({ radius: 2, color: 0x0000ffff })
		expect(effects?.outline?.width).toBe(0.75)
	})

	it("reads w14:alpha as transparency, as Word writes it", async () => {
		const layout = await layOut(
			docx(
				'<w14:textFill><w14:solidFill><w14:srgbClr w14:val="FF0000"><w14:alpha w14:val="100000"/></w14:srgbClr></w14:solidFill></w14:textFill>'
			)
		)
		const effects = layout.styleInfo.find(info => info.run?.textEffects !== undefined)?.run?.textEffects

		expect(effects?.fill).toEqual({ kind: "solid", color: 0xff000000 })
	})

	it("drops a shadow that draws nothing: scaled to zero, or exactly under an opaque glyph", async () => {
		const none = async (rPr: string): Promise<boolean> =>
			(await layOut(docx(rPr))).styleInfo.every(info => info.run?.textEffects?.shadow === undefined)
		const shadow = (attributes: string): string => `<w14:shadow ${attributes}><w14:srgbClr w14:val="000000"/></w14:shadow>`
		const under = shadow('w14:blurRad="0" w14:dist="0" w14:dir="0" w14:sx="100000" w14:sy="100000"')

		expect(await none(shadow('w14:blurRad="0" w14:dist="0" w14:dir="0" w14:sx="0" w14:sy="0"'))).toBe(true)
		expect(await none(shadow('w14:blurRad="38100" w14:dist="19050" w14:dir="0" w14:sx="0" w14:sy="100000"'))).toBe(true)
		expect(await none(under)).toBe(true)
		// Seen through a hollow glyph, it still shows.
		expect(await none(`${under}<w14:textFill><w14:noFill/></w14:textFill>`)).toBe(false)
		expect((await refused(docx(shadow('w14:blurRad="0" w14:dist="0" w14:dir="0" w14:sx="0" w14:sy="0"')))).effects).toBeUndefined()
	})

	it("keeps a highlight behind a gradient-filled run in the reflowed view", async () => {
		const layout = await layOut(docx(`<w:highlight w:val="yellow"/>${GRADIENT}`))
		const run = layout.styleInfo.find(info => info.run?.textEffects !== undefined)?.run

		if (run === undefined) throw new Error("no effects run")

		const css = runCss(run)

		expect(css).toContain("background-clip: text, border-box")
		expect(css).not.toContain("background-color")
	})

	it("draws a filtered run's highlight outside the filter, so its shadow is of the glyphs only", async () => {
		for (const fill of [GRADIENT, "<w14:textFill><w14:noFill/></w14:textFill>"]) {
			const layout = await layOut(docx(`<w:highlight w:val="yellow"/>${fill}${SHADOW}`))
			const run = layout.styleInfo.find(info => info.run?.textEffects !== undefined)?.run

			if (run === undefined) throw new Error("no effects run")

			const css = runCss(run)
			const filter = runFilter(run)

			expect(css).not.toContain("filter")
			expect(css).not.toContain("background-color")
			expect(css).not.toContain("border-box")
			expect(filter?.filter).toContain("drop-shadow(")
			expect(filter?.backdrop).toContain("background-color: #")
		}

		// A solid glyph's text-shadow is of the glyphs already: no filter, the highlight on the run.
		const solid = (await layOut(docx(`<w:highlight w:val="yellow"/>${SHADOW}`))).styleInfo.find(
			info => info.run?.textEffects !== undefined
		)?.run

		if (solid === undefined) throw new Error("no effects run")

		expect(runFilter(solid)).toBeUndefined()
		expect(runCss(solid)).toContain("text-shadow:")
		expect(runCss(solid)).toContain("background-color")
	})

	it("sizes and shifts a filtered run's backdrop by the run's font, and hides it with hidden text", async () => {
		const shadowed = `<w14:textFill><w14:noFill/></w14:textFill>${SHADOW}`
		const raised = (
			await layOut(
				docx(
					`<w:rFonts w:ascii="Impact" w:hAnsi="Impact"/><w:sz w:val="56"/><w:highlight w:val="yellow"/><w:vertAlign w:val="superscript"/>${shadowed}`
				)
			)
		).styleInfo.find(info => info.run?.textEffects !== undefined)?.run

		if (raised === undefined) throw new Error("no effects run")

		const backdrop = runFilter(raised)?.backdrop ?? ""

		expect(backdrop).toContain("font-family: ")
		expect(backdrop).toContain("Impact")
		expect(backdrop).toContain("font-size: 18.67pt")
		expect(backdrop).toContain("vertical-align: super")
		// The glyphs ride the backdrop's shift: not shifted twice.
		expect(runCss(raised)).not.toContain("vertical-align")
		expect(runCss(raised)).toContain("font-size: 18.67pt")

		const bordered = (await layOut(docx(`<w:bdr w:val="single" w:sz="4" w:space="0" w:color="FF0000"/>${shadowed}`))).styleInfo.find(
			info => info.run?.textEffects !== undefined
		)?.run

		if (bordered === undefined) throw new Error("no effects run")

		// Hidden text is not laid out: the same run, hidden.
		const hidden = { ...bordered, vanish: true, specVanish: false }

		expect(runFilter(hidden)?.backdrop).toContain("border: ")
		expect(runFilter(hidden)?.backdrop).toContain("display: var(--fo-reflow-hidden, none)")

		// Without a backdrop the glyphs' element shifts itself.
		const bare = (await layOut(docx(`<w:position w:val="12"/>${shadowed}`))).styleInfo.find(
			info => info.run?.textEffects !== undefined
		)?.run

		if (bare === undefined) throw new Error("no effects run")

		expect(runFilter(bare)?.backdrop).toBeUndefined()
		expect(runCss(bare)).toContain("vertical-align: 6pt")
	})

	it("counts the glow, shadow and reflection the PDF leaves out, and draws the fill and outline", async () => {
		const lost = await refused(docx(SHADOW + GRADIENT))
		const drawn = await refused(docx(OUTLINE + GRADIENT))

		expect(lost.effects).toBeGreaterThan(0)
		expect(drawn.effects).toBeUndefined()
		expect(drawn.paints).toBeGreaterThan(0)
		expect((await refused(docx(REFLECTION))).effects).toBeGreaterThan(0)
	})
})
