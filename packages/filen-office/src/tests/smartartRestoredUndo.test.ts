import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { CORPUS_DIR } from "./corpusDir"
import { diagramData, DML, DRAWING, objects, PLAIN_CHART, RELS } from "./presentationPartFixtures"
import { opcOf, partsOf, text } from "./pptxWriteFixtures"
import { openedDiagram, written } from "./smartartDriveFixtures"

// A diagram edit undone on a slide that an undo restored from the parts its delete held, with no save in between:
// the held diagram parts are the frame's (the package lost them with the save after the delete), so the undo reads
// them there and the history goes on to the start; the file written then relates every part it names.

const PIE = join(CORPUS_DIR, "pptx", "lo__tdf149551_SmartArt_Pie.pptx")

describe.skipIf(!existsSync(PIE))("a diagram edit undone on a slide restored from held parts", () => {
	it("undoes to the start with no save between, and the file written is the source's diagram again", async () => {
		const source = new Uint8Array(readFileSync(PIE))
		const { d, slide, frame } = await openedDiagram(source)
		const def = { uniqueId: "urn:filen:smartart:layout:venn", source: "gallery" } as const

		expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)
		expect((await d.command({ family: "smartart", kind: "setLayout", target: { slide, id: frame.id }, def })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: [slide] })).ok).toBe(true)
		await written(d)

		// Every step back to the opened file, the diagram edit on the restored slide included.
		for (let step = 0; step < 5; step++) expect((await d.undo()).ok, `undo ${String(step + 1)}`).toBe(true)

		const bytes = await written(d)
		const restored = (await partsOf(bytes)).keys()
		const diagrams = [...restored].filter(name => name.startsWith("/ppt/diagrams/") || name.startsWith("ppt/diagrams/"))

		// One slide with the source's layout again (no Venn definition anywhere).
		expect(d.session.deck.slides).toHaveLength(1)
		expect(diagrams.length).toBeGreaterThan(0)

		const text = new TextDecoder()
		const all = await partsOf(bytes)

		for (const name of diagrams) expect(text.decode(all.get(name)), name).not.toContain("urn:filen:smartart:layout:venn")

		// And redo goes forward again through all of it.
		for (let step = 0; step < 5; step++) expect((await d.redo()).ok, `redo ${String(step + 1)}`).toBe(true)

		await written(d)
	})
	it("a copy deleted before any save comes back after the save that dropped its diagram's parts: each undo writes", async () => {
		const { d, slide, frame } = await openedDiagram(new Uint8Array(readFileSync(PIE)))
		const def = { uniqueId: "urn:filen:smartart:layout:venn", source: "gallery" } as const

		expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)
		expect((await d.command({ family: "smartart", kind: "setLayout", target: { slide, id: frame.id }, def })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: [d.session.deck.slides[1] as SlideRef] })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: [slide] })).ok).toBe(true)
		await written(d)

		// The third undo brings back the copy, made by an op and deleted unsaved: its frame names the source's
		// diagram parts, which left the package with the first save.
		for (let step = 0; step < 5; step++) {
			expect((await d.undo()).ok, `undo ${String(step + 1)}`).toBe(true)
			await written(d)
		}

		expect(d.session.deck.slides).toHaveLength(1)
	})
	for (const name of ["lo__tdf149551_SmartArt_Pie.pptx", "lo__smartart-org-chart.pptx", "lo__smartart-picture-strip.pptx"]) {
		const path = join(CORPUS_DIR, "pptx", name)

		for (const viaDuplicate of [false, true])
			it.skipIf(!existsSync(path))(
				`${name}: restored after a save, its colours changed and undone with saves between, every later save writes${viaDuplicate ? " (its duplicate kept)" : ""}`,
				async () => {
					const { d, slide, frame } = await openedDiagram(new Uint8Array(readFileSync(path)))
					const node = d.session.deck.nodes.get(slide) as SlideNode

					if (viaDuplicate) expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)
					else if (node.parent !== undefined)
						expect((await d.command({ family: "slide", kind: "add", layout: node.parent, at: 1 })).ok).toBe(true)

					expect((await d.command({ family: "slide", kind: "delete", slides: [slide] })).ok).toBe(true)
					await written(d)
					expect((await d.undo()).ok).toBe(true)
					expect(
						(
							await d.command({
								family: "smartart",
								kind: "setColors",
								target: { slide, id: frame.id },
								def: { uniqueId: "urn:filen:smartart:colors:colorful", source: "gallery" }
							})
						).ok
					).toBe(true)
					await written(d)
					expect((await d.undo()).ok).toBe(true)
					await written(d)

					const last = d.session.deck.slides[d.session.deck.slides.length - 1] as SlideRef

					expect((await d.command({ family: "slide", kind: "hide", slides: [last], hidden: true })).ok).toBe(true)
					await written(d)
				}
			)
	}
})

describe("the diagram of a copied slide, deleted before a save wrote the copy", () => {
	for (const pictures of [false, true])
		for (const cut of [false, true])
			it(`${pictures ? "with pictures" : "without pictures"}, ${cut ? "cut" : "deleted"}: comes back with its drawing`, async () => {
				const data = diagramData("Point", "rId24")
				const own = pictures ? data : data.replace(/<a:blipFill>.*<\/a:blipFill>/u, "")
				const { d, slide, frame } = await openedDiagram(
					objects({
						parts: {
							...PLAIN_CHART,
							"ppt/diagrams/data1.xml": { data: own, type: `${DML}.diagramData+xml` },
							...(pictures ? {} : { "ppt/diagrams/_rels/data1.xml.rels": RELS() })
						}
					})
				)

				expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)

				const copy = d.session.deck.slides[1] as SlideRef

				if (cut) expect(await clip(d.context, { kind: "shapes", slide: copy, shapes: [frame.id] })).toMatchObject({ ok: true })

				expect((await d.command({ family: "shape", kind: "delete", slide: copy, shapes: [frame.id] })).ok).toBe(true)
				await written(d)

				for (let round = 0; round < 2; round++) {
					expect((await d.undo()).ok).toBe(true)

					const opc = await opcOf(await written(d))
					const relationships = await opc.relationships((d.session.deck.nodes.get(copy) as SlideNode).part.slice(1))
					const partOf = async (kind: string): Promise<string> => {
						const found = relationships.all.filter(each => each.type.endsWith(`/${kind}`))

						expect(found, kind).toHaveLength(1)

						return text(await opc.read(found[0]?.partName ?? ""))
					}

					expect(await partOf("diagramDrawing")).toBe(DRAWING)
					expect(await partOf("diagramData")).toBe(
						own.replace(
							'relId="rId24"',
							`relId="${relationships.all.find(each => each.type.endsWith("/diagramDrawing"))?.id ?? ""}"`
						)
					)
					expect((await d.redo()).ok).toBe(true)
					await written(d)
				}
			})
})
