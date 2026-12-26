import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { ZipChanges } from "../core/opc/index"
import { spliceSnapshot } from "../core/pptx/write/splice"
import { FinalPackage, verifyFinal } from "../core/pptx/write/verify"
import { pasteSlidesOps } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { ALTERNATE_BOX, alternateDeck, equation, plainBox, summaryZoom } from "./presentationAlternateFixtures"
import { image } from "./presentationObjectsFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { Changes, danglingReferences, openDeck, partsOf, text } from "./pptxWriteFixtures"

// What an undo puts back after saves that took it out of the file: media whose slide went with its copies, pictures the
// file never had, and shapes put back while the save that took them out uploads.

type Drive = Awaited<ReturnType<typeof driveSession>>

const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const MEDIA = {
	picture: { name: "ppt/media/image1.png", type: "image/png", bytes: new Uint8Array([1, 2, 3, 4, 5]) },
	audio: { name: "ppt/media/media1.mp3", type: "audio/mpeg", bytes: new Uint8Array([6, 7, 8, 9]) },
	video: { name: "ppt/media/media2.mp4", type: "video/mp4", bytes: new Uint8Array([10, 11, 12]) }
} as const

type Medium = keyof typeof MEDIA

const box = (id: number): string => sp(id, `Box ${String(id)}`, undefined, xfrm(0, 0, 900_000, 900_000))

function pic(id: number, nvPr = ""): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Object ${String(id)}"/><p:cNvPicPr/><p:nvPr>${nvPr}</p:nvPr></p:nvPicPr>` +
		`<p:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(1_000_000, 0, 900_000, 900_000)}` +
		'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
	)
}

// The object is shape 4 of the first of two slides.
function mediaDeck(medium: Medium): Uint8Array {
	const file = `../media/${MEDIA[medium].name.split("/").pop() ?? ""}`
	const played =
		medium === "picture"
			? ""
			: `<a:${medium}File r:link="rId11"/><p:extLst><p:ext uri="{DAA4B4D4-6D71-4841-9C94-3DE7FCFB9230}"><p14:media xmlns:p14="${P14}" r:embed="rId12"/></p:ext></p:extLst>`

	return buildPptx({
		slides: [
			{
				shapes: box(3) + pic(4, played),
				rels: [
					["rId10", "image", "../media/image1.png"],
					...(medium === "picture"
						? []
						: ([
								["rId11", medium, file],
								["rId12", "http://schemas.microsoft.com/office/2007/relationships/media", file]
							] as const))
				]
			},
			{ shapes: box(2) }
		],
		parts: Object.fromEntries(
			(medium === "picture" ? (["picture"] as const) : (["picture", medium] as const)).map(each => [
				MEDIA[each].name,
				{ data: MEDIA[each].bytes, type: MEDIA[each].type }
			])
		)
	})
}

const slides = (d: Drive): readonly SlideRef[] => d.session.deck.slides
const at = (d: Drive, index: number): SlideRef => slides(d)[index] as SlideRef

async function open(bytes: Uint8Array): Promise<Drive> {
	const d = await driveSession(bytes, "pptx", [], { commitWaitMs: 40 })

	for (const ref of slides(d)) await review(d.context, ref)

	return d
}

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function undo(d: Drive, times = 1): Promise<void> {
	for (let k = 0; k < times; k++) expect(await d.undo()).toMatchObject({ ok: true })
}

async function redo(d: Drive, times = 1): Promise<void> {
	for (let k = 0; k < times; k++) expect(await d.redo()).toMatchObject({ ok: true })
}

// `lacking`: what the source file's own references lacked.
async function save(d: Drive, lacking: readonly string[] = []): Promise<Map<string, Uint8Array>> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: "written" })

	return written(d, bytes as Uint8Array, lacking)
}

async function written(d: Drive, bytes: Uint8Array, lacking: readonly string[] = []): Promise<Map<string, Uint8Array>> {
	expect(await modelVsFile(d, bytes, "pptx")).toBe("")
	expect((await danglingReferences(bytes)).filter(problem => !lacking.includes(problem))).toEqual([])

	return new Map(await partsOf(bytes))
}

const mediaIn = (parts: ReadonlyMap<string, Uint8Array>): string[] =>
	[...parts]
		.filter(([name]) => name.startsWith("ppt/media/"))
		.map(([, bytes]) => bytes.join())
		.sort()

const changed = (d: Drive, slide: SlideRef, id: number): DeckOp => ({
	family: "shape",
	kind: "setXfrm",
	target: { slide, id },
	xfrm: { ...ALTERNATE_BOX, ...shapeOf(d, slide, id)?.xfrm, x: 3_000_000 }
})

function shapeOf(d: Drive, slide: SlideRef, id: number): ShapeNode | undefined {
	return d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.id === id)
}

const remove = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [id] })
const removeSlide = (slide: SlideRef): DeckOp => ({ family: "slide", kind: "delete", slides: [slide] })
const replace = (slide: SlideRef, id: number): DeckOp => ({
	family: "picture",
	kind: "replace",
	target: { slide, id },
	image: image(32, 32)
})

describe("a slide's media once its copy lost them and the slide is deleted", () => {
	const copies: Readonly<Record<string, (d: Drive) => Promise<void>>> = {
		duplicated: d => run(d, { family: "slide", kind: "duplicate", slide: at(d, 0) }),
		"copied and pasted": async d => {
			const copied = await clip(d.context, { kind: "slides", slides: [at(d, 0)] })

			if (!copied.ok || copied.clip.kind !== "slides") throw new Error(JSON.stringify(copied))

			const ops = pasteSlidesOps(copied.clip, slides(d), 0, true)

			if (typeof ops === "string") throw new Error(ops)

			for (const op of ops) await run(d, op)
		}
	}
	const edits: readonly (readonly [string, Medium, (slide: SlideRef) => DeckOp])[] = [
		["a picture replaced", "picture", slide => replace(slide, 4)],
		["a picture deleted", "picture", slide => remove(slide, 4)],
		["an audio object deleted", "audio", slide => remove(slide, 4)],
		["a video deleted", "video", slide => remove(slide, 4)]
	]
	const cases = Object.keys(copies).flatMap(how =>
		edits.flatMap(([what, medium, edit]) => ["the copy first", "the original first"].map(order => ({ how, what, medium, edit, order })))
	)

	it.each(cases)("$how, $what, $order: each undo is saved with the bytes back", async ({ how, medium, edit, order }) => {
		const d = await open(mediaDeck(medium))
		const all = mediaIn(await partsOf(mediaDeck(medium)))

		await copies[how]?.(d)
		await save(d)

		const [original, copy] = [at(d, 0), at(d, 1)]
		const steps = [edit(copy), removeSlide(original)]

		for (const op of order === "the copy first" ? steps : steps.reverse()) await run(d, op)

		expect(mediaIn(await save(d))).not.toEqual(all)

		// All three at once, as the one save of a quick run of undos.
		await undo(d, 3)
		expect(mediaIn(await save(d))).toEqual(expect.arrayContaining(all))
		await redo(d, 3)
		await save(d)

		// A save after each.
		for (let k = 0; k < 3; k++) {
			await undo(d)
			await save(d)
		}

		expect(slides(d)).toHaveLength(2)
		expect(mediaIn(await partsOf(d.drive.files.get(d.drive.current) as Uint8Array))).toEqual(expect.arrayContaining(all))
		await redo(d, 2)
		await save(d)
		await undo(d, 2)
		await run(d, changed(d, at(d, 0), 3))
		expect(mediaIn(await save(d))).toEqual(expect.arrayContaining(all))
	})
})

describe("a relationship to a part the file never had", () => {
	const TARGETS = ["NULL", "../media/none.png"]
	const LINKED =
		'<p:sp><p:nvSpPr><p:cNvPr id="6" name="Linked"><a:hlinkClick r:id="rId13"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
		`<p:spPr>${xfrm(0, 1_000_000, 900_000, 900_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>`

	function lackingDeck(target: string): Uint8Array {
		const parts = unzipSync(
			buildPptx({
				slides: [
					{
						shapes: box(3) + pic(4) + LINKED,
						rels: [
							["rId10", "image", target],
							["rId12", "image", target],
							["rId13", "slide", target === "NULL" ? "NULL" : "slide2.xml"]
						]
					},
					{ shapes: box(2) }
				]
			})
		)
		const name = "ppt/slides/slide1.xml"

		parts[name] = strToU8(
			strFromU8(parts[name] ?? new Uint8Array()).replace(
				/<p:cSld([^>]*)>/u,
				'<p:cSld$1><p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId12"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>'
			)
		)

		return zipSync(parts)
	}

	// Each id the first slide's markup names, with the target its relationship has.
	function named(parts: ReadonlyMap<string, Uint8Array>, name = "slide1"): string[] {
		const rels = text(parts.get(`ppt/slides/_rels/${name}.xml.rels`))

		return [...text(parts.get(`ppt/slides/${name}.xml`)).matchAll(/ r:(embed|link|id)="([^"]+)"/gu)].map(([, kind, id]) => {
			const relationship = [...rels.matchAll(/<Relationship [^>]*>/gu)].find(([entry]) => entry.includes(` Id="${id ?? ""}"`))

			return `${kind ?? ""} ${/ Target="([^"]*)"/u.exec(relationship?.[0] ?? "")?.[1] ?? "lost"}`
		})
	}

	const edits: Readonly<Record<string, (slide: SlideRef) => DeckOp>> = {
		"its picture replaced": slide => replace(slide, 4),
		"its picture deleted": slide => remove(slide, 4),
		"its link taken off": slide => ({
			family: "shape",
			kind: "setAction",
			target: { slide, id: 6 },
			trigger: "click",
			action: undefined
		}),
		"its linked shape deleted": slide => remove(slide, 6),
		"its background replaced": slide => ({
			family: "design",
			kind: "setBackground",
			slides: [slide],
			background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
		}),
		"the slide deleted": removeSlide,
		"the slide duplicated": slide => ({ family: "slide", kind: "duplicate", slide })
	}
	const cases = TARGETS.flatMap(target =>
		Object.entries(edits).flatMap(([what, edit]) => [true, false].map(before => ({ target, what, edit, before })))
	)

	it.each(cases)("to $target, $what (saved before the undo: $before): is there again after it", async ({ target, edit, before }) => {
		const source = lackingDeck(target)
		const lacking = await danglingReferences(source)
		const d = await open(source)
		const slide = at(d, 0)
		const own = named(await partsOf(source))

		expect(own).toHaveLength(3)
		await run(d, edit(slide))
		if (before) await saveLacking(d)
		await undo(d)
		if (before) expect(named(await save(d, lacking)).sort()).toEqual([...own].sort())
		await run(d, changed(d, slide, 3))
		expect(named(await save(d, lacking)).sort()).toEqual([...own].sort())
	})

	// A duplicate names what its original lacks under its own part.
	async function saveLacking(d: Drive): Promise<void> {
		const { result, bytes } = await d.save()

		expect(result).toMatchObject({ kind: "written" })
		expect((await danglingReferences(bytes as Uint8Array)).filter(problem => problem.includes(" names "))).toEqual([])
	}

	it("the picture of a saved copy replaced, undone and redone", async () => {
		const source = lackingDeck("NULL")
		const d = await open(source)

		await run(d, { family: "slide", kind: "duplicate", slide: at(d, 0) })
		await saveLacking(d)
		await run(d, replace(at(d, 1), 4))
		await saveLacking(d)
		await undo(d, 2)
		expect(named(await save(d, await danglingReferences(source))).sort()).toEqual(named(await partsOf(source)).sort())
		await redo(d, 2)
		await saveLacking(d)
	})

	it.each(["embed", "link", "id"])("gate 2 refuses an r:%s that names no relationship where the source's did", async kind => {
		const bytes = mediaDeck("video")
		const id = kind === "embed" ? "rId10" : kind === "link" ? "rId11" : "rId13"
		const files = unzipSync(bytes)
		const [part, relationships] = ["ppt/slides/slide1.xml", "ppt/slides/_rels/slide1.xml.rels"]

		files[part] = strToU8(strFromU8(files[part] ?? new Uint8Array()).replace("</p:spTree>", `${LINKED}</p:spTree>`))
		files[relationships] = strToU8(
			strFromU8(files[relationships] ?? new Uint8Array()).replace(
				"</Relationships>",
				'<Relationship Id="rId13" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slide2.xml"/></Relationships>'
			)
		)

		const opened = await openDeck(zipSync(files))
		const node = await opened.parts.slide(opened.deck.slides[0] as SlideRef)
		const shape = node.shapes.find(each => each.id === 3) as ShapeNode

		shape.xfrm = { ...ALTERNATE_BOX, ...shape.xfrm, x: 9525 }

		const snapshot = await spliceSnapshot({
			deck: opened.deck,
			source: opened.source,
			changes: new Changes().shape(node.part, shape.id, { kind: "xfrm" }).build(),
			revision: 1
		})

		if (snapshot.kind !== "snapshot") throw new Error(JSON.stringify(snapshot))

		const rels = strFromU8(files[relationships]).replace(new RegExp(`<Relationship Id="${id}"[^>]*/>`, "u"), "")
		const changes: ZipChanges = {
			...snapshot.changes,
			replace: [...(snapshot.changes.replace ?? []), { name: relationships, bytes: strToU8(rels) }]
		}

		expect(await verifyFinal(new FinalPackage(opened.source.package, snapshot.changes), snapshot.expectation)).toBeUndefined()
		expect(await verifyFinal(new FinalPackage(opened.source.package, changes), snapshot.expectation)).toMatchObject({
			kind: "refused",
			reason: "proofFailed",
			// (A link that is lost reads back as none before its id is looked at.)
			...(kind === "id" ? {} : { detail: expect.stringContaining(id) as unknown })
		})
	})
})

describe("what an undo puts back while the save that took it out uploads", () => {
	const WHEN = ["held open", "uploaded, not landed"] as const

	// Begins a save, undoes while the upload is held open or before its file lands, lets it land, saves what is back, then
	// edits of another shape and of the one put back.
	async function undoneMeanwhile(
		d: Drive,
		when: (typeof WHEN)[number],
		slide: () => SlideRef,
		other: number,
		id: number
	): Promise<Map<string, Uint8Array>> {
		const release = when === "held open" ? d.drive.hold() : undefined
		const saving = d.begin()

		if (release === undefined) await saving
		else while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

		await undo(d)
		release?.()

		const begun = await saving

		expect(begun.result).toMatchObject({ kind: "written" })
		await begun.commit()

		const back = await save(d)

		for (const each of [other, id]) {
			await run(d, changed(d, slide(), each))
			await save(d)
		}

		return back
	}

	// A delete whose undo has read what it needs of the package: such a read waits for a save that uploads.
	async function removed(d: Drive, slide: SlideRef, id: number): Promise<void> {
		await run(d, remove(slide, id))
		await undo(d)
		await run(d, remove(slide, id))
	}

	it.each(
		WHEN.flatMap(when => [
			{ what: "a shape", id: 3, other: 4, when },
			{ what: "a picture", id: 4, other: 3, when }
		])
	)("$what of a slide copy no save wrote yet ($when)", async ({ id, other, when }) => {
		const d = await open(mediaDeck("picture"))

		await run(d, { family: "slide", kind: "duplicate", slide: at(d, 0) })
		await removed(d, at(d, 1), id)

		const back = await undoneMeanwhile(d, when, () => at(d, 1), other, id)

		expect(shapeOf(d, at(d, 1), id)).toBeDefined()
		expect([...back.keys()].filter(name => /^ppt\/slides\/slide\d+\.xml$/u.test(name))).toHaveLength(3)
	})

	it.each(WHEN)("a text box in mc:AlternateContent, whole (%s)", async when => {
		const markup = equation(12, 1_000_000)
		const d = await open(alternateDeck(plainBox(11) + markup))
		const slide = at(d, 0)

		await removed(d, slide, 12)

		const back = await undoneMeanwhile(d, when, () => slide, 11, 12)

		expect(text(back.get("ppt/slides/slide1.xml"))).toContain(markup)
	})

	it.each(["while it uploads", "once it landed"])("a shape changed on a slide deleted before the save, both undone %s", async when => {
		const d = await open(mediaDeck("picture"))
		const slide = at(d, 0)

		await run(d, replace(slide, 4))
		await run(d, removeSlide(slide))

		const begun = await d.begin()

		expect(begun.result).toMatchObject({ kind: "written" })
		await undo(d)
		if (when === "while it uploads") await undo(d)
		await begun.commit()
		if (when === "once it landed") await undo(d)
		expect(mediaIn(await save(d))).toEqual([MEDIA.picture.bytes.join()])
		await run(d, changed(d, slide, 3))
		await save(d)
	})

	it("a slide deleted while a save drops a picture an undo took off it, a copy of it made before", async () => {
		const d = await open(mediaDeck("picture"))
		const slide = at(d, 0)

		await run(d, replace(slide, 4))
		await save(d)
		await undo(d)
		await run(d, changed(d, slide, 3))

		const begun = await d.begin()

		await run(d, { family: "slide", kind: "duplicate", slide })
		// (Past the wait for the save on its way it goes on with the file as it is.)
		await run(d, removeSlide(slide))
		await begun.commit()
		await undo(d, 2)
		expect(slides(d)).toHaveLength(2)
		expect((await d.save()).result).toMatchObject({ kind: "unchanged" })
		await undo(d)
		expect(mediaIn(await save(d))).toEqual([MEDIA.picture.bytes.join()])
	})

	it("a slide deleted while a save with a changed shape of it uploads", async () => {
		const d = await open(mediaDeck("picture"))
		const slide = at(d, 0)

		await run(d, remove(slide, 4))

		const begun = await d.begin()
		// (It waits for the save on its way.)
		const removed = d.command(removeSlide(slide))

		await begun.commit()
		expect(await removed).toMatchObject({ ok: true })
		await undo(d, 2)
		expect(mediaIn(await save(d))).toEqual([MEDIA.picture.bytes.join()])
		await run(d, changed(d, slide, 3))
		await save(d)
	})
})

describe("a summary zoom pasted while the slide it goes to is cut", () => {
	it("goes to the next slide, and to that slide again once it is pasted, saved before and after", async () => {
		const d = await open(alternateDeck(plainBox(11) + summaryZoom(12, 1_000_000)))
		const cut = async (slide: SlideRef): Promise<() => Promise<void>> => {
			const held = await clip(d.context, { kind: "slides", slides: [slide], cut: true })

			if (!held.ok || held.clip.kind !== "slides") throw new Error(JSON.stringify(held))

			await run(d, removeSlide(slide))

			const { clip: taken } = held

			return async () => {
				const ops = pasteSlidesOps(taken as Extract<typeof taken, { readonly kind: "slides" }>, slides(d), 0, true)

				if (typeof ops === "string") throw new Error(ops)

				for (const op of ops) await run(d, op)
			}
		}
		const jumps = (parts: ReadonlyMap<string, Uint8Array>): string[] =>
			[...parts]
				.filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
				.flatMap(([, bytes]) => [...text(bytes).matchAll(/ action="([^"]*)"/gu)].map(([, action]) => action ?? ""))

		// A deck keeps one slide.
		await run(d, { family: "slide", kind: "duplicate", slide: at(d, 1) })

		const [zoom, target] = [at(d, 0), at(d, 1)]
		const pasteZoom = await cut(zoom)
		const pasteTarget = await cut(target)

		await save(d)
		await pasteZoom()
		expect(jumps(await save(d))).toEqual(Array.from({ length: 2 }, () => "ppaction://hlinkshowjump?jump=nextslide"))
		await pasteTarget()
		expect(jumps(await save(d))).toEqual(Array.from({ length: 2 }, () => "ppaction://hlinksldjump"))
		await undo(d)
		expect(jumps(await save(d))).toEqual(Array.from({ length: 2 }, () => "ppaction://hlinkshowjump?jump=nextslide"))
		await undo(d, 3)
		expect(jumps(await save(d))).toEqual(Array.from({ length: 2 }, () => "ppaction://hlinksldjump"))
	})
})
