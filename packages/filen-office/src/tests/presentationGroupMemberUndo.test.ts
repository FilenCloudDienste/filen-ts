import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// An edit of a group's member undone (the member put back from its markup): the group keeps its box, in the session and
// in the file.

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const MACRO = `<a:hlinkClick xmlns:r="${R}" r:id="" action="ppaction://macro?name=Run"/>`
const BOX = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const A = sp(4, "A", undefined, `${xfrm(1_000_000, 1_000_000, 900_000, 500_000)}${BOX}`, body(para("Go"))).replace(
	'<p:cNvPr id="4" name="A"/>',
	`<p:cNvPr id="4" name="A">${MACRO}</p:cNvPr>`
)
const B = sp(5, "B", undefined, `${xfrm(3_000_000, 2_000_000, 900_000, 500_000)}${BOX}`)
const OTHER = sp(6, "Other", undefined, `${xfrm(200_000, 200_000, 300_000, 100_000)}${BOX}`)
const grouped = (id: number, box: string, shapes: string): string =>
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="G${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>${box}</a:xfrm></p:grpSpPr>${shapes}</p:grpSp>`
const FITS = '<a:chOff x="1000000" y="1000000"/><a:chExt cx="2900000" cy="1500000"/>'

const GROUPS: Readonly<Record<string, string>> = {
	"its members' bounds": grouped(2, `<a:off x="1000000" y="1000000"/><a:ext cx="2900000" cy="1500000"/>${FITS}`, A + B),
	"a scaled box": grouped(2, `<a:off x="500000" y="4000000"/><a:ext cx="1450000" cy="750000"/>${FITS}`, A + B),
	"a box larger than its members": grouped(
		2,
		'<a:off x="900000" y="900000"/><a:ext cx="4000000" cy="2000000"/><a:chOff x="900000" y="900000"/><a:chExt cx="4000000" cy="2000000"/>',
		A + B
	),
	"a box in another group": grouped(
		3,
		`<a:off x="1000000" y="1000000"/><a:ext cx="2900000" cy="1500000"/>${FITS}`,
		grouped(
			2,
			'<a:off x="1000000" y="1000000"/><a:ext cx="900000" cy="500000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="900000" cy="500000"/>',
			A
		) + B
	)
}

type Target = { readonly slide: SlideRef; readonly id: number }

const EDITS: Readonly<Record<string, (target: Target) => DeckOp>> = {
	"its macro taken off": target => ({ family: "shape", kind: "setAction", target, trigger: "click", action: undefined }),
	"a link for its macro": target => ({
		family: "shape",
		kind: "setAction",
		target,
		trigger: "click",
		action: { kind: "url", href: "https://example.org/" }
	}),
	"a fill": target => ({
		family: "shape",
		kind: "setProps",
		target,
		props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
	})
}

const boxesIn = (shapes: readonly ShapeNode[]): [string, Xfrm | undefined][] =>
	shapes.flatMap(shape => [[shape.name, shape.xfrm] as [string, Xfrm | undefined], ...boxesIn(shape.children ?? [])])
const named = (shapes: readonly ShapeNode[], name: string): ShapeNode | undefined =>
	shapes
		.flatMap(shape => [shape, ...(shape.children === undefined ? [] : [named(shape.children, name)])])
		.find(each => each?.name === name)

for (const [box, group] of Object.entries(GROUPS))
	describe(`pptx: a member of a group with ${box}`, () => {
		for (const [what, edit] of Object.entries(EDITS))
			for (const save of [false, true])
				it(`${what}, ${save ? "saved, " : ""}undone`, async () => {
					const drive = await driveSession(buildPptx({ slides: [{ shapes: group + OTHER }] }), "pptx")
					const slide = drive.session.deck.slides[0] as SlideRef

					await viewCapability.render(drive.context, [slide])

					const shapes = (): readonly ShapeNode[] => (drive.session.deck.nodes.get(slide) as SlideNode).shapes
					const groups = async (bytes: Uint8Array | undefined): Promise<string[]> =>
						[
							...decoded((await entriesOf(bytes ?? new Uint8Array())).get("ppt/slides/slide1.xml")).matchAll(
								/<p:grpSpPr>.*?<\/p:grpSpPr>/gu
							)
						].map(match => match[0])
					const before = boxesIn(shapes())

					expect(await drive.command(edit({ slide, id: named(shapes(), "A")?.id ?? 0 }))).toMatchObject({ ok: true })
					if (save) expect((await drive.save()).result).toMatchObject({ kind: "written" })
					expect(await drive.undo()).toMatchObject({ ok: true })
					expect(boxesIn(shapes())).toEqual(before)

					const other = named(shapes(), "Other") as ShapeNode

					expect(
						await drive.command({
							family: "shape",
							kind: "setXfrm",
							target: { slide, id: other.id },
							xfrm: { ...(other.xfrm as Xfrm), x: 360_000 }
						})
					).toMatchObject({ ok: true })

					const saved = await drive.save()

					expect(saved.result).toMatchObject({ kind: "written" })
					expect(decoded((await entriesOf(saved.bytes ?? new Uint8Array())).get("ppt/slides/slide1.xml"))).toContain(A)
					expect(await groups(saved.bytes)).toEqual([...group.matchAll(/<p:grpSpPr>.*?<\/p:grpSpPr>/gu)].map(match => match[0]))
				})
	})
