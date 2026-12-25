import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { readImage, viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { buildPptx, xfrm } from "./pptxFixtures"
import { image, png } from "./presentationObjectsFixtures"
import { objects, PLAIN_CHART } from "./presentationPartFixtures"

// A picture an undo puts back after a save let its image go is drawn as it was, before a save writes it again.

type Drive = Awaited<ReturnType<typeof driveSession>>

const PIXELS = png(20, 10)
const PICTURE = `<p:pic><p:nvPicPr><p:cNvPr id="9" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId10"><a:grayscl/></a:blip><a:srcRect l="10000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(4_000_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`

const slideOf = (drive: Drive): SlideRef => drive.session.deck.slides[0] as SlideRef
const target = (drive: Drive): { readonly slide: SlideRef; readonly id: number } => {
	const slide = slideOf(drive)

	return { slide, id: ((drive.session.deck.nodes.get(slide) as SlideNode).shapes[0] as ShapeNode).id }
}

// The images the slide draws, and whether each is the file's.
async function drawn(drive: Drive): Promise<unknown> {
	const [render] = await viewCapability.render(drive.context, [slideOf(drive)])
	const images = (render?.layers ?? []).flatMap(layer => layer.drawing.images)

	return Promise.all(
		images.map(async each => ({
			...each,
			bytes: each.partName === undefined ? null : (await readImage(drive.session, each.partName))?.bytes
		}))
	)
}

const EDITS: Readonly<Record<string, (drive: Drive) => DeckOp>> = {
	deleted: drive => ({ family: "shape", kind: "delete", slide: slideOf(drive), shapes: [target(drive).id] }),
	"given another image": drive => ({ family: "picture", kind: "replace", target: target(drive), image: image(40, 30) }),
	cropped: drive => ({ family: "picture", kind: "crop", target: target(drive), crop: { l: 0, t: 25_000, r: 0, b: 0 } }),
	"deleted with its slide": drive => ({ family: "slide", kind: "delete", slides: [slideOf(drive)] })
}

describe("pptx: a picture put back after a save", () => {
	for (const [what, edit] of Object.entries(EDITS))
		it(`${what}`, async () => {
			const drive = await driveSession(
				buildPptx({
					slides: [{ shapes: PICTURE, rels: [["rId10", "image", "../media/image1.png"]] }, { shapes: "" }],
					defaults: '<Default Extension="png" ContentType="image/png"/>',
					parts: { "ppt/media/image1.png": { data: PIXELS } }
				}),
				"pptx"
			)
			const before = await drawn(drive)

			expect(before).toMatchObject([{ format: "png", grayscale: true, bytes: PIXELS }])
			expect(await drive.command(edit(drive))).toMatchObject({ ok: true })
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			expect(await drive.undo()).toMatchObject({ ok: true })
			expect(await drawn(drive)).toEqual(before)
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			expect(await drawn(drive)).toEqual(before)
		})
})

it("pptx: the chart and the diagram of a slide put back after a save, never drawn before, are drawn as they were", async () => {
	const open = (): Promise<Drive> => driveSession(objects({ parts: PLAIN_CHART }), "pptx")
	const shown = async (drive: Drive): Promise<unknown> => (await viewCapability.render(drive.context, [slideOf(drive)]))[0]?.layers
	const before = await shown(await open())
	const drive = await open()

	expect(await drive.command({ family: "slide", kind: "delete", slides: [slideOf(drive)] })).toMatchObject({ ok: true })
	expect((await drive.save()).result).toMatchObject({ kind: "written" })
	expect(await drive.undo()).toMatchObject({ ok: true })
	expect(await shown(drive)).toEqual(before)
	expect((await drive.save()).result).toMatchObject({ kind: "written" })
	expect(await shown(drive)).toEqual(before)
})
