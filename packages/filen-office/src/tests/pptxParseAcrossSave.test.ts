import { expect, it, vi } from "vitest"
import type { SlideRef } from "../core/presentation/model"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { review } from "../dom/presentation/engine/review"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// A slide whose parse a save's commit overtakes is read from the saved file, so the next save still knows where it came
// from.

const CHART_TYPE = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"
const CHART_NS = "http://schemas.openxmlformats.org/drawingml/2006/chart"
const FRAME =
	'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
	'<p:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></p:xfrm>' +
	`<a:graphic><a:graphicData uri="${CHART_NS}"><c:chart xmlns:c="${CHART_NS}" r:id="rId9"/></a:graphicData></a:graphic></p:graphicFrame>`

const box = (name: string): string =>
	sp(3, name, undefined, `${xfrm(914400, 914400, 4572000, 1828800)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, body(para(name)))

it("a slide still linking its chart as the save commits is written by the next one", async () => {
	const d = await driveSession(
		buildPptx({
			slides: [{ shapes: box("One") }, { shapes: box("Two") + FRAME, rels: [["rId9", "chart", "../charts/chart1.xml"]] }],
			parts: {
				"ppt/charts/chart1.xml": {
					data: `<c:chartSpace xmlns:c="${CHART_NS}"><c:chart><c:plotArea/></c:chart></c:chartSpace>`,
					type: CHART_TYPE
				}
			}
		}),
		"pptx"
	)
	const { deck } = d.session
	const [one, two] = deck.slides as [SlideRef, SlideRef]
	const parts = pptxParts(deck)

	if (parts === undefined) throw new Error("no parts")

	const nudge = async (slide: SlideRef): Promise<boolean> => {
		await review(d.context, slide)

		const shape = deck.nodes.get(slide)?.shapes[0]

		if (shape?.xfrm === undefined) throw new Error("no shape")

		const { ok } = await d.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide, id: shape.id },
			xfrm: { ...shape.xfrm, x: shape.xfrm.x + 12_700 }
		})

		return ok
	}

	expect(await nudge(one)).toBe(true)

	// The parse's read of the chart's relationships, held open.
	const reading = Promise.withResolvers<undefined>()
	const gate = Promise.withResolvers<undefined>()
	const { opc } = parts
	const relationships = opc.relationships.bind(opc)
	let held = false

	vi.spyOn(opc, "relationships").mockImplementation(async name => {
		if (!held && name.endsWith("chart1.xml")) {
			held = true
			reading.resolve(undefined)
			await gate.promise
		}

		return await relationships(name)
	})

	const parsing = parts.slide(two)

	await reading.promise
	expect((await d.save()).result.kind).toBe("written")
	expect(deck.nodes.has(two)).toBe(false)
	gate.resolve(undefined)

	expect((await parsing).src).toMatchObject({ epoch: 1 })
	expect(deck.nodes.get(two)?.shapes).toHaveLength(2)
	expect(await nudge(two)).toBe(true)
	expect((await d.save()).result.kind).toBe("written")
})
