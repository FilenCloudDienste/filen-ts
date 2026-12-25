import { describe, expect, it } from "vitest"
import { cellPropsOp, tableShapeOf } from "../core/presentation/edit/commands/table"
import { slideSizeOp } from "../core/presentation/edit/commands/design"
import { PASTE_STEP, pasteShapesOp } from "../core/presentation/edit/clip"
import { insertTableOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import { shownThrough } from "../core/presentation/groupSpace"
import type { ShapeNode, SlideNode, SlideRef, TableCellProps, TableModel, TextBody, Xfrm } from "../core/presentation/model"
import { normalSlide } from "../core/pptx/write/verify"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"
import { png, tableFrame } from "./presentationObjectsFixtures"

// Edits whose written form reads back spelled differently from the model but meaning the same (no outline, empty cell
// properties, an autofit's default scale, a group's own box as its child space): the save's check passes them, and
// still tells values that differ.

type Drive = Awaited<ReturnType<typeof reopened>>

const SLIDE = "ppt/slides/slide1.xml"
const BOX = 2
const TITLE = 3
const PICTURE = 4
const TABLE = 5
const GROUP = 10

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

// A group whose box, wider than its members, has no child space.
const GROUP_XML =
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(GROUP)}" name="Group 9"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xfrm(1000, 1000, 2500, 1500)}</p:grpSpPr>` +
	sp(11, "Inner", undefined, `${xfrm(1000, 1000, 1000, 1000)}${RECT}`) +
	sp(12, "Inner 2", undefined, `${xfrm(2000, 1000, 1000, 1000)}${RECT}`) +
	"</p:grpSp>"

function deck(bodyPr?: string): Uint8Array {
	const picture =
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(PICTURE)}" name="Picture 3"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		'<p:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
		`<p:spPr>${xfrm(100, 100, 2000, 1000)}${RECT}</p:spPr></p:pic>`

	return buildPptx({
		layouts: [{ name: "Title Only", type: "titleOnly", shapes: sp(2, "Title 1", 'type="title"') }],
		slides: [
			{
				shapes:
					sp(BOX, "TextBox 1", undefined, `${xfrm(100_000, 100_000, 3_000_000, 500_000)}${RECT}`, body(para("Box"), bodyPr)) +
					sp(TITLE, "Title 2", 'type="title"', "", body(para("Title"), bodyPr)) +
					picture +
					tableFrame(TABLE, [
						["A1", "B1"],
						["A2", "B2"]
					]) +
					GROUP_XML,
				rels: [["rId9", "image", "../media/image1.png"]]
			},
			{ shapes: "" }
		],
		parts: { "ppt/media/image1.png": { data: png(), type: "image/png" } }
	})
}

async function open(bytes: Uint8Array): Promise<Drive> {
	const d = await reopened(bytes, "pptx")

	await review(d.context, first(d))

	return d
}

const first = (d: Drive): SlideRef => d.session.deck.slides[0] as SlideRef

function shapeIn(d: Drive, id: number): ShapeNode {
	const shape = d.session.deck.nodes.get(first(d))?.shapes.find(each => each.id === id)

	if (shape === undefined) throw new Error(`no shape ${String(id)}`)

	return shape
}

function tableIn(d: Drive, id: number): TableModel {
	const frame = shapeIn(d, id).frame

	if (frame?.kind !== "table") throw new Error(`shape ${String(id)} is no table`)

	return frame.table
}

async function command(d: Drive, op: DeckOp | undefined): Promise<void> {
	if (op === undefined) throw new Error("no op")

	const applied = await d.command(op)

	expect(applied, `${op.family}.${op.kind}`).toMatchObject({ ok: true })
}

// A save that is written whole and shows the session's deck; its bytes.
async function written(d: Drive): Promise<Uint8Array> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: "written" })

	if (bytes === undefined) throw new Error("no bytes")

	expect(await danglingReferences(bytes)).toEqual([])
	expect(await modelVsFile(d, bytes, "pptx")).toBe("")

	return bytes
}

const slideXml = async (bytes: Uint8Array): Promise<string> => text((await partsOf(bytes)).get(SLIDE))

const outlined = (source: TextBody): TextBody => ({
	...source,
	paragraphs: source.paragraphs.map(paragraph => ({
		...paragraph,
		runs: paragraph.runs.map(run => (run.kind === "r" ? { ...run, rPr: { ...run.rPr, ln: "none" } } : run))
	}))
})

const runLine = (source: TextBody | undefined): unknown => {
	const run = source?.paragraphs[0]?.runs[0]

	return run?.kind === "r" ? run.rPr.ln : undefined
}

describe("an outline taken off is saved", () => {
	const props =
		(id: number) =>
		(d: Drive): DeckOp => ({ family: "shape", kind: "setProps", target: { slide: first(d), id }, props: { ln: "none" } })
	const cases: readonly (readonly [string, (d: Drive) => DeckOp, ((d: Drive) => unknown)?])[] = [
		["a shape", props(BOX)],
		["a placeholder", props(TITLE)],
		["a picture", props(PICTURE)],
		[
			"a text run",
			d => ({
				family: "text",
				kind: "setText",
				target: { slide: first(d), id: BOX },
				body: outlined(shapeIn(d, BOX).text as TextBody)
			}),
			d => runLine(shapeIn(d, BOX).text)
		],
		[
			"a table cell's run",
			d => ({
				family: "table",
				kind: "setCellText",
				target: { slide: first(d), id: TABLE },
				row: 0,
				col: 0,
				body: outlined(tableIn(d, TABLE).rows[0]?.cells[0]?.text as TextBody)
			}),
			d => runLine(tableIn(d, TABLE).rows[0]?.cells[0]?.text)
		]
	]

	for (const [name, op, line] of cases)
		it(`${name}: written, reopened without an outline, undone back to the source`, async () => {
			const source = deck()
			const d = await open(source)

			await command(d, op(d))

			const bytes = await written(d)

			expect((await slideXml(bytes)).split("<a:ln><a:noFill/></a:ln>")).toHaveLength(2)

			if (line !== undefined) expect(line(await open(bytes))).toEqual({ fill: "none" })

			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await slideXml(await written(d))).toBe(await slideXml(source))
		})
})

describe("empty cell properties", () => {
	// A deck with a table this editor inserted (cells without an a:tcPr), as a later session opens it.
	async function insertedTable(): Promise<{ readonly d: Drive; readonly id: number }> {
		const made = await open(deck())
		const id = 20

		await command(made, insertTableOp(made.session.deck, first(made), 2, 2, id))

		const d = await open(await written(made))

		expect(tableIn(d, id).rows[0]?.cells[0]?.props).toBeUndefined()

		return { d, id }
	}

	const cellProps = async (bytes: Uint8Array, id: number): Promise<unknown[]> =>
		tableIn(await open(bytes), id).rows.flatMap(row => row.cells.map(cell => cell.props ?? {}))

	for (const scale of ["maximize", "ensureFit"] as const)
		it(`a slide size (${scale}) saved and undone: the save is written, and so is a later edit's`, async () => {
			const { d, id } = await insertedTable()

			await command(d, slideSizeOp({ cx: 6_858_000, cy: 9_906_000 }, scale))
			expect(await cellProps(await written(d), id)).not.toContainEqual({})
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await cellProps(await written(d), id)).toEqual([{}, {}, {}, {}])
			await command(d, { family: "slide", kind: "hide", slides: [first(d)], hidden: true })
			await written(d)
		})

	it("a cell's fill set, saved and cleared: the clear is saved", async () => {
		const { d, id } = await insertedTable()
		const fill = (value: "none" | undefined): DeckOp => {
			const shape = tableShapeOf(tableIn(d, id))

			if (shape === undefined) throw new Error("no table shape")

			return cellPropsOp({ slide: first(d), id }, shape, { row: 0, col: 0, rows: 1, cols: 1 }, { fill: value } as TableCellProps)
		}

		await command(d, fill("none"))
		expect(await cellProps(await written(d), id)).toEqual([{ fill: "none" }, {}, {}, {}])
		await command(d, fill(undefined))
		expect(await cellProps(await written(d), id)).toEqual([{}, {}, {}, {}])
	})
})

describe("autofit choices are saved", () => {
	// What the text box dialog sets for each choice.
	const choices = {
		normal: { autofit: "normal" },
		none: { autofit: "none", fontScale: 1, lineSpacingReduction: 0 },
		shape: { autofit: "shape", fontScale: 1, lineSpacingReduction: 0 }
	} as const
	const markup = { normal: "<a:normAutofit/>", none: "<a:noAutofit/>", shape: "<a:spAutoFit/>" } as const
	const setBody = (d: Drive, id: number, bodyPr: TextBody["bodyPr"]): DeckOp => {
		const own = shapeIn(d, id).text as TextBody

		return { family: "text", kind: "setText", target: { slide: first(d), id }, body: { ...own, bodyPr: { ...own.bodyPr, ...bodyPr } } }
	}

	for (const choice of ["normal", "none", "shape"] as const)
		for (const [name, id] of [
			["a text box", BOX],
			["a placeholder", TITLE]
		] as const)
			it(`${choice} on ${name} whose text fits: written, reopened, undone`, async () => {
				const source = deck()
				const d = await open(source)

				await command(d, setBody(d, id, choices[choice]))

				const bytes = await written(d)

				expect(await slideXml(bytes)).toContain(markup[choice])
				expect(shapeIn(await open(bytes), id).text?.bodyPr.autofit).toBe(choice)
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await slideXml(await written(d))).toBe(await slideXml(source))
			})

	for (const choice of ["normal", "none", "shape"] as const)
		it(`${choice} on a table cell's text, then typed text: written, reopened, undone`, async () => {
			const source = deck()
			const d = await open(source)
			const cell = (drive: Drive): TextBody => tableIn(drive, TABLE).rows[0]?.cells[0]?.text as TextBody
			const setCell = (body: TextBody): DeckOp => ({
				family: "text",
				kind: "setText",
				target: { slide: first(d), id: TABLE, cell: { row: 0, col: 0 } },
				body
			})
			const typed: TextBody["paragraphs"] = [{ pPr: {}, runs: [{ kind: "r", text: "typed later", rPr: {} }] }]

			await command(d, setCell({ ...cell(d), bodyPr: { ...cell(d).bodyPr, ...choices[choice] } }))
			expect(await slideXml(await written(d))).toContain(markup[choice])
			await command(d, setCell({ ...cell(d), paragraphs: typed }))

			const saved = cell(await open(await written(d)))

			expect(saved.bodyPr.autofit).toBe(choice)
			expect(saved.paragraphs).toMatchObject(typed)
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await slideXml(await written(d))).toBe(await slideXml(source))
		})

	for (const choice of ["none", "shape"] as const)
		it(`${choice} on a text the file shrinks: written without its scale`, async () => {
			const d = await open(deck('<a:bodyPr><a:normAutofit fontScale="70000" lnSpcReduction="20000"/></a:bodyPr>'))

			await command(d, setBody(d, BOX, choices[choice]))

			const saved = shapeIn(await open(await written(d)), BOX).text?.bodyPr

			expect(saved?.autofit).toBe(choice)
			expect(saved?.fontScale).toBeUndefined()
		})
})

describe("a group without a child space", () => {
	it("moved, undone, another shape edited: the save is written with the group where it was", async () => {
		const d = await open(deck())
		const own = shapeIn(d, GROUP).xfrm as Xfrm

		expect(own.chX).toBeUndefined()
		await command(d, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: first(d), id: GROUP },
			xfrm: { x: 5000, y: 3000, cx: 4000, cy: 2000, rot: 0, flipH: false, flipV: false }
		})
		expect(await d.undo()).toMatchObject({ ok: true })
		await command(d, { family: "shape", kind: "setProps", target: { slide: first(d), id: BOX }, props: { fill: "none" } })
		expect(shapeIn(await open(await written(d)), GROUP).xfrm).toMatchObject({ x: own.x, y: own.y, cx: own.cx, cy: own.cy })
	})

	type Box = Pick<Xfrm, "x" | "y" | "cx" | "cy">

	// The group's members where the slide shows them, in the session and in the deck a save of it writes.
	const members = (d: Drive, id: number): Box[] => {
		const group = shapeIn(d, id)

		return (group.children ?? []).map(child => {
			const { x, y, cx, cy } = shownThrough([group.xfrm as Xfrm], child.xfrm as Xfrm)

			return { x, y, cx, cy }
		})
	}
	const showsMembers = async (d: Drive, id: number, boxes: readonly unknown[]): Promise<void> => {
		expect(members(d, id)).toEqual(boxes)
		expect(members(await open(await written(d)), id)).toEqual(boxes)
	}
	const SOURCE: readonly Box[] = [
		{ x: 1000, y: 1000, cx: 1000, cy: 1000 },
		{ x: 2000, y: 1000, cx: 1000, cy: 1000 }
	]
	const newest = (d: Drive): number => d.session.deck.nodes.get(first(d))?.shapes.at(-1)?.id ?? 0

	for (const scale of ["maximize", "ensureFit"] as const)
		it(`its members scale with the slide size (${scale}), and go back with the undo`, async () => {
			const d = await open(deck())
			const from = d.session.deck.size
			const to = { cx: 6_858_000, cy: 9_906_000 }
			const s = (scale === "maximize" ? Math.max : Math.min)(to.cx / from.cx, to.cy / from.cy)
			const near = (value: number): unknown => expect.closeTo(value, -1)
			const scaled = SOURCE.map(box => ({
				x: near((to.cx - from.cx * s) / 2 + box.x * s),
				y: near((to.cy - from.cy * s) / 2 + box.y * s),
				cx: near(box.cx * s),
				cy: near(box.cy * s)
			}))

			await command(d, slideSizeOp(to, scale))
			await showsMembers(d, GROUP, scaled)
			expect(await d.undo()).toMatchObject({ ok: true })
			await showsMembers(d, GROUP, SOURCE)
		})

	const pasted = async (d: Drive, id: number): Promise<number> => {
		const made = await clip(d.context, { kind: "shapes", slide: first(d), shapes: [id] })

		if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")

		// A shape already where the copy would go: the paste moves it one step.
		const boxes = made.clip.boxes.flatMap(box => (box === undefined ? [] : [box]))
		const op = pasteShapesOp(made.clip, { slide: first(d), boxes, sameDeck: true, format: "pptx" })

		if (typeof op === "string") throw new Error(op)

		await command(d, op)

		return newest(d)
	}
	const by = (boxes: readonly Box[], offset: number): Box[] => boxes.map(box => ({ ...box, x: box.x + offset, y: box.y + offset }))

	it("its members go with a duplicate and with a pasted copy", async () => {
		const d = await open(deck())

		await command(d, { family: "shape", kind: "duplicate", slide: first(d), shapes: [GROUP], dx: 5000, dy: 5000 })
		await showsMembers(d, newest(d), by(SOURCE, 5000))
		await showsMembers(d, await pasted(d, GROUP), by(SOURCE, PASTE_STEP))
		expect(members(d, GROUP)).toEqual(SOURCE)
	})

	it("in a scaled group, copied out of it: its members stay the size they show", async () => {
		// Group 20 shows its child space at half its size.
		const outer =
			'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="Outer"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000" cy="5000"/><a:chOff x="0" y="0"/><a:chExt cx="10000" cy="10000"/></a:xfrm></p:grpSpPr>' +
			`${GROUP_XML}</p:grpSp>`
		const d = await open(buildPptx({ slides: [{ shapes: outer }] }))
		const half = SOURCE.map(({ x, y, cx, cy }) => ({ x: x / 2, y: y / 2, cx: cx / 2, cy: cy / 2 }))

		await showsMembers(d, await pasted(d, GROUP), by(half, PASTE_STEP))
	})

	it("a member moved out of its box and undone: every member is back", async () => {
		const d = await open(deck())
		const target = { slide: first(d), id: 12 }

		await command(d, {
			family: "shape",
			kind: "setXfrm",
			target,
			xfrm: { x: 8000, y: 4000, cx: 1000, cy: 1000, rot: 0, flipH: false, flipV: false }
		})
		await showsMembers(d, GROUP, [SOURCE[0], { x: 8000, y: 4000, cx: 1000, cy: 1000 }])
		expect(await d.undo()).toMatchObject({ ok: true })
		await showsMembers(d, GROUP, SOURCE)
	})
})

describe("values that differ still compare as different", () => {
	const value = (shape: Partial<ShapeNode>): unknown => {
		const node = { kind: "slide", shapes: [{ id: 1, name: "", hidden: false, kind: "sp", ...shape }] } as unknown as SlideNode

		return (normalSlide("/ppt/slides/slide1.xml", node, undefined, () => undefined).value["shapes"] as unknown[])[0]
	}
	const text = (bodyPr: TextBody["bodyPr"]): Partial<ShapeNode> => ({ text: { bodyPr, paragraphs: [] } })
	const table = (props: TableCellProps | undefined, bodyPr: TextBody["bodyPr"] = {}): Partial<ShapeNode> => ({
		kind: "frame",
		frame: {
			kind: "table",
			table: {
				grid: [1000],
				rows: [
					{
						h: 400,
						cells: [{ text: { bodyPr, paragraphs: [{ pPr: {}, runs: [] }] }, ...(props === undefined ? {} : { props }) }]
					}
				],
				flags: { firstRow: false, lastRow: false, firstCol: false, lastCol: false, bandRow: false, bandCol: false }
			}
		}
	})
	const box: Xfrm = { x: 1000, y: 2000, cx: 3000, cy: 4000, rot: 0, flipH: false, flipV: false }

	it("a line without a fill keeps its width", () => {
		expect(value({ props: { ln: "none" } })).toEqual(value({ props: { ln: { fill: "none" } } }))
		expect(value({ props: { ln: "none" } })).not.toEqual(value({ props: { ln: { w: 12_700, fill: "none" } } }))
	})

	it("a cell's own property", () => {
		expect(value(table(undefined))).toEqual(value(table({})))
		expect(value(table(undefined))).not.toEqual(value(table({ marL: 0 })))
	})

	it("a cell's text scale", () => {
		expect(value(table({ marL: 0 }, { autofit: "normal" }))).toEqual(value(table({ marL: 0 }, { autofit: "normal", fontScale: 1 })))
		expect(value(table({ marL: 0 }, { autofit: "normal" }))).not.toEqual(
			value(table({ marL: 0 }, { autofit: "normal", fontScale: 0.7 }))
		)
		expect(value(table({ marL: 0 }, { autofit: "shape" }))).not.toEqual(value(table({ marL: 0 }, { autofit: "none" })))
	})

	it("a scale the text shrinks to", () => {
		expect(value(text({ autofit: "normal" }))).toEqual(value(text({ autofit: "normal", fontScale: 1, lineSpacingReduction: 0 })))
		expect(value(text({ autofit: "normal" }))).not.toEqual(value(text({ autofit: "normal", fontScale: 0.7 })))
		expect(value(text({ autofit: "normal" }))).not.toEqual(value(text({ autofit: "normal", lineSpacingReduction: 0.2 })))
		expect(value(text({ autofit: "shape" }))).not.toEqual(value(text({ autofit: "none" })))
	})

	it("a group's child space other than its box, and one on a shape", () => {
		const own = { chX: 1000, chY: 2000, chCx: 3000, chCy: 4000 }

		expect(value({ kind: "grpSp", xfrm: box })).toEqual(value({ kind: "grpSp", xfrm: { ...box, ...own } }))
		expect(value({ kind: "grpSp", xfrm: box })).not.toEqual(value({ kind: "grpSp", xfrm: { ...box, ...own, chX: 0 } }))
		expect(value({ kind: "sp", xfrm: box })).not.toEqual(value({ kind: "sp", xfrm: { ...box, ...own } }))
	})
})
