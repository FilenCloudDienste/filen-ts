import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Paragraph, ShapeNode, SlideNode, SlideRef, TableModel, TextBody } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"

// A line or a table row put before others, saved: each paragraph and cell of the session is the one the save wrote for it,
// so later edits and undos keep what the model does not hold of each (a run's bookmark, a row's identity).

type Drive = Awaited<ReturnType<typeof driveSession>>

const at = `${xfrm(1_000_000, 1_000_000, 3_000_000, 1_000_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
const line = (text: string, bookmark: string, pPr = '<a:pPr lvl="1"/>'): string =>
	`<a:p>${pPr}<a:r><a:rPr lang="en-US" bmk="${bookmark}"/><a:t>${text}</a:t></a:r></a:p>`
const LINES = [line("One", "b1", ""), line("Two", "b2")]
const TEXT = sp(4, "It", undefined, at, body(LINES.join("")))
const row = (id: number, cells: readonly string[]): string =>
	`<a:tr h="400000">${cells.map(cell => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${cell}</a:txBody><a:tcPr/></a:tc>`).join("")}<a:extLst><a:ext uri="{0D108BD9-81ED-4DB2-BD59-A6C34878D82A}"><a16:rowId xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" val="${String(id)}"/></a:ext></a:extLst></a:tr>`
const ROWS = [row(11, [line("A", "b1"), line("B", "b2")]), row(12, [line("C", "b3"), line("D", "b4")])]
const TABLE = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="It"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="800000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="1000000"/><a:gridCol w="1000000"/></a:tblGrid>${ROWS.join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`

async function opened(shapes: string): Promise<Drive> {
	const drive = await driveSession(buildPptx({ slides: [{ shapes: shapes + sp(9, "Other", undefined, at) }] }), "pptx", [], {
		commitWaitMs: 20
	})

	await viewCapability.render(drive.context, [drive.session.deck.slides[0] as SlideRef])

	return drive
}

function shapeOn(drive: Drive, slide: SlideRef): ShapeNode {
	const shape = (drive.session.deck.nodes.get(slide) as SlideNode).shapes.find(({ name }) => name === "It")

	if (shape === undefined) throw new Error("no shape")

	return shape
}

async function run(drive: Drive, op: DeckOp): Promise<void> {
	expect(await drive.command(op)).toMatchObject({ ok: true })
}

async function undo(drive: Drive): Promise<void> {
	expect(await drive.undo()).toMatchObject({ ok: true })
}

// The markup of the last slide of the file a save writes.
async function saved(drive: Drive, slide: SlideRef): Promise<string> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	const entries = await entriesOf(bytes ?? new Uint8Array())
	const part = (drive.session.deck.nodes.get(slide) as SlideNode).part.slice(1)

	return decoded(entries.get(part))
}

// The slide the edits are made on: the deck's own, or a copy a command makes of it.
async function slideOf(drive: Drive, copied: boolean): Promise<SlideRef> {
	const [first] = drive.session.deck.slides as [SlideRef]

	if (!copied) return first

	await run(drive, { family: "slide", kind: "duplicate", slide: first })

	return drive.session.deck.slides[1] as SlideRef
}

const typed = (text: string): Paragraph => ({ pPr: { algn: "ctr" }, runs: [{ kind: "r", text, rPr: {} }] })

function setText(drive: Drive, slide: SlideRef, edit: (paragraphs: readonly Paragraph[]) => Paragraph[]): Promise<void> {
	const shape = shapeOn(drive, slide)
	const text = structuredClone(shape.text as TextBody)

	return run(drive, {
		family: "text",
		kind: "setText",
		target: { slide, id: shape.id },
		body: { ...text, paragraphs: edit(text.paragraphs) }
	})
}

const retyped = (paragraph: Paragraph, text: string): Paragraph => ({
	...paragraph,
	runs: paragraph.runs.map(run => (run.kind === "r" ? { ...run, text } : run))
})

describe("pptx: a line put before others, saved", () => {
	for (const copied of [false, true])
		for (const during of [false, true])
			it(`on ${copied ? "a copied slide" : "a slide"}, then ${during ? "another edited while it uploads" : "another edited"} and undone`, async () => {
				const drive = await opened(TEXT)
				const slide = await slideOf(drive, copied)

				await setText(drive, slide, paragraphs => [typed("New"), ...paragraphs])

				const { result, commit } = await drive.begin()

				expect(result).toMatchObject({ kind: "written" })
				if (!during) await commit()
				await setText(drive, slide, ([first, one, two]) => [
					first as Paragraph,
					retyped(one as Paragraph, "One more"),
					two as Paragraph
				])
				if (during) await commit()

				expect(await saved(drive, slide)).toContain(`${line("One more", "b1", "")}${LINES[1] ?? ""}`)
				await undo(drive)

				const undone = await saved(drive, slide)

				// (A state no save wrote is the model's: its line typed over is written from it.)
				if (during) for (const kept of [">One<", LINES[1] as string]) expect(undone).toContain(kept)
				else expect(undone).toContain(LINES.join(""))

				await undo(drive)
				expect(await saved(drive, slide)).toContain(`<a:lstStyle/>${LINES.join("")}</p:txBody>`)
			})
})

describe("pptx: a table row put before others, saved", () => {
	const cellText = (drive: Drive, slide: SlideRef, rowAt: number, col: number, text: string): Promise<void> => {
		const shape = shapeOn(drive, slide)
		const table = (shape.frame as { table: TableModel }).table
		const cell = structuredClone(table.rows[rowAt]?.cells[col]?.text as TextBody)

		return run(drive, {
			family: "table",
			kind: "setCellText",
			target: { slide, id: shape.id },
			row: rowAt,
			col,
			body: { ...cell, paragraphs: cell.paragraphs.map(paragraph => retyped(paragraph, text)) }
		} as DeckOp)
	}

	for (const copied of [false, true])
		for (const during of [false, true])
			it(`on ${copied ? "a copied slide" : "a slide"}, then a cell edited${during ? " while it uploads" : ""} and undone`, async () => {
				const drive = await opened(TABLE)
				const slide = await slideOf(drive, copied)
				const target = { slide, id: shapeOn(drive, slide).id }

				await run(drive, { family: "table", kind: "insertRows", target, at: 0, count: 1 } as DeckOp)

				const { result, commit } = await drive.begin()

				expect(result).toMatchObject({ kind: "written" })
				if (!during) await commit()
				await cellText(drive, slide, 1, 0, "A more")
				if (during) await commit()

				expect(await saved(drive, slide)).toContain(ROWS.join("").replace(">A<", ">A more<"))
				await undo(drive)
				expect(await saved(drive, slide)).toContain(ROWS.join(""))
				await undo(drive)
				expect(await saved(drive, slide)).toContain(`</a:tblGrid>${ROWS.join("")}</a:tbl>`)
			})
})

describe("pptx: a line or row removed, that undone while the save uploads", () => {
	for (const [what, shape, remove] of [
		["a line", TEXT, (drive: Drive, slide: SlideRef) => setText(drive, slide, paragraphs => paragraphs.slice(1))],
		[
			"a row",
			TABLE,
			(drive: Drive, slide: SlideRef) =>
				run(drive, { family: "table", kind: "deleteRows", target: { slide, id: shapeOn(drive, slide).id }, at: 0, count: 1 })
		]
	] as const)
		it(what, async () => {
			const drive = await opened(shape)
			const slide = await slideOf(drive, false)

			await remove(drive, slide)

			const { result, commit } = await drive.begin()

			expect(result).toMatchObject({ kind: "written" })
			await undo(drive)
			await commit()

			expect(await saved(drive, slide)).toContain(shape)
			await remove(drive, slide)
			expect(await saved(drive, slide)).not.toContain(shape)
			await undo(drive)
			expect(await saved(drive, slide)).toContain(shape)
		})
})
