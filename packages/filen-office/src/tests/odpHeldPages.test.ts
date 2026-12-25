import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes, page, type OdpFixture } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { partsOf } from "./pptxWriteFixtures"

// Markup an undo holds (a page's or a shape's, put back after a save took it out) reads as it did in its page: with the
// fields the page's header and footer settings declare, and with a chart that cannot be drawn as the object it is
// shown as. What nobody edited is then written back as it was.

type Drive = Awaited<ReturnType<typeof driveSession>>

const box = (name: string, content: string): string =>
	`<draw:frame draw:name="${name}" svg:x="1cm" svg:y="1cm" svg:width="8cm" svg:height="4cm">${content}</draw:frame>`
const textBox = (name: string, content: string): string => box(name, `<draw:text-box><text:p>${content}</text:p></draw:text-box>`)
const named = (name: string, content: string, attributes = ""): string =>
	page(content, `draw:master-page-name="M"${attributes}`).replace('draw:name="page"', `draw:name="${name}"`)

const slideAt = (d: Drive, index: number): SlideRef => d.session.deck.slides[index] as SlideRef
const nodeAt = async (d: Drive, index: number): Promise<SlideNode> =>
	(await odpParts(d.session.deck)?.slide(slideAt(d, index))) as SlideNode
const shapeAt = async (d: Drive, index: number, name: string): Promise<ShapeNode> =>
	(await nodeAt(d, index)).shapes.find(shape => shape.name === name) as ShapeNode

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

// The pages of the file the next save writes.
async function saved(d: Drive): Promise<string[]> {
	const { result, bytes } = await d.save()

	expect(result.kind).toBe("written")

	const xml = new TextDecoder().decode((await partsOf(bytes as Uint8Array)).get("content.xml"))

	return xml.match(/<draw:page .*?<\/draw:page>/gu) ?? []
}

// The page at `index` once `op` was saved and then undone and saved.
async function undoneAfterSave(d: Drive, index: number, op: DeckOp): Promise<string | undefined> {
	await run(d, op)
	await saved(d)
	await d.undo()

	return (await saved(d))[index]
}

describe("ODP fields a page declares, in markup an undo put back after a save", () => {
	const VARIABLE = named(
		"variable",
		textBox("Header", "<presentation:header/>") +
			textBox("Footer", "<presentation:footer/>") +
			textBox("Date", "<presentation:date-time/>") +
			textBox("Plain", "text"),
		' presentation:use-header-name="h" presentation:use-footer-name="f" presentation:use-date-time-name="d"'
	)
	const FIXED = named("fixed", textBox("Date", "<presentation:date-time/>"), ' presentation:use-date-time-name="x"')
	const DECK: OdpFixture = {
		automatic:
			'<number:date-style xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" style:name="D1"><number:day/><number:text>. </number:text><number:month number:style="long" number:textual="true"/><number:text> </number:text><number:year number:style="long"/></number:date-style>',
		body:
			'<presentation:header-decl presentation:name="h">Head</presentation:header-decl><presentation:footer-decl presentation:name="f">Foot</presentation:footer-decl><presentation:date-time-decl presentation:name="d" presentation:source="current-date" style:data-style-name="D1"/><presentation:date-time-decl presentation:name="x" presentation:source="fixed">Monday</presentation:date-time-decl>' +
			named("first", textBox("A", "first")) +
			VARIABLE +
			FIXED
	}

	it.each([
		["variable", 1, VARIABLE],
		["fixed", 2, FIXED]
	] as const)("are kept as fields on a deleted page with a %s date", async (_kind, index, markup) => {
		const d = await driveSession(odpBytes(DECK))

		await nodeAt(d, index)
		expect(await undoneAfterSave(d, index, { family: "slide", kind: "delete", slides: [slideAt(d, index)] })).toBe(markup)
	})

	it("do not lock a group holding them when its slide is edited", async () => {
		const grouped = (content: string, attributes: string): string => named("page", textBox("A", "a") + content, attributes)
		const group = (content: string): string => `<draw:g draw:name="G">${content}</draw:g>`
		const all =
			textBox("H", "<presentation:header/>") + textBox("F", "<presentation:footer/>") + textBox("D", "<presentation:date-time/>")
		const use = (date: string): string =>
			` presentation:use-header-name="h" presentation:use-footer-name="f" presentation:use-date-time-name="${date}"`
		const d = await driveSession(
			odpBytes({
				...DECK,
				body: (DECK.body ?? "").replace(/<draw:page .*/u, grouped(group(all), use("d")) + grouped(group(all), use("x")))
			})
		)

		for (const index of [0, 1]) {
			const { id } = await shapeAt(d, index, "A")

			await run(d, { family: "shape", kind: "setName", target: { slide: slideAt(d, index), id }, name: "renamed" })
			expect((await shapeAt(d, index, "G")).lock).toBeUndefined()
		}

		for (const xml of await saved(d)) expect(xml).toContain(group(all))
	})

	it.each([
		["Header", 1, VARIABLE],
		["Footer", 1, VARIABLE],
		["Date", 1, VARIABLE],
		["Date", 2, FIXED]
	] as const)("are kept as fields in a deleted shape (%s of page %i)", async (name, index, markup) => {
		const d = await driveSession(odpBytes(DECK))
		const shape = await shapeAt(d, index, name)

		expect(await undoneAfterSave(d, index, { family: "shape", kind: "delete", slide: slideAt(d, index), shapes: [shape.id] })).toBe(
			markup
		)
		expect((await shapeAt(d, index, name)).text).toMatchObject({ paragraphs: shape.text?.paragraphs.map(({ runs }) => ({ runs })) })
	})
})

describe("ODP charts that cannot be drawn", () => {
	const TYPE = "application/vnd.oasis.opendocument.chart"
	const CHART = box("Chart", '<draw:object xlink:href="./Object 2"/>')
	const NOTES = `<presentation:notes>${CHART}</presentation:notes>`
	const EMPTY =
		'<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.3"><office:body><office:chart/></office:body></office:document-content>'
	const deck = (content: string): OdpFixture => ({
		extra: [{ name: "Object 2/content.xml", data: new TextEncoder().encode(EMPTY), mediaType: "text/xml" }],
		manifestEntries: `<manifest:file-entry manifest:full-path="Object 2/" manifest:media-type="${TYPE}"/>`,
		body: named("first", textBox("A", "first")) + named("chart", textBox("B", "second") + content)
	})
	const PLACES = [
		["a slide", CHART],
		["a slide's group", `<draw:g draw:name="G">${CHART}</draw:g>`],
		["a notes page", NOTES]
	] as const

	it.each(PLACES)("on %s stay as they are when a deleted page comes back after a save", async (_place, content) => {
		const d = await driveSession(odpBytes(deck(content)))

		await nodeAt(d, 1)
		expect(await undoneAfterSave(d, 1, { family: "slide", kind: "delete", slides: [slideAt(d, 1)] })).toBe(
			named("chart", textBox("B", "second") + content)
		)
	})

	it("do not lock a group holding one when its slide is edited", async () => {
		const d = await driveSession(odpBytes(deck(PLACES[1][1])))
		const { id } = await shapeAt(d, 1, "B")

		await run(d, { family: "shape", kind: "setName", target: { slide: slideAt(d, 1), id }, name: "renamed" })
		expect((await shapeAt(d, 1, "G")).lock).toBeUndefined()
	})

	it.each(PLACES)("on %s stay as they are when a page size is undone after a save", async (_place, content) => {
		const d = await driveSession(odpBytes(deck(content)))
		const { cx, cy } = d.session.deck.size

		await nodeAt(d, 1)
		expect(await undoneAfterSave(d, 1, { family: "design", kind: "setSize", cx: cy, cy: cx, scale: "ensureFit" })).toBe(
			named("chart", textBox("B", "second") + content)
		)
	})

	it.each(PLACES)("on %s are one object a duplicated page shares", async (_place, content) => {
		const d = await driveSession(odpBytes(deck(content)))

		await nodeAt(d, 1)
		await run(d, { family: "slide", kind: "duplicate", slide: slideAt(d, 1) })

		const pages = await saved(d)

		expect(pages).toHaveLength(3)
		expect(pages.filter(each => each.includes('xlink:href="./Object 2"'))).toHaveLength(2)

		// Both pages save on, the copy also once the page it was made from is gone.
		const copy = await shapeAt(d, 2, "B")

		await run(d, { family: "shape", kind: "delete", slide: slideAt(d, 2), shapes: [copy.id] })
		await saved(d)
		await run(d, { family: "slide", kind: "delete", slides: [slideAt(d, 1)] })
		await saved(d)
		expect([...(await partsOf(d.drive.files.get(d.drive.current) as Uint8Array)).keys()]).toContain("Object 2/content.xml")
	})
})

describe("ODP charts of a duplicated page", () => {
	const TYPE = "application/vnd.oasis.opendocument.chart"
	const CHART = box("Chart", '<draw:object xlink:href="./Object 2"/>')
	const GROUP = `<draw:g draw:name="G">${textBox("Inner", "inner")}${CHART}</draw:g>`
	const DRAWN =
		'<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" office:version="1.3"><office:body><office:chart><chart:chart chart:class="chart:bar"/></office:chart></office:body></office:document-content>'
	const deck = (content: string): OdpFixture => ({
		extra: [{ name: "Object 2/content.xml", data: new TextEncoder().encode(DRAWN), mediaType: "text/xml" }],
		manifestEntries: `<manifest:file-entry manifest:full-path="Object 2/" manifest:media-type="${TYPE}"/>`,
		body: named("chart", textBox("B", "slide") + content)
	})

	it.each([
		["a slide", CHART],
		["a slide's group", GROUP],
		["a slide's group in a group", `<draw:g draw:name="O">${GROUP}</draw:g>`],
		["a notes page", `<presentation:notes>${textBox("N", "notes")}${CHART}</presentation:notes>`],
		["a notes page's group", `<presentation:notes>${textBox("N", "notes")}${GROUP}</presentation:notes>`]
	])("on %s are the copy's own, whose page saves on", async (_place, content) => {
		const d = await driveSession(odpBytes(deck(content)))

		await nodeAt(d, 0)
		await run(d, { family: "slide", kind: "duplicate", slide: slideAt(d, 0) })
		await saved(d)

		for (const hidden of [true, false]) {
			const node = await nodeAt(d, 1)
			const notes = node.notes === undefined ? undefined : d.session.deck.nodes.get(node.notes)
			const on = notes ?? node
			const shape = on.shapes.find(each => each.name === (notes === undefined ? "B" : "N")) as ShapeNode

			await run(d, { family: "shape", kind: "setHidden", slide: on.ref, shapes: [shape.id], hidden })

			const pages = await saved(d)

			expect(pages[0]).toContain('xlink:href="./Object 2"')
			expect(pages[1]).toMatch(/xlink:href="\.\/Object (?!2")\d+"/u)
		}
	})
})
