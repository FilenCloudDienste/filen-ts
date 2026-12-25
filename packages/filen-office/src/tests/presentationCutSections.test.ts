import { describe, expect, it } from "vitest"
import { pasteSlidesOps } from "../core/presentation/edit/clip"
import type { Section, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// A slide cut and pasted elsewhere joins the section of the slide before it, in the deck as in the file a save writes:
// the saves after it find the sections the file has.

type Drive = Awaited<ReturnType<typeof driveSession>>

const P14 = 'xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"'
const SP = sp(
	2,
	"Box",
	undefined,
	`${xfrm(200000, 200000, 300000, 100000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
	body(para("Go"))
)

function section(name: string, digit: string, ids: readonly number[]): string {
	return `<p14:section name="${name}" id="{${digit.repeat(8)}-1111-1111-1111-111111111111}"><p14:sldIdLst>${ids.map(id => `<p14:sldId id="${String(id)}"/>`).join("")}</p14:sldIdLst></p14:section>`
}

async function open(bytes: Uint8Array): Promise<Drive> {
	const d = await driveSession(bytes, "pptx")

	await viewCapability.render(d.context, d.session.deck.slides)

	return d
}

function deck(sections: string): Uint8Array {
	return buildPptx({
		slides: [{ shapes: SP }, { shapes: SP }, { shapes: SP }, { shapes: SP }],
		presentation: `<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst ${P14}>${sections}</p14:sectionLst></p:ext></p:extLst>`
	})
}

const TWO = section("A", "1", [256, 257]) + section("B", "2", [258, 259])

// Each section's slides by their places in the deck.
function places(d: Drive): number[][] {
	return d.session.deck.sections.map((each: Section) => each.slides.map(ref => d.session.deck.slides.indexOf(ref)))
}

async function nudge(d: Drive): Promise<void> {
	const slide = d.session.deck.slides[0] as SlideRef
	const shape = (d.session.deck.nodes.get(slide) as SlideNode).shapes[0]
	const box = shape?.xfrm as Xfrm

	expect(
		(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: shape?.id ?? 0 }, xfrm: { ...box, x: box.x + 36_000 } }))
			.ok
	).toBe(true)
}

async function cut(d: Drive, from: number, after: number): Promise<void> {
	const slide = d.session.deck.slides[from] as SlideRef
	const taken = await clip(d.context, { kind: "slides", slides: [slide], cut: true })

	if (!taken.ok || taken.clip.kind !== "slides") throw new Error(JSON.stringify(taken))

	expect((await d.command({ family: "slide", kind: "delete", slides: [slide] })).ok).toBe(true)

	const ops = pasteSlidesOps(taken.clip, d.session.deck.slides, after, true)

	if (typeof ops === "string") throw new Error(ops)

	for (const op of ops) expect((await d.command(op)).ok).toBe(true)
}

async function written(d: Drive): Promise<Drive> {
	const saved = await d.save()

	expect(saved.result).toMatchObject({ kind: "written" })

	return open(saved.bytes ?? new Uint8Array())
}

describe("a slide cut and pasted in a deck with sections", () => {
	for (const [from, after, expected] of [
		[0, 2, [[0], [1, 2, 3]]],
		[3, -1, [[0, 1, 2], [3]]],
		[1, 1, [[0], [1, 2, 3]]]
	] as const)
		it(`slide ${String(from + 1)} after place ${String(after + 1)}`, async () => {
			const d = await open(deck(TWO))

			await cut(d, from, after)
			expect(places(d)).toEqual(expected)
			expect(places(await written(d))).toEqual(expected)

			// The save after it finds the sections the file has.
			await nudge(d)
			expect(places(await written(d))).toEqual(expected)

			for (let k = 0; k < 3; k++) expect((await d.undo()).ok).toBe(true)

			expect(places(d)).toEqual([
				[0, 1],
				[2, 3]
			])
			expect(places(await written(d))).toEqual([
				[0, 1],
				[2, 3]
			])

			for (let k = 0; k < 3; k++) expect((await d.redo()).ok).toBe(true)

			expect(places(d)).toEqual(expected)
			expect(places(await written(d))).toEqual(expected)
		})

	it("puts a slide no section lists back into none on an undo", async () => {
		const d = await open(deck(section("A", "1", [256, 257]) + section("B", "2", [259])))
		const before = places(d)

		expect((await d.command({ family: "slide", kind: "delete", slides: [d.session.deck.slides[2] as SlideRef] })).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)
		expect(places(d)).toEqual(before)
	})
})
