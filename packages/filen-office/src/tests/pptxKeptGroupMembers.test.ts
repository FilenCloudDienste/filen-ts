import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, TextBody, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// The members of a group in mc:AlternateContent: those of the branch PowerPoint shows are edited like any group's and
// written where they were read from; those of a Fallback under a Choice we do not read are locked with the group.

type Drive = Awaited<ReturnType<typeof driveSession>>

const at = (x: number): string => `${xfrm(x, 0, 900_000, 500_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
const member = (id: number, name: string, x: number): string =>
	sp(id, name, undefined, at(x), body(para(name))).replace(
		`name="${name}"/>`,
		`name="${name}"><a:extLst><a:ext uri="{X}"/></a:extLst></p:cNvPr>`
	)
const ONE = member(11, "One", 0)
const TWO = member(12, "Two", 1_000_000)
const GROUP = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="1900000" cy="500000"/><a:chOff x="0" y="0"/><a:chExt cx="1900000" cy="500000"/></a:xfrm></p:grpSpPr>${ONE}${TWO}</p:grpSp>`
const wrapped = (branches: string): string =>
	`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">${branches}</mc:AlternateContent>`
const FALLBACK = `<mc:Fallback>${GROUP}</mc:Fallback>`
const KEPT: Readonly<Record<string, string>> = {
	"a Choice we read": wrapped(
		`<mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">${GROUP}</mc:Choice>${FALLBACK}`
	),
	"a Fallback alone": wrapped(FALLBACK)
}
const UNREAD = wrapped(`<mc:Choice xmlns:v="urn:unknown" Requires="v">${sp(20, "Frame", undefined, at(0))}</mc:Choice>${FALLBACK}`)

async function opened(shapes: string): Promise<{ readonly drive: Drive; readonly slide: SlideRef }> {
	const drive = await driveSession(buildPptx({ slides: [{ shapes: shapes + sp(30, "Other", undefined, at(6_000_000)) }] }), "pptx")
	const slide = drive.session.deck.slides[0] as SlideRef

	await viewCapability.render(drive.context, [slide])

	return { drive, slide }
}

function named(drive: Drive, slide: SlideRef, name: string): ShapeNode {
	const all = (shapes: readonly ShapeNode[]): ShapeNode[] => shapes.flatMap(shape => [shape, ...all(shape.children ?? [])])
	const shape = all((drive.session.deck.nodes.get(slide) as SlideNode).shapes).find(each => each.name === name)

	if (shape === undefined) throw new Error(`no ${name}`)

	return shape
}

async function saved(drive: Drive): Promise<string> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	// (Markup put back declares the prefixes that were in scope where it stood.)
	return decoded((await entriesOf(bytes ?? new Uint8Array())).get("ppt/slides/slide1.xml")).replace(
		/<p:sp(?: xmlns:\w+="[^"]*")+>/gu,
		"<p:sp>"
	)
}

const run = (drive: Drive, op: DeckOp): Promise<unknown> => drive.command(op)
const OK = { ok: true }

const EDITS: Readonly<Record<string, readonly [op: (slide: SlideRef, shape: ShapeNode) => DeckOp, written: string]>> = {
	moved: [
		(slide, shape) => ({
			family: "shape",
			kind: "setXfrm",
			target: { slide, id: shape.id },
			xfrm: { ...(shape.xfrm as Xfrm), x: 77_000 }
		}),
		'<a:off x="77000"'
	],
	renamed: [(slide, { id }) => ({ family: "shape", kind: "setName", target: { slide, id }, name: "New" }), 'name="New"'],
	retyped: [
		(slide, { id, text }) => ({
			family: "text",
			kind: "setText",
			target: { slide, id },
			body: { ...(text as TextBody), paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Typed", rPr: {} }] }] }
		}),
		"<a:t>Typed</a:t>"
	],
	"given a line": [
		(slide, { id }) => ({
			family: "shape",
			kind: "setProps",
			target: { slide, id },
			props: { ln: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } } }
		}),
		'<a:srgbClr val="FF0000"'
	]
}

describe("pptx: a member of a group in mc:AlternateContent", () => {
	for (const [branch, shapes] of Object.entries(KEPT))
		for (const [what, [edit, written]] of Object.entries(EDITS))
			it(`${branch}: ${what}, saved, undone, saved, edited again with another shape and undone`, async () => {
				const { drive, slide } = await opened(shapes)
				const other = named(drive, slide, "Other")
				const shown = (markup: string): string => markup.slice(0, markup.indexOf("</p:grpSp>"))

				expect(await run(drive, edit(slide, named(drive, slide, "Two")))).toMatchObject(OK)

				const first = await saved(drive)

				expect(shown(first)).toContain(written)
				expect(shown(first)).toContain(ONE)
				expect(await drive.undo()).toMatchObject(OK)
				expect(await saved(drive)).toContain(shapes)

				// A shape more on the slide: its tree is written whole.
				expect(await run(drive, edit(slide, named(drive, slide, "One")))).toMatchObject(OK)
				expect(
					await run(drive, { family: "shape", kind: "duplicate", slide, shapes: [other.id], dx: 9000, dy: 9000 })
				).toMatchObject(OK)

				const second = await saved(drive)

				expect(shown(second)).toContain(written)
				expect(shown(second)).toContain(TWO)
				expect(second.match(/name="Other/gu)).toHaveLength(2)
				expect(await drive.undo()).toMatchObject(OK)
				expect(await drive.undo()).toMatchObject(OK)
				expect(await saved(drive)).toContain(shapes)
			})

	for (const [branch, shapes] of Object.entries(KEPT))
		it(`${branch}: retyped in a group put back after a save, saved`, async () => {
			const { drive, slide } = await opened(shapes)

			expect(await run(drive, { family: "shape", kind: "delete", slide, shapes: [named(drive, slide, "G").id] })).toMatchObject(OK)
			await saved(drive)
			expect(await drive.undo()).toMatchObject(OK)
			expect(await run(drive, (EDITS["retyped"] as (typeof EDITS)[string])[0](slide, named(drive, slide, "Two")))).toMatchObject(OK)

			const file = await saved(drive)

			expect(file).toContain("<a:t>Typed</a:t>")
			expect(file).toContain(ONE)
		})

	it("keeps its box when its group, whose id it repeats, moves", async () => {
		const inner = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="Inner"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="900000" cy="500000"/><a:chOff x="0" y="0"/><a:chExt cx="900000" cy="500000"/></a:xfrm></p:grpSpPr>${ONE}</p:grpSp>`
		const { drive, slide } = await opened((KEPT["a Choice we read"] as string).replaceAll(ONE, inner))
		const { id, xfrm: box } = named(drive, slide, "G")

		expect(
			await run(drive, { family: "shape", kind: "setXfrm", target: { slide, id }, xfrm: { ...(box as Xfrm), x: 2_000_000 } })
		).toMatchObject(OK)

		const file = await saved(drive)

		expect(file.split(inner)).toHaveLength(3)
		expect(file.match(/<a:off x="2000000" y="1000000"/gu)).toHaveLength(2)
	})

	it("stays in its group as it is", async () => {
		const { drive, slide } = await opened(KEPT["a Choice we read"] as string)
		const ids = ["One", "Two"].map(name => named(drive, slide, name).id)

		for (const op of [
			{ family: "shape", kind: "delete", slide, shapes: [ids[0] as number] },
			{ family: "shape", kind: "duplicate", slide, shapes: [ids[0] as number], dx: 9, dy: 9 },
			{ family: "shape", kind: "zOrder", slide, shapes: [ids[0] as number], to: "front" },
			{ family: "shape", kind: "group", slide, shapes: ids }
		] satisfies DeckOp[])
			expect(await run(drive, op)).toMatchObject({ ok: false, refusal: "locked" })
	})

	it("is locked in a Fallback under a Choice we do not read", async () => {
		const { drive, slide } = await opened(UNREAD)

		for (const [edit] of Object.values(EDITS))
			expect(await run(drive, edit(slide, named(drive, slide, "Two")))).toMatchObject({ ok: false, refusal: "locked" })
	})
})
