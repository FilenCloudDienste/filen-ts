import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text as decoded } from "./odpWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { image, png } from "./presentationObjectsFixtures"

// A change of a slide's shapes undone while the save that wrote it uploads: the file that lands has it, the session has
// the shape as it was, from the markup it was read from, and the next save writes that.

type Drive = Awaited<ReturnType<typeof driveSession>>

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const BOX = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const PIXELS = png(20, 10)
const at = (x: number): string => `${xfrm(x, 1_000_000, 900_000, 500_000)}${BOX}`
// What the model does not hold of each: a text's language, a picture's print state, a table's band.
const SHAPES = {
	"a shape": sp(4, "It", undefined, at(1_000_000), body(para("Go"))).replace(
		'name="It"/>',
		`name="It"><a:hlinkClick xmlns:r="${R}" r:id="" action="ppaction://macro?name=Run"/></p:cNvPr>`
	),
	"a picture": `<p:pic><p:nvPicPr><p:cNvPr id="4" name="It"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId10" cstate="print"/><a:srcRect l="10000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${at(1_000_000)}</p:spPr></p:pic>`,
	"a table": `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="It"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="900000" cy="500000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr bandRow="1"/><a:tblGrid><a:gridCol w="900000"/></a:tblGrid><a:tr h="500000"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${para("Cell")}</a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
}
const grouped = (shapes: string): string =>
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="8" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2900000" cy="500000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="2900000" cy="500000"/></a:xfrm></p:grpSpPr>${shapes}${sp(5, "Beside", undefined, at(3_000_000))}</p:grpSp>`

const slideOf = (drive: Drive): SlideRef => drive.session.deck.slides[0] as SlideRef

function named(drive: Drive, name: string): ShapeNode {
	const find = (shapes: readonly ShapeNode[]): ShapeNode | undefined =>
		shapes.flatMap(shape => [shape, ...(shape.children === undefined ? [] : [find(shape.children)])]).find(each => each?.name === name)
	const shape = find((drive.session.deck.nodes.get(slideOf(drive)) as SlideNode).shapes)

	if (shape === undefined) throw new Error(`no ${name}`)

	return shape
}

async function run(drive: Drive, op: DeckOp): Promise<void> {
	expect(await drive.command(op)).toMatchObject({ ok: true })
}

const move = (drive: Drive, name: string, x: number): Promise<void> => {
	const shape = named(drive, name)

	return run(drive, {
		family: "shape",
		kind: "setXfrm",
		target: { slide: slideOf(drive), id: shape.id },
		xfrm: { ...(shape.xfrm as Xfrm), x }
	})
}

// Saves; the first slide as the file holds it, and whether every image it names is there.
async function saved(drive: Drive): Promise<string> {
	const { result, bytes } = await drive.save()

	expect(result).toMatchObject({ kind: "written" })

	const entries = await entriesOf(bytes ?? new Uint8Array())
	const markup = decoded(entries.get("ppt/slides/slide1.xml"))
	const rels = decoded(entries.get("ppt/slides/_rels/slide1.xml.rels"))

	for (const [, id] of markup.matchAll(/r:embed="([^"]*)"/gu)) {
		const relationship = new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*>`, "u").exec(rels)?.[0] ?? ""

		expect(entries.get(`ppt/${/Target="\.\.\/([^"]*)"/u.exec(relationship)?.[1] ?? ""}`)).toEqual(PIXELS)
	}

	return markup
}

type Target = { readonly slide: SlideRef; readonly id: number }

const EDITS: Readonly<Record<string, readonly [of: readonly string[], edit: (target: Target, shape: ShapeNode) => DeckOp]>> = {
	deleted: [Object.keys(SHAPES), ({ slide, id }) => ({ family: "shape", kind: "delete", slide, shapes: [id] })],
	"given another fill": [
		["a shape"],
		target => ({
			family: "shape",
			kind: "setProps",
			target,
			props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
		})
	],
	"given a link for its macro": [
		["a shape"],
		target => ({ family: "shape", kind: "setAction", target, trigger: "click", action: { kind: "url", href: "https://example.org/" } })
	],
	"given another text": [
		["a shape"],
		(target, shape) => ({
			family: "text",
			kind: "setText",
			target,
			body: { ...(shape.text ?? { bodyPr: {} }), paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Edited", rPr: {} }] }] }
		})
	],
	"given another image": [["a picture"], target => ({ family: "picture", kind: "replace", target, image: image(40, 30) })],
	cropped: [["a picture"], target => ({ family: "picture", kind: "crop", target, crop: { l: 0, t: 25_000, r: 0, b: 0 } })]
}

describe("pptx: a shape's change undone while its save uploads", () => {
	for (const [what, [kinds, edit]] of Object.entries(EDITS))
		for (const kind of kinds)
			for (const inGroup of [false, true])
				it(`${kind}${inGroup ? " in a group" : ""} ${what}`, async () => {
					const markup = SHAPES[kind as keyof typeof SHAPES]
					const drive = await driveSession(
						buildPptx({
							slides: [
								{
									shapes: (inGroup ? grouped(markup) : markup) + sp(6, "Other", undefined, at(6_000_000)),
									rels: kind === "a picture" ? [["rId10", "image", "../media/image1.png"]] : []
								}
							],
							defaults: '<Default Extension="png" ContentType="image/png"/>',
							parts: kind === "a picture" ? { "ppt/media/image1.png": { data: PIXELS } } : {}
						}),
						"pptx"
					)

					await viewCapability.render(drive.context, [slideOf(drive)])

					const shape = named(drive, "It")

					await run(drive, edit({ slide: slideOf(drive), id: shape.id }, shape))

					const release = drive.drive.hold()
					const saving = drive.begin()

					await new Promise(resolve => setTimeout(resolve, 50))
					expect(await drive.undo()).toMatchObject({ ok: true })
					release()

					const { result, commit } = await saving

					expect(result).toMatchObject({ kind: "written" })
					await commit()

					expect(await saved(drive)).toContain(markup)
					await move(drive, "Other", 6_100_000)
					expect(await saved(drive)).toContain(markup)
					await move(drive, "It", 1_200_000)
					expect(await saved(drive)).toContain(markup.replace('<a:off x="1000000"', '<a:off x="1200000"'))
					expect(await drive.undo()).toMatchObject({ ok: true })
					expect(await saved(drive)).toContain(markup)
				})
})

describe("pptx: shapes of one id, one brought to the front or grouped", () => {
	for (const [what, during] of [
		["brought to the front", true],
		["brought to the front", false],
		["grouped", true],
		["grouped", false]
	] as const)
		it(`${what}, keep each its own markup when that is undone ${during ? "while its save uploads" : "after its save"}`, async () => {
			const one = sp(4, "One", undefined, at(1_000_000), body(para("First")))
			const two = sp(4, "Two", undefined, at(3_000_000).replace('prst="rect"', 'prst="heart"'), body(para("Second")))
			const drive = await driveSession(
				buildPptx({ slides: [{ shapes: one + two + sp(6, "Other", undefined, at(6_000_000)) }] }),
				"pptx",
				[],
				{ commitWaitMs: 20 }
			)

			await viewCapability.render(drive.context, [slideOf(drive)])

			const slide = slideOf(drive)
			const { id } = named(drive, "One")

			await run(
				drive,
				what === "grouped"
					? { family: "shape", kind: "group", slide, shapes: [id, named(drive, "Other").id] }
					: { family: "shape", kind: "zOrder", slide, shapes: [id], to: "front" }
			)

			const { result, commit } = await drive.begin()

			expect(result).toMatchObject({ kind: "written" })
			if (during) expect(await drive.undo()).toMatchObject({ ok: true })
			await commit()
			if (!during) expect(await drive.undo()).toMatchObject({ ok: true })

			expect(await saved(drive)).toContain(one + two)
			await move(drive, "Two", 3_100_000)
			expect(await saved(drive)).toContain(one + two.replace('x="3000000"', 'x="3100000"'))
		})
})

describe("pptx: shapes of one id, one renamed", () => {
	const markup = (name: string, prst: string, x: number): string =>
		sp(4, name, undefined, at(x).replace('prst="rect"', `prst="${prst}"`), body(para(prst))).replace(
			"<a:prstGeom",
			`<!--${prst}--><a:prstGeom`
		)
	const moved = (shape: string): string => shape.replace(/(<a:off x=")(\d)/u, "$17")

	for (const [names, renamed, to] of [
		[["Same", "Same"], 0, "New"],
		[["Same", "Same"], 1, "New"],
		[["One", "Two"], 0, "Two"],
		[["One", "Two"], 1, "One"],
		[["Same", "Same", "Same"], 1, "New"]
	] as const)
		for (const when of ["saved", "while it uploads", "brought to the front too"])
			it(`${names.join(", ")}: number ${String(renamed + 1)} to ${to}, ${when}; each moved, retyped or deleted alone, and undone`, async () => {
				const shapes = names.map((name, k) => markup(name, ["heart", "star5", "cloud"][k] as string, (k + 1) * 1_000_000))
				const other = sp(6, "Other", undefined, at(6_000_000))
				const drive = await driveSession(buildPptx({ slides: [{ shapes: shapes.join("") + other }] }), "pptx", [], {
					commitWaitMs: 20
				})

				await viewCapability.render(drive.context, [slideOf(drive)])

				const slide = slideOf(drive)
				const ids = (drive.session.deck.nodes.get(slide) as SlideNode).shapes.map(({ id }) => id).slice(0, names.length)
				const rename = (): Promise<void> =>
					run(drive, { family: "shape", kind: "setName", target: { slide, id: ids[renamed] as number }, name: to })
				const now = shapes.map((shape, k) => (k === renamed ? shape.replace(`name="${names[k] ?? ""}"`, `name="${to}"`) : shape))
				const inOrder = [...now]

				if (when === "while it uploads") {
					await move(drive, "Other", 6_100_000)

					const { result, commit } = await drive.begin()

					expect(result).toMatchObject({ kind: "written" })
					await rename()
					await commit()
				} else {
					await rename()

					if (when === "brought to the front too") {
						await run(drive, { family: "shape", kind: "zOrder", slide, shapes: [ids[renamed] as number], to: "front" })
						inOrder.push(...inOrder.splice(renamed, 1))
					}
				}

				const file = await saved(drive)

				for (const shape of inOrder) expect(file).toContain(shape)
				expect(inOrder.map(shape => file.indexOf(shape))).toEqual(inOrder.map(shape => file.indexOf(shape)).sort((a, b) => a - b))

				for (const [k, id] of ids.entries()) {
					const { xfrm: box, text } = (drive.session.deck.nodes.get(slide) as SlideNode).shapes.find(
						shape => shape.id === id
					) as ShapeNode
					const others = now.filter((_, j) => j !== k)
					const edits: readonly (readonly [DeckOp, string])[] = [
						[
							{ family: "shape", kind: "setXfrm", target: { slide, id }, xfrm: { ...(box as Xfrm), x: 7_000_000 } },
							moved(now[k] as string)
						],
						[
							{
								family: "text",
								kind: "setText",
								target: { slide, id },
								body: { bodyPr: {}, ...text, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Typed", rPr: {} }] }] }
							},
							"Typed"
						],
						[{ family: "shape", kind: "delete", slide, shapes: [id] }, ""]
					]

					for (const [op, written] of edits) {
						await run(drive, op)

						const edited = await saved(drive)

						for (const shape of [...others, written]) expect(edited).toContain(shape)
						expect(edited).not.toContain(now[k])
						expect(await drive.undo()).toMatchObject({ ok: true })

						const undone = await saved(drive)

						for (const shape of now) expect(undone).toContain(shape)
					}
				}
			})
})
