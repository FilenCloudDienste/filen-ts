import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { entriesOf, openOdpDeck, slideAt, text } from "./odpWriteFixtures"
import { driveSession } from "./odpWriteDrive"
import { png } from "./presentationObjectsFixtures"

// A cropped picture deleted and saved, then put back by an undo and saved again: it is written from the markup the
// undo held (its frame and graphic style as the source had them), so it reads back cropped as the session shows it.

const PAGE =
	'<draw:page draw:name="One" draw:master-page-name="M">' +
	'<draw:frame draw:style-name="gr1" draw:layer="layout" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
	'<draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image>' +
	"</draw:frame></draw:page>"
const STYLE =
	'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none" ' +
	'fo:clip="rect(0pt, 75pt, 7.5pt, 0pt)"/></style:style>'

describe("a cropped ODP picture deleted, saved and put back by an undo", () => {
	it("is saved again from its held markup, still cropped", async () => {
		const d = await driveSession(
			odpBytes({ automatic: STYLE, body: PAGE, extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }] }),
			"odp"
		)
		const slide = d.session.deck.slides[0] as SlideRef
		const picture = async () => (await odpParts(d.session.deck)?.slide(slide))?.shapes.find(shape => shape.kind === "pic")
		const before = await picture()

		expect(before?.props?.fill).toMatchObject({ kind: "picture", crop: { l: 0, t: 0, r: 50_000, b: 10_000 } })
		expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [before?.id as number] })).ok).toBe(true)
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect((await d.undo()).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const content = text((await entriesOf(saved.bytes ?? new Uint8Array(0))).get("content.xml"))
		const fresh = await driveSession(saved.bytes ?? new Uint8Array(0), "odp")
		const back = (await odpParts(fresh.session.deck)?.slide(fresh.session.deck.slides[0] as SlideRef))?.shapes.find(
			shape => shape.kind === "pic"
		)

		expect(content).toContain('draw:style-name="gr1" draw:layer="layout"')
		expect(content).toContain('fo:clip="rect(0pt, 75pt, 7.5pt, 0pt)"')
		expect(back?.props?.fill).toMatchObject({ kind: "picture", crop: { l: 0, t: 0, r: 50_000, b: 10_000 } })
	})
})

// The same undo with an edit after it: the edit drops the step that named the picture's entry, and the shape put back is
// then all that does.
describe("an ODP picture deleted, saved and put back by an undo, then edited", () => {
	const GROUPED = PAGE.replace("<draw:frame ", '<draw:g draw:name="Group"><draw:frame ').replace(
		"</draw:frame>",
		"</draw:frame></draw:g>"
	)
	const OTHER = '<draw:page draw:name="Two" draw:master-page-name="M"/>'

	for (const [label, body, whole] of [
		["a picture", PAGE, false],
		["a group with a picture", GROUPED, false],
		["a page with a picture", PAGE + OTHER, true]
	] as const)
		it(`saves ${label} moved, and moved again after that save`, async () => {
			const d = await driveSession(
				odpBytes({ automatic: STYLE, body, extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }] })
			)
			const { deck } = d.session
			const top = async () => {
				const slide = deck.slides[0] as SlideRef

				return { slide, shape: (await odpParts(deck)?.slide(slide))?.shapes[0] as ShapeNode }
			}
			const saved = async (): Promise<void> => {
				const { result, bytes } = await d.save()

				expect(result).toMatchObject({ kind: "written" })
				expect((await entriesOf(bytes as Uint8Array)).get("Pictures/cat.png")).toEqual(png(200, 100))

				const read = slideAt(await openOdpDeck(bytes as Uint8Array), 0).shapes[0] as ShapeNode

				expect(read.children?.[0]?.kind ?? read.kind).toBe("pic")
				expect(read.xfrm).toMatchObject({ x: (await top()).shape.xfrm?.x })
			}
			const move = async (): Promise<void> => {
				const { slide, shape } = await top()
				const xfrm = shape.xfrm as Xfrm

				expect(
					await d.command({
						family: "shape",
						kind: "setXfrm",
						target: { slide, id: shape.id },
						xfrm: { ...xfrm, x: xfrm.x + 360_000 }
					})
				).toMatchObject({ ok: true })
			}
			const { slide, shape } = await top()

			expect(
				await d.command(
					whole
						? { family: "slide", kind: "delete", slides: [slide] }
						: { family: "shape", kind: "delete", slide, shapes: [shape.id] }
				)
			).toMatchObject({ ok: true })

			const without = await d.save()

			expect(without.result).toMatchObject({ kind: "written" })
			expect((await entriesOf(without.bytes as Uint8Array)).has("Pictures/cat.png")).toBe(false)
			expect(await d.undo()).toMatchObject({ ok: true })
			await move()
			await saved()
			await move()
			await saved()
		})
})

// The same markup put back on a session whose picture was cropped by an op a save wrote: the held frame names the style
// that save derived, clip and all, so it reads cropped and an undo of the crop past it is written.
describe("an ODP picture cropped, saved, then deleted or changed and saved", () => {
	const deck = (automatic: string): Uint8Array =>
		odpBytes({
			automatic,
			body: `${PAGE}<draw:page draw:name="Two" draw:master-page-name="M"/>`,
			extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
		})
	const PLAIN = STYLE.replace(/ fo:clip="[^"]*"/u, "")
	const crop = { l: 10_000, t: 20_000, r: 10_000, b: 0 }
	const own = { l: 0, t: 0, r: 50_000, b: 10_000 }

	it.each(
		(
			[
				["its image is changed", (slide: SlideRef, id: number): DeckOp => change(slide, id)],
				["it is deleted", (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [id] })],
				["its slide is deleted", (slide: SlideRef): DeckOp => ({ family: "slide", kind: "delete", slides: [slide] })]
			] as const
		).flatMap(([what, op]) =>
			(
				[
					["a picture", PLAIN, undefined],
					["a picture the file crops", STYLE, own]
				] as const
			).map(([label, style, before]) => [`${label}, ${what}`, op, style, before] as const)
		)
	)("is saved as each undo leaves it (%s)", async (_what, op, style, before) => {
		const s = await start(deck(style))

		await s.run({ family: "picture", kind: "crop", target: s.target(), crop })
		expect(await s.saved()).toMatchObject(crop)
		await s.run(op(s.target().slide, s.target().id))
		await s.save()
		// Both undone at once, both again after a redo with a save between.
		await s.undo()
		await s.undo()
		expect(await s.saved()).toEqual(before)
		await s.redo()
		expect(await s.saved()).toMatchObject(crop)
		await s.redo()
		await s.save()
		await s.undo()
		expect(await s.saved()).toMatchObject(crop)
		await s.undo()
		expect(await s.saved()).toEqual(before)
	})

	it("loses the crop the file has when that is removed, its change of image undone", async () => {
		const s = await start(deck(STYLE))
		const { slide, id } = s.target()

		await s.run(change(slide, id))
		await s.save()
		await s.undo()
		await s.run({ family: "picture", kind: "crop", target: s.target(), crop: undefined })
		expect(await s.saved()).toBeUndefined()
		await s.undo()
		expect(await s.saved()).toEqual(own)
	})

	function change(slide: SlideRef, id: number): DeckOp {
		return {
			family: "picture",
			kind: "replace",
			target: { slide, id },
			image: { bytes: png(33, 10), contentType: "image/png", width: 33, height: 10 }
		}
	}

	async function start(bytes: Uint8Array) {
		const d = await driveSession(bytes, "odp")
		const pictureOf = async (of: Awaited<ReturnType<typeof driveSession>>["session"]["deck"]) => {
			const slide = of.slides[0] as SlideRef
			const shape = (await odpParts(of)?.slide(slide))?.shapes.find(each => each.kind === "pic")
			const fill = shape?.props?.fill

			return {
				slide,
				id: shape?.id ?? 0,
				crop: fill !== undefined && fill !== "none" && fill.kind === "picture" ? fill.crop : undefined
			}
		}
		let target = await pictureOf(d.session.deck)
		const save = async (): Promise<Uint8Array> => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			return bytes as Uint8Array
		}

		return {
			target: () => ({ slide: target.slide, id: target.id }),
			run: async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true }),
			undo: async (): Promise<void> => expect(await d.undo()).toMatchObject({ ok: true }),
			redo: async (): Promise<void> => expect(await d.redo()).toMatchObject({ ok: true }),
			save,
			// The crop of the picture in the file saved, the session's.
			saved: async () => {
				const fresh = await driveSession(await save(), "odp")

				target = await pictureOf(d.session.deck)

				const read = (await pictureOf(fresh.session.deck)).crop

				expect(read).toEqual(target.crop)

				return read
			}
		}
	}
})
