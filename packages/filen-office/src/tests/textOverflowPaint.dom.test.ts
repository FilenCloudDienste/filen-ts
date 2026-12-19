// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, rgba, type TextBodyProps, type TextParagraph, type TextWarp } from "../core/drawingml/displayList"
import type { SlideRender } from "../core/presentation/output"
import type { PresentationSessionApi } from "../dom/presentation/protocol"
import { paintSlideCanvas } from "../dom/presentation/thumbs"
import { paintDrawing } from "../react/docx/paint/drawing"
import { paintSlide } from "../react/presentation/paint/slide"
import { fixtureDeck } from "./fixtures/presentation/deck"
import { fixtureSlideRender } from "./fixtures/presentation/slideRender"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { RecordingCanvas } from "./presentationCanvasRecorder"

// A text clip (a:bodyPr vertOverflow, horzOverflow) applied by the on-screen painters as by canvas and PDF: the docx
// drawing painter's SVG text, and a slide layer's text in the slide compositor and on a canvas.

function paragraph(text: string): TextParagraph {
	return {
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
				text,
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
}

// Three one-word paragraphs in a 100 × 50 px box at (10, 20).
function drawing(props: Partial<TextBodyProps>, warp?: TextWarp): DrawingData {
	const list = new DrawingList()

	list.width = 120
	list.height = 80
	list.addItem(
		ItemKind.TEXT,
		IDENTITY,
		10,
		20,
		100,
		50,
		0,
		0,
		-1,
		-1,
		list.text({
			kind: "body",
			body: {
				insets: { left: 0, top: 0, right: 0, bottom: 0 },
				anchor: "t",
				anchorCenter: false,
				vertical: "horz",
				wrap: true,
				rotation: 0,
				upright: false,
				columns: 1,
				columnSpacing: 0,
				autofit: "none",
				fontScale: 1,
				lineSpacingReduction: 0,
				...props
			},
			paragraphs: ["alpha", "beta", "gamma"].map(word => paragraph(word)),
			...(warp === undefined ? {} : { warp })
		}),
		-1,
		0,
		0
	)

	return drawingDataOf(list)
}

function svgOf(data: DrawingData): SVGSVGElement {
	return paintDrawing(data, { document, idPrefix: "t", imageUrl: () => undefined, measureText: text => text.length * 8 })
}

describe("the docx drawing painter's text clip", () => {
	it("clips the lines to the rectangle in their own space, as canvas and PDF do", () => {
		const svg = svgOf(drawing({ verticalOverflow: "clip", horizontalOverflow: "clip" }))
		const clipped = svg.querySelector("g[clip-path]")
		const id = /url\(#(.+)\)/u.exec(clipped?.getAttribute("clip-path") ?? "")?.[1] ?? ""
		const rect = svg.querySelector(`clipPath[id="${id}"] rect`)

		expect(svg.querySelector(`clipPath[id="${id}"]`)?.getAttribute("clipPathUnits")).toBe("userSpaceOnUse")
		expect([rect?.getAttribute("x"), rect?.getAttribute("y"), rect?.getAttribute("width"), rect?.getAttribute("height")]).toEqual([
			"10",
			"20",
			"100",
			"50"
		])
		// The lines are inside the clipped group, which carries no transform of its own.
		expect(clipped?.querySelectorAll("text").length).toBeGreaterThan(0)
		expect(clipped?.getAttribute("transform")).toBeNull()
	})

	it("cuts an ellipsis body and clips it too; leaves overflowing and warped text unclipped", () => {
		const cut = svgOf(drawing({ verticalOverflow: "ellipsis" }))

		expect(cut.querySelector("g[clip-path]")).not.toBeNull()
		expect([...cut.querySelectorAll("text")].map(text => text.textContent)).toEqual(["alpha", "beta…"])
		expect(svgOf(drawing({})).querySelector("g[clip-path]")).toBeNull()
		expect(
			svgOf(
				drawing({ verticalOverflow: "clip", horizontalOverflow: "clip" }, { preset: "textPlain", adjust: new Map() })
			).querySelector("g[clip-path]")
		).toBeNull()
	})
})

function slide(textClip?: readonly [number, number, number, number]): SlideRender {
	const fixture = fixtureSlideRender(fixtureDeck(), 0)
	const layer = fixture.layers[0]

	if (layer === undefined) throw new Error("no layer")

	return {
		...fixture,
		layers: [
			{
				...layer,
				text: fixtureTextPage(["Clipped text"]),
				textMatrix: [1, 0, 0, 1, 100, 50],
				...(textClip === undefined ? {} : { textClip })
			}
		]
	}
}

describe("a slide layer's text clip", () => {
	it("clips the painted text page in the slide compositor", () => {
		const painted = paintSlide(slide([0, -100_000, 80, 100_030]), {
			document,
			session: {} as PresentationSessionApi,
			signal: { aborted: false }
		})
		const page = painted.root.querySelector<HTMLElement>(".fo-slide-text .fo-docx-page-content")

		expect(page?.style.clipPath.replace(/\s*,\s*/gu, ",")).toBe("polygon(0px -100000px,80px -100000px,80px 100030px,0px 100030px)")
		painted.release()

		const plain = paintSlide(slide(), { document, session: {} as PresentationSessionApi, signal: { aborted: false } })

		expect(plain.root.querySelector<HTMLElement>(".fo-slide-text .fo-docx-page-content")?.style.clipPath ?? "").toBe("")
		plain.release()
	})

	it("clips the text on a canvas under the text matrix", () => {
		const ctx = new RecordingCanvas(192, 108)

		paintSlideCanvas(ctx, slide([0, 0, 80, 30]), 1, { image: () => undefined })

		const ops = ctx.calls.map(call => call.op)
		const rect = ctx.calls.findIndex(call => call.op === "rect" && call.args.join() === "0,0,80,30")

		expect(ctx.calls[rect]?.transform.slice(0, 6)).toEqual([1, 0, 0, 1, 100, 50])
		expect(ops[rect + 1]).toBe("clip")
		expect(ops.indexOf("fillText", rect)).toBeGreaterThan(rect)

		const plain = new RecordingCanvas(192, 108)

		paintSlideCanvas(plain, slide(), 1, { image: () => undefined })

		expect(plain.ops("rect").map(op => op.args)).not.toContainEqual([0, 0, 80, 30])
	})
})
