import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Background, ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { PNG } from "./sheetDrawingsFixtures"

// A slide's own background replaced, saved and put back by an undo: the file has its p:bg as it was, whole, and a
// picture one its image.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX = sp(2, "Box", undefined, `${xfrm(200_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`)
const BACKGROUNDS = {
	"a solid fill": '<p:bg bwMode="auto"><p:bgPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>',
	"a theme style": '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg2"/></p:bgRef></p:bg>',
	"a picture":
		'<p:bg><p:bgPr><a:blipFill dpi="0" rotWithShape="1"><a:blip r:embed="rId10"><a:grayscl/></a:blip><a:srcRect/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>'
} as const
const GREEN: Background = { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }

// Three slides, each with the background; a picture one's image is one part they share.
async function open(background: string): Promise<Drive> {
	const drive = await driveSession(
		buildPptx({
			slides: [1, 2, 3].map(() => ({
				shapes: `<p:cSld>${background}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${BOX}</p:spTree></p:cSld>`,
				rels: background.includes("rId10") ? [["rId10", "image", "../media/image1.png"] as const] : []
			})),
			defaults: '<Default Extension="png" ContentType="image/png"/>',
			parts: background.includes("rId10") ? { "ppt/media/image1.png": { data: PNG } } : {}
		}),
		"pptx"
	)

	await viewCapability.render(drive.context, drive.session.deck.slides)

	return drive
}

const slideOf = (drive: Drive, at: number): SlideRef => drive.session.deck.slides[at] as SlideRef
const nodeOf = (drive: Drive, at: number): SlideNode => drive.session.deck.nodes.get(slideOf(drive, at)) as SlideNode

async function run(drive: Drive, op: DeckOp): Promise<void> {
	expect(await drive.command(op)).toMatchObject({ ok: true })
}

async function undo(drive: Drive): Promise<void> {
	expect(await drive.undo()).toMatchObject({ ok: true })
}

const paint = (drive: Drive, slides: readonly SlideRef[] | "all"): Promise<void> =>
	run(drive, { family: "design", kind: "setBackground", slides, background: GREEN })
const copyBox = (drive: Drive, at = 0): Promise<void> =>
	run(drive, {
		family: "shape",
		kind: "duplicate",
		slide: slideOf(drive, at),
		shapes: [(nodeOf(drive, at).shapes[0] as ShapeNode).id],
		dx: 36_000,
		dy: 0
	})
const moveBox = (drive: Drive, at = 0): Promise<void> => {
	const box = nodeOf(drive, at).shapes[0] as ShapeNode

	return run(drive, {
		family: "shape",
		kind: "setXfrm",
		target: { slide: slideOf(drive, at), id: box.id },
		xfrm: { ...(box.xfrm as Xfrm), x: (box.xfrm as Xfrm).x + 36_000 }
	})
}

// The first slide's background as drawn.
async function shown(drive: Drive): Promise<unknown> {
	const [render] = await viewCapability.render(drive.context, [slideOf(drive, 0)])

	return render?.background
}

// Saves; each slide's p:bg as the file holds it, with whether every image it names is there.
async function saved(drive: Drive): Promise<{ readonly bg: string; readonly images: boolean }[]> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	const entries = await entriesOf(bytes as Uint8Array)

	return drive.session.deck.slides.map((_, at) => {
		const name = nodeOf(drive, at).part.replace(/^\//u, "")
		const markup = decoded(entries.get(name))
		const rels = decoded(entries.get(name.replace(/[^/]*$/u, "_rels/$&.rels")))

		return {
			bg: /<p:cSld>(.*?)<p:spTree>/u.exec(markup)?.[1] ?? "",
			images: [...markup.matchAll(/r:embed="([^"]*)"/gu)].every(([, id]) => {
				const relationship = new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*>`, "u").exec(rels)?.[0] ?? ""

				return entries.get(`ppt/${/Target="\.\.\/([^"]*)"/u.exec(relationship)?.[1] ?? ""}`)?.length === PNG.length
			})
		}
	})
}

// What is done between the save of the change and the next one, and how many slides the deck has after it.
const CASES: Readonly<Record<string, { readonly slides?: "all"; readonly count?: number; readonly run: (drive: Drive) => Promise<void> }>> =
	{
		"the undo alone": { run: undo },
		"every slide's": { slides: "all", run: undo },
		"a shape duplicated after the undo": {
			run: async drive => {
				await undo(drive)
				await copyBox(drive)
			}
		},
		"a shape moved after the undo": {
			run: async drive => {
				await undo(drive)
				await moveBox(drive)
			}
		},
		"the slide copied after the undo": {
			count: 4,
			run: async drive => {
				await undo(drive)
				await run(drive, { family: "slide", kind: "duplicate", slide: slideOf(drive, 0) })
			}
		},
		"the slide deleted after the undo, saved and put back": {
			run: async drive => {
				await undo(drive)
				await run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 0)] })
				await drive.save()
				await undo(drive)
			}
		},
		"undone, redone, saved and undone": {
			run: async drive => {
				await undo(drive)
				expect(await drive.redo()).toMatchObject({ ok: true })
				await moveBox(drive, 1)
				await saved(drive)
				await undo(drive)
				await undo(drive)
			}
		},
		"saved with the shapes edited, all undone": {
			run: async drive => {
				await copyBox(drive)
				await saved(drive)
				await undo(drive)
				await undo(drive)
			}
		},
		"the slide deleted and saved, all undone": {
			run: async drive => {
				await run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 0)] })
				await drive.save()
				await undo(drive)
				await undo(drive)
			}
		}
	}

for (const [what, background] of Object.entries(BACKGROUNDS)) {
	describe(`pptx: ${what} replaced, saved and put back`, () => {
		for (const [name, { slides, count = 3, run: between }] of Object.entries(CASES))
			it(name, async () => {
				const drive = await open(background)
				const drawn = await shown(drive)

				await paint(drive, slides ?? [slideOf(drive, 0)])
				expect((await saved(drive))[0]?.bg).toContain('<a:srgbClr val="00FF00"/>')
				await between(drive)

				expect(await shown(drive)).toEqual(drawn)

				const whole = Array.from({ length: count }, () => ({ bg: background, images: true }))

				expect(await saved(drive)).toEqual(whole)
				expect((await drive.save()).result.kind).toBe("unchanged")
				await moveBox(drive)
				expect(await saved(drive)).toEqual(whole)
			})

		it("undone while its save uploads", async () => {
			const drive = await open(background)

			await paint(drive, [slideOf(drive, 0)])

			const release = drive.drive.hold()
			const saving = drive.begin()

			await new Promise(resolve => setTimeout(resolve, 50))
			await undo(drive)
			release()

			const { result, commit } = await saving

			expect(result).toMatchObject({ kind: "written" })
			await commit()
			expect(await saved(drive)).toEqual([1, 2, 3].map(() => ({ bg: background, images: true })))
		})
	})
}

describe("pptx: a picture background replaced, another slide with its image deleted", () => {
	for (const others of [1, 2])
		it(`${String(others)} of them, saved and undone`, async () => {
			const background = BACKGROUNDS["a picture"]
			const drive = await open(background)

			await paint(drive, [slideOf(drive, 0)])
			await run(drive, { family: "slide", kind: "delete", slides: drive.session.deck.slides.slice(3 - others) })
			await saved(drive)
			await undo(drive)

			const back = await saved(drive)

			expect(back.slice(1)).toEqual([2, 3].map(() => ({ bg: background, images: true })))
			await undo(drive)
			expect(await saved(drive)).toEqual([1, 2, 3].map(() => ({ bg: background, images: true })))
		})
})

describe("pptx: a slide whose picture background was replaced and put back before any save", () => {
	it("is copied with its image while a save that deleted it uploads", async () => {
		const drive = await open(BACKGROUNDS["a picture"])
		const slide = slideOf(drive, 0)

		await run(drive, { family: "slide", kind: "duplicate", slide: slideOf(drive, 1) })
		await run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 2)] })
		await paint(drive, [slide])
		await undo(drive)
		await run(drive, { family: "slide", kind: "delete", slides: [slide] })

		const release = drive.drive.hold()
		const saving = drive.begin()

		await new Promise(resolve => setTimeout(resolve, 50))
		await undo(drive)
		await run(drive, { family: "slide", kind: "duplicate", slide })
		release()

		const { result, commit } = await saving

		expect(result).toMatchObject({ kind: "written" })
		await commit()

		const drawn = await viewCapability.render(drive.context, drive.session.deck.slides)
		const paints = drawn.map(render => render?.background.paints)

		expect(paints[0]).toMatchObject([{ kind: "image" }])
		expect(paints).toEqual(paints.map(() => paints[0]))

		const slides = await saved(drive)

		expect(slides).toHaveLength(4)
		for (const { bg, images } of slides) {
			expect(bg).toContain("<a:blipFill")
			expect(images).toBe(true)
		}
	})
})

it("pptx: a slide deleted, saved and put back shows its own background as it was", async () => {
	const drive = await open(BACKGROUNDS["a picture"])
	const drawn = await shown(drive)

	await run(drive, { family: "slide", kind: "delete", slides: [slideOf(drive, 0)] })
	expect((await drive.save()).result).toMatchObject({ kind: "written" })
	await undo(drive)
	expect(await shown(drive)).toEqual(drawn)
	expect((await saved(drive))[0]).toEqual({ bg: BACKGROUNDS["a picture"], images: true })
	expect(await shown(drive)).toEqual(drawn)
})
