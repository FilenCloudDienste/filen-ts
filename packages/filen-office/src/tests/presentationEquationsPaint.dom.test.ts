// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import type { MathElement } from "../core/math/index"
import { latexEquation, ommlMathTree } from "../core/presentation/math"
import type { SlideRender, TextPage } from "../core/presentation/output"
import { MATH_OBJECT } from "../core/presentation/text/page"
import type { PresentationSessionApi } from "../dom/presentation/protocol"
import { paintSlideCanvas } from "../dom/presentation/thumbs"
import { paintSlide } from "../react/presentation/paint/slide"
import { fixtureDeck } from "./fixtures/presentation/deck"
import { fixtureSlideRender } from "./fixtures/presentation/slideRender"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { RecordingCanvas } from "./presentationCanvasRecorder"

// A text page's equations are painted over their object boxes: as MathML in the run's size and colour on the page,
// and from their laid-out tokens and rules on a canvas.

function tree(latex: string): MathElement {
	const read = latexEquation(latex, true)
	const built = read.ok ? ommlMathTree(read.run.omml) : undefined

	if (built === undefined) throw new Error("no tree")

	return built
}

function render(text: TextPage): SlideRender {
	const fixture = fixtureSlideRender(fixtureDeck(), 0)

	return { ...fixture, layers: [{ ...fixture.layers[0], text }] } as unknown as SlideRender
}

function equationPage(color: string): TextPage {
	const base = fixtureTextPage(["x"])

	return {
		...base,
		page: {
			...base.page,
			objectCount: 1,
			objectFloats: Float32Array.from([10, 4, 40, 50]),
			objectInts: Int32Array.from([0, 1, 0]),
			objectKinds: Uint8Array.from([MATH_OBJECT])
		},
		maths: [{ tree: tree("\\frac{1}{2}"), size: 32, color, display: true }]
	}
}

describe("equations painted", () => {
	it("shows each equation as MathML in its object box, in its run's size and colour", () => {
		const painted = paintSlide(render(equationPage("FF0000")), {
			document,
			session: {} as PresentationSessionApi,
			signal: { aborted: false }
		})
		const box = painted.root.querySelector<HTMLElement>(".fo-docx-object")

		expect(box?.querySelector("math mfrac")).not.toBeNull()
		expect(box?.style.fontSize).toBe("32px")
		expect(box?.style.color).toMatch(/^(#ff0000|rgb\(255, 0, 0\))$/iu)
		painted.release()
	})

	it("draws an equation's tokens and fraction bar on a canvas, in its colour, and nothing for one drawn in none", () => {
		const ctx = new RecordingCanvas(192, 108)

		paintSlideCanvas(ctx, render(equationPage("FF0000")), 1, { image: () => undefined })

		const texts = ctx.calls.filter(call => call.op === "fillText").map(call => call.args[0])

		expect(texts).toEqual(expect.arrayContaining(["1", "2"]))
		expect(ctx.calls.some(call => call.op === "fillRect")).toBe(true)

		const hidden = new RecordingCanvas(192, 108)

		paintSlideCanvas(hidden, render(equationPage("")), 1, { image: () => undefined })

		expect(hidden.calls.filter(call => call.op === "fillText").map(call => call.args[0])).not.toEqual(
			expect.arrayContaining(["1", "2"])
		)
	})
})
