import { describe, expect, it } from "vitest"
import { gateSnapshot, pptxSpliceWriter } from "../core/pptx/write/save"
import { importSlidesOp } from "../core/presentation/edit/clip"
import { insertChartOp } from "../core/presentation/edit/commands/chart"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { clipSlides } from "../dom/presentation/engine/clip"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { pptxSaveSource } from "../dom/presentation/engine/save"
import { encodeUtf8 } from "../core/xml/index"
import { modelVsFile } from "./modelVsFile"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"
import { image, png } from "./presentationObjectsFixtures"
import {
	CHART,
	chartFrame,
	diagramData,
	diagramFrame,
	DML,
	DRAWING,
	MS_2007,
	objects,
	OFFICE,
	RELS,
	WORKBOOK
} from "./presentationPartFixtures"

// Damaged and unusual slides (links whose relationship is missing, two shapes under one id, scaled groups) edited, saved
// and undone, and the last gate on a relationship id a save let go of.

type Drive = Awaited<ReturnType<typeof driveSession>>

const SLIDE_ONE = "ppt/slides/slide1.xml"

async function opened(bytes: Uint8Array): Promise<Drive> {
	const d = await driveSession(bytes, "pptx")

	for (const slide of d.session.deck.slides) await pptxParts(d.session.deck)?.slide(slide)

	return d
}

const slideAt = (d: Drive, at: number): SlideRef => d.session.deck.slides[at] as SlideRef

function shapeNamed(d: Drive, slide: SlideRef, name: string): ShapeNode {
	const find = (shapes: readonly ShapeNode[]): ShapeNode | undefined => {
		for (const shape of shapes) {
			const found = shape.name === name ? shape : find(shape.children ?? [])

			if (found !== undefined) return found
		}

		return undefined
	}
	const shape = find(d.session.deck.nodes.get(slide)?.shapes ?? [])

	if (shape === undefined) throw new Error(`no ${name}`)

	return shape
}

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function undo(d: Drive, times = 1): Promise<void> {
	for (let at = 0; at < times; at++) expect(await d.undo()).toMatchObject({ ok: true })
}

async function written(d: Drive): Promise<Uint8Array> {
	const { result, bytes } = await d.save()

	expect(result).toMatchObject({ kind: "written" })
	expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")

	return bytes as Uint8Array
}

async function during(d: Drive, uploading: () => Promise<void>): Promise<void> {
	const release = d.drive.hold()
	const saving = d.begin()

	while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

	await uploading()
	release()

	const saved = await saving

	expect(saved.result).toMatchObject({ kind: "written" })
	await saved.commit()
}

const PICTURE =
	'<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId5"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="10" y="10"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
const DIAGRAMS = (() => {
	const definition = (root: string): string => `<dgm:${root} xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"/>`
	const slide = (at: number) => ({
		shapes: diagramFrame(5, 20),
		rels: [
			["rId20", "diagramData", `../diagrams/data${String(at)}.xml`],
			["rId21", "diagramLayout", "../diagrams/layout1.xml"],
			["rId22", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
			["rId23", "diagramColors", "../diagrams/colors1.xml"],
			["rId24", `${MS_2007}/diagramDrawing`, `../diagrams/drawing${String(at)}.xml`]
		] as const
	})
	const drawing = { data: DRAWING, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" }

	return buildPptx({
		slides: [slide(1), slide(2)],
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: {
			"ppt/diagrams/data1.xml": { data: diagramData("One", "rId24"), type: `${DML}.diagramData+xml` },
			"ppt/diagrams/data2.xml": { data: diagramData("Two", "rId24"), type: `${DML}.diagramData+xml` },
			"ppt/diagrams/_rels/data1.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
			"ppt/diagrams/_rels/data2.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
			"ppt/diagrams/layout1.xml": { data: definition("layoutDef"), type: `${DML}.diagramLayout+xml` },
			"ppt/diagrams/quickStyle1.xml": { data: definition("styleDef"), type: `${DML}.diagramStyle+xml` },
			"ppt/diagrams/colors1.xml": { data: definition("colorsDef"), type: `${DML}.diagramColors+xml` },
			"ppt/diagrams/drawing1.xml": drawing,
			"ppt/diagrams/drawing2.xml": drawing,
			"ppt/media/image5.png": { data: png(3, 2) }
		}
	})
})()
const part = async (bytes: Uint8Array, name = SLIDE_ONE): Promise<string> => text((await partsOf(bytes)).get(name))
const box = (id: number, name: string, at: number, words = name): string =>
	sp(id, name, undefined, xfrm(at * 1_000_000, 1_000_000, 900_000, 500_000), body(para(words)))
const linked = (shape: string, link: string): string => shape.replace(/<p:cNvPr ([^>]*?)\/>/u, `<p:cNvPr $1>${link}</p:cNvPr>`)

describe("a link that needs no target but names a relationship its slide lacks", () => {
	const LINKS = [
		'<a:hlinkClick r:id="rId99" action="ppaction://hlinkshowjump?jump=nextslide"/>',
		'<a:hlinkClick r:id="rId99" action="ppaction://customshow?id=0&amp;return=true" tooltip="Go"/>',
		'<a:hlinkHover r:id="rId99" action="ppaction://media"/>'
	]
	const deck = (link: string): Uint8Array =>
		buildPptx({ slides: [{ shapes: linked(box(5, "Linked", 1), link) + box(6, "Other", 3) }, { shapes: box(7, "Two", 1) }] })

	it.each(LINKS)("leaves the shape editable, its link as written: %s", async link => {
		const d = await opened(deck(link))
		const slide = slideAt(d, 0)
		const source = await part(deck(link))

		expect(shapeNamed(d, slide, "Linked").lock).toBeUndefined()
		await run(d, { family: "shape", kind: "setAlt", target: { slide, id: 5 }, alt: { descr: "Alt" } })

		const saved = await part(await written(d))

		expect(saved).toBe(source.replace('id="5" name="Linked"', 'id="5" name="Linked" descr="Alt"'))
		await run(d, { family: "shape", kind: "duplicate", slide, shapes: [5], dx: 9000, dy: 9000 })
		expect((await part(await written(d))).split(link)).toHaveLength(3)
		await undo(d, 2)
		expect(await part(await written(d))).toBe(source)
	})

	it("keeps a shape locked whose link names a relationship the slide has and its action does not take", async () => {
		const link = '<a:hlinkClick r:id="rId1" action="ppaction://hlinkshowjump?jump=nextslide"/>'
		const d = await opened(deck(link))

		expect(shapeNamed(d, slideAt(d, 0), "Linked").lock).toBeUndefined()
		expect(
			await d.command({ family: "shape", kind: "setAlt", target: { slide: slideAt(d, 0), id: 5 }, alt: { descr: "Alt" } })
		).toMatchObject({ ok: false, refusal: "locked" })
	})

	it("puts a shape whose own link names nothing back after a save without it", async () => {
		const link = '<a:hlinkClick r:id="rId99"/>'
		const d = await opened(deck(link))

		await run(d, { family: "shape", kind: "delete", slide: slideAt(d, 0), shapes: [5] })
		expect(await part(await written(d))).not.toContain("rId99")
		await undo(d)
		expect(await part(await written(d))).toContain(link)
	})
})

describe("a slide whose link names the next relationship id it has free", () => {
	const LINKS = ['<a:hlinkClick r:id="rId2"/>', '<a:hlinkClick r:id="rId2" action="ppaction://hlinkshowjump?jump=nextslide"/>']
	const picture: ShapeNode = {
		id: 0,
		name: "New",
		hidden: false,
		kind: "pic",
		xfrm: { x: 9000, y: 9000, cx: 900_000, cy: 900_000, rot: 0, flipH: false, flipV: false }
	}

	for (const copied of [false, true])
		it.each(LINKS)(`${copied ? "copied, " : ""}leaves it naming nothing when a picture and a web link are added: %s`, async link => {
			const d = await opened(buildPptx({ slides: [{ shapes: linked(box(2, "Dead", 1), link) + box(3, "Live", 3) }] }))

			if (copied) await run(d, { family: "slide", kind: "duplicate", slide: slideAt(d, 0) })

			const slide = slideAt(d, copied ? 1 : 0)

			await run(d, { family: "picture", kind: "insert", slide, shape: picture, image: image(3, 2) })
			await run(d, {
				family: "shape",
				kind: "setAction",
				target: { slide, id: shapeNamed(d, slide, "Live").id },
				trigger: "click",
				action: { kind: "url", href: "https://example.com/" }
			})

			const bytes = await written(d)
			const name = `ppt/slides/slide${copied ? "2" : "1"}.xml`

			expect(await part(bytes, name)).toContain(link)
			expect(await part(bytes, `${name.replace("slides/", "slides/_rels/")}.rels`)).not.toContain('"rId2"')
		})
})

describe("the last gate", () => {
	it("refuses markup naming again the relationship a save let go of, and takes an id the file itself lacked", async () => {
		const dead = '<a:hlinkClick r:id="rId77"/>'
		const d = await opened(
			buildPptx({
				slides: [{ shapes: linked(box(5, "Dead", 1), dead) + PICTURE, rels: [["rId5", "image", "../media/image1.png"]] }],
				defaults: '<Default Extension="png" ContentType="image/png"/>',
				parts: { "ppt/media/image1.png": { data: png(3, 2) } }
			})
		)
		const { session } = d
		const slide = slideAt(d, 0)

		await run(d, { family: "shape", kind: "delete", slide, shapes: [4] })
		await written(d)
		await run(d, { family: "shape", kind: "setName", target: { slide, id: 5 }, name: "Renamed" })

		const snapshot = await pptxSpliceWriter.snapshot({
			deck: session.deck,
			source: pptxSaveSource(session),
			changes: sessionEdits(session).changes(),
			revision: 1
		})

		if (!("changes" in snapshot)) throw new Error(JSON.stringify(snapshot))

		const slides = snapshot.changes.replace?.filter(({ name }) => name === SLIDE_ONE) ?? []
		const markup = text(slides[0]?.bytes as Uint8Array)
		const naming = (id: string) => ({
			...snapshot,
			changes: {
				...snapshot.changes,
				replace: [
					...(snapshot.changes.replace ?? []).filter(({ name }) => name !== SLIDE_ONE),
					{ name: SLIDE_ONE, bytes: encodeUtf8(markup.replace("<a:bodyPr/>", `<a:bodyPr><a:extLst r:link="${id}"/></a:bodyPr>`)) }
				]
			}
		})

		expect(markup).toContain("rId77")
		expect(await gateSnapshot(snapshot, new Set())).toBeUndefined()
		expect(await gateSnapshot(naming("rId77"), new Set())).toBeUndefined()
		expect(await gateSnapshot(naming("rId5"), new Set())).toMatchObject({
			reason: "proofFailed",
			detail: expect.stringContaining("rId5") as unknown
		})
	})
})

describe("two shapes of a slide under one id", () => {
	const deck = (): Uint8Array => buildPptx({ slides: [{ shapes: box(4, "First", 1) + box(4, "Second", 3) + box(9, "Third", 5) }] })

	it.each(["First", "Second"])("are each their own on a copy of the slide once %s went from it", async gone => {
		const d = await opened(deck())
		const slide = slideAt(d, 0)

		await run(d, { family: "slide", kind: "duplicate", slide })

		const copy = slideAt(d, 1)

		await run(d, { family: "shape", kind: "delete", slide, shapes: [shapeNamed(d, slide, gone).id] })
		await written(d)
		await run(d, {
			family: "shape",
			kind: "duplicate",
			slide: copy,
			shapes: [shapeNamed(d, copy, gone === "First" ? "Second" : "First").id],
			dx: 9000,
			dy: 9000
		})

		const names = async (bytes: Uint8Array): Promise<string[][]> => {
			const { deck: read } = (await opened(bytes)).session

			return read.slides.map(ref => read.nodes.get(ref)?.shapes.map(({ name }) => name) ?? [])
		}
		const kept = gone === "First" ? "Second" : "First"

		expect(await names(await written(d))).toEqual([
			[kept, "Third"],
			["First", "Second", "Third", expect.any(String)]
		])
		await undo(d)
		expect((await names(await written(d)))[1]).toEqual(["First", "Second", "Third"])
		await undo(d)
		expect((await names(await written(d)))[0]).toEqual(["First", "Second", "Third"])
	})
})

describe("two groups of a slide under one id", () => {
	it("keep a chart of the one ungrouped in its own part", async () => {
		const group = (name: string, inner: string): string =>
			`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="60" name="${name}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="4900000" cy="500000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="4900000" cy="500000"/></a:xfrm></p:grpSpPr>${inner}</p:grpSp>`
		const d = await opened(
			objects({
				shapes: group("Charted", box(70, "A", 1) + chartFrame(61, "rId50")) + group("Plain", box(71, "B", 3) + box(72, "C", 4)),
				rels: [["rId50", "chart", "../charts/chart7.xml"]],
				parts: {
					"ppt/charts/chart7.xml": { data: CHART, type: `${DML}.chart+xml` },
					"ppt/charts/_rels/chart7.xml.rels": RELS(["rId1", `${OFFICE}/package`, "../embeddings/Workbook7.xlsx"]),
					"ppt/embeddings/Workbook7.xlsx": { data: WORKBOOK }
				}
			})
		)
		const slide = slideAt(d, 0)
		const charts = async (bytes: Uint8Array): Promise<Map<string, Uint8Array>> =>
			new Map([...(await partsOf(bytes))].filter(([name]) => /^ppt\/charts\/chart\d+\.xml$/u.test(name)))

		const { id: grouped, children = [] } = shapeNamed(d, slide, "Charted")
		const chart = children[1]?.name ?? ""

		await run(d, { family: "shape", kind: "ungroup", slide, group: grouped })

		const before = await charts(await written(d))
		const target = { slide, id: shapeNamed(d, slide, chart).id }

		await run(d, { family: "chart", kind: "edit", target, edit: { kind: "title", text: "Retitled" } })

		const bytes = await written(d)
		const after = await charts(bytes)

		expect([...after.keys()]).toEqual([...before.keys()])
		expect(text(after.get("ppt/charts/chart7.xml"))).toContain("Retitled")
		expect(await part(bytes, "ppt/slides/_rels/slide1.xml.rels")).toMatch(/Id="rId50"[^>]*Target="\.\.\/charts\/chart7\.xml"/u)
	})
})

describe("a click action on a group", () => {
	const GROUP = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="3" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2900000" cy="500000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="2900000" cy="500000"/></a:xfrm></p:grpSpPr>${box(4, "A", 1)}${box(5, "B", 3)}</p:grpSp>`

	it("is written on the group, one of the file or made in the session, and undone", async () => {
		const bytes = buildPptx({ slides: [{ shapes: GROUP + box(6, "C", 5) + box(7, "D", 7) }, { shapes: box(2, "Two", 1) }] })
		const d = await opened(bytes)
		const slide = slideAt(d, 0)

		await run(d, { family: "shape", kind: "group", slide, shapes: [6, 7], name: "Made" })

		for (const [name, action, link] of [
			["Group", { kind: "url", href: "https://example.com/" }, /name="Group"><a:hlinkClick r:id="(rId\d+)"\/>/u],
			[
				"Made",
				{ kind: "slide", slide: slideAt(d, 1) },
				/name="Made"><a:hlinkClick r:id="(rId\d+)" action="ppaction:\/\/hlinksldjump"\/>/u
			]
		] as const) {
			await run(d, {
				family: "shape",
				kind: "setAction",
				target: { slide, id: shapeNamed(d, slide, name).id },
				trigger: "click",
				action
			})

			const saved = await written(d)
			const id = link.exec(await part(saved))?.[1]

			expect(id).toBeDefined()
			expect(await part(saved, "ppt/slides/_rels/slide1.xml.rels")).toMatch(
				new RegExp(`Id="${String(id)}"[^>]*Target="(?:https://example.com/|slide2.xml)"`, "u")
			)
			expect(await danglingReferences(saved)).toEqual([])
		}

		await undo(d, 3)
		expect(await part(await written(d))).toBe(await part(bytes))
	})
})

describe("effects given to an inserted picture", () => {
	it.each([false, true])("are written and taken back (saved in between: %s)", async between => {
		const d = await opened(buildPptx({ slides: [{ shapes: box(2, "Box", 1) }] }))
		const slide = slideAt(d, 0)
		const color = { kind: "srgb", rgb: "FF0000" } as const

		await run(d, {
			family: "picture",
			kind: "insert",
			slide,
			shape: {
				id: 0,
				name: "New",
				hidden: false,
				kind: "pic",
				xfrm: { x: 9000, y: 9000, cx: 900_000, cy: 900_000, rot: 0, flipH: false, flipV: false }
			},
			image: image(9, 9)
		})

		if (between) await written(d)

		const target = { slide, id: shapeNamed(d, slide, "New").id }

		await run(d, { family: "shape", kind: "patchEffects", target, kinds: ["glow"], effects: [{ kind: "glow", rad: 63_500, color }] })
		expect(await part(await written(d))).toContain('<a:glow rad="63500">')
		await run(d, {
			family: "shape",
			kind: "patchEffects",
			target,
			kinds: ["outerShdw"],
			effects: [{ kind: "outerShdw", blurRad: 0, dist: 38_100, dir: 2_700_000, color }]
		})

		const both = await part(await written(d))

		expect(both).toContain("<a:glow ")
		expect(both).toContain("<a:outerShdw ")
		await undo(d, 2)
		expect(await part(await written(d))).not.toMatch(/<a:(?:glow|outerShdw)/u)
	})
})

describe("ink of the file", () => {
	it("takes no outline or effect, which its element cannot hold, and the slide saves", async () => {
		const d = await opened(objects())
		const slide = d.session.deck.slides.find(ref =>
			d.session.deck.nodes.get(ref)?.shapes.some(({ kind }) => kind === "ink")
		) as SlideRef
		const ink = d.session.deck.nodes.get(slide)?.shapes.find(({ kind }) => kind === "ink") as ShapeNode
		const target = { slide, id: ink.id }
		const color = { kind: "srgb", rgb: "FF00FF" } as const

		for (const op of [
			{ family: "shape", kind: "setProps", target, props: { ln: { w: 25_200, fill: { kind: "solid", color } } } },
			{ family: "shape", kind: "patchEffects", target, kinds: ["glow"], effects: [{ kind: "glow", rad: 63_500, color }] }
		] as const satisfies readonly DeckOp[])
			expect(await d.command(op)).toMatchObject({ ok: false, refusal: "unsupported" })

		await run(d, {
			family: "shape",
			kind: "setXfrm",
			target,
			xfrm: { ...(ink.xfrm as NonNullable<ShapeNode["xfrm"]>), x: 36_000 }
		})
		await written(d)
	})
})

describe("a slide size change undone after its save", () => {
	it("gives the members of a scaled group their boxes back", async () => {
		const group = (id: number, inner: string): string =>
			`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="G${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000001" y="1000003"/><a:ext cx="2900007" cy="777777"/><a:chOff x="333333" y="111111"/><a:chExt cx="8700019" cy="1333333"/></a:xfrm></p:grpSpPr>${inner}</p:grpSp>`
		const bytes = buildPptx({ slides: [{ shapes: group(3, box(4, "A", 1) + group(5, box(6, "B", 3) + box(7, "C", 5))) }] })
		const d = await opened(bytes)
		const { cx, cy } = d.session.deck.size

		for (const scale of ["ensureFit", "maximize"] as const) {
			await run(d, { family: "design", kind: "setSize", cx: Math.round(cx * 0.75), cy, scale })
			expect(await part(await written(d))).not.toBe(await part(bytes))
			await undo(d)
			expect(await part(await written(d))).toBe(await part(bytes))
		}
	})
})

describe("a pasted slide with notes copied while its first save uploads", () => {
	it("takes edits after the copy's delete, made while the next save uploads, is undone", async () => {
		const other = await opened(buildPptx({ slides: [{ shapes: box(2, "Theirs", 1), notes: para("Their notes") }] }))
		const d = await opened(buildPptx({ slides: [{ shapes: box(2, "Mine", 1), notes: para("My notes") }] }))
		const clipped = await clipSlides(other.context, [slideAt(other, 0)], true)

		if (!clipped.ok) throw new Error("not clipped")

		const op = importSlidesOp(clipped.slides, d.session.deck.slides, 0, clipped.designs)

		if (typeof op === "string") throw new Error(op)

		await run(d, op)

		const pasted = d.session.deck.slides.find(ref => d.session.deck.nodes.get(ref)?.shapes[0]?.name === "Theirs") as SlideRef

		await during(d, () => run(d, { family: "slide", kind: "duplicate", slide: pasted }))

		const copy = d.session.deck.slides[d.session.deck.slides.indexOf(pasted) + 1] as SlideRef

		await during(d, () => run(d, { family: "slide", kind: "delete", slides: [copy] }))
		await undo(d)

		const shape = shapeNamed(d, copy, "Theirs")

		await run(d, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: copy, id: shape.id },
			xfrm: { ...(shape.xfrm as NonNullable<ShapeNode["xfrm"]>), x: 36_000 }
		})

		const parts = await partsOf(await written(d))
		const notes = [...parts].filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(name)).map(([, data]) => text(data))

		expect(notes.filter(each => each.includes("Their notes"))).toHaveLength(2)
		expect(notes.filter(each => each.includes("My notes"))).toHaveLength(1)
	})
})

describe("a slide with notes pasted into a deck without a notes master, undone while its first save uploads", () => {
	it("is saved with its notes when pasted again", async () => {
		const other = await opened(buildPptx({ slides: [{ shapes: box(2, "Theirs", 1), notes: para("Their notes") }] }))
		const d = await opened(buildPptx({ slides: [{ shapes: box(2, "Mine", 1) }] }))
		const pasted = async (): Promise<void> => {
			const clipped = await clipSlides(other.context, [slideAt(other, 0)], false)

			if (!clipped.ok) throw new Error("not clipped")

			const op = importSlidesOp(clipped.slides, d.session.deck.slides, 0, clipped.designs)

			if (typeof op === "string") throw new Error(op)

			await run(d, op)
		}

		await pasted()
		await during(d, () => undo(d))
		await pasted()
		await pasted()

		const parts = await partsOf(await written(d))
		const notes = [...parts].filter(([name]) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(name)).map(([, data]) => text(data))

		expect(notes).toHaveLength(2)
		for (const each of notes) expect(each).toContain("Their notes")
	})
})

describe("a pasted diagram whose slide was copied before its first save", () => {
	it("comes back when its delete, made while that save uploads, is undone after the next", async () => {
		const other = await opened(DIAGRAMS)
		const d = await opened(buildPptx({ slides: [{ shapes: box(2, "Mine", 1) }] }))
		const paste = async (count: number): Promise<SlideRef> => {
			const clipped = await clipSlides(other.context, other.session.deck.slides.slice(0, count))
			const op = clipped.ok ? importSlidesOp(clipped.slides, d.session.deck.slides, -1, undefined) : "not clipped"

			if (typeof op === "string") throw new Error(op)

			await run(d, op)

			return slideAt(d, 0)
		}

		await paste(2)
		await undo(d)

		const pasted = await paste(1)
		const diagram = (): ShapeNode | undefined =>
			d.session.deck.nodes.get(pasted)?.shapes.find(({ frame }) => frame?.kind === "smartart")

		await run(d, { family: "slide", kind: "duplicate", slide: pasted })
		await during(d, () => run(d, { family: "shape", kind: "delete", slide: pasted, shapes: [diagram()?.id ?? 0] }))
		await written(d)
		await undo(d)
		expect(diagram()).toBeDefined()

		const saved = await written(d)
		const words = [...(await partsOf(saved))]
			.filter(([name]) => /^ppt\/diagrams\/data\d+\.xml$/u.test(name))
			.map(([, data]) => /<a:t>([^<]*)/u.exec(text(data))?.[1])

		expect(await danglingReferences(saved)).toEqual([])
		expect(words.filter(each => each === "One")).toHaveLength(2)
	})
})

describe("an object of a pasted slide edited while that slide's first save uploads", () => {
	it("stays editable when the edit is undone before the save lands", async () => {
		const other = await opened(buildPptx({ slides: [{ shapes: box(2, "Theirs", 1) }] }))
		const d = await opened(buildPptx({ slides: [{ shapes: box(2, "Mine", 1) }] }))

		const cells = [
			["", "Sales"],
			["Q1", 4],
			["Q2", 7]
		]

		await run(other, insertChartOp(other.session.deck, slideAt(other, 0), 0, "column", cells))

		const clipped = await clipSlides(other.context, other.session.deck.slides.slice(0, 1))
		const op = clipped.ok ? importSlidesOp(clipped.slides, d.session.deck.slides, -1, undefined) : "not clipped"

		if (typeof op === "string") throw new Error(op)

		await run(d, op)

		const slide = slideAt(d, 0)
		const chart = (): ShapeNode => d.session.deck.nodes.get(slide)?.shapes.find(({ frame }) => frame?.kind === "chart") as ShapeNode
		const title = (words: string): DeckOp => ({
			family: "chart",
			kind: "edit",
			target: { slide, id: chart().id },
			edit: { kind: "title", text: words }
		})

		await during(d, async () => {
			await run(d, title("First"))
			await undo(d)
		})
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(chart().lock).toBeUndefined()
		await run(d, title("Second"))

		const parts = await partsOf(await written(d))

		expect([...parts].some(([name, data]) => name.startsWith("ppt/charts/chart") && text(data).includes("Second"))).toBe(true)
	})
})

describe("a slide deleted with an edit of it unsaved, both undone after the save", () => {
	it("pptx: keeps an equation's Fallback as the file has it when a picture beside it was replaced or cropped", async () => {
		const equation =
			'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" Requires="a14">' +
			sp(
				6,
				"Equation",
				undefined,
				xfrm(9, 9, 900_000, 500_000),
				'<a:bodyPr/><a:lstStyle/><a:p><a14:m><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x=1</m:t></m:r></m:oMath></a14:m></a:p>'
			) +
			`</mc:Choice><mc:Fallback>${sp(6, "Equation", undefined, `${xfrm(9, 9, 900_000, 500_000)}<a:noFill/>`, body(para("its own")))}</mc:Fallback></mc:AlternateContent>`
		const bytes = buildPptx({
			slides: [{ shapes: equation + PICTURE, rels: [["rId5", "image", "../media/image1.png"]] }, { shapes: box(2, "Two", 1) }],
			defaults: '<Default Extension="png" ContentType="image/png"/>',
			parts: { "ppt/media/image1.png": { data: png(3, 2) } }
		})

		for (const edit of ["replace", "crop"] as const) {
			const d = await opened(bytes)
			const slide = slideAt(d, 0)
			const target = { slide, id: 4 }

			await run(
				d,
				edit === "replace"
					? { family: "picture", kind: "replace", target, image: image(5, 4) }
					: { family: "picture", kind: "crop", target, crop: { l: 10_000, t: 5000, r: 0, b: 0 } }
			)
			await run(d, { family: "slide", kind: "delete", slides: [slide] })
			await written(d)
			await undo(d, 2)

			const saved = [...(await partsOf(await written(d)))].filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))

			expect(saved.filter(([, data]) => text(data).includes(equation))).toHaveLength(1)
		}
	})

	it("odp: writes a grouped chart back after a slide size change", async () => {
		const d = await driveSession(
			odpBytes({
				body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:custom-shape draw:name="A" svg:x="1cm" svg:y="2cm" svg:width="4cm" svg:height="3cm"><text:p/><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 Z N"/></draw:custom-shape></draw:page>'
			}),
			"odp"
		)

		await odpParts(d.session.deck)?.slide(slideAt(d, 0))

		const slide = slideAt(d, 0)
		const cells = [
			["", "Sales"],
			["Q1", 4]
		]

		await run(d, insertChartOp(d.session.deck, slide, 0, "column", cells))

		const shapes = (d.session.deck.nodes.get(slide)?.shapes ?? []).filter(shape => shape.synthetic !== true).map(({ id }) => id)

		await run(d, { family: "shape", kind: "group", slide, shapes })
		await run(d, { family: "slide", kind: "duplicate", slide })
		await run(d, { family: "design", kind: "setSize", scale: "ensureFit", cx: 9_144_000, cy: 6_858_000 })
		await run(d, { family: "slide", kind: "delete", slides: [slide] })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		await undo(d)

		const { result, bytes } = await d.save()

		expect(result).toMatchObject({ kind: "written" })
		expect(await modelVsFile(d, bytes as Uint8Array, "odp")).toBe("")
	})
})
