import { describe, expect, it } from "vitest"
import { crc32 } from "../core/opc/index"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { FillProps, ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { image, png } from "./presentationObjectsFixtures"

// The image, crop or adjustments of a picture of the file changed, saved and undone: the file has the picture as it was
// again, its image with it.

type Format = "odp" | "pptx"
type Drive = Awaited<ReturnType<typeof driveSession>>

const PIXELS = png(20, 10)
const PICTURE = {
	pptx: `<p:pic><p:nvPicPr><p:cNvPr id="9" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId10" cstate="print"/><a:srcRect l="10000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(4_000_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`,
	odp: '<draw:frame draw:name="Picture" draw:style-name="gr1" draw:layer="layout" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><draw:image xlink:href="Pictures/a.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>'
}
const GROUP = {
	pptx: `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="8" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="4000000" y="200000"/><a:ext cx="300000" cy="100000"/><a:chOff x="4000000" y="200000"/><a:chExt cx="300000" cy="100000"/></a:xfrm></p:grpSpPr>${PICTURE.pptx}</p:grpSp>`,
	odp: `<draw:g draw:name="G">${PICTURE.odp}</draw:g>`
}

function file(format: Format, shapes: string): Uint8Array {
	if (format === "odp")
		return odpBytes({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" fo:clip="rect(0cm, 0cm, 0cm, 0.05cm)"/></style:style>',
			extra: [{ name: "Pictures/a.png", data: PIXELS, mediaType: "image/png" }],
			body: ["One", "Two"].map(name => `<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`).join("")
		})

	return buildPptx({
		slides: [1, 2].map(() => ({
			shapes: shapes + sp(2, "Box", undefined, xfrm(200_000, 200_000, 300_000, 100_000)),
			rels: [["rId10", "image", "../media/image1.png"] as const]
		})),
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: { "ppt/media/image1.png": { data: PIXELS } }
	})
}

const slideOf = (drive: Drive, at = 0): SlideRef => drive.session.deck.slides[at] as SlideRef

function pictureOf(drive: Drive): ShapeNode {
	const find = (shapes: readonly ShapeNode[]): ShapeNode | undefined =>
		shapes
			.flatMap(shape => [shape, ...(shape.children === undefined ? [] : [find(shape.children)])])
			.find(each => each?.name === "Picture")

	return find((drive.session.deck.nodes.get(slideOf(drive)) as SlideNode).shapes) as ShapeNode
}

async function run(drive: Drive, op: DeckOp): Promise<void> {
	expect(await drive.command(op)).toMatchObject({ ok: true })
}

const imageIn = (entries: ReadonlyMap<string, Uint8Array>, name: string): string => {
	const bytes = entries.get(name)

	return bytes === undefined ? "none" : crc32(bytes).toString(16)
}

// Saves; the first slide's picture as the file holds it, with a sum of its image.
async function saved(drive: Drive, format: Format): Promise<string> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	const entries = await entriesOf(bytes ?? new Uint8Array())

	if (format === "odp") {
		const content = decoded(entries.get("content.xml"))
		const [frame] = /<draw:frame .*?<\/draw:frame>/u.exec(content) ?? [""]
		const back = await driveSession(bytes ?? new Uint8Array(), "odp")

		await viewCapability.render(back.context, [slideOf(back)])

		// Its crop and adjustments as they read (their lengths may be spelled in another unit).
		const { part: _part, ...fill } = pictureOf(back).props?.fill as Extract<FillProps, { kind: "picture" }>

		return `${frame.replace(/ (?:draw:style-name|xlink:href)="[^"]*"/gu, "")} ${JSON.stringify(fill)} ${imageIn(entries, /xlink:href="([^"]*)"/u.exec(frame)?.[1] ?? "")}`
	}

	const [pic] = /<p:pic>.*?<\/p:pic>/u.exec(decoded(entries.get("ppt/slides/slide1.xml"))) ?? [""]
	const id = /r:embed="([^"]*)"/u.exec(pic)?.[1] ?? ""
	const relationship = new RegExp(`<Relationship [^>]*Id="${id}"[^>]*>`, "u").exec(
		decoded(entries.get("ppt/slides/_rels/slide1.xml.rels"))
	)
	const target = /Target="\.\.\/([^"]*)"/u.exec(relationship?.[0] ?? "")?.[1] ?? ""

	return `${pic} ${imageIn(entries, `ppt/${target}`)}`
}

const EDITS: Readonly<Record<string, (target: { readonly slide: SlideRef; readonly id: number }) => DeckOp>> = {
	"its image": target => ({ family: "picture", kind: "replace", target, image: image(40, 30) }),
	"its crop": target => ({ family: "picture", kind: "crop", target, crop: { l: 0, t: 25_000, r: 0, b: 0 } }),
	"its adjustments": target => ({ family: "picture", kind: "adjust", target, adjust: { brightness: 20_000 } })
}

for (const format of ["pptx", "odp"] as const)
	describe(`${format}: a picture of the file changed, saved and put back`, () => {
		for (const [where, shapes] of [
			["", PICTURE[format]],
			[" in a group", GROUP[format]]
		] as const)
			for (const [what, edit] of Object.entries(EDITS))
				it(`${what}${where}`, async () => {
					const drive = await driveSession(file(format, shapes), format)

					await viewCapability.render(drive.context, drive.session.deck.slides)
					await run(drive, { family: "slide", kind: "hide", slides: [slideOf(drive, 1)], hidden: true })

					const before = await saved(drive, format)
					const target = { slide: slideOf(drive), id: pictureOf(drive).id }

					await run(drive, edit(target))

					const after = await saved(drive, format)

					expect(after).not.toBe(before)
					expect(await drive.undo()).toMatchObject({ ok: true })
					expect(await saved(drive, format)).toBe(before)
					expect(await drive.redo()).toMatchObject({ ok: true })
					expect((await saved(drive, format)).replace(/r:embed="[^"]*"/u, "")).toBe(after.replace(/r:embed="[^"]*"/u, ""))
					expect(await drive.undo()).toMatchObject({ ok: true })
					// Another slide with the image taken out meanwhile.
					await run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 1)] })
					expect(await saved(drive, format)).toBe(before)
					expect(await drive.undo()).toMatchObject({ ok: true })
					expect(await saved(drive, format)).toBe(before)
				})

		it("its image, after another slide with it was deleted", async () => {
			const drive = await driveSession(file(format, PICTURE[format]), format)

			await viewCapability.render(drive.context, drive.session.deck.slides)

			const target = { slide: slideOf(drive), id: pictureOf(drive).id }

			await run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 1)] })

			const before = await saved(drive, format)

			await run(drive, { family: "picture", kind: "replace", target, image: image(40, 30) })
			expect(await saved(drive, format)).not.toBe(before)
			expect(await drive.undo()).toMatchObject({ ok: true })
			expect(await drive.undo()).toMatchObject({ ok: true })
			expect(await saved(drive, format)).toBe(before)
		})
	})
