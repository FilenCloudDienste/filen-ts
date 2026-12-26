import { strFromU8 } from "fflate"
import { describe, expect, it, vi } from "vitest"
import * as reader from "../core/pptx/read/slide"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

vi.mock(import("../core/pptx/read/slide"), { spy: true })

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const GROUPS = 12

// Groups kept inside mc:AlternateContent (ids 10, 20, …), each with one member (its id one more).
function groups(): string {
	return Array.from({ length: GROUPS }, (_, k) => {
		const id = (k + 1) * 10
		const box = '<a:off x="200000" y="200000"/><a:ext cx="900000" cy="900000"/>'
		const group =
			`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
			`<p:grpSpPr><a:xfrm>${box}<a:chOff x="200000" y="200000"/><a:chExt cx="900000" cy="900000"/></a:xfrm></p:grpSpPr>` +
			`${sp(id + 1, "Member", undefined, xfrm(200_000, 200_000, 900_000, 900_000), body(para("Member")))}</p:grpSp>`

		return `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14">${group}</mc:Choice><mc:Fallback>${group}</mc:Fallback></mc:AlternateContent>`
	}).join("")
}

describe("many groups kept inside mc:AlternateContent, copied together", () => {
	it("read their slide once, each with its members as the deck shows them", async () => {
		const d = await driveSession(buildPptx({ slides: [{ shapes: groups() }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		// The first and the last group's members, no save wrote.
		for (const id of [11, GROUPS * 10 + 1])
			expect(
				await d.command({ family: "shape", kind: "setName", target: { slide, id }, name: `Changed ${String(id)}` })
			).toMatchObject({
				ok: true
			})

		const { shapes } = d.session.deck.nodes.get(slide) as SlideNode

		expect(shapes.map(({ lock }: ShapeNode) => lock)).toEqual(Array.from({ length: GROUPS }, () => "alternateContent"))
		vi.mocked(reader.readSlidePart).mockClear()

		const made = await clip(d.context, { kind: "shapes", slide, shapes: shapes.map(({ id }) => id) })

		if (!made.ok || made.clip.kind !== "shapes") throw new Error(`clip: ${JSON.stringify(made)}`)

		const names = made.clip.shapes.map(shape => {
			if (!("raw" in shape) || shape.raw === undefined) throw new Error("no markup")

			return /name="((?:Changed|Member)[^"]*)"/u.exec(strFromU8(shape.raw))?.[1]
		})

		expect(names).toEqual(
			Array.from({ length: GROUPS }, (_, k) =>
				k === 0 ? "Changed 11" : k === GROUPS - 1 ? `Changed ${String(GROUPS * 10 + 1)}` : "Member"
			)
		)
		expect(reader.readSlidePart).toHaveBeenCalledTimes(1)
	})
})
