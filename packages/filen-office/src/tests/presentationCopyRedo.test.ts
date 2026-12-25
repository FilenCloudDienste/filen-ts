import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { groupOf, plainBox } from "./presentationAlternateFixtures"
import { png } from "./presentationObjectsFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"
import { buildPptx, para, xfrm } from "./pptxFixtures"

// A copy of a slide or a layout undone after the save that wrote it, then redone: it reads from the part the package
// still has for it (what the copy changed there and undid, from its source), so its pictures are edited and saved.

const PICTURE =
	'<p:pic><p:nvPicPr><p:cNvPr id="12" name="Photo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId10"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
	`<p:spPr>${xfrm(1_000_000, 100, 500_000, 500_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`

function find(shapes: readonly ShapeNode[], name: string): number {
	for (const shape of shapes) {
		const id = shape.name === name ? shape.id : find(shape.children ?? [], name)

		if (id !== 0) return id
	}

	return 0
}

async function opened(grouped: boolean) {
	const shapes = plainBox(11) + PICTURE + plainBox(13, 2_000_000)
	const d = await driveSession(
		buildPptx({
			slides: [
				{
					shapes: grouped ? groupOf(10, shapes) : shapes,
					rels: [["rId10", "image", "../media/image1.png"]],
					notes: para("Notes")
				},
				{ shapes: plainBox(2) }
			],
			parts: { "ppt/media/image1.png": { data: png(8, 8), type: "image/png" } }
		}),
		"pptx"
	)

	await review(d.context, d.session.deck.slides[0] as SlideRef)

	return d
}

type Drive = Awaited<ReturnType<typeof opened>>

async function ok(result: Promise<unknown>): Promise<void> {
	expect(await result).toMatchObject({ ok: true })
}

const shapesOf = (d: Drive, slide: SlideRef): readonly ShapeNode[] => d.session.deck.nodes.get(slide)?.shapes ?? []
const remove = (d: Drive, slide: SlideRef, name: string): Promise<void> =>
	ok(d.command({ family: "shape", kind: "delete", slide, shapes: [find(shapesOf(d, slide), name)] }))
const rename = (d: Drive, slide: SlideRef, name: string, to: string): Promise<void> =>
	ok(d.command({ family: "shape", kind: "setName", target: { slide, id: find(shapesOf(d, slide), name) }, name: to }))

// Saves, unless nothing changed; the photo is then on as many of the parts as the model has it on.
async function saved(d: Drive, layout: boolean): Promise<void> {
	const { result, bytes } = await d.save()

	expect(result.kind).not.toBe("refused")

	if (bytes === undefined) return

	expect(await danglingReferences(bytes)).toEqual([])
	expect(await modelVsFile(d, bytes, "pptx")).toBe("")

	const pattern = layout ? /^ppt\/slideLayouts\/[^/]+$/u : /^ppt\/slides\/[^/]+$/u
	const holding = [...(await partsOf(bytes))].filter(([name, part]) => pattern.test(name) && text(part).includes('name="Photo'))

	expect(holding).toHaveLength(
		(layout ? d.session.deck.layouts : d.session.deck.slides).filter(ref => JSON.stringify(shapesOf(d, ref)).includes('"Photo')).length
	)
}

const EDITS: Record<string, (d: Drive, slide: SlideRef) => Promise<void>> = {
	nothing: () => Promise.resolve(),
	"the box renamed": (d, slide) => rename(d, slide, "Box 13", "Other"),
	"the photo renamed": (d, slide) => rename(d, slide, "Photo", "Photo 2"),
	"the box deleted": (d, slide) => remove(d, slide, "Box 13"),
	"the photo deleted": (d, slide) => remove(d, slide, "Photo")
}

describe("a copy undone and redone after a save", () => {
	for (const what of ["slide", "layout"] as const)
		for (const grouped of [false, true])
			it(`${what}, its photo ${grouped ? "in a group" : "on its own"}`, async () => {
				const layout = what === "layout"

				for (const [undone, first] of Object.entries(EDITS))
					for (const [then, next] of Object.entries(EDITS)) {
						const d = await opened(grouped)
						let source = d.session.deck.slides[0] as SlideRef

						if (layout) {
							const made = await clip(d.context, { kind: "shapes", slide: source, shapes: grouped ? [10] : [11, 12, 13] })

							if (!made.ok || made.clip.kind !== "shapes") throw new Error(JSON.stringify(made))

							const { shapes, relationships } = made.clip

							source = d.session.deck.layouts[0] as SlideRef
							await ok(d.command({ family: "shape", kind: "paste", slide: source, dx: 0, dy: 0, shapes, relationships }))
							await saved(d, layout)
						}

						const copying: DeckOp = layout
							? { family: "slide", kind: "duplicateLayout", layout: source, name: "Copy" }
							: { family: "slide", kind: "duplicate", slide: source }
						const steps = undone === "nothing" ? 1 : 2

						await ok(d.command(copying))

						const list = layout ? d.session.deck.layouts : d.session.deck.slides
						const copy = list[list.indexOf(source) + 1] as SlideRef

						await first(d, copy)
						await saved(d, layout)
						for (let step = 0; step < steps; step++) await ok(d.undo())
						await ok(d.redo())
						await next(d, copy)
						await saved(d, layout)
						// The source changed under the copy.
						await remove(d, source, "Photo")
						await saved(d, layout)
						await rename(d, copy, "Box 11", `${undone}, ${then}`)
						await saved(d, layout)
						for (let step = 0; step < 6; step++) await d.undo()
						await saved(d, layout)
						for (let step = 0; step < 6; step++) await d.redo()
						await saved(d, layout)
					}
			})
})
