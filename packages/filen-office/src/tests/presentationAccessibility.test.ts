import { describe, expect, it } from "vitest"
import { contrastRatio, duplicateTitles } from "../core/presentation/accessibility"
import { slideRef } from "../core/presentation/model"
import { deckAccessibility } from "../dom/presentation/engine/accessibility"
import { body, buildPptx, para, sp, tree, xfrm } from "./pptxFixtures"
import { editHarness } from "./presentationEditFixtures"

// Check Accessibility: objects without alternative text, slides without a title or with another slide's title,
// text hard to tell from what is behind it, and a title a screen reader does not read first.

const WHITE_BG = '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>'
const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

function slide(shapes: string): { readonly shapes: string } {
	return { shapes: tree(shapes).replace("<p:cSld>", `<p:cSld>${WHITE_BG}`) }
}

function title(id: number, text: string): string {
	return sp(id, `Title ${String(id)}`, 'type="title"', "", body(para(text)))
}

function textBox(id: number, at: string, spPr: string, color: string, extra = ""): string {
	const run = `<a:p><a:r><a:rPr lang="en-GB"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:rPr><a:t>Some words</a:t></a:r></a:p>`

	return sp(id, `TextBox ${String(id)}`, undefined, `${at}${RECT}${spPr}`, body(run), extra)
}

const DECK = buildPptx({
	slides: [
		slide(
			title(2, "Intro") +
				// Light grey text on the white slide.
				textBox(3, xfrm(100, 1000, 1000, 300), "<a:noFill/>", "DDDDDD") +
				// A rectangle a screen reader cannot describe.
				sp(4, "Rectangle 3", undefined, `${xfrm(2000, 1000, 500, 500)}${RECT}`) +
				// A decorative one and a described one are fine.
				sp(5, "Rectangle 4", undefined, `${xfrm(2000, 1600, 500, 500)}${RECT}`, undefined, ' descr="A red square"') +
				// Black on black.
				textBox(6, xfrm(100, 1600, 1000, 300), '<a:solidFill><a:srgbClr val="000000"/></a:solidFill>', "111111")
		),
		slide(textBox(2, xfrm(100, 100, 1000, 300), "<a:noFill/>", "000000")),
		slide(
			// Read before the title.
			textBox(3, xfrm(100, 2000, 1000, 300), "<a:noFill/>", "000000") +
				title(2, " intro ") +
				// White text over a black rectangle behind it: its background is not the slide's, nothing is said.
				sp(
					4,
					"Backdrop",
					undefined,
					`${xfrm(100, 2500, 1000, 400)}${RECT}<a:solidFill><a:srgbClr val="000000"/></a:solidFill>`,
					undefined,
					' descr="Backdrop"'
				) +
				textBox(5, xfrm(150, 2550, 800, 300), "<a:noFill/>", "FFFFFF")
		)
	]
})

describe("Check Accessibility", () => {
	it("finds missing alt text and titles, hard-to-read text, duplicate titles and a title not read first", async () => {
		const harness = await editHarness(DECK)
		const [first, second, third] = harness.session.deck.slides
		const report = await deckAccessibility(harness.context)
		const pick = (index: number) =>
			report.issues
				.filter(issue => issue.index === index)
				.map(issue => [issue.kind, issue.object?.id, issue.ratio === undefined ? undefined : issue.ratio < 4.5])

		expect(report.capped).toBe(false)
		expect(report.issues.every(issue => issue.slide === [first, second, third][issue.index])).toBe(true)
		expect(pick(0)).toEqual([
			["missingAltText", 4, undefined],
			["lowContrast", 3, true],
			["lowContrast", 6, true],
			["duplicateTitle", undefined, undefined]
		])
		expect(pick(1)).toEqual([["missingTitle", undefined, undefined]])
		expect(pick(2)).toEqual([
			["readingOrder", 2, undefined],
			["duplicateTitle", undefined, undefined]
		])
		expect(report.issues.find(issue => issue.kind === "missingAltText")?.object).toEqual({ id: 4, name: "Rectangle 3", role: "shape" })
		harness.close()
	})

	it("skips decorative objects and an alt text on a group covers its members", async () => {
		const decorative =
			'<p:sp><p:nvSpPr><p:cNvPr id="4" name="Line"><a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
			`<p:spPr>${xfrm(0, 0, 10, 10)}${RECT}</p:spPr></p:sp>`
		const group =
			'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="5" name="Group 4" descr="Two boxes"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
			sp(6, "Box A", undefined, `${xfrm(0, 0, 10, 10)}${RECT}`) +
			sp(7, "Box B", undefined, `${xfrm(20, 0, 10, 10)}${RECT}`) +
			"</p:grpSp>"
		const harness = await editHarness(buildPptx({ slides: [slide(title(2, "Only") + decorative + group)] }))
		const report = await deckAccessibility(harness.context)

		expect(report.issues).toEqual([])
		harness.close()
	})

	it("reads text over other unfilled text boxes against the slide, and none over a filled one", async () => {
		const stacked = Array.from({ length: 12 }, (_, at) =>
			textBox(3 + at, xfrm(100 + at * 10, 1000, 1000, 300), "<a:noFill/>", "EEEEEE")
		).join("")
		const filled = sp(
			20,
			"Fill",
			undefined,
			`${xfrm(5000, 0, 1000, 1000)}${RECT}<a:solidFill><a:srgbClr val="000000"/></a:solidFill>`,
			undefined,
			' descr="Fill"'
		)
		const over = textBox(21, xfrm(5100, 100, 500, 300), "<a:noFill/>", "EEEEEE")
		const harness = await editHarness(buildPptx({ slides: [slide(title(2, "Only") + stacked + filled + over)] }))
		const report = await deckAccessibility(harness.context)

		expect(report.issues.map(issue => [issue.kind, issue.object?.id])).toEqual(
			Array.from({ length: 12 }, (_, at) => ["lowContrast", 3 + at])
		)
		harness.close()
	})

	it("stops once aborted", async () => {
		const harness = await editHarness(DECK)

		await expect(deckAccessibility({ ...harness.context, signal: { aborted: true, onAbort: () => undefined } })).rejects.toMatchObject({
			reason: "aborted"
		})
		harness.close()
	})

	it("measures contrast as WCAG does and finds titles alike in case and white space", () => {
		expect(contrastRatio("000000", "FFFFFF")).toBeCloseTo(21, 5)
		expect(contrastRatio("777777", "FFFFFF")).toBeCloseTo(4.48, 2)
		expect(contrastRatio("ABCDEF", "ABCDEF")).toBe(1)
		expect(
			duplicateTitles([
				{ slide: slideRef(1), index: 0, title: "Plan" },
				{ slide: slideRef(2), index: 1, title: "Summary" },
				{ slide: slideRef(3), index: 2, title: "plan" }
			]).map(issue => issue.index)
		).toEqual([0, 2])
	})
})
