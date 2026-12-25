import { describe, expect, it } from "vitest"
import { DEFLATE_HELD } from "../core/opc/mediaPolicy"
import { pasteShapesOp, pasteSlidesOps, type ShapeClip } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { concatBytes } from "../core/xml/bytes"
import { clip } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { PNG } from "./sheetDrawingsFixtures"

// The images of pictures the session holds between saves (pasted, cut, put back by an undo): each picture of a saved
// file shows the image it was made with, whatever slides share an image or a relationship id.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX = sp(2, "Box", undefined, `${xfrm(200_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`)
// A picture named after its image, under the relationship id every slide uses.
const picture = (image: number): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="9" name="P${String(image)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(4_000_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`

// A deck with one slide per entry of `images`, each showing that image (its number is how many bytes it adds to a PNG).
async function open(images: readonly number[]): Promise<Drive> {
	const drive = await driveSession(
		buildPptx({
			slides: images.map(image => ({
				shapes: BOX + picture(image),
				rels: [["rId10", "image", `../media/image${String(image)}.png`] as const]
			})),
			defaults: '<Default Extension="png" ContentType="image/png"/>',
			parts: Object.fromEntries(
				images.map(image => [`ppt/media/image${String(image)}.png`, { data: concatBytes([PNG, new Uint8Array(image)]) }])
			)
		}),
		"pptx"
	)

	await viewCapability.render(drive.context, drive.session.deck.slides)

	return drive
}

const slide = (drive: Drive, at: number): SlideRef => drive.session.deck.slides[at] as SlideRef
const node = (drive: Drive, ref: SlideRef): SlideNode => drive.session.deck.nodes.get(ref) as SlideNode
const shape = (drive: Drive, at: number, name: string): ShapeNode =>
	node(drive, slide(drive, at)).shapes.find(each => each.name === name) as ShapeNode
const shown = (drive: Drive): string[][] =>
	drive.session.deck.slides.map(ref => node(drive, ref).shapes.flatMap(each => (each.kind === "pic" ? [each.name] : [])))

async function run(drive: Drive, op: DeckOp | string): Promise<void> {
	if (typeof op === "string") throw new Error(op)

	expect(await drive.command(op)).toMatchObject({ ok: true })
}

async function copied(drive: Drive, at: number, name: string): Promise<ShapeClip> {
	const taken = await clip(drive.context, { kind: "shapes", slide: slide(drive, at), shapes: [shape(drive, at, name).id] })

	if (!taken.ok || taken.clip.kind !== "shapes") throw new Error(JSON.stringify(taken))

	return taken.clip
}

const paste = (drive: Drive, taken: ShapeClip, at: number): Promise<void> =>
	run(drive, pasteShapesOp(taken, { slide: slide(drive, at), boxes: [], sameDeck: true, format: "pptx" }))
const duplicate = (drive: Drive, at: number): Promise<void> => run(drive, { family: "slide", kind: "duplicate", slide: slide(drive, at) })
const remove = (drive: Drive, at: number): Promise<void> => run(drive, { family: "slide", kind: "delete", slides: [slide(drive, at)] })
const take = (drive: Drive, at: number, name: string): Promise<void> =>
	run(drive, { family: "shape", kind: "delete", slide: slide(drive, at), shapes: [shape(drive, at, name).id] })
const move = (drive: Drive, at: number, x: number): Promise<void> => {
	const box = shape(drive, at, "Box")

	return run(drive, {
		family: "shape",
		kind: "setXfrm",
		target: { slide: slide(drive, at), id: box.id },
		xfrm: { ...(box.xfrm as Xfrm), x }
	})
}

async function undo(drive: Drive): Promise<void> {
	expect(await drive.undo()).toMatchObject({ ok: true })
}

// A save whose upload ends only after `edit` ran, then lands.
async function savedDuring(drive: Drive, edit: () => Promise<void>): Promise<void> {
	const release = drive.drive.hold()
	const saving = drive.begin()

	await new Promise(resolve => setTimeout(resolve, 50))
	await edit()
	release()

	const { result, commit } = await saving

	expect(result).toMatchObject({ kind: "written" })
	await commit()
}

// The images the pictures of a part of a saved file show, in order.
function imagesOf(entries: ReadonlyMap<string, Uint8Array>, name: string): string[] {
	const rels = decoded(entries.get(name.replace(/[^/]*$/u, "_rels/$&.rels")))

	return [...decoded(entries.get(name)).matchAll(/r:embed="([^"]*)"/gu)].map(([, id]) => {
		const relationship = new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*>`, "u").exec(rels)?.[0] ?? ""
		const image = entries.get(`ppt/${/Target="\.\.\/([^"]*)"/u.exec(relationship)?.[1] ?? ""}`)

		return image === undefined ? "no image" : `P${String(image.length - PNG.length)}`
	})
}

// Saves, and checks that the file has the session's pictures, each with its image.
async function saved(drive: Drive): Promise<void> {
	const pictures = shown(drive)
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	const entries = await entriesOf(bytes as Uint8Array)
	const back = await driveSession(bytes as Uint8Array, "pptx")

	await viewCapability.render(back.context, back.session.deck.slides)

	expect(back.session.deck.slides.map(ref => imagesOf(entries, node(back, ref).part.slice(1)))).toEqual(pictures)
}

describe("pptx: pictures pasted on a slide and on its copies, no save between", () => {
	const cases: Readonly<Record<string, (drive: Drive) => Promise<void>>> = {
		"another on the copy, then another on the slide": async drive => {
			const [two, three] = [await copied(drive, 1, "P2"), await copied(drive, 2, "P3")]

			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await paste(drive, three, 0)
		},
		"one on both, then another on the copy and on the slide": async drive => {
			const [two, three, four] = [await copied(drive, 1, "P2"), await copied(drive, 2, "P3"), await copied(drive, 3, "P4")]

			await paste(drive, two, 0)
			await duplicate(drive, 0)
			await paste(drive, three, 1)
			await paste(drive, four, 0)
		},
		"another on the copy and on a slide put back after a save": async drive => {
			const [two, three] = [await copied(drive, 1, "P2"), await copied(drive, 2, "P3")]

			await remove(drive, 0)
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			await undo(drive)
			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await paste(drive, three, 0)
		},
		"one on the copy, copied again": async drive => {
			const two = await copied(drive, 1, "P2")

			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await duplicate(drive, 1)
		},
		"one on the copy, copied again, then another on each": async drive => {
			const [two, three, four] = [await copied(drive, 1, "P2"), await copied(drive, 2, "P3"), await copied(drive, 3, "P4")]

			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await duplicate(drive, 1)
			await paste(drive, three, 2)
			await paste(drive, four, 1)
			await paste(drive, three, 0)
		},
		"one on the copy, copied again, the first copy deleted": async drive => {
			const two = await copied(drive, 1, "P2")

			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await duplicate(drive, 1)
			await remove(drive, 1)
		},
		"one on the copy, copied and pasted": async drive => {
			const two = await copied(drive, 1, "P2")

			await duplicate(drive, 0)
			await paste(drive, two, 1)

			const taken = await clip(drive.context, { kind: "slides", slides: [slide(drive, 1)] })

			if (!taken.ok || taken.clip.kind !== "slides") throw new Error(JSON.stringify(taken))

			for (const op of pasteSlidesOps(taken.clip, drive.session.deck.slides, 1, true) as DeckOp[]) await run(drive, op)
		},
		"one on the copy, copied again while a save uploads": async drive => {
			const two = await copied(drive, 1, "P2")

			await duplicate(drive, 0)
			await paste(drive, two, 1)

			await savedDuring(drive, () => duplicate(drive, 1))
		},
		"the copy's own on another slide": async drive => {
			await duplicate(drive, 0)
			await paste(drive, await copied(drive, 1, "P1"), 2)
		},
		"one on the copy, the copy deleted, saved and put back": async drive => {
			const two = await copied(drive, 1, "P2")

			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await remove(drive, 1)
			await move(drive, 0, 36_000)
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			await undo(drive)
			await undo(drive)
		},
		"one on the slide, saved, the slide copied, another on the copy": async drive => {
			const [two, three] = [await copied(drive, 1, "P2"), await copied(drive, 2, "P3")]

			await paste(drive, two, 0)
			await saved(drive)
			await duplicate(drive, 0)
			await paste(drive, three, 1)
		},
		"one on the slide, saved, the slide deleted, saved and put back": async drive => {
			await paste(drive, await copied(drive, 1, "P2"), 0)
			await saved(drive)
			await remove(drive, 0)
			expect((await drive.save()).result).toMatchObject({ kind: "written" })
			await undo(drive)
		},
		"one on the copy, saved, undone and made again": async drive => {
			const two = await copied(drive, 1, "P2")

			await duplicate(drive, 0)
			await paste(drive, two, 1)
			await saved(drive)
			await undo(drive)
			await undo(drive)
			expect(await drive.redo()).toMatchObject({ ok: true })
			expect(await drive.redo()).toMatchObject({ ok: true })
			await move(drive, 0, 36_000)
		}
	}

	for (const [what, edit] of Object.entries(cases))
		it(what, async () => {
			const drive = await open([1, 2, 3, 4])

			await edit(drive)
			await saved(drive)
			await move(drive, 0, 72_000)
			await saved(drive)
		})

	it("a picture duplicated on the copy after another was pasted on the slide", async () => {
		const drive = await open([1, 2, 3, 4])
		const [two, three] = [await copied(drive, 1, "P2"), await copied(drive, 2, "P3")]

		await duplicate(drive, 0)
		await paste(drive, two, 1)
		await paste(drive, three, 0)
		await run(drive, { family: "shape", kind: "duplicate", slide: slide(drive, 1), shapes: [shape(drive, 1, "P2").id], dx: 9, dy: 0 })
		await saved(drive)
	})
})

describe("pptx: a slide copied, its own picture deleted, saved, both undone and the copy made again", () => {
	const again = async (): Promise<Drive> => {
		const drive = await open([1, 2])

		await duplicate(drive, 0)
		await take(drive, 0, "P1")
		await saved(drive)
		await undo(drive)
		await undo(drive)
		expect(await drive.redo()).toMatchObject({ ok: true })

		return drive
	}

	it("the copy is copied", async () => {
		const drive = await again()

		await duplicate(drive, 1)
		await saved(drive)
	})

	it("the copy is copied and pasted", async () => {
		const drive = await again()
		const taken = await clip(drive.context, { kind: "slides", slides: [slide(drive, 1)], cut: false })

		if (!taken.ok || taken.clip.kind !== "slides") throw new Error(JSON.stringify(taken))

		for (const op of pasteSlidesOps(taken.clip, drive.session.deck.slides, 1, true) as DeckOp[]) await run(drive, op)

		await saved(drive)
	})
})

describe("pptx: a picture pasted on a layout, the layout copied, no save between", () => {
	it("is on both, another pasted on each after", async () => {
		const drive = await open([1, 2, 3, 4])
		const pictures = [await copied(drive, 0, "P1"), await copied(drive, 1, "P2"), await copied(drive, 2, "P3")] as const
		const layout = drive.session.deck.layouts[0] as SlideRef
		const pasteOn = (at: SlideRef, taken: ShapeClip): Promise<void> =>
			run(drive, pasteShapesOp(taken, { slide: at, boxes: [], sameDeck: true, format: "pptx" }))

		await viewCapability.render(drive.context, [layout])
		await pasteOn(layout, pictures[0])
		await run(drive, { family: "slide", kind: "duplicateLayout", layout, name: "Copy" })

		const copy = drive.session.deck.layouts[1] as SlideRef

		await pasteOn(copy, pictures[1])
		await pasteOn(layout, pictures[2])

		const { result, bytes } = await drive.save()

		expect(result).toMatchObject({ kind: "written" })

		const entries = await entriesOf(bytes as Uint8Array)

		expect([layout, copy].map(ref => imagesOf(entries, node(drive, ref).part.slice(1)))).toEqual([
			["P1", "P3"],
			["P1", "P2"]
		])
	})
})

describe("pptx: a picture cut, the cut saved, then pasted", () => {
	const cases: Readonly<Record<string, (drive: Drive, taken: ShapeClip) => Promise<void>>> = {
		"on another slide": (drive, taken) => paste(drive, taken, 1),
		"on its own slide": (drive, taken) => paste(drive, taken, 0),
		"on a copy of another slide": async (drive, taken) => {
			await duplicate(drive, 1)
			await paste(drive, taken, 2)
		},
		"on a slide copied then": async (drive, taken) => {
			await paste(drive, taken, 1)
			await duplicate(drive, 1)
		},
		"on two slides": async (drive, taken) => {
			await paste(drive, taken, 1)
			await paste(drive, taken, 2)
		}
	}

	for (const [what, edit] of Object.entries(cases))
		it(what, async () => {
			const drive = await open([1, 2, 3])
			const taken = await copied(drive, 0, "P1")

			await take(drive, 0, "P1")
			await saved(drive)
			await edit(drive, taken)
			await saved(drive)
			await move(drive, 0, 72_000)
			await saved(drive)
		})

	it("while the cut uploads", async () => {
		const drive = await open([1, 2, 3])
		const taken = await copied(drive, 0, "P1")

		await take(drive, 0, "P1")

		await savedDuring(drive, () => paste(drive, taken, 1))
		await saved(drive)
	})
	it("while the cut uploads, the slide then copied", async () => {
		const drive = await open([1, 2])
		const one = await copied(drive, 0, "P1")

		await take(drive, 0, "P1")
		await savedDuring(drive, async () => {
			await paste(drive, one, 0)
			await duplicate(drive, 0)
			await duplicate(drive, 0)
		})
		await saved(drive)
	})
})

describe("pptx: slides that share an image too large to hold", () => {
	it("the picture on one deleted, saved, the other slide deleted, saved, both put back", async () => {
		const drive = await open([DEFLATE_HELD, DEFLATE_HELD])

		await take(drive, 0, `P${String(DEFLATE_HELD)}`)
		await saved(drive)
		await remove(drive, 1)
		await saved(drive)
		await undo(drive)
		await undo(drive)
		await move(drive, 0, 36_000)
		await saved(drive)
	})

	it("a slide and the picture on the other deleted, saved, the picture put back", async () => {
		const drive = await open([DEFLATE_HELD, DEFLATE_HELD])

		await remove(drive, 1)
		await take(drive, 0, `P${String(DEFLATE_HELD)}`)
		await saved(drive)
		await undo(drive)
		await move(drive, 0, 36_000)
		await saved(drive)
	})
})

describe("pptx: slides that share an image, a picture and a slide deleted, saved and put back", () => {
	// A letter per step: d the last slide deleted, p the first slide's picture deleted, s saved, u undone, m a shape moved.
	const cases = [
		"dpsus",
		"dpsums",
		"dpsuus",
		"dpsuums",
		"dpsusus",
		"pdsus",
		"pdsuus",
		"pdsuums",
		"psdsuus",
		"psdsuudsums",
		"dspsuus",
		"dpuspsuus"
	]

	for (const steps of cases)
		it(steps, async () => {
			const drive = await open([1, 1])
			let moved = 0

			for (const step of steps) {
				if (step === "d") await remove(drive, 1)
				if (step === "p") await take(drive, 0, "P1")
				if (step === "s") await saved(drive)
				if (step === "u") await undo(drive)
				if (step === "m") await move(drive, 0, 36_000 * ++moved)
			}
		})
})

describe("pptx: pictures grouped, the group deleted before a save wrote it", () => {
	it("it comes back after the save with its pictures", async () => {
		const drive = await open([1, 2])
		const group = (name: string, members: readonly string[]): Promise<void> =>
			run(drive, {
				family: "shape",
				kind: "group",
				slide: slide(drive, 0),
				shapes: members.map(member => shape(drive, 0, member).id),
				name
			})
		const file = async (): Promise<string[]> => {
			const { result, bytes } = await drive.save()

			expect(result).toMatchObject({ kind: "written" })

			return imagesOf(await entriesOf(bytes as Uint8Array), node(drive, slide(drive, 0)).part.slice(1))
		}

		await paste(drive, await copied(drive, 1, "P2"), 0)
		await saved(drive)
		await group("Inner", ["P1", "P2"])
		await group("Outer", ["Inner", "Box"])
		await take(drive, 0, "Outer")
		expect(await file()).toEqual([])
		await undo(drive)
		expect(await file()).toEqual(["P1", "P2"])
		await run(drive, {
			family: "shape",
			kind: "duplicate",
			slide: slide(drive, 0),
			shapes: [shape(drive, 0, "Outer").id],
			dx: 9,
			dy: 0
		})
		expect(await file()).toEqual(["P1", "P2", "P1", "P2"])
	})
})
