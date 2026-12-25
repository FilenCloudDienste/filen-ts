import { describe, expect, it } from "vitest"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { concatBytes } from "../core/xml/bytes"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"
import { PNG } from "./sheetDrawingsFixtures"

// Shapes copied on a slide that is itself a copy no save has written yet: its part is not in the package, so their
// markup is read inside the part the slide was copied from.

type Drive = Awaited<ReturnType<typeof driveSession>>

const box = (id: number, name: string): string =>
	sp(
		id,
		name,
		undefined,
		`${xfrm(id * 400_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
		body(`<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rIdLink"/></a:rPr><a:t>${name}</a:t></a:r></a:p>`)
	)
const PICTURE = `<p:pic><p:nvPicPr><p:cNvPr id="9" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdPic"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(4_000_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`

async function open(bytes: Uint8Array): Promise<Drive> {
	const drive = await driveSession(bytes, "pptx")

	await viewCapability.render(drive.context, drive.session.deck.slides)

	return drive
}

const pictures = (at: number) => [
	["rIdPic", "image", `../media/image${String(at)}.png`] as const,
	["rIdLink", "hyperlink", `https://example.com/${String(at)}`, "External"] as const
]
const bytes = (): Uint8Array =>
	buildPptx({
		slides: [
			{ shapes: box(2, "A") + box(3, "B") + PICTURE, rels: pictures(1) },
			{ shapes: box(2, "C") + PICTURE, rels: pictures(2) }
		],
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: { "ppt/media/image1.png": { data: PNG }, "ppt/media/image2.png": { data: concatBytes([PNG, new Uint8Array(1)]) } }
	})

function shapes(drive: Drive, slide: SlideRef): readonly ShapeNode[] {
	return (drive.session.deck.nodes.get(slide) as SlideNode).shapes
}

const ids = (drive: Drive, slide: SlideRef, ...names: string[]): number[] =>
	shapes(drive, slide)
		.filter(shape => names.includes(shape.name))
		.map(shape => shape.id)

async function run(drive: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await drive.command(op)).toMatchObject({ ok: true })
}

const group = (drive: Drive, slide: SlideRef): Promise<void> =>
	run(drive, { family: "shape", kind: "group", slide, shapes: ids(drive, slide, "A", "B", "Picture"), name: "G" })

const duplicate = (drive: Drive, slide: SlideRef, name: string): Promise<void> =>
	run(drive, { family: "shape", kind: "duplicate", slide, shapes: ids(drive, slide, name), dx: 36_000, dy: 0 })

// Each shape's name with its text's link.
function told(list: readonly ShapeNode[]): unknown[] {
	return list.map(shape => {
		const run = shape.text?.paragraphs[0]?.runs[0]

		return [
			shape.name,
			run?.kind === "r" ? run.rPr.hlinkClick : undefined,
			...(shape.children === undefined ? [] : [told(shape.children)])
		]
	})
}

// The image each picture of a slide of a saved file shows (1 or 2, by its bytes), in order.
async function images(file: Uint8Array, at: number): Promise<number[]> {
	const back = await open(file)
	const name = (back.session.deck.nodes.get(back.session.deck.slides[at] as SlideRef) as SlideNode).part.slice(1)
	const entries = await entriesOf(file)
	const rels = decoded(entries.get(name.replace("slides/", "slides/_rels/") + ".rels"))

	return [...decoded(entries.get(name)).matchAll(/r:embed="([^"]*)"/gu)].map(([, id]) => {
		const relationship = new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*>`, "u").exec(rels)?.[0] ?? ""
		const target = /Target="[^"]*(media\/[^"]*)"/u.exec(relationship)?.[1] ?? ""

		return (entries.get(`ppt/${target}`)?.length ?? 0) - PNG.length + 1
	})
}

describe("pptx: on a copied slide not saved yet", () => {
	const copied = async (before?: (drive: Drive, slide: SlideRef) => Promise<void>) => {
		const drive = await open(bytes())
		const one = drive.session.deck.slides[0] as SlideRef

		await before?.(drive, one)
		await run(drive, { family: "slide", kind: "duplicate", slide: one })

		return { drive, copy: drive.session.deck.slides[1] as SlideRef }
	}
	const saved = async (drive: Drive, copy: SlideRef, shown: readonly number[]): Promise<void> => {
		const now = told(shapes(drive, copy))
		const written = await drive.save()

		expect(written.result).toMatchObject({ kind: "written" })
		expect(told(shapes(drive, copy))).toEqual(now)

		const back = await open(written.bytes as Uint8Array)

		expect(told(shapes(back, back.session.deck.slides[1] as SlideRef))).toEqual(now)
		expect(await images(written.bytes as Uint8Array, 1)).toEqual(shown)
	}

	for (const name of ["A", "Picture"])
		it(`a shape is duplicated: ${name}`, async () => {
			const { drive, copy } = await copied()

			await duplicate(drive, copy, name)

			const [first, second] = told(shapes(drive, copy).filter(shape => shape.name === name))

			expect(second).toEqual(first)
			await saved(drive, copy, name === "A" ? [1] : [1, 1])
		})

	for (const [when, before] of [
		["on the copy", undefined],
		["before the slide was copied", group]
	] as const)
		it(`a group made ${when} is duplicated`, async () => {
			const { drive, copy } = await copied(before)

			if (before === undefined) await group(drive, copy)

			await duplicate(drive, copy, "G")

			const [first, second] = told(shapes(drive, copy).filter(shape => shape.name === "G"))

			expect(second).toEqual(first)
			await saved(drive, copy, [1, 1])
		})

	it("a picture pasted on the slide before it was copied is duplicated on the copy", async () => {
		const { drive, copy } = await copied(async (d, one) => {
			const other = d.session.deck.slides[1] as SlideRef
			const taken = await clip(d.context, { kind: "shapes", slide: other, shapes: ids(d, other, "Picture") })

			if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

			await run(d, { family: "shape", kind: "delete", slide: one, shapes: ids(d, one, "Picture") })
			await run(d, pasteShapesOp(taken.clip, { slide: one, boxes: [], sameDeck: true, format: "pptx" }))
		})

		await duplicate(drive, copy, "Picture")

		const [first, second] = told(shapes(drive, copy).filter(shape => shape.name === "Picture"))

		expect(second).toEqual(first)
		await saved(drive, copy, [2, 2])
	})

	it("a picture and a link of another slide, under the relationship ids the slide has, are pasted as they are", async () => {
		const { drive, copy } = await copied()
		const other = drive.session.deck.slides[2] as SlideRef
		const taken = await clip(drive.context, { kind: "shapes", slide: other, shapes: ids(drive, other, "C", "Picture") })

		if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

		await run(drive, pasteShapesOp(taken.clip, { slide: copy, boxes: [], sameDeck: true, format: "pptx" }))
		expect(told(shapes(drive, copy).slice(-2))).toEqual(told(shapes(drive, other)))
		expect(await drive.undo()).toMatchObject({ ok: true })
		expect(await drive.redo()).toMatchObject({ ok: true })
		expect(told(shapes(drive, copy).slice(-2))).toEqual(told(shapes(drive, other)))
		await saved(drive, copy, [1, 2])
	})
})

describe("pptx: a picture of another slide pasted on a slide deleted, saved and restored", () => {
	for (const copy of [false, true])
		it(`${copy ? "on a copy of it" : "on it"}, under the relationship ids it has`, async () => {
			const drive = await open(bytes())
			const [one, other] = drive.session.deck.slides as [SlideRef, SlideRef]
			const taken = await clip(drive.context, { kind: "shapes", slide: other, shapes: ids(drive, other, "Picture") })

			if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

			await run(drive, { family: "slide", kind: "delete", slides: [one] })
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			expect(await drive.undo()).toMatchObject({ ok: true })

			if (copy) await run(drive, { family: "slide", kind: "duplicate", slide: one })

			const at = copy ? 1 : 0
			const slide = drive.session.deck.slides[at] as SlideRef

			await run(drive, pasteShapesOp(taken.clip, { slide, boxes: [], sameDeck: true, format: "pptx" }))

			const written = await drive.save()

			expect(written.result).toMatchObject({ kind: "written" })
			expect(await images(written.bytes as Uint8Array, at)).toEqual([1, 2])
		})
})

describe("pptx: a picture pasted on a restored slide, the slide then copied", () => {
	it("is on both, and duplicated on the copy", async () => {
		const drive = await open(bytes())
		const [one, other] = drive.session.deck.slides as [SlideRef, SlideRef]
		const taken = await clip(drive.context, { kind: "shapes", slide: other, shapes: ids(drive, other, "Picture") })

		if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

		await run(drive, { family: "slide", kind: "delete", slides: [one] })
		expect((await drive.save()).result).toMatchObject({ kind: "written" })
		expect(await drive.undo()).toMatchObject({ ok: true })
		await run(drive, { family: "shape", kind: "delete", slide: one, shapes: ids(drive, one, "Picture") })
		await run(drive, pasteShapesOp(taken.clip, { slide: one, boxes: [], sameDeck: true, format: "pptx" }))
		await run(drive, { family: "slide", kind: "duplicate", slide: one })
		await duplicate(drive, drive.session.deck.slides[1] as SlideRef, "Picture")

		const written = await drive.save()

		expect(written.result).toMatchObject({ kind: "written" })
		expect(await images(written.bytes as Uint8Array, 0)).toEqual([2])
		expect(await images(written.bytes as Uint8Array, 1)).toEqual([2, 2])
	})
})

describe("pptx: a picture duplicated by the first edit of its slide", () => {
	it("on a slide of the file", async () => {
		const drive = await open(bytes())

		await duplicate(drive, drive.session.deck.slides[0] as SlideRef, "Picture")
		expect(await images((await drive.save()).bytes as Uint8Array, 0)).toEqual([1, 1])
	})

	for (const copy of [false, true])
		it(`on ${copy ? "a copy of a slide" : "a slide"} deleted, saved and restored`, async () => {
			const drive = await open(bytes())
			const one = drive.session.deck.slides[0] as SlideRef

			await run(drive, { family: "slide", kind: "delete", slides: [one] })
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			expect(await drive.undo()).toMatchObject({ ok: true })

			if (copy) await run(drive, { family: "slide", kind: "duplicate", slide: one })

			const at = copy ? 1 : 0

			await duplicate(drive, drive.session.deck.slides[at] as SlideRef, "Picture")

			const written = await drive.save()

			expect(written.result).toMatchObject({ kind: "written" })
			expect(await images(written.bytes as Uint8Array, at)).toEqual([1, 1])
		})
})
