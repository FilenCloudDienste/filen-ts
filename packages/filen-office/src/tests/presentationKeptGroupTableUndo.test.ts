import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { driveSession } from "./odpWriteDrive"
import { buildPptx } from "./pptxFixtures"
import { tableFrame } from "./presentationObjectsFixtures"

// A table in a group kept inside mc:AlternateContent: the undo of an edit of one edited already puts its frame back into
// the group, which takes no other new member.

const GROUP =
	'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="5000000"/>' +
	`<a:chOff x="0" y="0"/><a:chExt cx="5000000" cy="5000000"/></a:xfrm></p:grpSpPr>${tableFrame(7, [
		["a", "b"],
		["c", "d"]
	])}</p:grpSp>`

describe("a table in a group kept inside mc:AlternateContent", () => {
	it("is put back by each undo of several edits, and saved", async () => {
		const d = await driveSession(
			buildPptx({
				slides: [
					{
						shapes:
							'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
							`<mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">${GROUP}</mc:Choice><mc:Fallback>${GROUP}</mc:Fallback></mc:AlternateContent>`
					}
				]
			}),
			"pptx"
		)
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		const group = (): ShapeNode | undefined => (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(({ id }) => id === 6)
		const fill = (rgb: string): DeckOp => ({
			family: "table",
			kind: "setCellProps",
			target: { slide, id: 7 },
			range: { row: 0, col: 0, rows: 1, cols: 1 },
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb } } }
		})
		const fills = async (): Promise<string[]> => {
			const out = await d.save()

			if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out.result)}`)

			return ["010203", "040506"].filter(rgb =>
				strFromU8(unzipSync(out.bytes as Uint8Array)["ppt/slides/slide1.xml"] as Uint8Array).includes(rgb)
			)
		}

		expect(group()?.lock).toBe("alternateContent")
		expect(await d.command(fill("010203"))).toMatchObject({ ok: true })
		expect(await d.command(fill("040506"))).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(group()?.children?.map(({ id }) => id)).toEqual([7])
		expect(await fills()).toEqual(["010203"])
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(await fills()).toEqual(["040506"])
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(group()?.children?.map(({ id }) => id)).toEqual([7])
		expect(await fills()).toEqual([])
	})
})
