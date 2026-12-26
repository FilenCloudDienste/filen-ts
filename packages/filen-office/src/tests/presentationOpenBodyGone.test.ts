import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { insertTableOp, insertTextBoxOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeRef, SlideRef, TableModel } from "../core/presentation/model"
import type { CommandResult } from "../dom/presentation/protocol"
import { editCapability } from "../dom/presentation/engine/edit"
import { presentationTextServices, viewCapability } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { buildPptx } from "./pptxFixtures"
import { installTestRealm } from "./presentationExportFixtures"

// A step that takes away the body open in the text editor is no refusal: it answers that the body is gone, and the
// table cell nearest to it.

type Drive = Awaited<ReturnType<typeof driveSession>>

async function withTable(format: "pptx" | "odp", rows: number, cols: number) {
	const d = await driveSession(format === "pptx" ? buildPptx({ slides: [{ shapes: "" }] }) : odpBytes({ body: page("") }), format)
	const slide = d.session.deck.slides[0] as SlideRef

	Object.assign(d.session, { services: { ...d.session.services, text: presentationTextServices } })
	await viewCapability.render(d.context, [slide])

	const made = await d.command(insertTableOp(d.session.deck, slide, rows, cols, 9) as DeckOp)

	expect(made).toMatchObject({ ok: true })

	const target: ShapeRef = { slide, id: tableOf(d, slide).id }

	return { d, slide, target, cell: (row: number, col: number): ShapeRef => ({ ...target, cell: { row, col } }) }
}

function tableOf(d: Drive, slide: SlideRef): { readonly id: number; readonly table: TableModel } {
	const shape = d.session.deck.nodes.get(slide)?.shapes.find(({ frame }) => frame?.kind === "table")

	if (shape?.frame?.kind !== "table") throw new Error("no table")

	return { id: shape.id, table: shape.frame.table }
}

const gone = (nearest?: ShapeRef): object => ({ ok: true, gone: nearest === undefined ? {} : { nearest } })

describe("the open body a step takes away", () => {
	beforeAll(installTestRealm)
	afterAll(() => installPresentationRealm(undefined))

	for (const format of ["pptx", "odp"] as const) {
		it(`${format}: a cell whose row or column is deleted, its row's undo, and a cell merged into another`, async () => {
			const { d, slide, target, cell } = await withTable(format, 3, 3)
			const command = (op: DeckOp, open: ShapeRef): Promise<CommandResult> => editCapability.command(d.context, op, open)

			expect(await command({ family: "table", kind: "deleteRows", target, at: 2, count: 1 }, cell(2, 1))).toMatchObject(
				gone(cell(1, 1))
			)
			expect(tableOf(d, slide).table.rows).toHaveLength(2)
			expect(await command({ family: "table", kind: "deleteColumns", target, at: 1, count: 2 }, cell(1, 2))).toMatchObject(
				gone(cell(1, 0))
			)
			// The row and the columns come back under the cell the editor went to.
			expect(await editCapability.undo(d.context, cell(1, 0))).toMatchObject({ ok: true, seed: { shape: cell(1, 0) } })
			await d.undo()
			expect(await command({ family: "table", kind: "insertRows", target, at: 3, count: 1 }, cell(0, 0))).toMatchObject({ ok: true })
			expect(await editCapability.undo(d.context, cell(3, 2))).toMatchObject(gone(cell(2, 2)))

			const range = { row: 0, col: 0, rows: 2, cols: 2 }

			expect(await command({ family: "table", kind: "merge", target, range }, cell(1, 1))).toMatchObject(gone(cell(0, 0)))
			// A cell beside a deleted row's goes on where it is.
			const seeded = await command({ family: "table", kind: "deleteRows", target, at: 2, count: 1 }, cell(0, 2))

			expect(seeded).toMatchObject({ ok: true, seed: { shape: cell(0, 2) } })
			expect(seeded).not.toHaveProperty("gone")
		})

		it(`${format}: a table deleted with a cell open, a new text box undone`, async () => {
			const { d, slide, target, cell } = await withTable(format, 2, 2)

			expect(
				await editCapability.command(d.context, { family: "shape", kind: "delete", slide, shapes: [target.id] }, cell(0, 0))
			).toMatchObject(gone())
			expect(await d.undo()).toMatchObject({ ok: true })

			const before = new Set(d.session.deck.nodes.get(slide)?.shapes.map(({ id }) => id))

			expect(await d.command(insertTextBoxOp(d.session.deck, slide, 20))).toMatchObject({ ok: true })

			const box = d.session.deck.nodes.get(slide)?.shapes.find(({ id }) => !before.has(id))?.id as number

			expect(await editCapability.undo(d.context, { slide, id: box })).toMatchObject(gone())
			expect(await editCapability.redo(d.context, { slide, id: box })).toMatchObject({
				ok: true,
				seed: { shape: { slide, id: box } }
			})
		})
	}
})
