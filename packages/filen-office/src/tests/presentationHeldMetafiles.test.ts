import { describe, expect, it } from "vitest"
import { importSlidesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { clipSlides } from "../dom/presentation/engine/clip"
import { readImage, viewCapability } from "../dom/presentation/engine/view"
import { brush, emf, rectangle } from "./metafileFixtures"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { png } from "./presentationObjectsFixtures"

// Pictures whose bytes the session holds, not the file: a metafile is drawn as what it holds and a tiled fill at its
// picture's own size, on a page pasted from another deck and on one whose shapes an undo put back after a save.

type Drive = Awaited<ReturnType<typeof driveSession>>

const EMF = rectangle(brush(emf(), 1, 0xff0000), 0, 0, 1000, 1000).build()
const PNG = png(20, 10)
const PICTURE =
	'<draw:frame draw:name="P" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><draw:image xlink:href="Pictures/a.emf" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>'
const TILED = '<draw:rect draw:name="R" draw:style-name="gr1" svg:x="1cm" svg:y="4cm" svg:width="4cm" svg:height="2cm"/>'
const page = (name: string, shapes: string): string => `<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`

const filled = (): Uint8Array =>
	odpBytes({
		styles: '<draw:fill-image draw:name="Tile" xlink:href="Pictures/t.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>',
		automatic:
			'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="bitmap" draw:fill-image-name="Tile" style:repeat="repeat" draw:stroke="none"/></style:style>',
		body: page("One", PICTURE + TILED) + page("Two", ""),
		extra: [
			{ name: "Pictures/a.emf", data: EMF, mediaType: "image/x-emf" },
			{ name: "Pictures/t.png", data: PNG, mediaType: "image/png" }
		]
	})

const slideOf = (d: Drive, at: number): SlideRef => d.session.deck.slides[at] as SlideRef

async function run(d: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function saved(d: Drive): Promise<void> {
	expect((await d.save()).result).toMatchObject({ kind: "written" })
}

// What each shape draws: the pictures it still shows as pictures, and the tiles' own sizes.
async function drawn(d: Drive, at: number): Promise<unknown> {
	const [render] = await viewCapability.render(d.context, [slideOf(d, at)])

	return render?.layers.map(({ drawing }) => ({
		items: drawing.itemCount,
		pictures: drawing.images.map(({ handling }) => handling),
		tiles: drawing.paints.flatMap(paint =>
			paint.kind === "image" && paint.tile?.width !== undefined ? [[paint.tile.width, paint.tile.height]] : []
		)
	}))
}

const AS_OPENED = [
	{ items: expect.any(Number) as number, pictures: [], tiles: [] },
	{ items: expect.any(Number) as number, pictures: ["native"], tiles: [[20, 10]] }
]

describe("odp: a metafile picture and a tiled fill", () => {
	it("are drawn on a page pasted into another deck, before and after saves", async () => {
		const from = await driveSession(filled())
		const before = await drawn(from, 0)

		expect(before).toEqual(AS_OPENED)

		const to = await driveSession(odpBytes({ body: page("One", "") }))
		const taken = await clipSlides(from.context, [slideOf(from, 0)])

		if (!taken.ok) throw new Error(taken.refusal)

		await run(to, importSlidesOp(taken.slides, to.session.deck.slides, 0))
		expect(await drawn(to, 1)).toEqual(before)
		await saved(to)
		expect(await drawn(to, 1)).toEqual(before)
		// Taken out, the saved file has neither picture: they come back from the bytes held.
		await run(to, { family: "slide", kind: "delete", slides: [slideOf(to, 1)] })
		await saved(to)
		expect(await to.undo()).toMatchObject({ ok: true })
		expect(await drawn(to, 1)).toEqual(before)
		await saved(to)
		expect(await drawn(to, 1)).toEqual(before)
	})

	it("are drawn when an undo puts them back after a save left them out", async () => {
		const d = await driveSession(filled())
		const before = await drawn(d, 0)
		const { shapes } = d.session.deck.nodes.get(slideOf(d, 0)) as SlideNode

		await run(d, { family: "shape", kind: "delete", slide: slideOf(d, 0), shapes: shapes.map(({ id }) => id) })
		await saved(d)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await drawn(d, 0)).toEqual(before)
		expect((await readImage(d.session, "/Pictures/a.emf"))?.bytes).toEqual(EMF)
		await saved(d)
		expect(await drawn(d, 0)).toEqual(before)
	})
})
