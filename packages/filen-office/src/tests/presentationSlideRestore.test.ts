import { describe, expect, it } from "vitest"
import { pasteShapesOp, pasteSlidesOps } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Paragraph, ShapeNode, SlideRef, TableModel } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm, type FixtureOptions } from "./pptxFixtures"
import { modelVsFile } from "./modelVsFile"
import { danglingReferences, partsOf } from "./pptxWriteFixtures"

// A deleted slide put back after the save that removed it: its cells, paragraphs and content kept as source name the
// parts the restore holds, so later edits and saves keep what the model does not hold. A cut slide pasted back
// after its layout was deleted.

type Session = Awaited<ReturnType<typeof driveSession>>

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
// Run content the reader keeps as its source.
const OPAQUE = (name: string): string =>
	`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:zz="urn:zz" Requires="zz"><zz:${name}/></mc:Choice><mc:Fallback><a:r><a:rPr/><a:t>fb</a:t></a:r></mc:Fallback></mc:AlternateContent>`
const RUN = (value: string): string => `<a:r><a:rPr lang="en-GB" smtId="7" dirty="0"/><a:t>${value}</a:t></a:r>`
const PARA = (value: string, extra = ""): string => `<a:p><a:pPr fontAlgn="b"/>${RUN(value)}${extra}</a:p>`
const cell = (value: string, overflow: string, extra = ""): string =>
	`<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${PARA(value, extra)}</a:txBody><a:tcPr anchorCtr="1" horzOverflow="${overflow}"/></a:tc>`
const row = (id: number, cells: string): string =>
	`<a:tr h="500">${cells}<a:extLst><a:ext uri="{0D108BD9-81ED-4DB2-BD59-A6C34878D82A}"><z:rowId xmlns:z="urn:rows" val="${String(id)}"/></a:ext></a:extLst></a:tr>`
const table = (rows: string): string =>
	'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
	'<p:xfrm><a:off x="100" y="100"/><a:ext cx="2000" cy="1000"/></p:xfrm><a:graphic>' +
	'<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/>' +
	`<a:tblGrid><a:gridCol w="1000"/><a:gridCol w="1000"/></a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
const FIRST = { shapes: sp(2, "Title", 'type="title"', "", body(para("One"))) }
const typed = (value: string): Paragraph => ({ pPr: {}, runs: [{ kind: "r", text: value, rPr: {} }] })

// The deck's second slide holding `shapes`, read.
async function open(shapes: string): Promise<{ readonly h: Session; readonly slide: SlideRef }> {
	const h = await driveSession(buildPptx({ slides: [FIRST, { shapes }] }), "pptx")
	const slide = h.session.deck.slides[1] as SlideRef

	await pptxParts(h.session.deck)?.slide(slide)

	return { h, slide }
}

async function run(h: Session, op: DeckOp): Promise<void> {
	expect(await h.command(op)).toMatchObject({ ok: true })
}

async function deletedAndBack(h: Session, slide: SlideRef): Promise<void> {
	await run(h, { family: "slide", kind: "delete", slides: [slide] })
	expect((await h.save()).result.kind).toBe("written")
	expect(await h.undo()).toMatchObject({ ok: true })
}

function shapeOf(h: Session, slide: SlideRef): ShapeNode {
	return h.session.deck.nodes.get(slide)?.shapes[0] ?? fail()
}

function tableOf(h: Session, slide: SlideRef): TableModel {
	const frame = shapeOf(h, slide).frame

	return frame?.kind === "table" ? frame.table : fail()
}

const setCell = (slide: SlideRef, at: number, col: number, value: string): DeckOp => ({
	family: "table",
	kind: "setCellText",
	target: { slide, id: 4 },
	row: at,
	col,
	body: { bodyPr: {}, paragraphs: [typed(value)] }
})

// The saved markup of the slide holding `marker`.
async function savedSlide(h: Session, marker: string): Promise<string> {
	const saved = await h.save()

	expect(saved.result.kind).toBe("written")

	for (const [name, bytes] of await partsOf(saved.bytes ?? fail())) {
		const xml = new TextDecoder().decode(bytes)

		if (/slides\/slide\d+\.xml$/u.test(name) && xml.includes(marker)) return xml
	}

	return fail()
}

describe("a deleted slide's table put back after a save", () => {
	it("keeps every cell's properties when one cell is typed in, right away and after another save", async () => {
		for (const again of [false, true]) {
			const { h, slide } = await open(table(row(1, cell("a", "clip") + cell("b", "clip", OPAQUE("q")))))

			await deletedAndBack(h, slide)
			if (again) expect((await h.save()).result.kind).toBe("written")
			await run(h, setCell(slide, 0, 0, "NEW"))

			const xml = await savedSlide(h, "NEW")

			expect(xml.match(/<a:tcPr anchorCtr="1" horzOverflow="clip"\/>/gu)).toHaveLength(2)
			expect(xml).toContain(PARA("b", OPAQUE("q")))
			expect(xml).toContain('val="1"')
		}
	})

	it("binds an edited table's rows and cells to their own, an inserted row between them", async () => {
		const { h, slide } = await open(
			table(
				row(1, cell("a", "clip") + cell("b", "clip")) +
					row(2, cell("c", "overflow") + cell("d", "overflow")) +
					row(3, cell("e", "clip") + cell("f", "overflow", OPAQUE("q")))
			)
		)

		await run(h, setCell(slide, 2, 0, "EDITED"))
		await run(h, { family: "table", kind: "insertRows", target: { slide, id: 4 }, at: 1, count: 1 } as DeckOp)
		await deletedAndBack(h, slide)
		await run(h, setCell(slide, 0, 1, "LATER"))

		const xml = await savedSlide(h, "LATER")
		const rows = [...xml.matchAll(/<a:tr .*?<\/a:tr>/gsu)].map(match => match[0])

		expect(rows).toHaveLength(4)
		expect(rows[0]).toContain('val="1"')
		expect(rows[0]).toContain(cell("a", "clip"))
		expect(rows[1]).not.toContain("rowId")
		expect(rows[2]).toBe(row(2, cell("c", "overflow") + cell("d", "overflow")))
		expect(rows[3]).toContain('val="3"')
		expect(rows[3]).toContain("EDITED")
		expect(rows[3]).toContain(cell("f", "overflow", OPAQUE("q")))
		expect(tableOf(h, slide).rows).toHaveLength(4)
	})

	it("binds an edited row to its own source when another row was deleted", async () => {
		const { h, slide } = await open(
			table(
				row(1, cell("a", "clip") + cell("b", "clip")) +
					row(2, cell("c", "overflow") + cell("d", "overflow")) +
					row(3, cell("e", "clip") + cell("f", "overflow"))
			)
		)

		await run(h, setCell(slide, 2, 0, "EDITED"))
		await run(h, { family: "table", kind: "deleteRows", target: { slide, id: 4 }, at: 0, count: 1 })
		await deletedAndBack(h, slide)
		await run(h, { family: "slide", kind: "hide", slides: [slide], hidden: true })

		const xml = await savedSlide(h, "EDITED")
		const rows = [...xml.matchAll(/<a:tr .*?<\/a:tr>/gsu)].map(match => match[0])

		expect(rows).toHaveLength(2)
		expect(rows[0]).toBe(row(2, cell("c", "overflow") + cell("d", "overflow")))
		expect(rows[1]).toContain('val="3"')
		expect(rows[1]).toContain('<a:tcPr anchorCtr="1" horzOverflow="clip"/>')
		expect(rows[1]).toContain(cell("f", "overflow"))
	})
})

describe("a deleted slide's edited text put back after a save", () => {
	const box = (paragraphs: string): string =>
		sp(5, "Box", undefined, `${xfrm(10, 10, 1000, 1000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, body(paragraphs))

	async function editFirst(h: Session, slide: SlideRef, value: string): Promise<void> {
		const text = shapeOf(h, slide).text ?? fail()

		await run(h, {
			family: "text",
			kind: "setText",
			target: { slide, id: 5 },
			body: { ...text, paragraphs: text.paragraphs.map((paragraph, k) => (k === 0 ? typed(value) : paragraph)) }
		})
	}

	it("keeps the other paragraphs as the file had them, content kept as source with them, and stays editable", async () => {
		const { h, slide } = await open(box(PARA("first") + PARA("second") + PARA("third", OPAQUE("q"))))

		await editFirst(h, slide, "NEW")
		await deletedAndBack(h, slide)

		expect(await savedSlide(h, "NEW")).toContain(PARA("second") + PARA("third", OPAQUE("q")))

		await editFirst(h, slide, "NEWER")
		expect(await savedSlide(h, "NEWER")).toContain(PARA("second") + PARA("third", OPAQUE("q")))
	})

	it("binds content kept as source each to its own, in a paragraph that was edited", async () => {
		const { h, slide } = await open(box(PARA("first", OPAQUE("q")) + PARA("second", OPAQUE("w"))))
		const text = shapeOf(h, slide).text ?? fail()

		await run(h, {
			family: "text",
			kind: "setText",
			target: { slide, id: 5 },
			body: {
				...text,
				paragraphs: text.paragraphs.map((paragraph, k) =>
					k === 0 ? { ...paragraph, runs: [{ kind: "r", text: "NEW", rPr: {} }, ...paragraph.runs.slice(1)] } : paragraph
				)
			}
		})
		await deletedAndBack(h, slide)

		const xml = await savedSlide(h, "NEW")

		expect(xml).toContain(PARA("second", OPAQUE("w")))
		expect(xml.match(/<zz:q\/>/gu)).toHaveLength(1)
		// The edited paragraph is still the file's first one.
		expect(xml.match(/fontAlgn="b"/gu)).toHaveLength(2)
	})

	it("keeps the content of the paragraph left when a deleted one had some that reads the same", async () => {
		const { h, slide } = await open(box(PARA("first", OPAQUE("q")) + PARA("second", OPAQUE("w"))))
		const text = shapeOf(h, slide).text ?? fail()
		const left = text.paragraphs[1] ?? fail()

		await run(h, {
			family: "text",
			kind: "setText",
			target: { slide, id: 5 },
			body: { ...text, paragraphs: [{ ...left, runs: [{ kind: "r", text: "NEW", rPr: {} }, ...left.runs.slice(1)] }] }
		})
		await deletedAndBack(h, slide)

		const xml = await savedSlide(h, "NEW")

		expect(xml).toContain("<zz:w/>")
		expect(xml).not.toContain("<zz:q/>")
	})
})

describe("a deleted slide with content an undo put back from the markup it held", () => {
	it("keeps the text's content kept as source, the text edited again", async () => {
		const { h, slide } = await open(
			sp(
				5,
				"Box",
				undefined,
				`${xfrm(10, 10, 1000, 1000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
				body(PARA("first") + PARA("second", OPAQUE("w")))
			)
		)
		const edit = (value: string): DeckOp => {
			const text = shapeOf(h, slide).text ?? fail()

			return {
				family: "text",
				kind: "setText",
				target: { slide, id: 5 },
				body: { ...text, paragraphs: text.paragraphs.map((paragraph, k) => (k === 0 ? typed(value) : paragraph)) }
			}
		}

		await run(h, edit("X"))
		expect((await h.save()).result.kind).toBe("written")
		expect(await h.undo()).toMatchObject({ ok: true })
		await deletedAndBack(h, slide)
		expect(await savedSlide(h, "second")).toContain(PARA("second", OPAQUE("w")))
		await run(h, edit("NEW"))
		expect(await savedSlide(h, "NEW")).toContain(PARA("second", OPAQUE("w")))
	})

	it("keeps every cell's properties and every row's id", async () => {
		const { h, slide } = await open(
			table(row(1, cell("a", "clip") + cell("b", "clip")) + row(2, cell("c", "overflow") + cell("d", "overflow")))
		)

		await run(h, setCell(slide, 0, 0, "ONE"))
		expect((await h.save()).result.kind).toBe("written")
		expect(await h.undo()).toMatchObject({ ok: true })
		await deletedAndBack(h, slide)
		await run(h, setCell(slide, 1, 1, "TWO"))

		const xml = await savedSlide(h, "TWO")

		expect(xml.match(/anchorCtr="1"/gu)).toHaveLength(4)
		expect(xml.match(/<z:rowId/gu)).toHaveLength(2)
	})
})

describe("a shape copied that links to a slide put back", () => {
	const at = (n: number): string => `${xfrm(n * 1000, 100, 900, 500)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`

	for (const grouped of [false, true])
		it(`keeps its link${grouped ? ", in a group" : ""}, before the slide's next save and after`, async () => {
			const h = await driveSession(
				buildPptx({
					slides: [
						{ shapes: sp(5, "A", undefined, at(1), body(para("a"))) + sp(6, "B", undefined, at(2), body(para("b"))) },
						FIRST
					]
				}),
				"pptx"
			)
			const slide = h.session.deck.slides[0] as SlideRef

			await pptxParts(h.session.deck)?.slide(slide)
			await deletedAndBack(h, slide)
			if (grouped) await run(h, { family: "shape", kind: "group", slide, shapes: [5, 6] })
			await run(h, {
				family: "shape",
				kind: "setAction",
				target: { slide, id: 5 },
				trigger: "click",
				action: { kind: "slide", slide }
			})

			const copied = await clip(h.context, { kind: "shapes", slide, shapes: [grouped ? shapeOf(h, slide).id : 5] })

			if (!copied.ok || copied.clip.kind !== "shapes") throw new Error("not copied")

			const paste = pasteShapesOp(copied.clip, { slide, boxes: [], sameDeck: true, format: "pptx" })

			if (typeof paste === "string") throw new Error(paste)

			await run(h, paste)

			const links = (shapes: readonly ShapeNode[]): unknown[] =>
				shapes.flatMap(({ actions, children }) => [
					...(actions?.click === undefined ? [] : [actions.click]),
					...links(children ?? [])
				])
			const jump = { kind: "slide", slide }

			expect(links(h.session.deck.nodes.get(slide)?.shapes ?? [])).toMatchObject([jump, jump])

			const { result, bytes } = await h.save()

			expect(result.kind).toBe("written")
			expect(await modelVsFile(h, bytes as Uint8Array, "pptx")).toBe("")
			expect(await danglingReferences(bytes as Uint8Array)).toEqual([])
		})
})

describe("a cut slide pasted after its layout was deleted", () => {
	const layout = (name: string, type: string) => ({ name, type, shapes: sp(2, "Title", 'type="title"', xfrm(5, 5, 50, 50)) })
	const OPTIONS: FixtureOptions = {
		layouts: [layout("A", "obj"), layout("B", "twoObj")],
		slides: [FIRST, { ...FIRST, layout: 2 }]
	}

	it("is refused with the deck as it was, and pastes once the layout is back", async () => {
		const h = await driveSession(buildPptx(OPTIONS), "pptx")
		const deck = h.session.deck
		const slide = deck.slides[1] as SlideRef

		await pptxParts(deck)?.slide(slide)

		const cut = await clip(h.context, { kind: "slides", slides: [slide], cut: true })

		if (!cut.ok || cut.clip.kind !== "slides") throw new Error("no slide clip")

		await run(h, { family: "slide", kind: "delete", slides: [slide] })
		await run(h, { family: "slide", kind: "deleteLayout", layout: deck.layouts[1] as SlideRef })

		const paste = pasteSlidesOps(cut.clip, deck.slides, 0, true)

		if (typeof paste === "string") throw new Error(paste)

		const before = [...deck.slides]

		expect(await h.command(paste[0] ?? fail())).toMatchObject({ ok: false, refusal: "stale" })
		expect(deck.slides).toEqual(before)
		expect(deck.nodes.has(slide)).toBe(false)

		expect(await h.undo()).toMatchObject({ ok: true })
		for (const op of paste) await run(h, op)
		expect(deck.slides).toContain(slide)
		expect(deck.layouts).toContain(deck.nodes.get(slide)?.parent)
	})
})

function fail(): never {
	throw new Error("not found")
}
