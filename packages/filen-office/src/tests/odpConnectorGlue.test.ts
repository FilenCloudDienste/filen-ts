import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOdp } from "../core/odp/read/document"
import { freshOdp } from "../core/odp/write/fresh"
import { presetSites } from "../core/presentation/connectionSites"
import { odfGlueAt, reroutedRoute, routeEnds } from "../core/presentation/connectors"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import { lineEnds, type PlacedShape } from "../core/presentation/edit/commands/shape"
import type { DeckOp } from "../core/presentation/edit/ops"
import { PATH_LINE, PATH_MOVE, type Geometry, type ShapeNode, type SlideNode, type SlideRef, type Xfrm } from "../core/presentation/model"
import { ShapeDrag, endsOf, handleAt } from "../react/presentation/edit/handles"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { buildPptx, xfrm } from "./pptxFixtures"
import { pptxServices } from "./odpWriteFreshFixtures"
import { openDeck } from "./pptxWriteFixtures"

// Glued connectors in ODP (draw:connector draw:start-shape, draw:end-shape and their glue points): read onto the
// connector as the connection sites they land on, carried along when the shapes move, written back by id, and an
// elbow or curved connector written as a routed draw:connector (svg:d), from an edit or a pptx conversion.

const CM = 360_000

function never(): never {
	throw new Error("unexpected undefined")
}

// A at the left (id "a"), B at the right (id "b" unless `bId` is empty), connector C from A's right glue point (1) to
// B's left one (3), and line L along the bottom glued to nothing.
function odp(options: { readonly bId?: string; readonly bY?: string; readonly connector?: string } = {}): Uint8Array {
	const bId = options.bId ?? "b"
	const ids = bId === "" ? "" : ` xml:id="${bId}" draw:id="${bId}"`
	const connector =
		options.connector ??
		`<draw:connector draw:name="C" draw:type="line" draw:start-shape="a" draw:start-glue-point="1" draw:end-shape="${bId}" draw:end-glue-point="3" svg:x1="3cm" svg:y1="2cm" svg:x2="8cm" svg:y2="2cm"><text:p/></draw:connector>`

	return odpBytes({
		body: page(
			'<draw:rect draw:name="A" xml:id="a" draw:id="a" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/>' +
				`<draw:rect draw:name="B"${ids} svg:x="8cm" svg:y="${options.bY ?? "1cm"}" svg:width="2cm" svg:height="2cm"/>` +
				connector +
				'<draw:line draw:name="L" svg:x1="1cm" svg:y1="6cm" svg:x2="10cm" svg:y2="6cm"><text:p/></draw:line>'
		)
	})
}

// The first page of an ODP package as read.
async function firstPage(bytes: Uint8Array): Promise<SlideNode> {
	const opened = await openOdp(bytesSource(bytes))

	if (opened.kind !== "opened") throw new Error(opened.reason)

	return opened.parts.slide(opened.deck.slides[0] ?? never())
}

function named(node: SlideNode, name: string): ShapeNode {
	return node.shapes.find(shape => shape.name === name) ?? never()
}

function content(bytes: Uint8Array): string {
	return strFromU8(unzipSync(bytes)["content.xml"] ?? never())
}

// The element named `name` in content.xml: its start tag.
function tagOf(xml: string, name: string): string {
	return new RegExp(`<[a-z:]+ [^>]*draw:name="${name}"[^>]*>`, "u").exec(xml)?.[0] ?? never()
}

async function slideOfSession(session: Awaited<ReturnType<typeof driveSession>>): Promise<SlideNode> {
	const ref = session.session.deck.slides[0] ?? never()

	return (await odpParts(session.session.deck)?.slide(ref)) ?? never()
}

function moved(ref: SlideRef, id: number, to: Xfrm): DeckOp {
	return { family: "shape", kind: "setXfrm", target: { slide: ref, id }, xfrm: to }
}

describe("reading glued ODP connectors", () => {
	it("reads draw:start-shape and draw:end-shape as the sites of those shapes their glue points are at", async () => {
		const node = await firstPage(odp())
		const a = named(node, "A")
		const b = named(node, "B")

		// ODF's right glue point is a rectangle's right site (a:cxnLst index 3), its left one index 1.
		expect(named(node, "C").connection).toEqual({ start: { id: a.id, idx: 3 }, end: { id: b.id, idx: 1 } })
		expect(named(node, "L").connection).toBeUndefined()
	})

	it("starts a routed connector's box at its first end, its route mirrored to match", async () => {
		const routed =
			'<draw:connector draw:name="C" svg:x1="8cm" svg:y1="2cm" svg:x2="3cm" svg:y2="5cm" svg:d="M8000 2000 L5500 2000 L5500 5000 L3000 5000"><text:p/></draw:connector>'
		const node = await firstPage(odp({ connector: routed }))
		const connector = named(node, "C")
		const ends = lineEnds(connector.xfrm ?? never())

		expect(connector.xfrm).toMatchObject({ flipH: true, flipV: false })
		expect(ends.start.x).toBeCloseTo(8 * CM, -2)
		expect(ends.start.y).toBeCloseTo(2 * CM, -2)
		expect(ends.end.x).toBeCloseTo(3 * CM, -2)
		expect(ends.end.y).toBeCloseTo(5 * CM, -2)
	})
})

describe("editing glued ODP connectors", () => {
	it("carries a glued end along when its shape moves, and writes the connector still glued", async () => {
		const h = await driveSession(odp())
		const node = await slideOfSession(h)
		const b = named(node, "B")

		expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), y: 3 * CM }))).toMatchObject({ ok: true })
		expect(lineEnds(named(node, "C").xfrm ?? never()).end).toEqual({ x: 8 * CM, y: 4 * CM })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const tag = tagOf(content(saved.bytes ?? never()), "C")

		expect(tag).toContain('svg:y2="4cm"')
		expect(tag).toContain('draw:start-shape="a"')
		expect(tag).toContain('draw:end-shape="b"')

		const back = await firstPage(saved.bytes ?? never())

		expect(named(back, "C").connection).toEqual({
			start: { id: named(back, "A").id, idx: 3 },
			end: { id: named(back, "B").id, idx: 1 }
		})
	})

	it("re-routes a routed connector whose shape moves, writing its route anew", async () => {
		const routed =
			'<draw:connector draw:name="C" draw:type="standard" draw:start-shape="a" draw:start-glue-point="1" draw:end-shape="b" draw:end-glue-point="3" ' +
			'svg:x1="3cm" svg:y1="2cm" svg:x2="8cm" svg:y2="5cm" svg:viewBox="0 0 5000 3000" svg:d="M3000 2000 L5500 2000 L5500 5000 L8000 5000"><text:p/></draw:connector>'
		const h = await driveSession(odp({ bY: "4cm", connector: routed }))
		const node = await slideOfSession(h)
		const b = named(node, "B")

		// B from 4 cm down to 6 cm: its left glue point, and the route's end, from 5 cm to 7 cm.
		expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), y: 6 * CM }))).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const tag = tagOf(content(saved.bytes ?? never()), "C")

		expect(tag).toContain('svg:y2="7cm"')
		expect(tag).toMatch(/svg:d="M3000 2000 L5500 2000 L5500 7000 L8000 7000"/u)
		expect(tag).toContain('draw:end-shape="b"')
	})

	// A U-shaped route (both ends glued to the bottoms of A and B): its bounds reach below its ends, so its ends are
	// not corners of its box.
	const uRoute =
		'<draw:connector draw:name="C" draw:type="standard" draw:start-shape="a" draw:start-glue-point="2" draw:end-shape="b" draw:end-glue-point="2" ' +
		'svg:x1="2cm" svg:y1="3cm" svg:x2="9cm" svg:y2="3cm" svg:viewBox="0 0 7000 1000" svg:d="M2000 3000 L2000 4000 L9000 4000 L9000 3000"><text:p/></draw:connector>'

	// svg:x1 to svg:y2 of a connector's start tag (cm) and the first and last points of its svg:d (cm).
	function routeOf(tag: string): { ends: number[]; first: number[]; last: number[] } {
		const length = (name: string): number => Number(new RegExp(` ${name}="(-?[\\d.]+)cm"`, "u").exec(tag)?.[1] ?? Number.NaN)
		const points = [...(/ svg:d="([^"]*)"/u.exec(tag)?.[1] ?? "").matchAll(/(-?\d+) (-?\d+)/gu)].map(match => [
			Number(match[1]) / 1000,
			Number(match[2]) / 1000
		])

		return {
			ends: [length("svg:x1"), length("svg:y1"), length("svg:x2"), length("svg:y2")],
			first: points[0] ?? never(),
			last: points.at(-1) ?? never()
		}
	}

	it("re-routes a route that leaves the span of its ends, its written ends where the route starts and ends", async () => {
		const h = await driveSession(odp({ connector: uRoute }))
		const node = await slideOfSession(h)
		const b = named(node, "B")

		// B 1 cm down: its bottom glue point, the route's end, from (9, 3) to (9, 4).
		expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), y: 2 * CM }))).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const route = routeOf(tagOf(content(saved.bytes ?? never()), "C"))

		expect(route.ends).toEqual([2, 3, 9, 4])
		expect(route.first).toEqual([2, 3])
		expect(route.last).toEqual([9, 4])

		const back = await firstPage(saved.bytes ?? never())

		expect(named(back, "C").connection).toEqual({
			start: { id: named(back, "A").id, idx: 2 },
			end: { id: named(back, "B").id, idx: 2 }
		})
	})

	it("drags a route's end sideways with its last segment, which stays vertical", async () => {
		const h = await driveSession(odp({ connector: uRoute }))
		const node = await slideOfSession(h)
		const b = named(node, "B")

		// B 1 cm right: the route's end from (9, 3) to (10, 3), the bend above it with it.
		expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), x: 9 * CM }))).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const tag = tagOf(content(saved.bytes ?? never()), "C")

		expect(tag).toMatch(/svg:d="M2000 3000 L2000 4000 L10000 4000 L10000 3000"/u)
		expect(routeOf(tag).ends).toEqual([2, 3, 10, 3])
	})

	it("keeps an end segment leaving its glue point the way it did when its end moves along it", async () => {
		for (const [down, middle] of [
			[1, 4500],
			[2, 5500]
		] as const) {
			const h = await driveSession(odp({ connector: uRoute }))
			const node = await slideOfSession(h)
			const b = named(node, "B")

			// B down: its bottom glue point, the route's end, from (9, 3) down onto the end segment, which keeps leaving it
			// downwards (at least 5 mm) under B.
			expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), y: (1 + down) * CM }))).toMatchObject({ ok: true })

			const saved = await h.save()

			expect(saved.result.kind).toBe("written")

			const tag = tagOf(content(saved.bytes ?? never()), "C")
			const end = String((3 + down) * 1000)

			expect(tag).toContain(`svg:d="M2000 3000 L2000 ${String(middle)} L9000 ${String(middle)} L9000 ${end}"`)
			expect(routeOf(tag).ends).toEqual([2, 3, 9, 3 + down])
		}
	})

	it("drags a route's end from where the route ends, re-routing it to leave the side it is glued to", async () => {
		const h = await driveSession(odp({ connector: uRoute }))
		const node = await slideOfSession(h)
		const b = named(node, "B")

		// B 1 cm right: the route runs 2..10 × 3..4 cm, its end at (10, 3), not a corner of its box.
		expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), x: 9 * CM }))).toMatchObject({ ok: true })

		const connector = named(node, "C")
		const before = connector.props?.geometry
		const placed: PlacedShape = {
			id: connector.id,
			xfrm: connector.xfrm ?? never(),
			line: true,
			connection: connector.connection ?? never(),
			route: before ?? never()
		}

		expect(endsOf(placed).end.x).toBeCloseTo(10 * CM, -2)
		expect(endsOf(placed).end.y).toBeCloseTo(3 * CM, -2)
		expect(handleAt([placed], { x: 10 * CM, y: 3 * CM }, 1000, 0, 1000)).toEqual({ kind: "end", id: connector.id, end: "end" })
		expect(handleAt([placed], { x: 10 * CM, y: 4 * CM }, 1000, 0, 1000)).toBeUndefined()

		// Dropped on B's left glue point (9, 2): the end segment now leaves B leftwards.
		const box = named(node, "B").xfrm ?? never()
		const drag = new ShapeDrag({
			kind: "end",
			slide: node.ref,
			shapes: [placed],
			id: connector.id,
			end: "end",
			start: { x: 10 * CM, y: 3 * CM },
			threshold: 0.2 * CM,
			glue: [{ id: b.id, xfrm: box, sites: Array.from(presetSites("rect", box.cx, box.cy) ?? never()) }]
		})
		const frame = drag.move({ x: 9 * CM + 100, y: 2 * CM - 100 }, { shift: false, ctrl: false, alt: false })
		const dropped = frame.shapes[0] ?? never()

		expect(frame.glued).toEqual({ x: 9 * CM, y: 2 * CM })
		expect(endsOf(dropped).end.x).toBeCloseTo(9 * CM, -2)
		expect(endsOf(dropped).end.y).toBeCloseTo(2 * CM, -2)
		expect(endsOf(dropped).start.x).toBeCloseTo(2 * CM, -2)
		expect(endsOf(dropped).start.y).toBeCloseTo(3 * CM, -2)

		const op = drag.end() ?? never()

		expect(op).toMatchObject({
			ops: [{ kind: "setXfrms", xfrms: [{ id: connector.id, geometry: { kind: "custom" } }] }, { kind: "setConnection" }]
		})
		expect(await h.command(op)).toMatchObject({ ok: true })
		expect(named(node, "C").connection).toEqual({ start: connector.connection?.start, end: { id: b.id, idx: 1 } })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const tag = tagOf(content(saved.bytes ?? never()), "C")

		expect(tag).toContain('draw:end-shape="b" draw:end-glue-point="3"')
		expect(tag).toMatch(/svg:d="M2000 3000 L2000 3500 L8500 3500 L8500 2000 L9000 2000"/u)
		expect(routeOf(tag).ends).toEqual([2, 3, 9, 2])

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(named(node, "C").props?.geometry).toEqual(before)
		expect(named(node, "C").xfrm).toEqual(placed.xfrm)
		expect(named(node, "C").connection).toEqual(connector.connection)
	})

	it("puts a re-routed route back on undo", async () => {
		const h = await driveSession(odp({ connector: uRoute }))
		const node = await slideOfSession(h)
		const b = named(node, "B")
		const before = named(node, "C").props?.geometry

		expect(await h.command(moved(node.ref, b.id, { ...(b.xfrm ?? never()), x: 9 * CM }))).toMatchObject({ ok: true })
		expect(named(node, "C").props?.geometry).not.toEqual(before)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(named(node, "C").props?.geometry).toEqual(before)
	})

	it("unglues the end on a deleted shape in the file", async () => {
		const h = await driveSession(odp())
		const node = await slideOfSession(h)
		const a = named(node, "A")

		expect(await h.command({ family: "shape", kind: "delete", slide: node.ref, shapes: [a.id] })).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const tag = tagOf(content(saved.bytes ?? never()), "C")

		expect(tag).not.toContain("draw:start-shape")
		expect(tag).not.toContain("draw:start-glue-point")
		expect(tag).toContain('draw:end-shape="b"')
	})

	it("glues a line as a connector, naming the shape it is glued to when that shape has no id", async () => {
		const h = await driveSession(odp({ bId: "" }))
		const node = await slideOfSession(h)
		const a = named(node, "A")
		const b = named(node, "B")
		const line = named(node, "L")

		expect(
			await h.command({
				family: "shape",
				kind: "setConnection",
				target: { slide: node.ref, id: line.id },
				connection: { start: { id: a.id, idx: 2 }, end: { id: b.id, idx: 2 } }
			})
		).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const xml = content(saved.bytes ?? never())
		const tag = tagOf(xml, "L")
		const given = / xml:id="([^"]+)"/u.exec(tagOf(xml, "B"))?.[1] ?? never()

		expect(tag).toMatch(/^<draw:connector /u)
		expect(tag).toContain('draw:type="line"')
		expect(tag).toContain('draw:start-shape="a"')
		expect(tag).toContain(`draw:end-shape="${given}"`)
		expect(xml).not.toContain("</draw:line>")

		const back = await firstPage(saved.bytes ?? never())

		expect(named(back, "L").connection?.end?.id).toBe(named(back, "B").id)
	})

	// (An element the page shows of its master has none on the page to name.)
	it("writes the end on a footer the page shows of its master unglued, naming no element the file lacks", async () => {
		const h = await driveSession(
			odpBytes({
				automatic:
					'<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:display-footer="true" presentation:display-page-number="true"/></style:style>',
				body:
					'<presentation:footer-decl presentation:name="ftr1">The footer</presentation:footer-decl>' +
					page(
						'<draw:rect draw:name="A" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/><draw:line draw:name="L" svg:x1="1cm" svg:y1="6cm" svg:x2="10cm" svg:y2="6cm"><text:p/></draw:line>',
						'draw:style-name="dp1" draw:master-page-name="M" presentation:use-footer-name="ftr1"'
					)
			})
		)
		const node = await slideOfSession(h)
		const inherited = node.shapes.filter(shape => shape.synthetic === true)

		expect(inherited.length).toBeGreaterThan(0)

		for (const field of inherited) {
			expect(
				await h.command({
					family: "shape",
					kind: "setConnection",
					target: { slide: node.ref, id: named(node, "L").id },
					connection: { start: { id: named(node, "A").id, idx: 2 }, end: { id: field.id, idx: 0 } }
				})
			).toMatchObject({ ok: true })

			const saved = await h.save()

			expect(["written", "unchanged"]).toContain(saved.result.kind)
			if (saved.bytes === undefined) continue

			const xml = content(saved.bytes)
			const ids = new Set([...xml.matchAll(/ xml:id="([^"]+)"/gu)].map(match => match[1]))
			const tag = tagOf(xml, "L")

			expect([...tag.matchAll(/draw:(?:start|end)-shape="([^"]*)"/gu)].map(match => ids.has(match[1]))).toEqual([true])
			expect(tag).not.toContain("draw:end-")
			expect(named(await firstPage(saved.bytes), "L").connection?.end).toBeUndefined()
		}
	})

	it("writes a new elbow connector glued to two shapes as a routed draw:connector, read back as its route", async () => {
		const h = await driveSession(odp())
		const node = await slideOfSession(h)
		const a = named(node, "A")
		const b = named(node, "B")
		const insert = insertShapeOp({ size: h.session.deck.size, format: "odp" }, node.ref, "bentConnector3", 99)

		expect(await h.command(insert)).toMatchObject({ ok: true })
		expect(
			await h.command(moved(node.ref, 99, { x: 3 * CM, y: 2 * CM, cx: 5 * CM, cy: 2 * CM, rot: 0, flipH: false, flipV: false }))
		).toMatchObject({ ok: true })
		expect(
			await h.command({
				family: "shape",
				kind: "setConnection",
				target: { slide: node.ref, id: 99 },
				connection: { start: { id: a.id, idx: 3 }, end: { id: b.id, idx: 2 } }
			})
		).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const xml = content(saved.bytes ?? never())
		const tag = /<draw:connector [^>]*draw:type="standard"[^>]*>/u.exec(xml)?.[0] ?? never()

		expect(tag).toContain('draw:start-shape="a" draw:start-glue-point="1"')
		expect(tag).toContain('draw:end-shape="b" draw:end-glue-point="2"')
		expect(tag).toMatch(/svg:d="M3000 2000 L5500 2000 L5500 4000 L8000 4000"/u)

		const back = await firstPage(saved.bytes ?? never())
		const elbow = back.shapes.find(shape => shape.kind === "cxnSp" && shape.props?.geometry?.kind === "custom") ?? never()

		expect(elbow.connection).toEqual({ start: { id: named(back, "A").id, idx: 3 }, end: { id: named(back, "B").id, idx: 2 } })
	})
})

describe("glued connectors on new slides", () => {
	type Drive = Awaited<ReturnType<typeof driveSession>>

	// A slide added at `at` with two boxes and a connector glued to both, their ids the slide's first free ones.
	async function addGluedSlide(h: Drive, at: number): Promise<void> {
		const deck = h.session.deck
		const layout = (await slideOfSession(h)).parent ?? never()
		const before = new Set(deck.slides)

		expect(await h.command({ family: "slide", kind: "add", at, layout })).toMatchObject({ ok: true })

		const ref = deck.slides.find(each => !before.has(each)) ?? never()
		const node = deck.nodes.get(ref) ?? never()
		const placeholders = node.shapes.map(shape => shape.id)

		if (placeholders.length > 0)
			expect(await h.command({ family: "shape", kind: "delete", slide: ref, shapes: placeholders })).toMatchObject({ ok: true })

		for (const [id, preset] of [
			[1, "rect"],
			[2, "rect"],
			[3, "line"]
		] as const)
			expect(await h.command(insertShapeOp({ size: deck.size, format: "odp" }, ref, preset, id))).toMatchObject({ ok: true })

		expect(node.shapes.map(shape => shape.id)).toEqual([1, 2, 3])
		expect(
			await h.command({
				family: "shape",
				kind: "setConnection",
				target: { slide: ref, id: 3 },
				connection: { start: { id: 1, idx: 3 }, end: { id: 2, idx: 1 } }
			})
		).toMatchObject({ ok: true })
	}

	// Every element's xml:id in content.xml, and each page's own ones with the ids its glue names.
	function idsOf(xml: string): { readonly all: string[]; readonly pages: { readonly ids: string[]; readonly glue: string[] }[] } {
		const values = (markup: string, attribute: string): string[] =>
			[...markup.matchAll(new RegExp(` ${attribute}="([^"]+)"`, "gu"))].map(match => match[1] ?? "")

		return {
			all: values(xml, "xml:id"),
			pages: [...xml.matchAll(/<draw:page [\s\S]*?<\/draw:page>/gu)].map(([markup]) => ({
				ids: values(markup, "xml:id"),
				glue: values(markup, "draw:(?:start|end)-shape")
			}))
		}
	}

	async function expectOwnGlue(h: Drive, glued: readonly number[]): Promise<string[]> {
		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const { all, pages } = idsOf(content(saved.bytes ?? never()))

		expect(new Set(all).size).toBe(all.length)

		for (const index of glued) {
			expect(pages[index]?.glue).toHaveLength(2)
			expect(pages[index]?.ids).toEqual(expect.arrayContaining(pages[index]?.glue ?? never()))
		}

		return all
	}

	it("names the boxes of two new slides apart, each connector glued to its own slide's", async () => {
		const h = await driveSession(odp())

		await addGluedSlide(h, 1)
		await addGluedSlide(h, 2)
		await expectOwnGlue(h, [0, 1, 2])
	})

	it("names a new slide's boxes apart from ids the deck already has", async () => {
		const h = await driveSession(
			odpBytes({
				body: page(
					["id1", "id2", "id3"]
						.map(id => `<draw:rect xml:id="${id}" draw:id="${id}" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/>`)
						.join("")
				)
			})
		)

		// Before the source page, so the first of two elements with one id would be the new one.
		await addGluedSlide(h, 0)

		expect(await expectOwnGlue(h, [0])).toEqual(expect.arrayContaining(["id1", "id2", "id3"]))
	})
})

describe("re-routing an elbow", () => {
	// A route along one vertical line through a middle point, its ends moved apart sideways.
	const straight: Geometry = {
		kind: "custom",
		guides: [],
		paths: [
			{
				w: 0,
				h: 10 * CM,
				fill: "none",
				stroke: true,
				extrusionOk: false,
				commands: Uint8Array.of(PATH_MOVE, PATH_LINE, PATH_LINE),
				coords: Float64Array.of(0, 0, 0, 5 * CM, 0, 10 * CM)
			}
		]
	}
	const box: Xfrm = { x: 0, y: 0, cx: 0, cy: 10 * CM, rot: 0, flipH: false, flipV: false }

	it("moves a middle point on the line between its ends once, stepping halfway between the moved ends", () => {
		const ends = routeEnds(straight, box)
		const next = reroutedRoute(straight, box, ends, { x: CM, y: 0 }, { x: 3 * CM, y: 10 * CM }, true)
		const route = next.geometry ?? never()
		const path = route.kind === "custom" ? (route.paths[0] ?? never()) : never()

		expect(routeEnds(route, next.xfrm)).toEqual({ start: { x: CM, y: 0 }, end: { x: 3 * CM, y: 10 * CM } })
		expect(next.xfrm).toMatchObject({ x: CM, y: 0, cx: 2 * CM, cy: 10 * CM })
		expect(Array.from(path.coords)).toEqual([0, 0, 0, 5 * CM, 2 * CM, 5 * CM, 2 * CM, 10 * CM])
	})
})

describe("converting glued connectors to ODP", () => {
	it("writes a glued elbow connector as a routed draw:connector glued to the shapes it joins", async () => {
		const rect = (id: number, x: number): string =>
			`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="Box ${String(id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(x, 0, 1_000_000, 1_000_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:sp>`
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						rect(2, 0) +
						rect(3, 3_000_000) +
						'<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4" name="Elbow"/><p:cNvCxnSpPr><a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="1"/></p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>' +
						`<p:spPr>${xfrm(1_000_000, 500_000, 2_000_000, 0)}<a:prstGeom prst="bentConnector3"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp>`
				}
			]
		})
		const opened = await openDeck(bytes)
		const services = pptxServices(opened.deck, opened.parts)

		await services.preload()

		const fresh = await freshOdp(opened.deck, services)

		if ("kind" in fresh) throw new Error(`refused ${fresh.reason}`)

		const change = fresh.parts.find(entry => entry.name === "content.xml") ?? never()
		const xml = new TextDecoder().decode(change.bytes as Uint8Array)
		const tag = tagOf(xml, "Elbow")
		const id = (name: string): string => / xml:id="([^"]+)"/u.exec(tagOf(xml, name))?.[1] ?? never()

		expect(tag).toMatch(/^<draw:connector /u)
		expect(tag).toContain('draw:type="standard"')
		expect(tag).toContain(`draw:start-shape="${id("Box 2")}" draw:start-glue-point="1"`)
		expect(tag).toContain(`draw:end-shape="${id("Box 3")}" draw:end-glue-point="3"`)
		expect(tag).toContain("svg:d=")
		expect(fresh.report.approximated["outline bentConnector3"]).toBeUndefined()
	})

	it("writes an end on a site ODF has no glue point for unglued, counted approximated", async () => {
		const shape = (id: number, x: number, preset: string): string =>
			`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="Box ${String(id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(x, 0, 1_000_000, 1_000_000)}<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom></p:spPr></p:sp>`
		// An ellipse's sites past the middles of its sides (its diagonals): the first such index.
		const sites = presetSites("ellipse", 1_000_000, 1_000_000) ?? never()
		let diagonal = -1

		for (let k = 0; k + 1 < sites.length && diagonal < 0; k += 2)
			if (odfGlueAt(1_000_000, 1_000_000, sites[k] ?? 0, sites[k + 1] ?? 0) === undefined) diagonal = k / 2

		expect(diagonal).toBeGreaterThanOrEqual(0)

		const bytes = buildPptx({
			slides: [
				{
					shapes:
						shape(2, 0, "rect") +
						shape(3, 3_000_000, "ellipse") +
						`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4" name="Elbow"/><p:cNvCxnSpPr><a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="${String(diagonal)}"/></p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>` +
						`<p:spPr>${xfrm(1_000_000, 500_000, 2_000_000, 0)}<a:prstGeom prst="bentConnector3"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp>`
				}
			]
		})
		const opened = await openDeck(bytes)
		const services = pptxServices(opened.deck, opened.parts)

		await services.preload()

		const fresh = await freshOdp(opened.deck, services)

		if ("kind" in fresh) throw new Error(`refused ${fresh.reason}`)

		const change = fresh.parts.find(entry => entry.name === "content.xml") ?? never()
		const tag = tagOf(new TextDecoder().decode(change.bytes as Uint8Array), "Elbow")

		expect(tag).toContain('draw:start-glue-point="1"')
		expect(tag).not.toContain("draw:end-shape")
		expect(fresh.report.approximated["connector glued to a point other than a side's middle"]).toBe(1)
	})
})
