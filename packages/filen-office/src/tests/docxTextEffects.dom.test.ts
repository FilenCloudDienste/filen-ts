// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { DocxEngine, type DocxEvent, type DocxTextPaints, type DocxTextStyle } from "../dom/docx/index"
import { drawingTextCss } from "../react/docx/paint/page"
import { GLOW, GRADIENT, OUTLINE, SHADOW, docx } from "./docxTextEffectsFixtures"
import { engineServices } from "./engineFixtures"

// Word's Text Effects and WordArt styles on runs: shipped with the styles and drawn by the page painter.

async function shipped(bytes: Uint8Array): Promise<{ styles: DocxTextStyle[]; paints: DocxTextPaints }> {
	const styles: DocxTextStyle[] = []
	const paints: { [K in keyof DocxTextPaints]: DocxTextPaints[K][number][] } = { paints: [], strokes: [], textEffects: [] }
	const engine = new DocxEngine(
		bytesSource(bytes),
		engineServices({ yield: () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs: 8 }),
		(event: DocxEvent) => {
			if (event.type !== "pages") return

			styles.push(...event.styles)
			paints.paints.push(...(event.textPaints?.paints ?? []))
			paints.strokes.push(...(event.textPaints?.strokes ?? []))
			paints.textEffects.push(...(event.textPaints?.textEffects ?? []))
		},
		{ view: "final" }
	)

	await engine.run()
	engine.close()

	return { styles, paints }
}

describe("Word text effects on runs: page painter", () => {
	it("ships the fill, outline and effects the page painter draws", async () => {
		const { styles, paints } = await shipped(docx(SHADOW + OUTLINE + GRADIENT + GLOW))
		const style = styles.find(entry => entry.paint !== undefined)

		if (style === undefined) throw new Error("no effects style")

		expect(paints.paints[style.paint ?? -1]?.kind).toBe("linear")
		expect(paints.strokes[style.outline ?? -1]?.width).toBeCloseTo(1, 6)
		expect(paints.textEffects[style.effects ?? -1]?.map(effect => effect.kind)).toEqual(["outerShadow", "glow"])

		const css = drawingTextCss(style, paints)

		expect(css).toContain("background-clip:text")
		expect(css).toContain("-webkit-text-stroke:1px rgba(255,0,0,1)")
		expect(css).toContain("drop-shadow(")
		// Runs without effects draw as before.
		expect(styles.filter(entry => entry.paint === undefined && entry.outline === undefined && entry.effects === undefined)).not.toEqual(
			[]
		)
	})

	it("draws a hollow outlined run without its fill", async () => {
		const { styles, paints } = await shipped(docx(`<w14:textFill><w14:noFill/></w14:textFill>${OUTLINE}`))
		const style = styles.find(entry => entry.outline !== undefined)

		expect(style?.alpha).toBe(0)
		expect(drawingTextCss(style, paints)).toContain("-webkit-text-fill-color:transparent")
	})
})
