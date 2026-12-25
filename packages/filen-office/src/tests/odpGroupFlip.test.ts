import { describe, expect, it } from "vitest"
import { canonicalBox, groupAffine, placed, type Affine } from "../core/odp/write/emit/shape"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { insertPictureOp, insertTableOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, TableModel, Xfrm } from "../core/presentation/model"
import { mediaCapability } from "../dom/presentation/engine/media"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { image, png as pngOf } from "./presentationObjectsFixtures"
import { encodePng } from "./oracles/presentation/pixel"
import { driveSession } from "./odpWriteDrive"
import { freshFromPptx } from "./odpWriteFreshFixtures"
import { buildPptx } from "./pptxFixtures"
import { entriesOf, odpApplier, openOdpDeck, saveDeck, slideAt, text } from "./odpWriteFixtures"

const FLIPS: [boolean, boolean, number][] = [
	[true, false, 0],
	[false, true, 0],
	[true, true, 0],
	[true, false, 30 * 60000],
	[false, true, 45 * 60000]
]

function png(): Uint8Array {
	const w = 40,
		h = 30,
		data = new Uint8Array(w * h * 4)
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			const at = (y * w + x) * 4
			const red = x < 12 && y < 10
			data.set(red ? [220, 30, 30, 255] : x > y ? [30, 160, 60, 255] : [240, 220, 40, 255], at)
		}
	return encodePng({ width: w, height: h, data } as never)
}

const txt = (t: string) =>
	`<p:txBody><a:bodyPr anchor="t"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-GB" sz="1800"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:rPr><a:t>${t}</a:t></a:r></a:p></p:txBody>`
const sp = (id: number, name: string, prst: string, x: number, y: number, cx: number, cy: number, extra = "", body = "") =>
	`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm${extra}><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="4472C4"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></p:spPr>${body}</p:sp>`
const pic = (id: number, x: number, y: number) =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="1600000" cy="1200000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`

function group(flipH: boolean, flipV: boolean, rot: number, at = { x: 1_000_000, y: 1_000_000, cx: 7_600_000, cy: 3_200_000 }): string {
	const members =
		sp(3, "Arrow", "rightArrow", 1_000_000, 1_000_000, 2_400_000, 1_200_000, "", txt("Arrow")) +
		sp(4, "Box", "rect", 3_800_000, 1_000_000, 2_400_000, 1_200_000, ' rot="1200000"', txt("Text box")) +
		sp(5, "Tri", "rtTriangle", 1_000_000, 2_600_000, 2_000_000, 1_600_000, "", txt("Tri")) +
		pic(6, 3_800_000, 2_600_000) +
		'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="7" name="Inner"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm rot="600000"><a:off x="6600000" y="1000000"/><a:ext cx="2000000" cy="2800000"/><a:chOff x="6600000" y="1000000"/><a:chExt cx="2000000" cy="2800000"/></a:xfrm></p:grpSpPr>' +
		sp(8, "Moon", "moon", 6_600_000, 1_000_000, 1_000_000, 1_400_000) +
		sp(9, "Star", "star5", 7_400_000, 2_400_000, 1_200_000, 1_400_000, ' flipV="1"') +
		"</p:grpSp>"
	const flips = `${flipH ? ' flipH="1"' : ""}${flipV ? ' flipV="1"' : ""}${rot === 0 ? "" : ` rot="${rot}"`}`
	return `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm${flips}><a:off x="${at.x}" y="${at.y}"/><a:ext cx="${at.cx}" cy="${at.cy}"/><a:chOff x="${at.x}" y="${at.y}"/><a:chExt cx="${at.cx}" cy="${at.cy}"/></a:xfrm></p:grpSpPr>${members}</p:grpSp>`
}

function deck(flipped: boolean, at?: { x: number; y: number; cx: number; cy: number }): Uint8Array {
	return buildPptx({
		slides: FLIPS.map(([h, v, r]) => ({
			shapes: group(flipped && h, flipped && v, flipped ? r : 0, at),
			rels: [["rId9", "image", "../media/image1.png"]]
		})),
		parts: { "ppt/media/image1.png": { data: png(), type: "image/png" } }
	})
}

// A group flipped in an ODP: ODF holds no mirrored group (draw:g has no transform), so each member is written mirrored
// in the group's box, its own mirror turned, as LibreOffice stores a flipped group; DrawingML's text stays as it
// reads under a horizontal flip and turns half a turn under a vertical one. Its LibreOffice render matches
// LibreOffice's pptx import of the same flipped group (checked outside the suite: ink 0 on every case here).

const FLIPPED: readonly (readonly [string, boolean, boolean])[] = [
	["Arrow", true, false],
	["Box", false, false],
	["Tri", true, false],
	["Picture", true, false]
]

describe("a group flipped in an ODP", () => {
	it(
		"writes its members mirrored, reads back as an unflipped group of mirrored members, and undoes to the source",
		{ timeout: 60_000 },
		async () => {
			const plain = await freshFromPptx(deck(false))

			if ("kind" in plain) throw new Error(plain.reason)

			const d = await driveSession(plain.bytes)

			for (const [k, [h, v, r]] of FLIPS.entries()) {
				const slide = d.session.deck.slides[k] as SlideRef
				const group = ((await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []).find(
					shape => shape.kind === "grpSp"
				) as ShapeNode
				const box = group.xfrm as Xfrm

				expect(
					(
						await d.command({
							family: "shape",
							kind: "setXfrm",
							target: { slide, id: group.id },
							xfrm: { ...box, flipH: h, flipV: v, rot: r }
						})
					).ok
				).toBe(true)
			}

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			const read = await openOdpDeck(saved.bytes as Uint8Array)
			const first = read.deck.nodes.get(read.deck.slides[0] as SlideRef)?.shapes.find(shape => shape.kind === "grpSp")

			expect(first?.xfrm?.flipH).toBe(false)

			// Under a horizontal flip: the arrow and triangle mirrored, the text box (a rectangle) turned the other way
			// instead, the picture mirrored by its style.
			const members = new Map((first?.children ?? []).map(member => [member.name, member]))

			for (const [name, flipH, flipV] of FLIPPED) {
				expect(members.get(name)?.xfrm?.flipH, name).toBe(flipH)
				expect(members.get(name)?.xfrm?.flipV, name).toBe(flipV)
			}

			expect(members.get("Box")?.xfrm?.rot).toBe(21_600_000 - 1_200_000)

			const content = text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml"))

			expect(content).toContain('style:mirror="horizontal"')
			expect(content).not.toContain('style:mirror="vertical"')

			for (let k = 0; k < FLIPS.length; k++) expect((await d.undo()).ok).toBe(true)

			const back = await d.save()

			expect(text((await entriesOf(back.bytes as Uint8Array)).get("content.xml"))).toBe(
				text((await entriesOf(plain.bytes)).get("content.xml"))
			)
		}
	)
})

// A page of one group: a rectangle, a picture and a table.
const OBJECTS = odpBytes({
	body:
		'<draw:page draw:name="One" draw:master-page-name="M"><draw:g draw:name="Group">' +
		'<draw:rect draw:name="Rect" svg:x="1cm" svg:y="1cm" svg:width="3cm" svg:height="2cm"/>' +
		'<draw:frame draw:name="Picture" svg:x="5cm" svg:y="2cm" svg:width="4cm" svg:height="2cm"><draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>' +
		'<draw:frame draw:name="Table" svg:x="1cm" svg:y="5cm" svg:width="8cm" svg:height="1cm"><table:table><table:table-column/><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell></table:table-row></table:table></draw:frame>' +
		"</draw:g></draw:page>",
	extra: [{ name: "Pictures/cat.png", data: pngOf(200, 100), mediaType: "image/png" }]
})

const MOVES: readonly (readonly [string, (box: Xfrm) => Partial<Xfrm>])[] = [
	["moved", box => ({ x: box.x + 360_000, y: box.y + 720_000 })],
	["turned", () => ({ rot: 30 * 60_000 })],
	["flipped horizontally", () => ({ flipH: true })],
	["flipped vertically and turned", () => ({ flipV: true, rot: 45 * 60_000 })]
]

type Drive = Awaited<ReturnType<typeof driveSession>>

async function shapesOf(d: Drive): Promise<readonly ShapeNode[]> {
	return (await odpParts(d.session.deck)?.slide(d.session.deck.slides[0] as SlideRef))?.shapes ?? []
}

async function groupOf(d: Drive): Promise<ShapeNode> {
	return (await shapesOf(d)).find(shape => shape.kind === "grpSp") as ShapeNode
}

async function moveGroup(d: Drive, change: (box: Xfrm) => Partial<Xfrm>): Promise<void> {
	const group = await groupOf(d)
	const box = group.xfrm as Xfrm

	expect(
		await d.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: d.session.deck.slides[0] as SlideRef, id: group.id },
			xfrm: { ...box, ...change(box) }
		})
	).toMatchObject({ ok: true })
}

async function groupAll(d: Drive): Promise<void> {
	const slide = d.session.deck.slides[0] as SlideRef

	expect(
		await d.command({ family: "shape", kind: "group", slide, shapes: (await shapesOf(d)).map(shape => shape.id) } as DeckOp)
	).toMatchObject({ ok: true })
}

// Each member of the group reads back where the session's group puts it.
async function membersSaved(d: Drive): Promise<void> {
	const saved = await d.save()

	expect(saved.result).toMatchObject({ kind: "written" })
	// Its group placed the members: the page's boxes.
	const group = await groupOf(d)
	const m = groupAffine(group.xfrm) as Affine
	const read = await openOdpDeck(saved.bytes as Uint8Array)
	const back = slideAt(read, 0).shapes.find(shape => shape.kind === "grpSp")?.children ?? []

	expect(back.map(member => member.name)).toEqual((group.children ?? []).map(member => member.name))

	for (const [k, member] of (group.children ?? []).entries()) {
		const want = canonicalBox(member, placed(member.xfrm as Xfrm, m))
		const got = back[k]?.xfrm as Xfrm

		for (const key of ["x", "y", "cx", "cy"] as const)
			expect(Math.abs(got[key] - want[key]), `${member.name} ${key}`).toBeLessThanOrEqual(2)

		expect(Math.abs(got.rot - want.rot), `${member.name} rot`).toBeLessThanOrEqual(60)
		expect([got.flipH, got.flipV], `${member.name} flips`).toEqual([want.flipH, want.flipV])
	}
}

describe("the content of an ODP group's members edited, and the group moved", () => {
	const dim = async (d: Drive, brightness: number): Promise<void> => {
		const slide = d.session.deck.slides[0] as SlideRef
		const picture = (await groupOf(d)).children?.find(member => member.kind === "pic") as ShapeNode

		expect(
			await d.command({ family: "picture", kind: "adjust", target: { slide, id: picture.id }, adjust: { brightness } })
		).toMatchObject({
			ok: true
		})
	}
	// A table cannot be flipped: its group goes without it.
	const withoutTable = async (d: Drive): Promise<void> => {
		const slide = d.session.deck.slides[0] as SlideRef
		const table = (await groupOf(d)).children?.find(member => member.name === "Table") as ShapeNode

		expect(await d.command({ family: "shape", kind: "delete", slide, shapes: [table.id] })).toMatchObject({ ok: true })
	}

	for (const [label, change] of MOVES)
		it(`saves a picture adjusted in a group then ${label}, and adjusted again after that save`, async () => {
			const d = await driveSession(OBJECTS)

			await shapesOf(d)
			if (label.startsWith("flipped")) await withoutTable(d)
			await dim(d, 20_000)
			await moveGroup(d, change)
			await membersSaved(d)
			await dim(d, 30_000)
			await membersSaved(d)
		})

	for (const [label, change] of MOVES.slice(0, 2))
		it(`saves a table cell edited in a group then ${label}`, async () => {
			const d = await driveSession(OBJECTS)
			const slide = d.session.deck.slides[0] as SlideRef

			await shapesOf(d)

			const table = (await groupOf(d)).children?.find(member => member.name === "Table") as ShapeNode

			expect(
				await d.command({
					family: "table",
					kind: "setCellText",
					target: { slide, id: table.id },
					row: 0,
					col: 0,
					body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Edited", rPr: {} }] }] }
				})
			).toMatchObject({ ok: true })
			await moveGroup(d, change)
			await membersSaved(d)
		})

	it("undone after the save, writes the source", async () => {
		const d = await driveSession(OBJECTS)

		await shapesOf(d)
		await dim(d, 20_000)
		await moveGroup(d, box => ({ x: box.x + 360_000 }))
		await membersSaved(d)
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(back.result.kind).toBe("written")

		const element = (markup: string, name: string): string =>
			new RegExp(`<draw:frame draw:name="${name}"[^>]*>`, "u").exec(markup)?.[0].replace(/ draw:style-name="[^"]*"/u, "") ?? ""
		const now = text((await entriesOf(back.bytes as Uint8Array)).get("content.xml"))
		const then = text((await entriesOf(OBJECTS)).get("content.xml"))

		expect(element(now, "Picture")).toBe(element(then, "Picture"))
		expect(element(now, "Table")).toBe(element(then, "Table"))
	})
})

describe("objects inserted into an ODP, grouped, and the group moved", () => {
	const PLAIN = odpBytes({
		body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:rect draw:name="Rect" svg:x="1cm" svg:y="1cm" svg:width="3cm" svg:height="2cm"/></draw:page>'
	})
	const INSERTS: readonly (readonly [string, (d: Drive, slide: SlideRef) => Promise<DeckOp>])[] = [
		["picture", (d, slide) => Promise.resolve(insertPictureOp(d.session.deck, slide, image(16, 9), 0))],
		["table", (d, slide) => Promise.resolve(insertTableOp(d.session.deck, slide, 2, 2, 0) as DeckOp)],
		[
			"chart",
			(d, slide) =>
				Promise.resolve(
					insertChartOp(d.session.deck, slide, 0, "column", sampleChartCells({ categories: ["A", "B"], series: ["S"] }))
				)
		],
		[
			"medium",
			async (d, slide) => {
				const bytes = Uint8Array.of(
					0,
					0,
					0,
					24,
					0x66,
					0x74,
					0x79,
					0x70,
					0x69,
					0x73,
					0x6f,
					0x6d,
					0,
					0,
					2,
					0,
					0x69,
					0x73,
					0x6f,
					0x6d,
					0,
					0,
					0,
					0
				)
				const file = {
					size: bytes.length,
					name: "clip.mp4",
					type: "video/mp4",
					slice: (start = 0, end = bytes.length) => ({ arrayBuffer: () => Promise.resolve(bytes.slice(start, end).buffer) })
				}
				const registered = await mediaCapability.registerMedia(d.context, { kind: "file", file } as never)

				if ("reason" in registered) throw new Error(registered.reason)

				const xfrm = { x: 1_000_000, y: 2_000_000, cx: 3_200_000, cy: 1_800_000, rot: 0, flipH: false, flipV: false }

				return {
					family: "media",
					kind: "insert",
					slide,
					shape: { id: 0, name: "clip.mp4", hidden: false, kind: "pic", xfrm } as ShapeNode,
					media: { ...registered, poster: image(16, 9), durationMs: 1000 }
				}
			}
		]
	]

	for (const [object, op] of INSERTS)
		for (const [label, change] of object === "picture" ? MOVES : MOVES.slice(0, 2))
			it(`saves a new ${object} in a group ${label}, before its first save and after it`, async () => {
				for (const saveFirst of [false, true]) {
					const d = await driveSession(PLAIN)

					await shapesOf(d)
					expect(await d.command(await op(d, d.session.deck.slides[0] as SlideRef))).toMatchObject({ ok: true })
					await groupAll(d)
					if (saveFirst) await membersSaved(d)
					await moveGroup(d, change)
					await membersSaved(d)
				}
			})

	it("writes a frame of a mirrored group without a flip, which ODF frames do not hold", async () => {
		const opened = await openOdpDeck(PLAIN)
		const slide = slideAt(opened, 0)

		expect(odpApplier(opened)(insertTableOp(opened.deck, slide.ref, 2, 2, 0) as DeckOp)).toBeUndefined()

		const [rect, table] = slide.shapes as [ShapeNode, ShapeNode]
		const xfrm: Xfrm = { ...(table.xfrm as Xfrm), flipH: true, rot: 600_000 }

		slide.shapes = [{ id: 90, name: "Group", hidden: false, kind: "grpSp", xfrm, children: [rect, table] }]
		slide.revision++

		const saved = await saveDeck(opened)

		expect(saved.outcome).toMatchObject({ kind: "written" })

		const back = slideAt(await openOdpDeck(saved.bytes), 0).shapes[0]?.children?.[1]

		expect(back?.xfrm).toMatchObject({ flipH: false, flipV: false, rot: 600_000 })
		expect((back?.frame as { table: TableModel }).table.rows).toHaveLength(2)
	})
})
