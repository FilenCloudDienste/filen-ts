import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { alternateDeck, groupOf, ink, plainBox } from "./presentationAlternateFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"

// A group an op made has no markup of its own: put back by an undo after a save, its members keep theirs.

describe("a group an op made, undone after a save", () => {
	const OPS: Record<string, (slide: SlideRef, group: number) => DeckOp> = {
		deleted: (slide, group) => ({ family: "shape", kind: "delete", slide, shapes: [group] }),
		"sent to the back": (slide, group) => ({ family: "shape", kind: "zOrder", slide, shapes: [group], to: "back" }),
		ungrouped: (slide, group) => ({ family: "shape", kind: "ungroup", slide, group }),
		"grouped again": (slide, group) => ({ family: "shape", kind: "group", slide, shapes: [9, group] })
	}

	for (const [what, op] of Object.entries(OPS))
		it(what, async () => {
			const d = await reopened(alternateDeck(plainBox(9) + plainBox(11) + ink(12, 1_000_000) + groupOf(14, plainBox(15))), "pptx")
			const slide = d.session.deck.slides[0] as SlideRef
			const node = (): SlideNode => d.session.deck.nodes.get(slide) as SlideNode
			const model = (): string => JSON.stringify(node().shapes, (key, value: unknown) => (key === "src" ? undefined : value))
			const run = async (command: DeckOp): Promise<void> => {
				expect(await d.command(command)).toMatchObject({ ok: true })
			}
			const saved = async (): Promise<string> => {
				const { result, bytes } = await d.save()

				if (result.kind !== "written" || bytes === undefined) throw new Error(JSON.stringify(result))

				expect(await modelVsFile(d, bytes, "pptx")).toBe("")
				expect(await danglingReferences(bytes)).toEqual([])

				return text((await partsOf(bytes)).get("ppt/slides/slide1.xml"))
			}

			await review(d.context, slide)
			await run({ family: "shape", kind: "group", slide, shapes: [11, 12] })
			await run({ family: "shape", kind: "group", slide, shapes: [Math.max(...node().shapes.map(shape => shape.id)), 14] })

			const before = model()

			await run(op(slide, Math.max(...node().shapes.map(shape => shape.id))))

			for (let round = 0; round < 2; round++) {
				await saved()
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(model()).toBe(before)
				expect((await saved()).split("<mc:AlternateContent")).toHaveLength(2)
				expect(await d.redo()).toMatchObject({ ok: true })
			}
		})
})

describe("a group put back after a save whose inner group was ungrouped before", () => {
	const OPS: Record<string, (slide: SlideRef) => DeckOp> = {
		deleted: slide => ({ family: "shape", kind: "delete", slide, shapes: [14] }),
		ungrouped: slide => ({ family: "shape", kind: "ungroup", slide, group: 14 })
	}

	for (const [what, op] of Object.entries(OPS))
		it(what, async () => {
			const d = await reopened(
				alternateDeck(plainBox(9) + groupOf(14, plainBox(15) + groupOf(16, plainBox(17) + ink(18, 1_000_000)))),
				"pptx"
			)
			const slide = d.session.deck.slides[0] as SlideRef
			const run = async (command: DeckOp): Promise<void> => {
				expect(await d.command(command)).toMatchObject({ ok: true })
			}
			const saved = async (): Promise<string> => {
				const { result, bytes } = await d.save()

				if (result.kind !== "written" || bytes === undefined) throw new Error(JSON.stringify(result))

				expect(await modelVsFile(d, bytes, "pptx")).toBe("")

				return text((await partsOf(bytes)).get("ppt/slides/slide1.xml"))
			}

			await review(d.context, slide)
			await run({ family: "shape", kind: "ungroup", slide, group: 16 })
			await run(op(slide))
			await saved()
			expect(await d.undo()).toMatchObject({ ok: true })

			// Its members are edited and moved about as before the save.
			await run({ family: "shape", kind: "zOrder", slide, shapes: [17], to: "front" })
			await run({ family: "shape", kind: "ungroup", slide, group: 14 })
			expect(await saved()).toContain("<mc:AlternateContent")

			for (let k = 0; k < 3; k++) expect(await d.undo()).toMatchObject({ ok: true })

			await saved()
		})
})
