import { describe, expect, it } from "vitest"
import { savePortReader, type SavePortEnd } from "@filen/shared/savePort"
import type { OdpParts } from "../core/odp/read/document"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { convertCapability } from "../dom/presentation/engine/convert"
import { findInDeck } from "../dom/presentation/engine/find"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { renderSlideFor } from "../dom/presentation/engine/view"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"

// Pages first read while a save's commit moves an ODP deck onto its saved file: whoever asked for them through the
// reading the commit replaced gets them from the new one, and the saves after it write.

type Drive = Awaited<ReturnType<typeof driveSession>>

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 50, 8, 6, 0, 0, 0
])
const CHART =
	'<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3"><office:body><office:chart><chart:chart chart:class="chart:bar"><chart:plot-area><chart:series chart:values-cell-range-address="local-table.$A$1:.$A$2"/></chart:plot-area><table:table table:name="local-table"><table:table-rows><table:table-row><table:table-cell office:value-type="float" office:value="1"/></table:table-row><table:table-row><table:table-cell office:value-type="float" office:value="2"/></table:table-row></table:table-rows></table:table></chart:chart></office:chart></office:body></office:document-content>'

const box = (content: string, attributes = ""): string =>
	`<draw:frame ${attributes} svg:x="1cm" svg:y="1cm" svg:width="8cm" svg:height="4cm">${content}</draw:frame>`
const text = (content: string): string => box(`<draw:text-box><text:p>${content}</text:p></draw:text-box>`)
const notes = (content: string): string =>
	`<presentation:notes>${box(`<draw:text-box><text:p>${content}</text:p></draw:text-box>`, 'presentation:class="notes"')}</presentation:notes>`
const PICTURE = box('<draw:image xlink:href="Pictures/a.png"/>', 'draw:style-name="g1"')

// Pages whose parse reads the package (a chart object, a cropped picture) among pages of text alone.
const DECK = odpBytes({
	automatic:
		'<style:style style:name="g1" style:family="graphic"><style:graphic-properties fo:clip="rect(0pt, 15pt, 7.5pt, 7.5pt)"/></style:style>',
	extra: [
		{ name: "Object 1/content.xml", data: new TextEncoder().encode(CHART), mediaType: "text/xml" },
		{ name: "Pictures/a.png", data: PNG, mediaType: "image/png" }
	],
	manifestEntries: '<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>',
	body: [
		text("word 0"),
		text("word 1"),
		box('<draw:object xlink:href="./Object 1"/>') + text("word 2"),
		text("word 3"),
		PICTURE + text("word 4"),
		text("word 5")
	]
		.map((content, at) => page(content + notes(`notes ${String(at)}`)).replace('draw:name="page"', `draw:name="p${String(at)}"`))
		.join("")
})

const partsOf = (d: Drive): OdpParts => odpParts(d.session.deck) as OdpParts

async function nudge(d: Drive): Promise<void> {
	const slide = d.session.deck.slides[0] as SlideRef
	const shape = (await partsOf(d).slide(slide)).shapes[0] as ShapeNode
	const at = shape.xfrm as Xfrm

	expect(
		(await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: shape.id }, xfrm: { ...at, x: at.x + 36_000 } })).ok
	).toBe(true)
}

// A session with a save's upload ended and its commit still to come.
async function uploaded(): Promise<{ readonly d: Drive; readonly commit: () => Promise<unknown> }> {
	const d = await driveSession(DECK, "odp")

	await nudge(d)

	const begun = await d.begin()

	expect(begun.result.kind).toBe("written")

	return { d, commit: begun.commit }
}

// Every page read is the saved file's, with notes of its own, and the deck saves on.
async function settled(d: Drive): Promise<void> {
	const { deck } = d.session
	const read = deck.slides.map(ref => deck.nodes.get(ref)).filter((node): node is SlideNode => node !== undefined)

	for (const node of read) expect(node.src?.format === "odp" ? node.src.epoch : -1, node.name).toBe(partsOf(d).epoch)

	expect(new Set(read.map(node => node.notes)).size).toBe(read.length)

	for (const node of read)
		expect(JSON.stringify(deck.nodes.get(node.notes as SlideRef)?.shapes[0]?.text)).toContain(
			`notes ${String(deck.slides.indexOf(node.ref))}`
		)

	// No notes page is left without its slide.
	expect([...deck.nodes.values()].filter(node => node.kind === "notes")).toHaveLength(read.length)

	await nudge(d)
	expect((await d.save()).result.kind).toBe("written")
	await nudge(d)
	expect((await d.save()).result.kind).toBe("written")
	expect((await d.save()).result.kind).toBe("unchanged")
}

describe("ODP pages read across a save's commit", () => {
	it("are the saved file's when asked for before it, and when asked of the old reading after it", async () => {
		const { d, commit } = await uploaded()
		const old = partsOf(d)
		const [, , chart, plain, picture, last] = d.session.deck.slides as SlideRef[]
		const early = Promise.all([old.slide(chart as SlideRef), old.slide(picture as SlideRef), old.slide(plain as SlideRef)])

		await commit()

		const nodes = await early

		expect(partsOf(d)).not.toBe(old)
		expect(nodes.map(node => node.shapes[0]?.kind)).toEqual(["frame", "pic", "sp"])
		expect(nodes[0]).toBe(d.session.deck.nodes.get(chart as SlideRef))
		expect(nodes[0]?.shapes[0]?.frame?.kind).toBe("chart")
		expect(partsOf(d).document("/Object 1/chart.xml")).toBeDefined()
		expect((nodes[1]?.shapes[0]?.props?.fill as { crop?: unknown }).crop).toEqual({ l: 10_000, t: 0, r: 20_000, b: 20_000 })
		expect(await old.slide(last as SlideRef)).toBe(d.session.deck.nodes.get(last as SlideRef))
		await settled(d)
	})

	it("are through two commits, for a reading held since before the first", async () => {
		const { d, commit } = await uploaded()
		const old = partsOf(d)

		await commit()
		await nudge(d)
		expect((await d.save()).result.kind).toBe("written")
		await old.parseAll()
		expect(d.session.deck.nodes.get(d.session.deck.slides[5] as SlideRef)).toBeDefined()
		await settled(d)
	})

	it("are found by a search running across it", async () => {
		const { d, commit } = await uploaded()
		const found = findInDeck(d.context, "word")

		await commit()
		expect((await found).length).toBeGreaterThan(0)
		await settled(d)
	})

	it("are drawn with their chart and pictures by a render running across it, whenever in the commit it starts", async () => {
		const alone = await driveSession(DECK, "odp")
		const { layers } = await renderSlideFor(alone.context, alone.session.deck.slides[2] as SlideRef)

		for (let ticks = 0; ticks <= 160; ticks += 4) {
			const { d, commit } = await uploaded()
			const committing = commit()

			for (let tick = 0; tick < ticks; tick++) await Promise.resolve()

			const render = await renderSlideFor(d.context, d.session.deck.slides[2] as SlideRef)

			await committing
			expect(render.layers, `${String(ticks)} ticks`).toEqual(layers)
		}
	})

	it("are written by a conversion asked for before it", async () => {
		const { d, commit } = await uploaded()
		const { port1, port2 } = new MessageChannel()
		const converting = convertCapability.freshParts(d.context, "pptx", port1 as never)
		const reader = savePortReader(port2 as unknown as SavePortEnd)
		const draining = (async () => {
			let bytes = 0

			for (let chunk = await reader.read(); chunk !== undefined; chunk = await reader.read()) bytes += chunk.length

			reader.settled(true)

			return bytes
		})()

		await commit()
		expect((await converting).bytes).toBe(await draining)
		port1.close()
		port2.close()
		await settled(d)
	})
})
