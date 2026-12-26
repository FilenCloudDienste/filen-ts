import { describe, expect, it } from "vitest"
import { importSlidesOp, pasteSlidesOps } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { clip, clipSlides } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { smartartCapability } from "../dom/presentation/engine/smartart"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { image, png } from "./presentationObjectsFixtures"
import { diagramData, diagramFrame, DML, DRAWING, MS_2007, OFFICE, RELS } from "./presentationPartFixtures"
import { partsOf, text as decoded } from "./pptxWriteFixtures"
import { diagramRenderer, frameIn, written } from "./smartartDriveFixtures"

// A diagram a redo or an undo puts back once a save has let its parts go: it has the text it had at that step, in the
// text pane, on the slide and in the next file.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX: Xfrm = { x: 100_000, y: 100_000, cx: 4_000_000, cy: 2_000_000, rot: 0, flipH: false, flipV: false }
const DECK = buildPptx({
	slides: [1, 2, 3].map(at => ({
		shapes: sp(5, "Box", undefined, xfrm(at * 1_000_000, 3_000_000, 900_000, 500_000), body(para(`S${String(at)}`)))
	}))
})

const definition = (root: string): string => `<dgm:${root} xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"/>`

// Its one node holds a picture: without it, a save writes the data to a part of another name.
const PICTURED_DECK = buildPptx({
	slides: [
		{
			shapes: sp(2, "Title 1", 'type="title"', "", body(para("Title"))) + diagramFrame(5, 20),
			rels: [
				["rId20", "diagramData", "../diagrams/data1.xml"],
				["rId21", "diagramLayout", "../diagrams/layout1.xml"],
				["rId22", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
				["rId23", "diagramColors", "../diagrams/colors1.xml"],
				["rId24", `${MS_2007}/diagramDrawing`, "../diagrams/drawing1.xml"]
			]
		}
	],
	defaults: '<Default Extension="png" ContentType="image/png"/>',
	parts: {
		"ppt/diagrams/data1.xml": { data: diagramData("Pictured", "rId24"), type: `${DML}.diagramData+xml` },
		"ppt/diagrams/_rels/data1.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
		"ppt/diagrams/layout1.xml": { data: definition("layoutDef"), type: `${DML}.diagramLayout+xml` },
		"ppt/diagrams/quickStyle1.xml": { data: definition("styleDef"), type: `${DML}.diagramStyle+xml` },
		"ppt/diagrams/colors1.xml": { data: definition("colorsDef"), type: `${DML}.diagramColors+xml` },
		"ppt/diagrams/drawing1.xml": { data: DRAWING, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" },
		"ppt/media/image5.png": { data: png(3, 2) }
	}
})

async function opened(bytes: Uint8Array): Promise<{ readonly d: Drive; readonly slide: SlideRef }> {
	const d = await driveSession(bytes, "pptx")

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return { d, slide: d.session.deck.slides[0] as SlideRef }
}

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

const insert = (d: Drive, slide: SlideRef, layout = "process-basic"): Promise<void> =>
	run(d, {
		family: "smartart",
		kind: "insert",
		slide,
		shape: { id: 0, name: "Diagram", hidden: false, kind: "frame", xfrm: BOX } as ShapeNode,
		layout: { uniqueId: `urn:filen:smartart:layout:${layout}`, source: "gallery" },
		texts: ["Alpha", "Beta"]
	})

const diagramOn = (d: Drive, slide: SlideRef): ShapeNode | undefined => frameIn((d.session.deck.nodes.get(slide) as SlideNode).shapes)

async function nodesOf(d: Drive, slide: SlideRef): Promise<readonly { readonly id: string; readonly text: string }[]> {
	return (await smartartCapability.info(d.session, { slide, id: diagramOn(d, slide)?.id ?? 0 })).nodes
}

const wordsOf = async (d: Drive, slide: SlideRef): Promise<string[]> => (await nodesOf(d, slide)).map(({ text }) => text)

async function retext(d: Drive, slide: SlideRef, at: number, text: string): Promise<void> {
	await run(d, {
		family: "smartart",
		kind: "setNodeText",
		target: { slide, id: diagramOn(d, slide)?.id ?? 0 },
		node: (await nodesOf(d, slide))[at]?.id ?? "",
		text
	})
}

async function step(d: Drive, how: "undo" | "redo", times = 1): Promise<void> {
	for (let at = 0; at < times; at++) expect(await d[how]()).toMatchObject({ ok: true })
}

// The words of each diagram's data in a file.
async function wordsIn(bytes: Uint8Array): Promise<string[][]> {
	return [...(await partsOf(bytes))]
		.filter(([name]) => /^ppt\/diagrams\/data\d*\.xml$/u.test(name))
		.map(([, data]) => [...decoded(data).matchAll(/<a:t>([^<]+)<\/a:t>/gu)].map(([, word]) => word ?? ""))
}

// The save in flight while `uploading` runs, then landed.
async function during(d: Drive, uploading: () => Promise<void>): Promise<void> {
	const release = d.drive.hold()
	const saving = d.begin()

	while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

	await uploading()
	release()

	const saved = await saving

	expect(saved.result.kind).toBe("written")
	await saved.commit()
}

describe("an inserted diagram redone after a save took it out", () => {
	for (const edits of [1, 2])
		it(`has the text it was inserted with, ${String(edits)} saved edit(s) later, each redo that edit's`, async () => {
			const { d, slide } = await opened(DECK)
			const expected = [["Alpha", "Beta"]]

			await insert(d, slide)
			await written(d)

			for (let at = 1; at <= edits; at++) {
				await retext(d, slide, 1, `Edit${String(at)}`)
				await written(d)
				expected.push(["Alpha", `Edit${String(at)}`])
			}

			await step(d, "undo", edits + 1)
			expect(await wordsIn(await written(d))).toEqual([])

			for (const words of expected) {
				await step(d, "redo")
				expect(await wordsOf(d, slide)).toEqual(words)
			}

			await step(d, "undo", edits)
			expect(await wordsOf(d, slide)).toEqual(["Alpha", "Beta"])
			expect(await wordsIn(await written(d))).toEqual([["Alpha", "Beta"]])
			await step(d, "redo")
			expect(await wordsIn(await written(d))).toEqual([["Alpha", "Edit1"]])
		})

	it("is written as inserted when the save comes right after the redo", async () => {
		const { d, slide } = await opened(DECK)

		await insert(d, slide)
		await written(d)
		await retext(d, slide, 1, "Edit")
		await written(d)
		await step(d, "undo", 2)
		await written(d)
		await step(d, "redo")
		expect(await wordsIn(await written(d))).toEqual([["Alpha", "Beta"]])
	})
})

describe("a diagram whose slide's delete is undone while the save of that delete uploads", () => {
	for (const kind of ["inserted", "duplicated", "the file's"] as const)
		it(`is read and drawn as soon as the save lands: ${kind}`, async () => {
			let { d, slide } = await opened(DECK)

			await insert(d, slide)

			const first = await written(d)

			if (kind === "the file's") ({ d, slide } = await opened(first))

			if (kind === "duplicated") {
				const before = new Set(d.session.deck.slides)

				await run(d, { family: "slide", kind: "duplicate", slide })
				slide = d.session.deck.slides.find(ref => !before.has(ref)) as SlideRef
				await written(d)
			}

			const drawn = async (): Promise<string> => {
				const [render] = await viewCapability.render(d.context, [slide])

				return JSON.stringify(render?.layers.filter(({ role }) => role === "smartart").map(({ drawing }) => drawing))
			}
			const before = await drawn()

			// (Drawn with none of its shapes, it is a few hundred characters long.)
			expect(before.length).toBeGreaterThan(1000)
			await run(d, { family: "slide", kind: "delete", slides: [slide] })
			await during(d, () => step(d, "undo"))
			expect(await wordsOf(d, slide)).toEqual(["Alpha", "Beta"])
			expect(await drawn()).toBe(before)
			await retext(d, slide, 0, "Edited")
			expect((await wordsIn(await written(d))).at(-1)).toEqual(["Edited", "Beta"])
		})
})

describe("a diagram on a slide of another deck, edited before its first save", () => {
	const UNDONE: readonly (readonly [when: string, saveAndUndo: (d: Drive) => Promise<void>])[] = [
		["while that save uploads", d => during(d, () => step(d, "undo"))],
		[
			"after that save",
			async d => {
				await written(d)
				await step(d, "undo")
			}
		]
	]

	it.each(UNDONE)("saves on, with its picture, when the edit is undone %s", async (_, saveAndUndo) => {
		const other = await opened(PICTURED_DECK)
		const { d } = await opened(DECK)
		const clipped = await clipSlides(other.d.context, [other.slide], true)

		if (!clipped.ok) throw new Error("not clipped")

		const op = importSlidesOp(clipped.slides, d.session.deck.slides, 0, clipped.designs)

		if (typeof op === "string") throw new Error(op)

		await run(d, op)

		const slide = d.session.deck.slides.find(ref => diagramOn(d, ref) !== undefined) as SlideRef

		await run(d, {
			family: "smartart",
			kind: "removeNode",
			target: { slide, id: diagramOn(d, slide)?.id ?? 0 },
			node: (await nodesOf(d, slide))[0]?.id ?? ""
		})
		await saveAndUndo(d)
		expect(await wordsOf(d, slide)).toEqual(["Pictured"])

		const back = await written(d)
		const pictures = [...(await partsOf(back))].filter(([name]) => /^ppt\/diagrams\/_rels\/data\d*\.xml\.rels$/u.test(name))

		expect(await wordsIn(back)).toEqual([["Pictured"]])
		expect(pictures.map(([, rels]) => /Target="([^"]+)"/u.exec(decoded(rels))?.[1])).toEqual([
			expect.stringMatching(/^\.\.\/media\/image\d+\.png$/u)
		])
		await step(d, "redo")
		expect(await wordsOf(d, slide)).toEqual([])
		// (The data the undo needs may stay in the file.)
		expect(await wordsIn(await written(d))).toContainEqual([])
	})

	it("saves on, with its drawing and picture, when an edit made while its first save uploads is undone after the next", async () => {
		const other = await opened(PICTURED_DECK)

		for (const between of [0, 1]) {
			const { d } = await opened(DECK)
			const clipped = await clipSlides(other.d.context, [other.slide], true)

			if (!clipped.ok) throw new Error("not clipped")

			const op = importSlidesOp(clipped.slides, d.session.deck.slides, 0, clipped.designs)

			if (typeof op === "string") throw new Error(op)

			await run(d, op)

			const slide = d.session.deck.slides.find(ref => diagramOn(d, ref) !== undefined) as SlideRef

			await during(d, async () => {
				await run(d, {
					family: "smartart",
					kind: "removeNode",
					target: { slide, id: diagramOn(d, slide)?.id ?? 0 },
					node: (await nodesOf(d, slide))[0]?.id ?? ""
				})
			})
			await written(d)

			for (let at = 0; at < between; at++) {
				await run(d, { family: "slide", kind: "hide", slides: [slide], hidden: true })
				await written(d)
			}

			await step(d, "undo", 1 + between)
			expect(await wordsOf(d, slide)).toEqual(["Pictured"])

			const parts = await partsOf(await written(d))
			const name = (d.session.deck.nodes.get(slide) as SlideNode).part.slice(1)
			const rels = decoded(parts.get(name.replace("slides/", "slides/_rels/") + ".rels"))
			const target = (id: string | undefined): string =>
				new RegExp(`Id="${String(id)}"[^>]*Target="\\.\\./([^"]+)"`, "u").exec(rels)?.[1] ?? "none"
			const data = target(/r:dm="([^"]+)"/u.exec(decoded(parts.get(name)))?.[1])

			expect(target(/ relId="([^"]+)"/u.exec(decoded(parts.get(`ppt/${data}`)))?.[1])).toMatch(/^diagrams\/drawing\d+\.xml$/u)
			expect(decoded(parts.get(`ppt/${data.replace("diagrams/", "diagrams/_rels/")}.rels`))).toMatch(/media\/image\d+\.png/u)
			await step(d, "redo")
			expect(await wordsOf(d, slide)).toEqual([])
			await written(d)
		}
	})
})

describe("a diagram edited while the save that first writes it uploads", () => {
	const EDITS: readonly (readonly [string, (d: Drive, slide: SlideRef) => Promise<void>, string])[] = [
		["its text", (d, slide) => retext(d, slide, 1, "Edited"), "Edited"],
		[
			"its layout",
			(d, slide) =>
				run(d, {
					family: "smartart",
					kind: "setLayout",
					target: { slide, id: diagramOn(d, slide)?.id ?? 0 },
					def: { uniqueId: "urn:filen:smartart:layout:list-stacked", source: "gallery" }
				}),
			"Beta"
		]
	]

	it.each(EDITS)("keeps %s, writes it in the next save and undoes it", async (what, edit, second) => {
		const { d, slide } = await opened(DECK)
		const layouts = (parts: ReadonlyMap<string, Uint8Array>): string[] =>
			[...parts].flatMap(([name, data]) =>
				/^ppt\/diagrams\/layout\d*\.xml$/u.test(name) ? [/uniqueId="([^"]+)"/u.exec(decoded(data))?.[1] ?? ""] : []
			)

		await insert(d, slide)
		await during(d, () => edit(d, slide))
		expect(await wordsOf(d, slide)).toEqual(["Alpha", second])

		const saved = await written(d)
		const parts = await partsOf(saved)

		expect(await wordsIn(saved)).toEqual([["Alpha", second]])
		expect(layouts(parts)).toEqual([`urn:filen:smartart:layout:${what === "its layout" ? "list-stacked" : "process-basic"}`])

		// No drawing of the first save left with nothing naming it.
		const drawings = [...parts.keys()].filter(name => /^ppt\/diagrams\/drawing\d*\.xml$/u.test(name))
		const related = [...parts].filter(([name]) => name.endsWith(".rels")).map(([, rels]) => decoded(rels))

		for (const name of drawings) expect(related.some(rels => rels.includes(name.slice("ppt/".length)))).toBe(true)

		await step(d, "undo")
		expect(await wordsOf(d, slide)).toEqual(["Alpha", "Beta"])

		const back = await written(d)

		expect(await wordsIn(back)).toEqual([["Alpha", "Beta"]])
		expect(layouts(await partsOf(back))).toEqual(["urn:filen:smartart:layout:process-basic"])
	})
})

describe("a slide cut and pasted after an edit of its diagram", () => {
	const edited = async (between: (d: Drive) => Promise<unknown>) => {
		const { d, slide } = await opened(PICTURED_DECK)

		await run(d, { family: "slide", kind: "add", at: 1, layout: d.session.deck.layouts[0] as SlideRef })
		await retext(d, slide, 0, "Edited")
		await moved(d, slide, between)

		return d
	}
	const moved = async (d: Drive, slide: SlideRef, between: (d: Drive) => Promise<unknown>) => {
		const cut = await clip(d.context, { kind: "slides", slides: [slide], cut: true })

		if (!cut.ok || cut.clip.kind !== "slides") throw new Error("not cut")

		await run(d, { family: "slide", kind: "delete", slides: cut.clip.slides })
		await between(d)

		const ops = pasteSlidesOps(structuredClone(cut.clip), d.session.deck.slides, -1, true)

		if (typeof ops === "string") throw new Error(ops)

		await run(d, ops.length === 1 ? (ops[0] as DeckOp) : { family: "batch", kind: "batch", ops })
	}
	const words = (d: Drive): Promise<string[]> => wordsOf(d, d.session.deck.slides[0] as SlideRef)

	it("has its first text and its drawing back when all is undone after saves", async () => {
		const d = await edited(written)

		await written(d)
		await step(d, "undo", 3)
		expect(await words(d)).toEqual(["Pictured"])

		const parts = await partsOf(await written(d))
		const name = (d.session.deck.nodes.get(d.session.deck.slides[0] as SlideRef) as SlideNode).part.slice(1)
		const drawing = /Id="rId24"[^>]*Target="\.\.\/([^"]+)"/u.exec(
			decoded(parts.get(name.replace("slides/", "slides/_rels/") + ".rels"))
		)?.[1]

		expect(await wordsIn(d.drive.files.get(d.drive.current) as Uint8Array)).toEqual([["Pictured"]])
		expect(parts.get(`ppt/${String(drawing)}`)).toEqual((await partsOf(PICTURED_DECK)).get("ppt/diagrams/drawing1.xml"))
	})

	it("has its edited text when all is undone and redone", async () => {
		const d = await edited(() => Promise.resolve())

		await step(d, "undo", 3)
		expect(await words(d)).toEqual(["Pictured"])
		await step(d, "redo", 3)
		expect(await words(d)).toEqual(["Edited"])
		expect(await wordsIn(await written(d))).toEqual([["Edited"]])
	})

	it.each([false, true])("has the picture put into it when all is undone and redone (saves in between: %s)", async saving => {
		const { d, slide } = await opened(DECK)
		const save = async (): Promise<unknown> => (saving ? written(d) : undefined)
		const filled = async (): Promise<number | undefined> => {
			const on = d.session.deck.slides[0] as SlideRef

			return (await smartartCapability.info(d.session, { slide: on, id: diagramOn(d, on)?.id ?? 0 })).pictures?.filter(
				picture => picture.filled
			).length
		}

		diagramRenderer(d.session)
		await insert(d, slide, "picture-caption-list")
		await save()

		const target = { slide, id: diagramOn(d, slide)?.id ?? 0 }
		const { node, placeholder } = (await smartartCapability.info(d.session, target)).pictures?.[0] ?? { node: "", placeholder: "" }

		await run(d, { family: "smartart", kind: "setPicture", target, node, placeholder, image: image(12, 16) })
		await save()
		await moved(d, slide, save)
		await save()
		expect(await filled()).toBe(1)
		await step(d, "undo", 3)
		expect(await filled()).toBe(0)
		await save()
		await step(d, "redo", 3)
		expect(await filled()).toBe(1)

		const parts = [...(await partsOf(await written(d)))]
		const pictures = parts.filter(([name]) => /^ppt\/diagrams\/_rels\/data\d*\.xml\.rels$/u.test(name))

		expect(pictures.map(([, rels]) => decoded(rels).split('/image"').length - 1)).toEqual([1])
	})
})

describe("a diagram deleted beside a copy of it whose edit was undone", () => {
	it("is back with its drawing, the copy kept, when its delete is undone after a save", async () => {
		const made = await opened(DECK)

		await insert(made.d, made.slide)

		const { d, slide } = await opened(await written(made.d))
		const id = diagramOn(d, slide)?.id ?? 0
		const change = async (shape: number, text: string): Promise<void> => {
			const target = { slide, id: shape }

			await run(d, {
				family: "smartart",
				kind: "setNodeText",
				target,
				node: (await smartartCapability.info(d.session, target)).nodes[0]?.id ?? "",
				text
			})
		}

		diagramRenderer(d.session)
		await run(d, { family: "shape", kind: "duplicate", slide, shapes: [id], dx: 100_000, dy: 100_000 })
		await written(d)

		const copy = (d.session.deck.nodes.get(slide) as SlideNode).shapes.findLast(({ frame }) => frame?.kind === "smartart")?.id ?? 0

		expect(copy).not.toBe(id)
		await change(id, "Original")
		await change(copy, "Copy")
		await written(d)
		await step(d, "undo")
		await run(d, { family: "shape", kind: "delete", slide, shapes: [id] })
		expect(await wordsIn(await written(d))).toEqual([["Alpha", "Beta"]])
		await step(d, "undo")
		expect((await wordsIn(await written(d))).toSorted()).toEqual([
			["Alpha", "Beta"],
			["Original", "Beta"]
		])
		await change(copy, "Again")
		expect((await wordsIn(await written(d))).toSorted()).toEqual([
			["Again", "Beta"],
			["Original", "Beta"]
		])
	})
})
