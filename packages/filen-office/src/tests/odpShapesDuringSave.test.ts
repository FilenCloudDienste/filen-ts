import { describe, expect, it } from "vitest"
import { isMediaBehavior } from "../core/anim/attributes"
import type { TimeNode, TimingTree } from "../core/anim/model"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, TextBody, Xfrm } from "../core/presentation/model"
import type { OdpParts } from "../core/odp/read/document"
import { latestSnapshotRevision } from "../core/odp/write/save"
import { odpWriteSource } from "../core/odp/write/source"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { odpBytes } from "./odpFixtures"
import { entriesOf, text } from "./odpWriteFixtures"
import { driveSession } from "./odpWriteDrive"
import { png } from "./presentationObjectsFixtures"

// The shapes of a slide changed while its save uploads, after a change to them the save itself wrote: once the save
// lands every shape names its own element of the file, whatever its place in the slide is by then, so the next save
// keeps what the model does not hold of each (its click sound, glue points and layer) and writes a picture, object,
// medium or table from its own source.

type Drive = Awaited<ReturnType<typeof driveSession>>

const place = (x: number): string => `svg:x="${String(x)}cm" svg:y="12cm" svg:width="4cm" svg:height="2cm"`
// A text frame whose glue point, click sound and layer say which one it is.
const frame = (name: string, x: number, named = true): string =>
	`<draw:frame ${named ? `draw:name="${name}" ` : ""}draw:layer="layer${name}" ${place(x)}><draw:text-box><text:p>Text ${name}</text:p></draw:text-box>` +
	'<office:event-listeners><presentation:event-listener script:event-name="dom:click" presentation:action="sound">' +
	`<presentation:sound xlink:href="../${name}.wav"/></presentation:event-listener></office:event-listeners>` +
	`<draw:glue-point draw:id="4" svg:x="${String(x)}cm" svg:y="0cm"/></draw:frame>`
const LAST = {
	text: frame("C", 15),
	picture: `<draw:frame draw:name="C" ${place(15)}><draw:image xlink:href="Pictures/a.png" xlink:type="simple"/></draw:frame>`,
	object: `<draw:frame draw:name="C" ${place(15)}><draw:object xlink:href="./Object 1" xlink:type="simple"/><draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple"/></draw:frame>`,
	medium: `<draw:frame draw:name="C" ${place(15)}><draw:plugin xlink:href="Media/a.mp4" xlink:type="simple" draw:mime-type="application/vnd.sun.star.media"/><draw:image xlink:href="Pictures/a.png"/></draw:frame>`,
	table: `<draw:frame draw:name="C" ${place(15)}><table:table><table:table-column/><table:table-row><table:table-cell><text:p>c1</text:p></table:table-cell></table:table-row></table:table></draw:frame>`,
	formula: `<draw:frame draw:name="C" ${place(15)}><draw:object xlink:href="./Object 2" xlink:type="simple"/></draw:frame>`
}
const EXTRA = [
	{ name: "Pictures/a.png", data: png(20, 10), mediaType: "image/png" },
	{ name: "Pictures/b.png", data: png(30, 10), mediaType: "image/png" },
	{ name: "Media/a.mp4", data: new Uint8Array(100), mediaType: "video/mp4" },
	{
		name: "Object 1/content.xml",
		data: new TextEncoder().encode(
			'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"><office:body><office:spreadsheet/></office:body></office:document-content>'
		),
		mediaType: "text/xml"
	},
	{ name: "ObjectReplacements/Object 1", data: png(20, 10), mediaType: "image/png" },
	{
		name: "Object 2/content.xml",
		data: new TextEncoder().encode(
			'<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>x</mi><mo>=</mo><mn>1</mn></mrow></math>'
		),
		mediaType: "text/xml"
	}
]
const FORMULA = '<manifest:file-entry manifest:full-path="Object 2/" manifest:media-type="application/vnd.oasis.opendocument.formula"/>'

async function open(shapes: string, notes = "", tuning: Parameters<typeof driveSession>[3] = {}): Promise<Drive> {
	const d = await driveSession(
		odpBytes({
			extra: EXTRA,
			manifestEntries: FORMULA,
			body: `<draw:page draw:name="P" draw:master-page-name="M">${shapes}${notes}</draw:page>`
		}),
		"odp",
		[],
		tuning
	)

	await review(d.context, slideOf(d))

	return d
}

function slideOf(d: Drive): SlideRef {
	return d.session.deck.slides[0] as SlideRef
}

function nodeOf(d: Drive): SlideNode {
	return d.session.deck.nodes.get(slideOf(d)) as SlideNode
}

function find(shapes: readonly ShapeNode[], name: string): ShapeNode | undefined {
	for (const shape of shapes) {
		const found = shape.name === name ? shape : find(shape.children ?? [], name)

		if (found !== undefined) return found
	}

	return undefined
}

function named(d: Drive, name: string): ShapeNode {
	const shape = find(nodeOf(d).shapes, name)

	if (shape === undefined) throw new Error(`no shape ${name}`)

	return shape
}

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

const remove = (d: Drive, ...names: string[]): Promise<void> =>
	run(d, { family: "shape", kind: "delete", slide: slideOf(d), shapes: names.map(name => named(d, name).id) })

function insert(d: Drive): Promise<void> {
	const { src: _src, actions: _actions, ...copy } = structuredClone(named(d, "B"))

	const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Text New", rPr: {} }] }] }

	return run(d, { family: "shape", kind: "insert", slide: slideOf(d), shape: { ...copy, text: body, name: "New", id: 99 } })
}

async function nudge(d: Drive, name: string): Promise<void> {
	const shape = named(d, name)
	const xfrm = shape.xfrm as Xfrm

	await run(d, {
		family: "shape",
		kind: "setXfrm",
		target: { slide: slideOf(d), id: shape.id },
		xfrm: { ...xfrm, x: xfrm.x + 36_000 }
	})
}

const front = (d: Drive, name: string): Promise<void> =>
	run(d, { family: "shape", kind: "zOrder", slide: slideOf(d), shapes: [named(d, name).id], to: "front" })

// A save whose upload ends only after `edit` ran, then lands.
async function saveDuring(d: Drive, edit: () => Promise<unknown>): Promise<void> {
	const release = d.drive.hold()
	const saving = d.begin()

	await new Promise(resolve => setTimeout(resolve, 50))
	await edit()
	release()

	const first = await saving

	expect(first.result.kind).toBe("written")
	await first.commit()
}

// A save written but not committed, a later one snapshotted from the same file, the first committed while the second
// uploads (then `edit` run), and the second landed. The drive keeps the first file, which the second save still reads.
async function saveBeforeCommit(d: Drive, second: () => Promise<unknown>, edit: () => Promise<unknown>): Promise<void> {
	const file = d.drive.files.get(d.drive.current) as Uint8Array
	const name = d.drive.current
	const first = await d.begin()

	expect(first.result.kind).toBe("written")
	d.drive.files.set(name, file)
	await second()

	const release = d.drive.hold()
	const saving = d.begin()

	await new Promise(resolve => setTimeout(resolve, 200))
	await first.commit()
	await edit()
	release()

	const later = await saving

	expect(later.result.kind).toBe("written")
	await later.commit()
}

const LATE = { commitWaitMs: 50, inMemoryLimit: 0 }

async function contentOf(bytes: Uint8Array | undefined): Promise<string> {
	return text((await entriesOf(bytes ?? new Uint8Array(0))).get("content.xml"))
}

// Every shape with a source names an element with its own name ("Renamed" was B when the file was written).
function expectOwnElements(d: Drive): void {
	const parts = odpParts(d.session.deck)

	if (parts === undefined) throw new Error("no odp parts")

	const source = odpWriteSource(parts)
	const visit = (shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes) {
			if (shape.src?.format === "odp" && shape.synthetic !== true) {
				const fragment = source.fragmentOf(shape.src)

				expect(fragment, shape.name).toBeDefined()
				expect(fragment?.attributes(shape.src.node).get("draw:name") ?? "", shape.name).toBe(
					shape.name === "Renamed" ? "B" : shape.name
				)
			}

			visit(shape.children ?? [])
		}
	}

	visit(nodeOf(d).shapes)
}

// Each text frame of the page with its own glue point, sound and layer.
function expectOwnMarkup(content: string, names: readonly string[], x: Readonly<Record<string, number>> = { A: 1, B: 8, C: 15 }): void {
	const frames = [...content.matchAll(/<draw:frame .*?<\/draw:frame>/gu)].map(match => match[0])

	for (const name of names) {
		const own = frames.filter(markup => markup.includes(`>Text ${name}<`))

		expect(own, name).toHaveLength(1)
		expect(own[0], name).toContain(`svg:x="${String(x[name])}cm" svg:y="0cm"`)
		expect(own[0], name).toContain(`xlink:href="../${name}.wav"`)
		expect(own[0], name).toContain(`draw:layer="layer${name}"`)
	}
}

const EDITS: Readonly<Record<string, { readonly edit: (d: Drive) => Promise<unknown>; readonly left: readonly string[] }>> = {
	"undoes the delete": { edit: d => d.undo(), left: ["A", "B", "C"] },
	"inserts a shape": { edit: insert, left: ["B", "C", "New"] },
	"deletes another": { edit: d => remove(d, "B"), left: ["C"] },
	"brings one to the front": { edit: d => front(d, "B"), left: ["C", "B"] },
	"renames one": {
		edit: d => run(d, { family: "shape", kind: "setName", target: { slide: slideOf(d), id: named(d, "B").id }, name: "Renamed" }),
		left: ["Renamed", "C"]
	}
}

describe("a slide's shapes edited while a save that deleted one uploads", () => {
	for (const [kind, last] of Object.entries(LAST))
		for (const [what, { edit, left }] of Object.entries(EDITS))
			it(`${kind}: the edit ${what}`, async () => {
				const d = await open(frame("A", 1) + frame("B", 8) + last)

				await remove(d, "A")
				await saveDuring(d, () => edit(d))
				expect(nodeOf(d).shapes.map(shape => shape.name)).toEqual(left)
				expectOwnElements(d)

				const saved = await d.save()

				expect(["written", "unchanged"]).toContain(saved.result.kind)

				const content = await contentOf(saved.bytes ?? d.drive.files.get(d.drive.current))

				expectOwnMarkup(
					content,
					left.filter(name => name.length === 1 && (kind === "text" || name !== "C"))
				)
				expect([...content.matchAll(/<draw:(?:frame|custom-shape) [^>]*draw:name="([^"]*)"/gu)].map(match => match[1])).toEqual(
					left
				)
				expect((await d.save()).result.kind).toBe("unchanged")

				// What an undo put back reads from the file once a save wrote it.
				await run(d, {
					family: "shape",
					kind: "setXfrm",
					target: { slide: slideOf(d), id: named(d, "C").id },
					xfrm: { ...(named(d, "C").xfrm as Xfrm), x: 36_000 }
				})
				expect((await d.save()).result.kind).toBe("written")
				if (!left.includes("Renamed")) expectOwnElements(d)
			})

	for (const [kind, last] of Object.entries(LAST))
		it(`${kind}: deleted itself, and put back while the save uploads`, async () => {
			const d = await open(frame("A", 1) + frame("B", 8) + last)

			await remove(d, "C")
			await saveDuring(d, () => d.undo())
			expectOwnElements(d)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			const content = await contentOf(saved.bytes)

			expectOwnMarkup(content, kind === "text" ? ["A", "B", "C"] : ["A", "B"])
			expect(content).toContain(last)
			expect((await d.save()).result.kind).toBe("unchanged")
		})

	it("holds nothing of the page it was when nothing was edited meanwhile", async () => {
		for (const last of Object.values(LAST)) {
			const d = await open(frame("A", 1) + frame("B", 8) + last)

			await remove(d, "A")
			await run(d, { family: "shape", kind: "group", slide: slideOf(d), shapes: [named(d, "B").id, named(d, "C").id], id: 50 })
			expect((await d.save()).result.kind).toBe("written")
			expectOwnElements(d)
			expect(odpWriteSource(odpParts(d.session.deck) as OdpParts).heldCount).toBe(0)
		}
	})

	it("keeps unnamed frames' own markup when one is brought to the front", async () => {
		const d = await open(frame("A", 1, false) + frame("B", 8, false))
		const [a] = nodeOf(d).shapes as [ShapeNode]

		await run(d, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: slideOf(d), id: a.id },
			xfrm: { ...(a.xfrm as Xfrm), x: 720_000 }
		})
		await saveDuring(d, () => run(d, { family: "shape", kind: "zOrder", slide: slideOf(d), shapes: [a.id], to: "front" }))

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expectOwnMarkup(await contentOf(saved.bytes), ["A", "B"])
	})

	it("keeps each shape's own markup when two are grouped, and when a group's member goes with the save", async () => {
		const d = await open(frame("A", 1) + frame("B", 8) + frame("C", 15))

		await remove(d, "A")
		await saveDuring(d, () =>
			run(d, { family: "shape", kind: "group", slide: slideOf(d), shapes: [named(d, "B").id, named(d, "C").id], id: 50 })
		)

		const grouped = await d.save()

		expect(grouped.result.kind).toBe("written")
		expectOwnMarkup(await contentOf(grouped.bytes), ["B", "C"])
		expectOwnElements(d)

		// The group's first member deleted, the delete undone while it uploads.
		await remove(d, "B")
		await saveDuring(d, () => d.undo())
		expectOwnElements(d)

		const back = await d.save()

		expect(back.result.kind).toBe("written")
		expectOwnMarkup(await contentOf(back.bytes), ["B", "C"])
	})

	// A new shape takes the number of the one with the highest, once that is deleted.
	const duplicate = (d: Drive, ...ids: number[]): Promise<void> =>
		run(d, { family: "shape", kind: "duplicate", slide: slideOf(d), shapes: ids, dx: 360_000, dy: 0 })
	const picture = (name: string, x: number, file: string): string =>
		`<draw:frame draw:name="${name}" ${place(x)}><draw:image xlink:href="Pictures/${file}.png" xlink:type="simple"/></draw:frame>`

	for (const [kind, b, c, own] of [
		["text frame", frame("B", 8), frame("C", 15), ['draw:layer="layerB"', 'xlink:href="../B.wav"', 'svg:x="8cm" svg:y="0cm"']],
		["picture", picture("B", 8, "b"), picture("C", 15, "a"), ['xlink:href="Pictures/b.png"']]
	] as const)
		it(`writes a ${kind} duplicated while the save uploads from its original, not from the one deleted with its number`, async () => {
			const d = await open(frame("A", 1) + b + c)

			await nudge(d, "A")

			const { id } = named(d, "C")

			await saveDuring(d, async () => {
				await remove(d, "C")
				await duplicate(d, named(d, "B").id)
			})
			expect(nodeOf(d).shapes.map(shape => shape.id)).toContain(id)

			const saved = await d.save()
			const frames = [...(await contentOf(saved.bytes)).matchAll(/<draw:frame .*?<\/draw:frame>/gu)].map(match => match[0]).slice(1)

			expect(saved.result.kind).toBe("written")
			expect(frames).toHaveLength(2)

			for (const markup of frames) for (const each of own) expect(markup).toContain(each)
		})

	it("takes no group made while the save uploads for the one deleted with its number", async () => {
		const d = await open(frame("A", 1) + frame("B", 8) + frame("C", 15))
		const group = (a: number, b: number): Promise<void> =>
			run(d, { family: "shape", kind: "group", slide: slideOf(d), shapes: [a, b], id: 50 })
		const grouped = (): ShapeNode => nodeOf(d).shapes.find(shape => shape.id === 50) as ShapeNode

		await group(named(d, "B").id, named(d, "C").id)
		await saveDuring(d, async () => {
			await run(d, { family: "shape", kind: "delete", slide: slideOf(d), shapes: [50] })
			await duplicate(d, named(d, "A").id)
			await duplicate(d, named(d, "A").id)
			await group(
				...(nodeOf(d)
					.shapes.slice(1)
					.map(shape => shape.id) as [number, number])
			)
		})
		expect(grouped().src).toBeUndefined()

		const saved = await d.save()
		const content = await contentOf(saved.bytes)

		expect(saved.result.kind).toBe("written")
		expect(content.match(/\.\.\/A\.wav/gu)).toHaveLength(3)
		expect(content).not.toMatch(/\.\.\/[BC]\.wav/u)
		expect(grouped().src).toBeDefined()
	})

	it("keeps a text's own frame when its edit is undone while the save uploads", async () => {
		const d = await open(frame("A", 1) + frame("B", 8))
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Changed", rPr: {} }] }] }

		await run(d, { family: "text", kind: "setText", target: { slide: slideOf(d), id: named(d, "B").id }, body })
		await saveDuring(d, () => d.undo())

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expectOwnMarkup(await contentOf(saved.bytes), ["A", "B"])
	})

	it("finds each shape again when an earlier save is committed first", async () => {
		const d = await open(frame("A", 1) + frame("B", 8) + frame("C", 15), "", LATE)

		await nudge(d, "A")
		await saveBeforeCommit(
			d,
			() => remove(d, "A"),
			() => front(d, "B")
		)
		expectOwnElements(d)
		expect(odpWriteSource(odpParts(d.session.deck) as OdpParts).heldCount).toBe(0)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expectOwnMarkup(await contentOf(saved.bytes), ["B", "C"])
	})

	for (const [what, edit] of [
		["a slide is added", (d: Drive) => run(d, { family: "slide", kind: "duplicate", slide: slideOf(d) })],
		["a shape comes to the front", (d: Drive) => front(d, "B")],
		["the edit is undone", (d: Drive) => d.undo()]
	] as const)
		it(`lands a second save of the same edit when the first is committed while it uploads and ${what}`, async () => {
			const d = await open(frame("A", 1) + frame("B", 8) + frame("C", 15), "", LATE)

			await remove(d, "A")
			await saveBeforeCommit(
				d,
				() => Promise.resolve(),
				() => edit(d)
			)
			expectOwnElements(d)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			if (what !== "a slide is added")
				expectOwnMarkup(await contentOf(saved.bytes), what === "the edit is undone" ? ["A", "B", "C"] : ["B", "C"])
			else expect((await contentOf(saved.bytes)).match(/<draw:page /gu)).toHaveLength(2)
			expect((await d.save()).result.kind).toBe("unchanged")
			expect(latestSnapshotRevision(d.session.deck)).toBeUndefined()
		})

	it("finds each shape again when the later save has the page as the file did", async () => {
		const other = `<draw:page draw:name="Q" draw:master-page-name="M">${frame("D", 1)}</draw:page>`
		const d = await open(frame("A", 1) + frame("B", 8) + frame("C", 15), `</draw:page>${other.slice(0, -"</draw:page>".length)}`, LATE)
		const [, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await review(d.context, second)
		await remove(d, "A")
		await saveBeforeCommit(
			d,
			async () => {
				await d.undo()

				const [shape] = (d.session.deck.nodes.get(second) as SlideNode).shapes as [ShapeNode]

				await run(d, {
					family: "shape",
					kind: "setXfrm",
					target: { slide: second, id: shape.id },
					xfrm: { ...(shape.xfrm as Xfrm), x: 720_000 }
				})
			},
			() => front(d, "B")
		)
		expectOwnElements(d)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expectOwnMarkup(await contentOf(saved.bytes), ["A", "B", "C"])
	})

	it("leaves a background set during the upload to the next save", async () => {
		const gradient = (rgb: string): DeckOp => ({
			family: "design",
			kind: "setBackground",
			slides: [slideOf(d)],
			background: {
				kind: "fill",
				fill: {
					kind: "gradient",
					stops: [
						{ pos: 0, color: { kind: "srgb", rgb } },
						{ pos: 100_000, color: { kind: "srgb", rgb: "FFFFFF" } }
					],
					linear: { angle: 5_400_000, scaled: false }
				}
			}
		})
		const d = await open(frame("A", 1))

		await run(d, gradient("FF0000"))
		await saveDuring(d, () => run(d, gradient("0000FF")))
		expect(JSON.stringify(nodeOf(d).background)).toContain("0000FF")

		const saved = await d.save()
		const styles = text((await entriesOf(saved.bytes ?? new Uint8Array(0))).get("styles.xml"))

		expect(saved.result.kind).toBe("written")
		expect(styles.toLowerCase()).toContain("#0000ff")
	})

	it("puts a gradient background undone during the upload back as the file had it", async () => {
		const gradient = 'draw:fill="gradient" draw:fill-gradient-name="Glow" draw:gradient-step-count="7"'
		const d = await driveSession(
			odpBytes({
				styles: '<draw:gradient draw:name="Glow" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:start-intensity="100%" draw:end-intensity="100%" draw:angle="30deg" draw:border="0%"/>',
				automatic: `<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties ${gradient}/></style:style>`,
				body: `<draw:page draw:name="P" draw:style-name="dp1" draw:master-page-name="M">${frame("A", 1)}</draw:page>`
			}),
			"odp",
			[],
			LATE
		)

		await review(d.context, slideOf(d))
		await run(d, {
			family: "design",
			kind: "setBackground",
			slides: [slideOf(d)],
			background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
		})
		await saveDuring(d, () => d.undo())

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(await contentOf(saved.bytes)).toContain(gradient)
	})

	it.each([
		["centred", 'draw:fill-image-ref-point="center"', { algn: "ctr" }],
		["shifted row by row", 'draw:tile-repeat-offset="50% vertical"', {}],
		["placed in percent", 'draw:fill-image-ref-point-x="30%" draw:fill-image-ref-point-y="10%"', {}]
	])("puts a tiled background, %s, undone during the upload back as the file had it", async (_name, placing, placed) => {
		const tile = `draw:fill="bitmap" draw:fill-image-name="Marble" style:repeat="repeat" draw:fill-image-width="2cm" draw:fill-image-height="1cm" ${placing}`
		const d = await driveSession(
			odpBytes({
				styles: '<draw:fill-image draw:name="Marble" xlink:href="Pictures/a.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>',
				automatic: `<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:display-footer="true" ${tile}/></style:style>`,
				extra: [{ name: "Pictures/a.png", data: png(20, 10), mediaType: "image/png" }],
				body: `<draw:page draw:name="P" draw:style-name="dp1" draw:master-page-name="M">${frame("A", 1)}</draw:page>`
			}),
			"odp",
			[],
			LATE
		)

		await review(d.context, slideOf(d))

		const before = nodeOf(d).background

		expect(before).toMatchObject({ fill: { kind: "picture", tile: placed } })
		await run(d, {
			family: "design",
			kind: "setBackground",
			slides: [slideOf(d)],
			background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
		})
		await saveDuring(d, () => d.undo())
		expect(nodeOf(d).background).toEqual(before)

		// Again and again: what the first save writes is found as the file's own.
		for (const next of [() => Promise.resolve(), () => nudge(d, "A")]) {
			await next()

			const saved = await d.save()

			if (saved.result.kind === "unchanged") continue

			expect(saved.result.kind).toBe("written")

			const content = await contentOf(saved.bytes)
			const name = /<draw:page [^>]*draw:style-name="([^"]*)"/u.exec(content)?.[1] ?? ""
			const style = new RegExp(`<style:style style:name="${name}"[^>]*>.*?</style:style>`, "u").exec(content)?.[0] ?? ""

			for (const attribute of tile.split(/ (?=\S+=)/u)) expect(style).toContain(attribute)
			expect(style).not.toContain("draw:fill-color")
			expect(style).not.toContain("draw:background-size")
		}
	})
})

const para = (name: string): string => `<text:p text:style-name="P${name}" xml:id="id${name}">Line ${name}</text:p>`
const STYLES = ["1", "2", "3"]
	.map(
		name =>
			`<style:style style:name="P${name}" style:family="paragraph"><style:paragraph-properties fo:orphans="${name}"/></style:style>`
	)
	.join("")

describe("a body's paragraphs edited while a save that deleted one uploads", () => {
	it("keep the ids and styles of their own when an earlier save is committed first", async () => {
		const d = await driveSession(
			odpBytes({
				automatic: STYLES,
				body: `<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="T" ${place(1)}><draw:text-box>${para("1")}${para("2")}${para("3")}</draw:text-box></draw:frame></draw:page>`
			}),
			"odp",
			[],
			LATE
		)

		await review(d.context, slideOf(d))
		await nudge(d, "T")
		await saveBeforeCommit(
			d,
			() => nudge(d, "T"),
			() => Promise.resolve()
		)

		const body = named(d, "T").text as TextBody

		expect(body.paragraphs.every(paragraph => paragraph.src !== undefined)).toBe(true)
		await run(d, {
			family: "text",
			kind: "setText",
			target: { slide: slideOf(d), id: named(d, "T").id },
			body: { ...body, paragraphs: body.paragraphs.slice(1) }
		})

		const saved = await d.save()
		const content = await contentOf(saved.bytes)

		expect(saved.result.kind).toBe("written")
		for (const name of ["2", "3"])
			expect(content).toMatch(
				new RegExp(`<text:p[^>]*text:style-name="P${name}"[^>]*xml:id="id${name}"[^>]*>(?:<text:span[^>]*>)?Line ${name}`, "u")
			)
	})

	it("keep the ids and styles of their own", async () => {
		const d = await driveSession(
			odpBytes({
				automatic: STYLES,
				body: `<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="T" ${place(1)}><draw:text-box>${para("1")}${para("2")}${para("3")}</draw:text-box></draw:frame></draw:page>`
			}),
			"odp"
		)

		await review(d.context, slideOf(d))

		const body = (): TextBody => named(d, "T").text as TextBody
		const set = (next: TextBody): Promise<void> =>
			run(d, { family: "text", kind: "setText", target: { slide: slideOf(d), id: named(d, "T").id }, body: next })
		const fresh = { pPr: {}, runs: [{ kind: "r" as const, text: "New", rPr: {} }] }

		await set({ ...body(), paragraphs: body().paragraphs.slice(1) })
		await saveDuring(d, () => set({ ...body(), paragraphs: [fresh, ...body().paragraphs] }))

		const saved = await d.save()
		const content = await contentOf(saved.bytes)

		expect(saved.result.kind).toBe("written")
		expect(content).toMatch(/<text:p[^>]*text:style-name="P2"[^>]*xml:id="id2"[^>]*>(?:<text:span[^>]*>)?Line 2/u)
		expect(content).toMatch(/<text:p[^>]*text:style-name="P3"[^>]*xml:id="id3"[^>]*>(?:<text:span[^>]*>)?Line 3/u)
	})

	for (const [what, edited, left] of [
		["taken out", (all: TextBody["paragraphs"]) => all.filter((_, k) => k !== 1), ["1", "3"]],
		["moved", (all: TextBody["paragraphs"]) => [...all.slice(1), ...all.slice(0, 1)], ["2", "3", "1"]]
	] as const)
		for (const during of ["duplicates its frame", "undoes the edit"] as const)
			it(`keep the styles of their own when one is ${what} and the edit during the upload ${during}`, async () => {
				const d = await driveSession(
					odpBytes({
						automatic: STYLES,
						body: `<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="T" ${place(1)}><draw:text-box>${para("1")}${para("2")}${para("3")}</draw:text-box></draw:frame></draw:page>`
					}),
					"odp"
				)

				await review(d.context, slideOf(d))

				const { id, text: body } = named(d, "T") as ShapeNode & { readonly text: TextBody }

				await run(d, {
					family: "text",
					kind: "setText",
					target: { slide: slideOf(d), id },
					body: { ...body, paragraphs: edited(body.paragraphs) }
				})
				await saveDuring(d, () =>
					during === "undoes the edit"
						? d.undo()
						: run(d, { family: "shape", kind: "duplicate", slide: slideOf(d), shapes: [id], dx: 360_000, dy: 0 })
				)

				const saved = await d.save()
				const content = await contentOf(saved.bytes)
				const found = [...content.matchAll(/<text:p([^>]*)>(?:<text:span[^>]*>)?Line (\d)/gu)].map(([, attributes, name]) => [
					name,
					new RegExp(
						`style:name="${/text:style-name="([^"]*)"/u.exec(attributes ?? "")?.[1] ?? ""}".*?fo:orphans="(\\d)"`,
						"u"
					).exec(content)?.[1]
				])
				const names = during === "undoes the edit" ? ["1", "2", "3"] : [...left, ...left]

				expect(saved.result.kind).toBe("written")
				expect(found).toEqual(names.map(name => [name, name]))
			})
})

it("keeps the paragraph styles of a frame duplicated with an edit no save has written", async () => {
	const d = await driveSession(
		odpBytes({
			automatic: STYLES,
			body: `<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="T" ${place(1)}><draw:text-box>${para("1")}${para("2")}${para("3")}</draw:text-box></draw:frame></draw:page>`
		}),
		"odp"
	)

	await review(d.context, slideOf(d))

	const { id, text: body } = named(d, "T") as ShapeNode & { readonly text: TextBody }

	await run(d, {
		family: "text",
		kind: "setText",
		target: { slide: slideOf(d), id },
		body: { ...body, paragraphs: body.paragraphs.slice(1) }
	})
	await run(d, { family: "shape", kind: "duplicate", slide: slideOf(d), shapes: [id], dx: 360_000, dy: 0 })

	const saved = await d.save()
	const content = await contentOf(saved.bytes)

	expect(saved.result.kind).toBe("written")
	expect([...content.matchAll(/<text:p[^>]*text:style-name="P(\d)"/gu)].map(match => match[1])).toEqual(["2", "3", "2", "3"])
})

describe("a table's rows changed", () => {
	// Each row's cell style says which it is in a property the model does not hold.
	const table = async (): Promise<Drive> => {
		const d = await driveSession(
			odpBytes({
				automatic: ["1", "2", "3"]
					.map(
						name =>
							`<style:style style:name="ce${name}" style:family="table-cell"><style:table-cell-properties style:decimal-places="${name}"/></style:style>`
					)
					.join(""),
				body:
					`<draw:page draw:name="P" draw:master-page-name="M"><draw:frame draw:name="T" ${place(1)}><table:table><table:table-column/>` +
					["1", "2", "3"]
						.map(
							name =>
								`<table:table-row><table:table-cell table:style-name="ce${name}"><text:p>Row ${name}</text:p></table:table-cell></table:table-row>`
						)
						.join("") +
					"</table:table></draw:frame></draw:page>"
			}),
			"odp"
		)

		await review(d.context, slideOf(d))

		return d
	}
	const deleteRow = (d: Drive, at: number): Promise<void> =>
		run(d, { family: "table", kind: "deleteRows", target: { slide: slideOf(d), id: named(d, "T").id }, at, count: 1 })
	// The rows' texts with the property their cell's style has.
	const rowsOf = async (bytes: Uint8Array | undefined): Promise<(string | undefined)[][]> => {
		const content = await contentOf(bytes)

		return [...content.matchAll(/<table:table-cell[^>]*table:style-name="([^"]*)"[^>]*>.*?(Row \d)/gu)].map(([, style, row]) => [
			row,
			new RegExp(`style:name="${style ?? ""}".*?decimal-places="(\\d)"`, "u").exec(content)?.[1]
		])
	}

	for (const during of [false, true])
		it(`keeps each cell its own style, rows taken out before and ${during ? "while" : "after"} the save uploads`, async () => {
			const d = await table()

			await deleteRow(d, 0)

			if (during) await saveDuring(d, () => deleteRow(d, 1))
			else {
				expect((await d.save()).result.kind).toBe("written")
				await deleteRow(d, 1)
			}

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect(await rowsOf(saved.bytes)).toEqual([["Row 2", "2"]])
		})
})

const NAMES = ["A", "B", "C", "D"] as const
// A click effect on each frame, its set carrying an attribute the model does not hold that names the frame.
const TIMING =
	'<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence">' +
	NAMES.map(
		name =>
			'<anim:par smil:begin="next"><anim:par smil:begin="0s"><anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-appear">' +
			`<anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id${name}" smil:attributeName="visibility" smil:to="visible" smil:keySplines="${name}"/></anim:par></anim:par></anim:par>`
	).join("") +
	"</anim:seq></anim:par>"

describe("a slide's effects edited while a save that took one out uploads", () => {
	const effects = (d: Drive): Map<string, number> => {
		const out = new Map<string, number>()
		const visit = (node: TimeNode, effect: number | undefined): void => {
			const own = node.ctn.presetClass === undefined ? effect : node.ctn.id

			if (node.kind === "behavior" && !isMediaBehavior(node.behavior)) {
				const target = node.behavior.common.target
				const shape = target.kind === "shape" ? nodeOf(d).shapes.find(each => each.id === target.shape) : undefined

				if (shape !== undefined && own !== undefined) out.set(shape.name, own)
			}

			for (const child of node.ctn.children) visit(child, own)
		}

		visit((nodeOf(d).timing as TimingTree).root, undefined)

		return out
	}
	const removeEffect = (d: Drive, name: string): Promise<void> =>
		run(d, { family: "timing", kind: "removeEffect", slide: slideOf(d), node: effects(d).get(name) as number })
	const edits: Record<string, { readonly edit: (d: Drive) => Promise<unknown>; readonly left: readonly string[] }> = {
		"takes another out": { edit: d => removeEffect(d, "C"), left: ["B", "D"] },
		"moves one": {
			edit: d => run(d, { family: "timing", kind: "moveEffect", slide: slideOf(d), node: effects(d).get("D") as number, to: 0 }),
			left: ["D", "B", "C"]
		},
		"undoes it": { edit: d => d.undo(), left: ["A", "B", "C", "D"] },
		"deletes a shape": { edit: d => remove(d, "B"), left: ["C", "D"] }
	}

	it("keeps each effect's own markup when an earlier save is committed first", async () => {
		const boxes = NAMES.map(
			(name, k) =>
				`<draw:frame draw:name="${name}" draw:id="id${name}" ${place(1 + k * 5)}><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
		).join("")
		const d = await open(boxes + TIMING, "", LATE)

		await removeEffect(d, "A")
		await saveBeforeCommit(
			d,
			() => removeEffect(d, "B"),
			() => run(d, { family: "timing", kind: "moveEffect", slide: slideOf(d), node: effects(d).get("D") as number, to: 0 })
		)

		const saved = await d.save()
		const sets = [...(await contentOf(saved.bytes)).matchAll(/<anim:set [^>]*>/gu)].map(([set]) => [
			/targetElement="id([A-D])/u.exec(set)?.[1],
			/keySplines="([A-D])"/u.exec(set)?.[1]
		])

		expect(saved.result.kind).toBe("written")
		expect(sets).toEqual([
			["D", "D"],
			["C", "C"]
		])
	})

	const boxes = NAMES.map(
		(name, k) =>
			`<draw:frame draw:name="${name}" draw:id="id${name}" ${place(1 + k * 5)}><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
	).join("")
	const targets = async (bytes: Uint8Array | undefined): Promise<(string | undefined)[]> =>
		[...(await contentOf(bytes)).matchAll(/smil:targetElement="id([A-D])"/gu)].map(match => match[1])
	const moveFirst = (d: Drive, name: string): Promise<void> =>
		run(d, { family: "timing", kind: "moveEffect", slide: slideOf(d), node: effects(d).get(name) as number, to: 0 })

	it("takes the same effect out again when its removal is undone while the save uploads, then redone", async () => {
		const d = await open(boxes + TIMING)

		await removeEffect(d, "A")
		await saveDuring(d, () => d.undo())
		await d.redo()
		expect([...effects(d).keys()]).toEqual(["B", "C", "D"])
		expect(await targets((await d.save()).bytes ?? d.drive.files.get(d.drive.current))).toEqual(["B", "C", "D"])
	})

	it("redoes a step on the effect it was for after a save of moved effects", async () => {
		const d = await open(boxes + TIMING)

		await moveFirst(d, "D")
		await removeEffect(d, "C")
		await d.undo()
		expect((await d.save()).result.kind).toBe("written")
		await d.redo()
		expect([...effects(d).keys()]).toEqual(["D", "A", "B"])

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(await targets(saved.bytes)).toEqual(["D", "A", "B"])
		await d.undo()
		await d.undo()
		expect([...effects(d).keys()]).toEqual(["A", "B", "C", "D"])
	})

	it("puts no effect back that was taken out while the save uploaded", async () => {
		const d = await open(boxes + TIMING)

		await removeEffect(d, "A")
		await saveDuring(d, () => removeEffect(d, "C"))
		await remove(d, "B", "D")
		expect((await d.save()).result.kind).toBe("written")
		await d.undo()

		const saved = await d.save()

		expect([...effects(d).keys()]).toEqual(["B", "D"])
		expect(saved.result.kind).toBe("written")
		expect(await targets(saved.bytes)).toEqual(["B", "D"])
	})

	it("writes only the effect edited once a save of moved ones landed", async () => {
		// D begins with A's end, or with an element the model has no node for; A's own set holds a comment.
		const timing = TIMING.replace('<anim:par smil:begin="next">', '<anim:par smil:begin="next" xml:id="first">')
			.replace(/(<anim:set [^>]*idA"[^>]*)\/>/u, "$1><!--own--></anim:set>")
			.replace(/(presentation:node-type="on-click"[^>]*><anim:set smil:begin=")0s(?="[^>]*idD")/u, "$1first.end;page1.begin")
		const d = await open(boxes + timing)

		expect(timing).toContain("first.end;page1.begin")
		await moveFirst(d, "D")
		expect((await d.save()).result.kind).toBe("written")

		const sets = async (bytes: Uint8Array | undefined): Promise<string[]> =>
			[...(await contentOf(bytes)).matchAll(/<anim:set .*?(?:\/>|<\/anim:set>)/gu)].map(([set]) => set)
		const before = await sets(d.drive.files.get(d.drive.current))

		expect(before.join("")).toContain("first.end;page1.begin")
		expect(before.join("")).toContain("<!--own-->")
		await removeEffect(d, "B")

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(await sets(saved.bytes)).toEqual(before.filter(set => !set.includes("idB")))
	})

	for (const [what, { edit, left }] of Object.entries(edits))
		it(`keeps each effect's own markup when the edit ${what}`, async () => {
			const boxes = NAMES.map(
				(name, k) =>
					`<draw:frame draw:name="${name}" draw:id="id${name}" ${place(1 + k * 5)}><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
			).join("")
			const d = await open(boxes + TIMING)

			await removeEffect(d, "A")
			await saveDuring(d, () => edit(d))
			// The time nodes' numbers stay their own.
			expect(new Set(effects(d).values()).size).toBe(left.length)

			const saved = await d.save()
			const sets = [...(await contentOf(saved.bytes)).matchAll(/<anim:set [^>]*>/gu)].map(([set]) => [
				/targetElement="id([A-D])/u.exec(set)?.[1],
				/keySplines="([A-D])"/u.exec(set)?.[1]
			])

			expect(saved.result.kind).toBe("written")
			expect(sets.map(([target]) => target)).toEqual(left)
			// An effect put back since is written from what the undo held or the model; none takes another's markup.
			for (const [target, own] of sets) expect([target, undefined]).toContain(own)
			for (const name of left.filter(each => each !== "A")) expect(sets).toContainEqual([name, name])
			expect((await d.save()).result.kind).toBe("unchanged")
		})
})

describe("a group changed while a save uploads", () => {
	const group = (members: string): string => `<draw:g draw:name="G">${members}</draw:g>`
	const change: Readonly<Record<string, (d: Drive) => Promise<void>>> = {
		"a member copied in it": d =>
			run(d, { family: "shape", kind: "duplicate", slide: slideOf(d), shapes: [named(d, "A").id], dx: 36_000, dy: 0 }),
		"a member deleted": d => remove(d, "A"),
		"a member moved": d => nudge(d, "A")
	}

	for (const [what, edit] of Object.entries(change))
		it(`${what}: is not locked by the next edit of its slide`, async () => {
			const d = await driveSession(
				odpBytes({
					body:
						`<draw:page draw:name="P" draw:master-page-name="M">${group(frame("A", 1) + frame("B", 8))}${frame("C", 15)}</draw:page>` +
						'<draw:page draw:name="Q" draw:master-page-name="M"/>'
				})
			)

			await review(d.context, slideOf(d))
			await run(d, { family: "slide", kind: "hide", slides: [d.session.deck.slides[1] as SlideRef], hidden: true })
			await saveDuring(d, () => edit(d))
			await nudge(d, "C")
			expect(named(d, "G").lock).toBeUndefined()

			const members = (named(d, "G").children ?? []).map(shape => shape.name)

			await nudge(d, "B")

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			const read = await driveSession(saved.bytes as Uint8Array)

			await review(read.context, slideOf(read))
			expect((named(read, "G").children ?? []).map(shape => shape.name)).toEqual(members)
		})
})

describe("a slide copied while a save gives it its first notes", () => {
	const notes = (d: Drive, at: number, value: string): Promise<void> =>
		run(d, {
			family: "notes",
			kind: "setNotes",
			slide: d.session.deck.slides[at] as SlideRef,
			body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: value, rPr: {} }] }] }
		})

	it("keeps notes edited on the copy once it was undone and made again during the next save", async () => {
		const d = await open(frame("A", 1))

		await notes(d, 0, "Said")
		await saveDuring(d, () => run(d, { family: "slide", kind: "duplicate", slide: slideOf(d) }))
		await saveDuring(d, async () => {
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await d.redo()).toMatchObject({ ok: true })
		})
		await notes(d, 1, "Other")

		const { result, bytes } = await d.save()

		expect(result.kind).toBe("written")
		expect([...(await contentOf(bytes)).matchAll(/>(Said|Other)</gu)].map(match => match[1])).toEqual(["Said", "Other"])
	})
})
