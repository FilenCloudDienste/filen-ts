import { describe, expect, it } from "vitest"
import { clipPartNames, importSlidesOp, pasteShapesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { clip, clipParts, clipSlides } from "../dom/presentation/engine/clip"
import { readImage, viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { buildPptx, xfrm } from "./pptxFixtures"
import { png } from "./presentationObjectsFixtures"
import { CHART, DML, DRAWING, objects, OFFICE, RELS } from "./presentationPartFixtures"

// Copies of a slide's pictures (a picture, a shape a picture fills, a picture in a group; one inside a chart and one inside
// a diagram) drawn as the originals are, before and after a save writes them: duplicated, pasted on a slide of the deck or
// of another, or with their slide imported into another deck.

type Drive = Awaited<ReturnType<typeof driveSession>>

const IMAGES = [png(20, 10), png(12, 6), png(8, 4)]
const PLACE = `${xfrm(400_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
const FILL = (rId: string, prefix: string): string =>
	`<${prefix}:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></${prefix}:blipFill>`
const picture = (id: number, name: string, rId: string): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>${FILL(rId, "p")}<p:spPr>${PLACE}</p:spPr></p:pic>`
const SHAPES =
	picture(9, "Picture", "rId11") +
	`<p:sp><p:nvSpPr><p:cNvPr id="10" name="Filled"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${PLACE}${FILL("rId12", "a")}</p:spPr></p:sp>` +
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="11" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="900000" cy="900000"/><a:chOff x="0" y="0"/><a:chExt cx="900000" cy="900000"/></a:xfrm></p:grpSpPr>${picture(12, "Member", "rId13")}</p:grpSp>`

const deck = (shapes = SHAPES): Uint8Array =>
	buildPptx({
		slides: [
			{
				shapes,
				rels:
					shapes === "" ? [] : [11, 12, 13].map((id, at) => [`rId${String(id)}`, "image", `../media/image${String(at + 1)}.png`])
			},
			{ shapes: "" }
		],
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: shapes === "" ? {} : Object.fromEntries(IMAGES.map((data, at) => [`ppt/media/image${String(at + 1)}.png`, { data }]))
	})

const INSIDE = '<a:blipFill><a:blip r:embed="rId7"/><a:stretch/></a:blipFill>'
const framed = (): Uint8Array =>
	objects({
		parts: {
			"ppt/charts/_rels/chart1.xml.rels": RELS(
				["rId1", `${OFFICE}/package`, "../embeddings/Microsoft_Excel_Worksheet1.xlsx"],
				["rId7", `${OFFICE}/image`, "../media/image7.png"]
			),
			"ppt/charts/chart1.xml": {
				data: CHART.replace("</c:chart>", `</c:chart><c:spPr>${INSIDE}</c:spPr>`),
				type: `${DML}.chart+xml`
			},
			"ppt/diagrams/_rels/drawing1.xml.rels": RELS(["rId7", `${OFFICE}/image`, "../media/image6.png"]),
			"ppt/diagrams/drawing1.xml": {
				data: DRAWING.replace("<dsp:drawing ", `<dsp:drawing xmlns:r="${OFFICE}" `).replace(
					"</a:prstGeom>",
					`</a:prstGeom>${INSIDE}`
				),
				type: "application/vnd.ms-office.drawingml.diagramDrawing+xml"
			},
			"ppt/media/image6.png": { data: png(30, 10) },
			"ppt/media/image7.png": { data: png(16, 8) }
		}
	})
const SOURCES = [
	["pictures", deck(), IMAGES],
	["pictures inside a chart and a diagram", framed(), [png(16, 8), png(30, 10)]]
] as const

const open = async (bytes: Uint8Array): Promise<Drive> => {
	const d = await driveSession(bytes, "pptx")

	await viewCapability.render(d.context, d.session.deck.slides)

	return d
}

async function run(d: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await d.command(op)).toMatchObject({ ok: true })
}

const slideOf = (d: Drive, at: number): SlideRef => d.session.deck.slides[at] as SlideRef
const shapesOf = (d: Drive, at: number): readonly ShapeNode[] => (d.session.deck.nodes.get(slideOf(d, at)) as SlideNode).shapes

// The pixels each image drawn on a slide has, in the order drawn; how it is handled where the page is given none.
async function drawn(d: Drive, at: number): Promise<unknown[]> {
	const [render] = await viewCapability.render(d.context, [slideOf(d, at)])

	return Promise.all(
		(render?.layers ?? [])
			.flatMap(({ drawing }) => drawing.images)
			.map(async ({ partName, handling }) =>
				partName === undefined || handling !== "native" ? handling : (await readImage(d.session, partName))?.bytes
			)
	)
}

// The slide's pictures as expected, now and after each of two saves (the second after an edit beside them).
async function check(d: Drive, at: number, expected: readonly Uint8Array[]): Promise<void> {
	expect(await drawn(d, at)).toEqual(expected)
	expect((await d.save()).result).toMatchObject({ kind: "written" })
	expect(await drawn(d, at)).toEqual(expected)
	await run(d, { family: "slide", kind: "hide", slides: [slideOf(d, at)], hidden: true })
	expect((await d.save()).result).toMatchObject({ kind: "written" })
	expect(await drawn(d, at)).toEqual(expected)
}

describe.each(SOURCES)("pptx: copies of %s are drawn with their images", (_, bytes, images) => {
	it("duplicated on their slide", async () => {
		const d = await open(bytes)

		expect(await drawn(d, 0)).toEqual(images)
		await run(d, { family: "shape", kind: "duplicate", slide: slideOf(d, 0), shapes: shapesOf(d, 0).map(({ id }) => id), dx: 9, dy: 9 })
		await check(d, 0, [...images, ...images])
	})

	for (const where of ["on their slide", "on another slide", "in another deck"] as const)
		it(`pasted ${where}`, async () => {
			const from = await open(bytes)
			const to = where === "in another deck" ? await open(deck("")) : from
			const taken = await clip(from.context, {
				kind: "shapes",
				slide: slideOf(from, 0),
				shapes: shapesOf(from, 0).map(({ id }) => id)
			})

			if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

			const answer = to === from ? undefined : await clipParts(from.context, clipPartNames(taken.clip))

			if (answer !== undefined && !answer.ok) throw new Error(answer.refusal)

			const at = where === "on another slide" ? 1 : 0

			await run(
				to,
				pasteShapesOp(taken.clip, {
					slide: slideOf(to, at),
					boxes: [],
					sameDeck: to === from,
					format: "pptx",
					...(answer === undefined ? {} : { parts: new Map(answer.parts.map(part => [part.name, part])) })
				})
			)
			await check(to, at, where === "on their slide" ? [...images, ...images] : images)
		})

	it("on their slide, imported into another deck", async () => {
		const from = await open(bytes)
		const to = await open(deck(""))
		const taken = await clipSlides(from.context, [slideOf(from, 0)])

		if (!taken.ok) throw new Error(taken.refusal)

		await run(to, importSlidesOp(taken.slides, to.session.deck.slides, 0))
		await check(to, 1, images)
	})

	it("on their slide, duplicated", async () => {
		const d = await driveSession(bytes, "pptx")

		await run(d, { family: "slide", kind: "duplicate", slide: slideOf(d, 0) })
		await check(d, 1, images)
	})
})
