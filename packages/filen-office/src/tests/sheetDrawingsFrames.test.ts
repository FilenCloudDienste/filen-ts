import { describe, expect, it } from "vitest"
import { ITEM_FLOATS, ItemFloat } from "../core/drawingml/displayList"
import type { SheetSessionApi } from "../core/sheet/protocol"
import type { DrawingAnchor, DrawingMarker } from "../core/xlsx/drawings/anchor"
import type { SheetDrawingObject, SheetDrawings } from "../core/xlsx/drawings/feature"
import type { SheetDrawingData } from "../core/xlsx/drawings/render"
import { buildFixture, savedBytes } from "./sheetSessionFixtures"
import { changeOf, entries, settle } from "./sheetNotesFixtures"
import { DRAWINGS, PNG, openDrawings, withMedia, wsDr } from "./sheetDrawingsFixtures"
import { TYPES } from "./xlsxRefsFixtures"

// The frame an object is drawn in: a straight line's keeps its length and a pixel of the side it has none of, an
// object turned by about a quarter has the box its two-cell anchor holds turned (as Excel writes it).

const PX = 9525

async function drawingsOf(session: SheetSessionApi, sheet: number): Promise<SheetDrawings | undefined> {
	await session.layout(sheet)
	await settle()

	return (await session.layout(sheet)).extensions?.drawings
}

function markerMarkup(name: string, at: DrawingMarker): string {
	return `<xdr:${name}><xdr:col>${String(at.col)}</xdr:col><xdr:colOff>${String(at.colOff)}</xdr:colOff><xdr:row>${String(at.row)}</xdr:row><xdr:rowOff>${String(at.rowOff)}</xdr:rowOff></xdr:${name}>`
}

function at(row: number, col: number): DrawingMarker {
	return { row, col, rowOff: 0, colOff: 0 }
}

function anchored(from: DrawingMarker, to: DrawingMarker, content: string): string {
	return `<xdr:twoCellAnchor>${markerMarkup("from", from)}${markerMarkup("to", to)}${content}<xdr:clientData/></xdr:twoCellAnchor>`
}

interface Xfrm {
	readonly x?: number
	readonly y?: number
	readonly cx: number
	readonly cy: number
	readonly rot?: number
	// a:xfrm's children past its extent (a group's child space).
	readonly inner?: string
}

function xfrm(box: Xfrm): string {
	return `<a:xfrm${box.rot === undefined ? "" : ` rot="${String(box.rot)}"`}><a:off x="${String(box.x ?? 0)}" y="${String(box.y ?? 0)}"/><a:ext cx="${String(box.cx)}" cy="${String(box.cy)}"/>${box.inner ?? ""}</a:xfrm>`
}

const LINE = '<a:ln w="9525"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln>'

function connector(box: Xfrm): string {
	return (
		'<xdr:cxnSp macro=""><xdr:nvCxnSpPr><xdr:cNvPr id="2" name="It"/><xdr:cNvCxnSpPr/></xdr:nvCxnSpPr>' +
		`<xdr:spPr>${xfrm(box)}<a:prstGeom prst="line"><a:avLst/></a:prstGeom>${LINE}</xdr:spPr></xdr:cxnSp>`
	)
}

function picture(box: Xfrm): string {
	return (
		'<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="It"/><xdr:cNvPicPr/></xdr:nvPicPr>' +
		'<xdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>' +
		`<xdr:spPr>${xfrm(box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>`
	)
}

function shape(name: string, box: Xfrm): string {
	return (
		`<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="3" name="${name}"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr>${xfrm(box)}` +
		'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></xdr:spPr></xdr:sp>'
	)
}

async function open(...objects: string[]): Promise<{ session: SheetSessionApi; sheet: number }> {
	const { session, sheets } = await openDrawings(
		withMedia(
			buildFixture({
				...DRAWINGS,
				parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(...objects), type: TYPES.drawing } }
			}),
			{ "xl/media/image1.png": PNG }
		)
	)

	return { session, sheet: sheets[0] ?? 0 }
}

async function objectAt(session: SheetSessionApi, sheet: number): Promise<SheetDrawingObject> {
	const object = (await drawingsOf(session, sheet))?.objects.at(-1)

	if (object === undefined) throw new Error("no object")

	return object
}

async function drawn(session: SheetSessionApi, sheet: number): Promise<SheetDrawingData> {
	const object = await objectAt(session, sheet)
	const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })

	if (rendered?.kind !== "drawing") throw new Error("not drawn")

	return rendered.drawing
}

// The frame's size, and the box an item covers in it (x, y, width, height), px.
function placed(drawing: SheetDrawingData, item = 0): { frame: number[]; box: number[] } {
	const f = (index: number): number => drawing.itemFloats[item * ITEM_FLOATS + index] ?? 0
	const corners = [
		[f(ItemFloat.X), f(ItemFloat.Y)],
		[f(ItemFloat.X) + f(ItemFloat.WIDTH), f(ItemFloat.Y) + f(ItemFloat.HEIGHT)]
	].map(([x = 0, y = 0]) => [
		f(ItemFloat.A) * x + f(ItemFloat.C) * y + f(ItemFloat.E),
		f(ItemFloat.B) * x + f(ItemFloat.D) * y + f(ItemFloat.F)
	])
	const xs = corners.map(corner => corner[0] ?? 0)
	const ys = corners.map(corner => corner[1] ?? 0)
	const round = (value: number): number => Math.round(value * 100) / 100 + 0

	return {
		frame: [round(drawing.width), round(drawing.height)],
		box: [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].map(round)
	}
}

const QUARTER = 5_400_000

describe("a straight line's frame", () => {
	it("is its length and one pixel, the line at its edge wherever it is on the sheet", async () => {
		const flat = await open(anchored(at(4, 1), at(4, 6), connector({ x: 64 * PX, y: 80 * PX, cx: 320 * PX, cy: 0 })))

		expect(placed(await drawn(flat.session, flat.sheet))).toEqual({ frame: [320, 1], box: [0, 0, 320, 0] })
		flat.session.close()

		const upright = await open(anchored(at(4, 1), at(9, 1), connector({ x: 64 * PX, y: 80 * PX, cx: 0, cy: 100 * PX })))

		expect(placed(await drawn(upright.session, upright.sheet))).toEqual({ frame: [1, 100], box: [0, 0, 0, 100] })
		upright.session.close()
	})

	it("is no thinner than a pixel for a line almost straight", async () => {
		const { session, sheet } = await open(anchored(at(4, 1), at(4, 6), connector({ cx: 320 * PX, cy: PX / 5 })))

		expect(placed(await drawn(session, sheet)).frame).toEqual([320, 1])
		session.close()
	})

	it("is the size a gallery line is inserted at", async () => {
		for (const preset of ["line", "lineArrow"] as const) {
			const { session, sheets } = await openDrawings()
			const sheet = sheets[1] ?? 0

			changeOf(
				await session.command({
					type: "drawing.insertShape",
					sheet,
					placement: { from: { row: 5, col: 3, rowOff: 0, colOff: 0 } },
					preset,
					text: ""
				})
			)

			const drawing = await drawn(session, sheet)

			expect(placed(drawing)).toEqual({ frame: [96, 1], box: [0, 0, 96, 0] })
			expect(drawing.strokes).toHaveLength(1)
			session.close()
		}
	})
})

// Two columns by four rows from B2: 128 x 80 px. An object turned by a quarter there is 80 x 128 px, about the same
// centre, before its turn.
const FROM = at(1, 1)
const TO = at(5, 3)
const UNTURNED = { x: (64 + 24) * PX, y: (20 - 24) * PX, cx: 80 * PX, cy: 128 * PX }

describe("a line among a sheet's objects", () => {
	it("is a connector, a line preset, a flat outline of its own or a group of those alone", async () => {
		const flat: Xfrm = { cx: 100 * PX, cy: 0 }
		const lineShape = shape("L", flat).replace('prst="rect"', 'prst="line"')
		const outline = (box: Xfrm): string =>
			shape("F", box).replace('<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', "<a:custGeom><a:pathLst/></a:custGeom>")
		const group = (...members: string[]): string =>
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="9" name="G"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			`<xdr:grpSpPr>${xfrm({ ...flat, inner: '<a:chOff x="0" y="0"/><a:chExt cx="952500" cy="0"/>' })}</xdr:grpSpPr>${members.join("")}</xdr:grpSp>`
		const contents: readonly (readonly [string, boolean])[] = [
			[connector({ cx: 100 * PX, cy: 40 * PX }), true],
			[lineShape, true],
			[outline(flat), true],
			[group(connector(flat), group(lineShape)), true],
			[outline({ cx: 100 * PX, cy: 40 * PX }), false],
			[shape("R", flat), false],
			[picture(flat), false],
			[group(connector(flat), picture(flat)), false],
			[group(), false]
		]
		const { session, sheet } = await open(...contents.map(([content]) => anchored(at(4, 1), at(4, 6), content)))
		const objects = (await drawingsOf(session, sheet))?.objects ?? []

		expect(objects.map(object => object.line === true)).toEqual(contents.map(([, line]) => line))
		session.close()
	})
})

describe("an object turned by about a quarter in a two-cell anchor", () => {
	it("is drawn in its anchor's proportions, over the whole of it", async () => {
		for (const [name, content] of [
			["picture", picture],
			["shape", (box: Xfrm) => shape("It", box)]
		] as const) {
			for (const rot of [QUARTER, 3 * QUARTER, -QUARTER, QUARTER + 21_600_000]) {
				const { session, sheet } = await open(anchored(FROM, TO, content({ ...UNTURNED, rot })))

				expect([name, rot, placed(await drawn(session, sheet))]).toEqual([name, rot, { frame: [128, 80], box: [0, 0, 128, 80] }])
				session.close()
			}
		}
	})

	it("keeps its own size as the frame at other turns, and in a one-cell anchor", async () => {
		for (const rot of [0, 2 * QUARTER, 44 * 60_000, 135 * 60_000, 224 * 60_000, 315 * 60_000]) {
			const { session, sheet } = await open(anchored(FROM, TO, picture({ cx: 128 * PX, cy: 80 * PX, rot })))

			expect([rot, placed(await drawn(session, sheet)).frame]).toEqual([rot, [128, 80]])
			session.close()
		}

		for (const rot of [45 * 60_000, 134 * 60_000, 225 * 60_000, 314 * 60_000]) {
			const { session, sheet } = await open(anchored(FROM, TO, picture({ ...UNTURNED, rot })))

			expect([rot, placed(await drawn(session, sheet)).frame]).toEqual([rot, [128, 80]])
			session.close()
		}

		const { session, sheet } = await open(
			`<xdr:oneCellAnchor>${markerMarkup("from", FROM)}<xdr:ext cx="${String(80 * PX)}" cy="${String(128 * PX)}"/>${picture({ ...UNTURNED, rot: QUARTER })}<xdr:clientData/></xdr:oneCellAnchor>`
		)

		expect(placed(await drawn(session, sheet)).frame).toEqual([80, 128])
		session.close()
	})

	it("is drawn the same from an extent written turned with its anchor, as moves once wrote it", async () => {
		const swapped = { x: 64 * PX, y: 20 * PX, cx: 128 * PX, cy: 80 * PX, rot: QUARTER }
		const { session, sheet } = await open(anchored(FROM, TO, picture(swapped)))

		expect(placed(await drawn(session, sheet))).toEqual({ frame: [128, 80], box: [0, 0, 128, 80] })

		// The columns it spans narrowed: still the same drawing, which a client keeps by its stamp.
		const object = await objectAt(session, sheet)
		const before = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })

		const narrow = { indices: Uint32Array.of(1, 2), sizes: Float32Array.of(20, 20) }

		changeOf(await session.command({ type: "axis.resize", sheet, axis: "cols", ...narrow }))

		const after = await objectAt(session, sheet)

		expect(after.stamp).toBe(object.stamp)
		expect(await session.query("drawing.render", { sheet, key: after.key, stamp: after.stamp })).toEqual(before)
		session.close()

		// A line has no side to scale the other from.
		const line = await open(anchored(at(1, 1), at(6, 1), connector({ x: 64 * PX, y: 20 * PX, cx: 0, cy: 100 * PX, rot: QUARTER })))

		expect(placed(await drawn(line.session, line.sheet))).toEqual({ frame: [1, 100], box: [0, 0, 0, 100] })
		line.session.close()
	})

	it("is drawn by its own extent when first asked for with its columns hidden", async () => {
		const { session, sheet } = await open(anchored(FROM, TO, picture({ ...UNTURNED, rot: QUARTER })))

		changeOf(await session.command({ type: "axis.hide", sheet, axis: "cols", spans: [{ start: 1, end: 2 }], hidden: true }))
		expect(placed(await drawn(session, sheet)).frame).toEqual([128, 80])
		session.close()
	})

	it("keeps a turned group's members in place", async () => {
		const space = `<a:chOff x="0" y="0"/><a:chExt cx="${String(80 * PX)}" cy="${String(128 * PX)}"/>`
		const group = (box: Xfrm): string =>
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="It"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			`<xdr:grpSpPr>${xfrm({ ...box, rot: QUARTER, inner: space })}</xdr:grpSpPr>` +
			`${shape("Top", { cx: 80 * PX, cy: 32 * PX })}</xdr:grpSp>`

		// The top of the group turns to its right, whichever way its extent was written.
		for (const box of [UNTURNED, { x: 64 * PX, y: 20 * PX, cx: 128 * PX, cy: 80 * PX }]) {
			const { session, sheet } = await open(anchored(FROM, TO, group(box)))

			expect(placed(await drawn(session, sheet))).toEqual({ frame: [128, 80], box: [96, 0, 32, 80] })
			session.close()
		}
	})

	it("keeps the size it has before its turn when moved, and takes the new one when resized", async () => {
		const { session, sheet } = await open(anchored(FROM, TO, picture({ ...UNTURNED, rot: QUARTER })))
		const move = async (from: DrawingMarker, to: DrawingMarker): Promise<string> => {
			const object = await objectAt(session, sheet)
			const anchor: DrawingAnchor = { mode: "twoCell", editAs: "twoCell", from, to }

			changeOf(await session.command({ type: "drawing.move", sheet, key: object.key, stamp: object.stamp, anchor }))

			return entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""
		}

		expect(await move(at(2, 1), at(6, 3))).toContain(xfrm({ ...UNTURNED, y: UNTURNED.y + 20 * PX, rot: QUARTER }))
		expect(placed(await drawn(session, sheet))).toEqual({ frame: [128, 80], box: [0, 0, 128, 80] })
		// Three columns by two rows: 192 x 40 px, turned back 40 x 192 about its centre (160, 60).
		expect(await move(at(2, 1), at(4, 4))).toContain(
			xfrm({ x: (160 - 20) * PX, y: (60 - 96) * PX, cx: 40 * PX, cy: 192 * PX, rot: QUARTER })
		)
		expect(placed(await drawn(session, sheet))).toEqual({ frame: [192, 40], box: [0, 0, 192, 40] })
		session.close()
	})

	it("is moved in each branch of alternate content by that branch's own turn", async () => {
		const wrapped =
			'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main">' +
			`<mc:Choice Requires="a14">${picture({ ...UNTURNED, rot: QUARTER })}</mc:Choice><mc:Fallback>${picture({ x: 64 * PX, y: 20 * PX, cx: 128 * PX, cy: 80 * PX })}</mc:Fallback></mc:AlternateContent>`
		const { session, sheet } = await open(anchored(FROM, TO, wrapped))
		const object = await objectAt(session, sheet)

		changeOf(
			await session.command({
				type: "drawing.move",
				sheet,
				key: object.key,
				stamp: object.stamp,
				anchor: { mode: "twoCell", editAs: "twoCell", from: at(2, 1), to: at(6, 3) }
			})
		)

		const drawing = entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""

		expect(drawing).toContain(xfrm({ ...UNTURNED, y: UNTURNED.y + 20 * PX, rot: QUARTER }))
		expect(drawing).toContain(xfrm({ x: 64 * PX, y: 40 * PX, cx: 128 * PX, cy: 80 * PX }))
		session.close()
	})
})
