import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import { bodyEquation, latexEquation } from "../core/presentation/math"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"

// A group made in the session, saved and duplicated: its members' elements are found again in the file written, also a
// box with an equation (kept in an mc:AlternateContent, both of whose branches hold the shape).

type Drive = Awaited<ReturnType<typeof driveSession>>

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const A14 = "http://schemas.microsoft.com/office/drawing/2010/main"
const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"

const box = (id: number, name: string, paragraph = `<a:p><a:r><a:rPr lang="en-GB"/><a:t>${name}</a:t></a:r></a:p>`): string =>
	sp(
		id,
		name,
		undefined,
		`${xfrm(id * 400_000, 200_000, 300_000, 100_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
		body(paragraph)
	)
const equationBox = (id: number, name: string): string =>
	`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:a14="${A14}" Requires="a14">${box(
		id,
		name,
		`<a:p><a14:m><m:oMath xmlns:m="${MATH}"><m:r><m:t>x</m:t></m:r></m:oMath></a14:m></a:p>`
	)}</mc:Choice><mc:Fallback>${box(id, name)}</mc:Fallback></mc:AlternateContent>`

async function open(bytes = buildPptx({ slides: [{ shapes: equationBox(2, "Equation") + box(3, "Box") }] })): Promise<Drive> {
	const drive = await driveSession(bytes, "pptx")

	await viewCapability.render(drive.context, drive.session.deck.slides)

	return drive
}

const slide = (drive: Drive): SlideRef => drive.session.deck.slides[0] as SlideRef
const shapes = (drive: Drive): readonly ShapeNode[] => (drive.session.deck.nodes.get(slide(drive)) as SlideNode).shapes
const named = (list: readonly ShapeNode[], name: string): ShapeNode => list.find(shape => shape.name === name) as ShapeNode

async function run(drive: Drive, op: DeckOp): Promise<void> {
	expect(await drive.command(op)).toMatchObject({ ok: true })
}

const group = (drive: Drive): Promise<void> =>
	run(drive, {
		family: "shape",
		kind: "group",
		slide: slide(drive),
		shapes: ["Equation", "Box"].map(name => named(shapes(drive), name).id),
		name: "Group"
	})
const duplicate = (drive: Drive, shape: ShapeNode): Promise<void> =>
	run(drive, { family: "shape", kind: "duplicate", slide: slide(drive), shapes: [shape.id], dx: 36_000, dy: 0 })

// Each shape as its name, with "=" for an equation, a group with its members.
const told = (list: readonly ShapeNode[]): unknown[] =>
	list.map(({ name, text, children }) => [
		text !== undefined && bodyEquation(text) !== undefined ? `${name}=` : name,
		...(children === undefined ? [] : [told(children)])
	])

const GROUP = ["Group", [["Equation="], ["Box"]]]

// Saves, and checks what the file reads as and how many equations it holds in a Choice.
async function saved(drive: Drive, expected: readonly unknown[], equations: number): Promise<void> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })
	expect(told(shapes(drive))).toEqual(expected)
	expect(told(shapes(await open(bytes)))).toEqual(expected)

	const markup = decoded((await entriesOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

	expect(markup.match(/<mc:Choice /gu)).toHaveLength(equations)
	expect(markup.match(/<a14:m[ >]/gu)).toHaveLength(equations)
}

describe("pptx: a group made in the session, saved", () => {
	it("is duplicated with an equation in it, and its copy after another save", async () => {
		const drive = await open()

		await group(drive)
		await saved(drive, [GROUP], 1)
		await duplicate(drive, named(shapes(drive), "Group"))
		await saved(drive, [GROUP, GROUP], 2)
		await duplicate(drive, shapes(drive)[1] as ShapeNode)
		await saved(drive, [GROUP, GROUP, GROUP], 3)
	})

	it("has an equation in it duplicated", async () => {
		const drive = await open()

		await group(drive)
		await saved(drive, [GROUP], 1)
		await duplicate(drive, named(named(shapes(drive), "Group").children ?? [], "Equation"))
		await saved(drive, [["Group", [["Equation="], ["Box"], ["Equation="]]]], 2)
	})

	it("is duplicated when the equation was put into a box of the file", async () => {
		const drive = await open(buildPptx({ slides: [{ shapes: box(2, "Equation") + box(3, "Box") }] }))
		const made = latexEquation("x^2", false)

		if (!made.ok) throw new Error("equation")

		const at = named(shapes(drive), "Equation")

		await run(drive, {
			family: "text",
			kind: "setText",
			target: { slide: slide(drive), id: at.id },
			body: { bodyPr: at.text?.bodyPr ?? {}, paragraphs: [{ pPr: {}, runs: [made.run] }] }
		})
		await group(drive)
		await saved(drive, [GROUP], 1)
		await duplicate(drive, named(shapes(drive), "Group"))
		await saved(drive, [GROUP, GROUP], 2)
	})

	it("is duplicated when the file gives two shapes one id", async () => {
		const drive = await open(buildPptx({ slides: [{ shapes: box(2, "First") + box(2, "Second") + box(3, "Box") }] }))

		await run(drive, {
			family: "shape",
			kind: "group",
			slide: slide(drive),
			shapes: ["Second", "Box"].map(name => named(shapes(drive), name).id),
			name: "Group"
		})
		expect((await drive.save()).result).toMatchObject({ kind: "written" })
		await duplicate(drive, named(shapes(drive), "Group"))

		const { result, bytes } = await drive.save()
		const expected = [["First"], ["Group", [["Second"], ["Box"]]], ["Group", [["Second"], ["Box"]]]]

		expect(result).toMatchObject({ kind: "written" })
		expect(told(shapes(drive))).toEqual(expected)
		expect(told(shapes(await open(bytes)))).toEqual(expected)
	})
})
