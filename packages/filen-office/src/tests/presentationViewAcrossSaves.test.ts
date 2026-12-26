import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import type { SlideLayer } from "../core/presentation/output"
import { embeddedFontRefusals } from "../dom/presentation/engine/fonts"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { presentationTextServices, renderSlideFor, sessionFaces, viewCapability, viewParts } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { liveHeap } from "./liveHeap"
import { brush, emf, rectangle } from "./metafileFixtures"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { installTestRealm } from "./presentationExportFixtures"
import { CHART, DML, DRAWING, IMAGE, objects, OFFICE, pic, PLAIN_CHART, RELS } from "./presentationPartFixtures"
import { expectCollected } from "./retained"
import { written } from "./smartartDriveFixtures"

// What a slide drawn before a save shows after it is what the saved file opened anew shows: the view reads nothing on
// from the package the save replaced, and parses nothing again that the save left as it was.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX: Xfrm = { x: 100_000, y: 800_000, cx: 4_000_000, cy: 2_000_000, rot: 0, flipH: false, flipV: false }
const DECK = buildPptx({
	slides: [1, 2].map(at => ({
		shapes: sp(5, "Box", undefined, xfrm(at * 1_000_000, 3_000_000, 900_000, 500_000), body(para(`S${String(at)}`)))
	}))
})

// A slide whose chart and diagram are filled with a picture of their own part's, beside an EMF picture and a tiled one.
const EMF = rectangle(brush(emf(), 1, 0xff0000), 0, 0, 1000, 1000).build()
const FILL = '<a:blipFill><a:blip r:embed="rId7"/><a:stretch/></a:blipFill>'
const pictured = (): Uint8Array =>
	objects({
		shapes: pic(9, "rId50") + pic(10, "rId51").replace("<a:stretch><a:fillRect/></a:stretch>", "<a:tile/>"),
		rels: [
			["rId50", "image", "../media/image9.emf"],
			["rId51", "image", "../media/image8.png"]
		],
		parts: {
			"ppt/charts/_rels/chart1.xml.rels": RELS(
				["rId1", `${OFFICE}/package`, "../embeddings/Microsoft_Excel_Worksheet1.xlsx"],
				["rId7", `${OFFICE}/image`, "../media/image7.png"]
			),
			"ppt/charts/chart1.xml": { data: CHART.replace("</c:chart>", `</c:chart><c:spPr>${FILL}</c:spPr>`), type: `${DML}.chart+xml` },
			"ppt/diagrams/_rels/drawing1.xml.rels": RELS(["rId7", `${OFFICE}/image`, "../media/image6.png"]),
			"ppt/diagrams/drawing1.xml": {
				data: DRAWING.replace("<dsp:drawing ", `<dsp:drawing xmlns:r="${OFFICE}" `).replace(
					"</a:prstGeom>",
					`</a:prstGeom>${FILL}`
				),
				type: "application/vnd.ms-office.drawingml.diagramDrawing+xml"
			},
			"ppt/media/image6.png": { data: IMAGE },
			"ppt/media/image7.png": { data: IMAGE },
			"ppt/media/image8.png": { data: IMAGE },
			"ppt/media/image9.emf": { data: EMF, type: "image/x-emf" }
		}
	})

const slideOf = (d: Drive, at = 0): SlideRef => d.session.deck.slides[at] as SlideRef

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

const insert = (d: Drive, word: string): Promise<void> =>
	run(d, {
		family: "smartart",
		kind: "insert",
		slide: slideOf(d),
		shape: { id: 0, name: "Diagram", hidden: false, kind: "frame", xfrm: BOX } as ShapeNode,
		layout: { uniqueId: "urn:filen:smartart:layout:process-basic", source: "gallery" },
		texts: ["Alpha", word]
	})

const move = (d: Drive, x: number): Promise<void> =>
	run(d, {
		family: "shape",
		kind: "setXfrm",
		target: { slide: slideOf(d), id: 5 },
		xfrm: { x, y: 3_000_000, cx: 900_000, cy: 500_000, rot: 0, flipH: false, flipV: false }
	})

async function layers(d: Drive): Promise<readonly SlideLayer[]> {
	return (await viewCapability.render(d.context, [slideOf(d)]))[0]?.layers ?? []
}

// The drawing of each layer the slide's diagrams make, and how many shapes they draw.
async function diagrams(d: Drive): Promise<{ readonly items: number; readonly drawings: string }> {
	const own = (await layers(d)).filter(({ role }) => role === "smartart")

	return {
		items: own.reduce((sum, { drawing }) => sum + drawing.itemCount, 0),
		drawings: JSON.stringify(own.map(({ drawing, matrix }) => [drawing, matrix]))
	}
}

afterEach(() => {
	installPresentationRealm(undefined)
})

describe("a diagram inserted on a slide drawn before", () => {
	it("is drawn after each save as the saved file draws it", async () => {
		const d = await driveSession(DECK, "pptx")

		await diagrams(d)
		await insert(d, "Beta")

		const inserted = await diagrams(d)

		expect(inserted.items).toBeGreaterThan(2)

		const same = async (bytes: Uint8Array): Promise<void> => {
			const shown = await diagrams(d)

			expect(shown.items).toBe(inserted.items)
			expect(shown).toEqual(await diagrams(await driveSession(bytes, "pptx")))
		}

		await same(await written(d))
		await move(d, 200_000)
		expect((await diagrams(d)).items).toBe(inserted.items)
		await same(await written(d))
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await diagrams(d)).items).toBe(inserted.items)
		expect(await d.redo()).toMatchObject({ ok: true })
		await move(d, 300_000)
		await same(await written(d))
		// A second one, which the next save writes beside the first.
		await insert(d, "Gamma")
		expect((await diagrams(d)).items).toBe(inserted.items * 2)

		const both = await written(d)

		expect(await diagrams(d)).toEqual(await diagrams(await driveSession(both, "pptx")))
		expect((await diagrams(d)).items).toBe(inserted.items * 2)
	})

	it("is drawn once its slide, deleted and saved, is put back", async () => {
		const d = await driveSession(DECK, "pptx")

		await diagrams(d)
		await insert(d, "Beta")
		await written(d)

		const before = await diagrams(d)

		await run(d, { family: "slide", kind: "delete", slides: [slideOf(d)] })
		await written(d)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await diagrams(d)).toEqual(before)
		await written(d)
		expect(await diagrams(d)).toEqual(before)
	})

	it("is drawn by a render the save lands in the middle of", async () => {
		const d = await driveSession(DECK, "pptx")

		await diagrams(d)
		await insert(d, "Beta")

		const before = await diagrams(d)
		const saving = await d.begin()
		let landed: Promise<unknown> | undefined
		const context = {
			...d.context,
			slicing: {
				...d.context.slicing,
				sliceMs: 0,
				// Drawn up to the first shape when the save lands.
				pause: async (): Promise<void> => {
					landed ??= saving.commit()
					await landed
				}
			}
		}
		const [render] = await viewCapability.render(context, [slideOf(d)])

		expect(landed).toBeDefined()
		expect(
			JSON.stringify(render?.layers.filter(({ role }) => role === "smartart").map(({ drawing, matrix }) => [drawing, matrix]))
		).toBe(before.drawings)
	})
})

describe("a picture inside a chart and inside a diagram", () => {
	for (const during of [false, true])
		it(`is drawn once their slide's delete, saved, is undone ${during ? "during" : "after"} the save`, async () => {
			const d = await driveSession(pictured(), "pptx", [], { commitWaitMs: 20 })
			const before = await layers(d)
			const inside = before
				.filter(({ role }) => role === "chart" || role === "smartart")
				.flatMap(({ drawing }) => drawing.images.map(({ partName, handling }) => [partName, handling]))

			expect(inside.sort()).toEqual([
				["/ppt/media/image6.png", "native"],
				["/ppt/media/image7.png", "native"]
			])
			await run(d, { family: "slide", kind: "delete", slides: [slideOf(d)] })

			const saving = await d.begin()

			if (!during) await saving.commit()

			expect(await d.undo()).toMatchObject({ ok: true })

			if (during) await saving.commit()

			expect(await layers(d)).toEqual(before)
			await written(d)
			expect(await layers(d)).toEqual(before)
			// Taken out and put back once more, by the redo and undo of the same step.
			expect(await d.redo()).toMatchObject({ ok: true })
			await written(d)
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await layers(d)).toEqual(before)
		})
})

describe("what a save left as it was", () => {
	it("is not read again from a file the session reads by range", async () => {
		let reads = 0
		const d = await driveSession(pictured(), "pptx", [], {
			inMemoryLimit: 0,
			sample: () => {
				reads++
			}
		})
		const before = await layers(d)

		for (const x of [200_000, 300_000]) {
			// The other slide's shape, whose part alone the save writes.
			await run(d, {
				family: "shape",
				kind: "setXfrm",
				target: { slide: slideOf(d, 1), id: 2 },
				xfrm: { x, y: 3_000_000, cx: 900_000, cy: 500_000, rot: 0, flipH: false, flipV: false }
			})
			expect((await d.save()).result.kind).toBe("written")
			reads = 0
			expect(await layers(d)).toEqual(before)
			expect(reads).toBe(0)
		}
	})

	it("is not parsed again for the slide drawn after it", async () => {
		const d = await driveSession(objects({ parts: PLAIN_CHART }), "pptx")
		const before = await layers(d)
		await run(d, { family: "slide", kind: "hide", slides: [slideOf(d)], hidden: true })
		await written(d)

		const opc = pptxParts(d.session.deck)?.opc

		if (opc === undefined) throw new Error("no package")

		const read: string[] = []
		const xml = opc.xml.bind(opc)

		opc.xml = (part, slicing) => {
			read.push(part)

			return xml(part, slicing)
		}

		expect(await layers(d)).toEqual(before)
		expect(read.filter(part => /charts|diagrams/u.test(part))).toEqual([])
	})
})

describe("a shape's text context asked for as a save lands", () => {
	it("is answered", async () => {
		installTestRealm()

		const d = await driveSession(DECK, "pptx")

		await renderSlideFor(d.context, slideOf(d))
		await move(d, 200_000)

		const saving = await d.begin()
		let landed: Promise<unknown> | undefined
		const answer = await presentationTextServices.shapeText(
			d.session,
			{ slide: slideOf(d), id: 5 },
			{
				sliceMs: 0,
				now: () => Date.now(),
				pause: async () => {
					// Another slide is drawn from the saved file while this one's render waits.
					landed ??= saving.commit().then(() => renderSlideFor(d.context, slideOf(d, 1)))
					await landed
				}
			}
		)

		expect(landed).toBeDefined()
		expect(answer).toMatchObject({ kind: "shapeText" })
	})
})

describe("a shape's text context asked for before a save", () => {
	it("keeps nothing of the drawing the save replaced", async () => {
		installTestRealm()

		const d = await driveSession(objects({ parts: PLAIN_CHART }), "pptx")
		const ask = async (): Promise<void> =>
			expect(await presentationTextServices.shapeText(d.session, { slide: slideOf(d, 1), id: 2 }, d.context.slicing)).toMatchObject({
				kind: "shapeText"
			})
		// What the view reads of the package for the slide the saves write anew: its relationships.
		const read = await (async (): Promise<WeakRef<object>[]> => {
			const opc = viewParts(d.session.deck)?.opc

			if (opc === undefined) throw new Error("no package")

			const relationships = opc.relationships.bind(opc)
			const refs: WeakRef<object>[] = []

			opc.relationships = async name => {
				const own = await relationships(name)

				if (name.endsWith("slides/slide1.xml")) refs.push(new WeakRef(own))

				return own
			}
			await layers(d)
			// (Of the slide the edits leave as it is: the session keeps the answer.)
			await ask()
			opc.relationships = relationships

			return refs
		})()

		expect(read.length).toBeGreaterThan(0)

		for (const id of [4, 5]) {
			await run(d, { family: "shape", kind: "delete", slide: slideOf(d), shapes: [id] })
			expect((await d.save()).result.kind).toBe("written")
			await layers(d)
		}

		await liveHeap()

		for (const ref of read) expectCollected(ref)

		await ask()
	})
})

describe("a deck with an embedded font", () => {
	const FONT = new Uint8Array(readFileSync(new URL("./fixtures/pdfFonts/box-cff.otf", import.meta.url)))
	const DECKS = {
		pptx: {
			font: "/ppt/fonts/font1.fntdata",
			bytes: () => objects({ parts: { ...PLAIN_CHART, "ppt/fonts/font1.fntdata": { data: FONT, type: "application/x-fontdata" } } })
		},
		odp: {
			font: "/Fonts/font1.otf",
			bytes: () =>
				odpBytes({
					body: page("") + page(""),
					extra: [{ name: "Fonts/font1.otf", data: FONT, mediaType: "application/x-font-otf" }]
				})
		}
	} as const

	for (const format of ["pptx", "odp"] as const) {
		it(`holds nothing read of the ${format} package a save replaced, and reads the font from the saved one`, async () => {
			installTestRealm()

			const d = await driveSession(DECKS[format].bytes(), format)

			d.session.deck.embeddedFonts = [{ typeface: "Box Font", regular: DECKS[format].font }]

			// What the view reads of the package before the saves: the relationships of a pptx slide the saves write anew, and an
			// ODP reading itself (a pptx one is moved onto the saved package).
			const read = await (async (): Promise<WeakRef<object>[]> => {
				const parts = viewParts(d.session.deck)

				if (parts === undefined) throw new Error("no package")

				const { opc } = parts
				const relationships = opc.relationships.bind(opc)
				const refs: WeakRef<object>[] = []

				if (format === "odp") refs.push(new WeakRef(parts))
				else
					opc.relationships = async name => {
						const own = await relationships(name)

						if (name.endsWith("slides/slide1.xml")) refs.push(new WeakRef(own))

						return own
					}
				await layers(d)

				return refs
			})()

			expect(read.length).toBeGreaterThan(0)

			for (const id of [4, 5]) {
				await run(
					d,
					format === "odp"
						? { family: "slide", kind: "hide", slides: [slideOf(d)], hidden: id === 4 }
						: { family: "shape", kind: "delete", slide: slideOf(d), shapes: [id] }
				)
				expect((await d.save()).result.kind).toBe("written")
				await layers(d)
			}

			await liveHeap()

			for (const ref of read) expectCollected(ref)

			const { faces } = await sessionFaces(d.session)

			expect(embeddedFontRefusals(d.session)).toEqual([])
			expect(faces.filter(face => face.kind === "bytes" && Buffer.from(face.bytes).equals(FONT))).toHaveLength(1)
		})
	}
})
