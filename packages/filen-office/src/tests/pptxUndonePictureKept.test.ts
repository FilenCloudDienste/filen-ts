import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { PNG } from "./sheetDrawingsFixtures"

// A picture whose delete a save wrote, put back by an undo: the save lets its image and relationship go, held for the
// undo. An edit made after the undo drops the redo, the last step of the history to name them; the slide itself does
// still, until a save writes it.

type Drive = Awaited<ReturnType<typeof driveSession>>

const PICTURE = `<p:pic><p:nvPicPr><p:cNvPr id="9" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(4_000_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
const BOX = sp(2, "Box", undefined, `${xfrm(200_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`)

const slideOf = (drive: Drive, at = 0): SlideRef => drive.session.deck.slides[at] as SlideRef
const shapeOf = (drive: Drive, name: string): ShapeNode =>
	(drive.session.deck.nodes.get(slideOf(drive)) as SlideNode).shapes.find(shape => shape.name === name) as ShapeNode

async function run(drive: Drive, op: DeckOp): Promise<void> {
	expect(await drive.command(op)).toMatchObject({ ok: true })
}

const EDITS: Readonly<Record<string, (drive: Drive) => Promise<void>>> = {
	"another shape moved": drive => {
		const box = shapeOf(drive, "Box")

		return run(drive, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: slideOf(drive), id: box.id },
			xfrm: { ...(box.xfrm as Xfrm), x: 36_000 }
		})
	},
	"the picture duplicated": drive =>
		run(drive, {
			family: "shape",
			kind: "duplicate",
			slide: slideOf(drive),
			shapes: [shapeOf(drive, "Picture").id],
			dx: 36_000,
			dy: 0
		}),
	"the slide copied": drive => run(drive, { family: "slide", kind: "duplicate", slide: slideOf(drive) }),
	"the slide copied, the picture taken off the first": async drive => {
		await run(drive, { family: "slide", kind: "duplicate", slide: slideOf(drive) })
		await run(drive, { family: "shape", kind: "delete", slide: slideOf(drive), shapes: [shapeOf(drive, "Picture").id] })
	},
	"another slide deleted": drive => run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 1)] })
}

// The pictures of each slide of a saved file, whether each shows the image.
async function pictures(file: Uint8Array): Promise<boolean[][]> {
	const entries = await entriesOf(file)
	const back = await driveSession(file, "pptx")

	await viewCapability.render(back.context, back.session.deck.slides)

	return back.session.deck.slides.map(ref => {
		const name = (back.session.deck.nodes.get(ref) as SlideNode).part.slice(1)
		const rels = decoded(entries.get(`${name.replace("slides/", "slides/_rels/")}.rels`))

		return [...decoded(entries.get(name)).matchAll(/r:embed="([^"]*)"/gu)].map(([, id]) => {
			const relationship = new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*>`, "u").exec(rels)?.[0] ?? ""

			return entries.get(/Target="\.\.\/([^"]*)"/u.exec(relationship)?.[1]?.replace(/^/u, "ppt/") ?? "")?.length === PNG.length
		})
	})
}

describe("pptx: a picture deleted, saved and put back, then an edit and a save", () => {
	for (const [what, edit] of Object.entries(EDITS))
		it(`keeps its image: ${what}`, async () => {
			const drive = await driveSession(
				buildPptx({
					slides: [{ shapes: BOX + PICTURE, rels: [["rId10", "image", "../media/image1.png"]] }, { shapes: "" }],
					defaults: '<Default Extension="png" ContentType="image/png"/>',
					parts: { "ppt/media/image1.png": { data: PNG } }
				}),
				"pptx"
			)

			await viewCapability.render(drive.context, drive.session.deck.slides)
			await run(drive, { family: "shape", kind: "delete", slide: slideOf(drive), shapes: [shapeOf(drive, "Picture").id] })
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			expect(await drive.undo()).toMatchObject({ ok: true })
			await edit(drive)

			const saved = await drive.save()

			expect(saved.result).toMatchObject({ kind: "written" })

			const counts = drive.session.deck.slides.map(
				ref => (drive.session.deck.nodes.get(ref) as SlideNode).shapes.filter(shape => shape.name === "Picture").length
			)

			expect(await pictures(saved.bytes as Uint8Array)).toEqual(counts.map(count => Array.from({ length: count }, () => true)))
			expect((await drive.save()).result.kind).toBe("unchanged")
		})
})
