import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { installPresentationRealm } from "../dom/presentation/services"
import { openPdf, pageText } from "./docxPdfFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { deckPdf, installTestRealm, openDeck } from "./presentationExportFixtures"

// Equations in a slide's text drawn in the PDF from their math, in their text's colour: one whose text has no fill is
// not drawn, as on the slide.

const EMU = 9525
const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"
const A14 = "http://schemas.microsoft.com/office/drawing/2010/main"

function equation(fill: string, token: string): string {
	return `<a:p><a14:m xmlns:a14="${A14}"><m:oMathPara xmlns:m="${MATH}"><m:oMath><m:r><a:rPr lang="en-GB">${fill}</a:rPr><m:t>${token}</m:t></m:r></m:oMath></m:oMathPara></a14:m></a:p>`
}

function deck(paragraphs: string): Uint8Array {
	const box = `<a:xfrm><a:off x="${String(100 * EMU)}" y="${String(100 * EMU)}"/><a:ext cx="${String(600 * EMU)}" cy="${String(300 * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`

	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: [{ shapes: sp(2, "Box", undefined, box, body(paragraphs)) }]
	})
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("presentation PDF equations", () => {
	it("draws a filled equation in its colour and leaves out one without a fill", { timeout: 60_000 }, async () => {
		const paragraphs =
			para("Shown") + equation('<a:solidFill><a:srgbClr val="C04020"/></a:solidFill>', "q") + equation("<a:noFill/>", "z")
		const pdf = await openPdf((await deckPdf(await openDeck(deck(paragraphs)))).bytes)
		const text = await pageText(pdf, 1)
		const operators = await (await pdf.getPage(1)).getOperatorList()
		const fills = operators.fnArray.flatMap((op, k) =>
			op === OPS.setFillRGBColor ? [String((operators.argsArray[k] as unknown[])[0]).toLowerCase()] : []
		)

		expect(text).toContain("q")
		expect(text).not.toContain("z")
		expect(fills).toContain("#c04020")
	})
})
