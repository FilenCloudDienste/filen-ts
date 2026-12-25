import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// A group and one of its members both changed before a save: the group written anew holds the member as changed.

const BOX = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const FRAME =
	'<a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="900000" cy="500000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="900000" cy="500000"/></a:xfrm>'
const grouped = (id: number, name: string, shapes: string): string =>
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${FRAME}</p:grpSpPr>${shapes}</p:grpSp>`
const MEMBER = sp(4, "Member", undefined, `${xfrm(1_000_000, 1_000_000, 900_000, 500_000)}${BOX}`, body(para("Go")))

type Target = { readonly slide: SlideRef; readonly id: number }

const GROUP_EDITS: Readonly<Record<string, readonly [edit: (target: Target, shape: ShapeNode) => DeckOp, written: string]>> = {
	hidden: [({ slide, id }) => ({ family: "shape", kind: "setHidden", slide, shapes: [id], hidden: true }), 'name="Group" hidden="1"'],
	described: [target => ({ family: "shape", kind: "setAlt", target, alt: { descr: "Said" } }), 'descr="Said"'],
	renamed: [target => ({ family: "shape", kind: "setName", target, name: "Renamed" }), 'name="Renamed"'],
	moved: [
		(target, shape) => ({ family: "shape", kind: "setXfrm", target, xfrm: { ...(shape.xfrm as Xfrm), x: 2_000_000 } }),
		'<a:off x="2000000" y="1000000"/>'
	]
}
const MEMBER_EDITS: Readonly<Record<string, readonly [edit: (target: Target, shape: ShapeNode) => DeckOp, written: string]>> = {
	"its text": [
		(target, shape) => ({
			family: "text",
			kind: "setText",
			target,
			body: { ...(shape.text ?? { bodyPr: {} }), paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Edited", rPr: {} }] }] }
		}),
		"<a:t>Edited</a:t>"
	],
	"its fill": [
		target => ({
			family: "shape",
			kind: "setProps",
			target,
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
		}),
		'<a:srgbClr val="FF0000"/>'
	]
}

const find = (shapes: readonly ShapeNode[], name: string): ShapeNode | undefined =>
	shapes
		.flatMap(shape => [shape, ...(shape.children === undefined ? [] : [find(shape.children, name)])])
		.find(each => each?.name === name)

describe("pptx: a group and its member changed in one save", () => {
	for (const [where, shapes] of [
		["", grouped(2, "Group", MEMBER)],
		[" of a group in it", grouped(2, "Group", grouped(3, "Inner", MEMBER))]
	] as const)
		for (const [how, [group, groupWritten]] of Object.entries(GROUP_EDITS))
			for (const [what, [member, memberWritten]] of Object.entries(MEMBER_EDITS))
				for (const memberFirst of [false, true])
					it(`${how}, ${what}${where} ${memberFirst ? "before" : "after"}`, async () => {
						const drive = await driveSession(buildPptx({ slides: [{ shapes }] }), "pptx")
						const slide = drive.session.deck.slides[0] as SlideRef

						await viewCapability.render(drive.context, [slide])

						const run = async (name: string, edit: (target: Target, shape: ShapeNode) => DeckOp): Promise<void> => {
							const shape = find((drive.session.deck.nodes.get(slide) as SlideNode).shapes, name) as ShapeNode

							expect(await drive.command(edit({ slide, id: shape.id }, shape))).toMatchObject({ ok: true })
						}

						if (memberFirst) await run("Member", member)
						await run("Group", group)
						if (!memberFirst) await run("Member", member)

						const saved = await drive.save()

						expect(saved.result).toMatchObject({ kind: "written" })

						const markup = decoded((await entriesOf(saved.bytes ?? new Uint8Array())).get("ppt/slides/slide1.xml"))

						expect(markup).toContain(groupWritten)
						expect(markup).toContain(memberWritten)
						expect(markup.match(/<p:sp>/gu)).toHaveLength(1)
						expect((await drive.save()).result.kind).toBe("unchanged")
					})
})
