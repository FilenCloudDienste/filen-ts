import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { convertSheet } from "../core/ods/convert/index"
import { odsToXlsx } from "../core/ods/convert/toXlsx"
import { openOds } from "../core/ods/open"
import { openOdsSession } from "../core/ods/session"
import type { SheetSessionApi } from "../core/sheet/protocol"
import type { SheetDrawings } from "../core/xlsx/drawings/feature"
import { anchorBox, axisPositions, type AnchorBox } from "../core/xlsx/drawings/geometry"
import { parseXml } from "../core/xml"
import { ODS_NS, odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { settle } from "./sheetNotesFixtures"
import { PNG, openDrawings } from "./sheetDrawingsFixtures"
import { budget, cpuMs } from "./timing"

// Pictures, text boxes and shapes of an OpenDocument spreadsheet: drawn as the sheet's objects, moved, deleted and
// added in a session and written back to the package, and carried into a SpreadsheetML conversion.

const ROWS = '<table:table-row><table:table-cell office:value-type="string"><text:p>A</text:p></table:table-cell></table:table-row>'
const COLUMNS = '<table:table-column table:number-columns-repeated="3"/>'
const AUTOMATIC =
	'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#ff0000" draw:stroke="none"/></style:style>'
const IMAGE_FRAME =
	'<draw:frame draw:z-index="0" draw:name="Logo" svg:width="2cm" svg:height="1cm" svg:x="1cm" svg:y="2cm">' +
	'<draw:image xlink:href="Pictures/logo.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad" draw:mime-type="image/png"/>' +
	"<svg:desc>Company logo</svg:desc></draw:frame>"
const SHAPE =
	'<draw:custom-shape draw:z-index="1" draw:name="Box" draw:style-name="gr1" svg:width="3cm" svg:height="2cm" svg:x="4cm" svg:y="1cm">' +
	'<text:p>Hello</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="ellipse"/></draw:custom-shape>'
const TEXT_BOX =
	'<draw:frame draw:z-index="2" draw:name="Note" svg:width="3cm" svg:height="1cm" svg:x="0cm" svg:y="5cm"><draw:text-box><text:p>Remember</text:p></draw:text-box></draw:frame>'
const LINE = '<draw:line draw:z-index="3" draw:name="Rule" svg:x1="5cm" svg:y1="1cm" svg:x2="1cm" svg:y2="3cm"/>'

function workbook(shapes: string, cell = ""): Uint8Array {
	const rows =
		cell === ""
			? ROWS
			: `<table:table-row><table:table-cell office:value-type="string"><text:p>A</text:p></table:table-cell><table:table-cell>${cell}</table:table-cell></table:table-row>`

	return odsBytes({
		automatic: AUTOMATIC,
		body: table("Data", rows, `${shapes === "" ? "" : `<table:shapes>${shapes}</table:shapes>`}${COLUMNS}`),
		extra: [{ name: "Pictures/logo.png", data: PNG }]
	})
}

async function open(bytes: Uint8Array): Promise<{ session: SheetSessionApi; sheet: number }> {
	const opened = await openOdsSession(bytesSource(bytes.slice()), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const session = opened.session

	await session.intent()

	const sheet = opened.info.sheets[0]?.id ?? 0

	await session.layout(sheet)
	await settle()

	return { session, sheet }
}

async function drawingsOf(session: SheetSessionApi, sheet: number): Promise<SheetDrawings | undefined> {
	return (await session.layout(sheet)).extensions?.drawings as SheetDrawings | undefined
}

async function saved(session: SheetSessionApi): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

function entry(bytes: Uint8Array, name: string): string {
	return strFromU8(unzipSync(bytes)[name] ?? new Uint8Array(0))
}

describe("ODS pictures and shapes", () => {
	it("shows pictures, shapes, text boxes and lines as the sheet's objects", async () => {
		const { session, sheet } = await open(workbook(`${IMAGE_FRAME}${SHAPE}${TEXT_BOX}${LINE}`))
		const drawings = await drawingsOf(session, sheet)

		expect(drawings?.objects.map(object => [object.kind, object.name])).toEqual([
			["picture", "Logo"],
			["shape", "Box"],
			["shape", "Note"],
			["connector", "Rule"]
		])
		expect(drawings?.objects[0]?.alt).toBe("Company logo")
		expect(drawings?.objects[0]?.anchor).toEqual({ mode: "absolute", x: 360_000, y: 720_000, cx: 720_000, cy: 360_000 })

		const picture = drawings?.objects[0]

		if (picture === undefined) throw new Error("no picture")

		const drawn = await session.query("drawing.render", { sheet, key: picture.key, stamp: picture.stamp })

		expect(drawn).not.toBeNull()

		const media = await session.query("drawing.media", { partName: "xl/media/image1.png" })

		expect(media?.bytes).toEqual(PNG)
		session.close()
	})

	it("shows a picture anchored to a cell from its cell", async () => {
		const { session, sheet } = await open(workbook("", IMAGE_FRAME))
		const drawings = await drawingsOf(session, sheet)

		expect(drawings?.objects[0]?.kind).toBe("picture")
		expect(drawings?.objects[0]?.anchor).toMatchObject({ mode: "oneCell", from: { row: 0, col: 1, colOff: 360_000, rowOff: 720_000 } })
		session.close()
	})

	it("names what it does not draw, and nothing it draws", async () => {
		const opened = await openOds(
			bytesSource(workbook(`${IMAGE_FRAME}${SHAPE}<draw:g><draw:rect svg:width="1cm" svg:height="1cm"/></draw:g>`))
		)

		if (!opened.ok) throw new Error(opened.message)

		expect(opened.issues.filter(issue => issue.kind === "drawing").map(issue => issue.detail)).toEqual(["g"])
	})
})

describe("ODS pictures and shapes edited", () => {
	it("moves a picture and deletes a shape on the page in table:shapes, the rest as written", async () => {
		const { session, sheet } = await open(workbook(`${IMAGE_FRAME}${SHAPE}${LINE}`))
		const objects = (await drawingsOf(session, sheet))?.objects ?? []
		const [picture, box, rule] = objects

		if (picture === undefined || box === undefined || rule === undefined) throw new Error("objects missing")

		expect(
			(
				await session.command({
					type: "drawing.move",
					sheet,
					key: picture.key,
					stamp: picture.stamp,
					anchor: { mode: "absolute", x: 12_700 * 72, y: 12_700 * 36, cx: 12_700 * 100, cy: 12_700 * 50 }
				})
			).ok
		).toBe(true)
		expect((await session.command({ type: "drawing.delete", sheet, objects: [{ key: box.key, stamp: box.stamp }] })).ok).toBe(true)

		const content = entry(await saved(session), "content.xml")

		expect(content).toContain('svg:width="100pt" svg:height="50pt" svg:x="72pt" svg:y="36pt"')
		expect(content).not.toContain('draw:name="Box"')
		expect(content).toContain('draw:name="Rule" svg:x1="5cm" svg:y1="1cm" svg:x2="1cm" svg:y2="3cm"')
		session.close()
	})

	it("refuses setting a shape's text and inserting a shape, which the file would not keep", async () => {
		const { session, sheet } = await open(workbook(SHAPE))
		const box = (await drawingsOf(session, sheet))?.objects[0]

		if (box === undefined) throw new Error("no shape")

		const text = await session.command({ type: "drawing.text", sheet, key: box.key, stamp: box.stamp, text: "Changed" })
		const shape = await session.command({
			type: "drawing.insertShape",
			sheet,
			placement: { from: { row: 0, col: 0, rowOff: 0, colOff: 0 } },
			preset: "rect",
			text: ""
		})

		expect(text.ok ? null : text.refusal).toEqual({ reason: "unsupported", detail: "shapes" })
		expect(shape.ok ? null : shape.refusal).toEqual({ reason: "unsupported", detail: "shapes" })

		const content = entry(await saved(session), "content.xml")

		expect(content).toContain("<text:p>Hello</text:p>")
		expect(content).not.toContain("Changed")
		session.close()
	})

	it("moves a line's ends keeping its direction", async () => {
		const { session, sheet } = await open(workbook(LINE))
		const rule = (await drawingsOf(session, sheet))?.objects[0]

		if (rule === undefined) throw new Error("no line")

		const moved = await session.command({
			type: "drawing.move",
			sheet,
			key: rule.key,
			stamp: rule.stamp,
			anchor: { mode: "absolute", x: 0, y: 0, cx: 12_700 * 10, cy: 12_700 * 20 }
		})

		expect(moved.ok).toBe(true)
		expect(entry(await saved(session), "content.xml")).toContain('svg:x1="10pt" svg:y1="0pt" svg:x2="0pt" svg:y2="20pt"')
		session.close()
	})

	it("adds an inserted picture as a frame of a file of its own, listed in the manifest, and reads it back", async () => {
		for (const shapes of ["", SHAPE]) {
			const { session, sheet } = await open(workbook(shapes))
			const inserted = await session.command({
				type: "drawing.insertImage",
				sheet,
				placement: { from: { row: 1, col: 1, rowOff: 0, colOff: 0 }, cx: 12_700 * 40, cy: 12_700 * 20 },
				bytes: PNG,
				name: "Dot",
				alt: "A dot"
			})

			expect(inserted.ok).toBe(true)

			const bytes = await saved(session)
			const content = entry(bytes, "content.xml")

			expect(content).toMatch(/<table:shapes>.*<draw:frame [^>]*draw:name="Dot"[^>]*svg:width="40pt" svg:height="20pt"/)
			expect(content).toContain('<draw:image xlink:href="Pictures/image1.png"')
			expect(content).toContain("<svg:desc>A dot</svg:desc>")
			// table:shapes before the table's columns.
			expect(content.indexOf("<table:shapes>")).toBeLessThan(content.indexOf("<table:table-column"))
			expect(unzipSync(bytes)["Pictures/image1.png"]).toEqual(PNG)
			expect(entry(bytes, "META-INF/manifest.xml")).toContain(
				'manifest:full-path="Pictures/image1.png" manifest:media-type="image/png"'
			)
			session.close()

			const reopened = await open(bytes)
			const names = (await drawingsOf(reopened.session, reopened.sheet))?.objects.map(object => [object.kind, object.name])

			expect(names).toEqual([...(shapes === "" ? [] : [["shape", "Box"]]), ["picture", "Dot"]])
			reopened.session.close()
		}
	})

	it("writes an inserted picture at its size once a column under it is wider", async () => {
		const { session, sheet } = await open(workbook(SHAPE))
		const inserted = await session.command({
			type: "drawing.insertImage",
			sheet,
			placement: { from: { row: 1, col: 1, rowOff: 0, colOff: 0 }, cx: 12_700 * 80, cy: 12_700 * 20 },
			bytes: PNG,
			name: "Dot",
			alt: ""
		})

		expect(inserted.ok).toBe(true)

		const resized = await session.command({
			type: "axis.resize",
			sheet,
			axis: "cols",
			indices: Uint32Array.of(1),
			sizes: Float32Array.of(20)
		})

		expect(resized.ok).toBe(true)
		expect(entry(await saved(session), "content.xml")).toMatch(
			/<draw:frame [^>]*draw:name="Dot"[^>]*svg:width="80pt" svg:height="20pt"/
		)
		session.close()
	})

	it("adds an inserted chart as a chart object of its own", async () => {
		const rows = ["Fruit,Sold", "Apple,3", "Pear,5"]
			.map(line => {
				const [label, value] = line.split(",")
				const number = Number(value)
				const second = Number.isNaN(number)
					? `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`
					: `<table:table-cell office:value-type="float" office:value="${number}"><text:p>${number}</text:p></table:table-cell>`

				return `<table:table-row><table:table-cell office:value-type="string"><text:p>${label}</text:p></table:table-cell>${second}</table:table-row>`
			})
			.join("")
		const { session, sheet } = await open(odsBytes({ body: table("Data", rows, COLUMNS) }))
		const inserted = await session.command({
			type: "chart.insert",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
			chart: "column",
			placement: { from: { row: 4, col: 0, rowOff: 0, colOff: 0 } }
		})

		expect(inserted.ok).toBe(true)

		const part = (await drawingsOf(session, sheet))?.objects[0]?.chartPart

		if (part === undefined) throw new Error("no chart")

		// An edit of the chart added is written into its object too.
		expect((await session.command({ type: "chart.edit", sheet, part, edit: { kind: "title", text: "Fruit" } })).ok).toBe(true)

		const bytes = await saved(session)

		expect(entry(bytes, "Object 1/content.xml")).toContain("<text:p>Fruit</text:p>")
		expect(entry(bytes, "content.xml")).toContain('<draw:object draw:notify-on-update-of-ranges="')
		expect(entry(bytes, "Object 1/content.xml")).toContain("<chart:chart")
		expect(entry(bytes, "META-INF/manifest.xml")).toContain(
			'manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"'
		)
		session.close()

		const reopened = await open(bytes)

		expect((await drawingsOf(reopened.session, reopened.sheet))?.objects.map(object => object.kind)).toEqual(["chart"])
		reopened.session.close()
	})

	it("gives a new object a stacking order above every object of the table, those in cells too", async () => {
		const inCell = IMAGE_FRAME.replace('draw:z-index="0"', 'draw:z-index="5"')
		const { session, sheet } = await open(workbook(SHAPE, inCell))
		const inserted = await session.command({
			type: "drawing.insertImage",
			sheet,
			placement: { from: { row: 1, col: 1, rowOff: 0, colOff: 0 }, cx: 12_700 * 40, cy: 12_700 * 20 },
			bytes: PNG,
			name: "Dot",
			alt: ""
		})

		expect(inserted.ok).toBe(true)
		expect(entry(await saved(session), "content.xml")).toMatch(/<draw:frame draw:z-index="6" draw:name="Dot"/)
		session.close()
	})

	it("refuses moving a turned object, which it draws turned", async () => {
		const turned = SHAPE.replace('svg:x="4cm" svg:y="1cm"', 'draw:transform="rotate (-0.5235987755983) translate (4cm 1cm)"')
		const converted = await odsToXlsx(workbook(turned))

		if (!converted.ok) throw new Error(converted.message)

		expect(strFromU8(unzipSync(converted.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))).toMatch(/<a:xfrm rot="\d+"/)

		const { session, sheet } = await open(workbook(turned))
		const box = (await drawingsOf(session, sheet))?.objects[0]

		if (box === undefined) throw new Error("no shape")

		const moved = await session.command({
			type: "drawing.move",
			sheet,
			key: box.key,
			stamp: box.stamp,
			anchor: { mode: "absolute", x: 0, y: 0, cx: 12_700 * 10, cy: 12_700 * 10 }
		})

		expect(moved.ok).toBe(false)
		session.close()
	})
})

// Four rows of four cells, `frame` in the cell at `row`, `col`, and `shapes` on the page.
function grid(frame: string, row: number, col: number, shapes = ""): Uint8Array {
	const rows = Array.from(
		{ length: 4 },
		(_, r) =>
			`<table:table-row>${Array.from(
				{ length: 4 },
				(_, c) =>
					`<table:table-cell office:value-type="float" office:value="${String(r * 4 + c)}"><text:p>${String(r * 4 + c)}</text:p>${r === row && c === col ? frame : ""}</table:table-cell>`
			).join("")}</table:table-row>`
	).join("")

	return odsBytes({
		automatic: AUTOMATIC,
		body: table(
			"Data",
			rows,
			`${shapes === "" ? "" : `<table:shapes>${shapes}</table:shapes>`}<table:table-column table:number-columns-repeated="4"/>`
		),
		extra: [{ name: "Pictures/logo.png", data: PNG }]
	})
}

// A picture in a cell spanning to D3, at offsets into its first and end cells (whole points).
const SPANNING =
	'<draw:frame draw:z-index="0" draw:name="Spanning" svg:width="100pt" svg:height="40pt" svg:x="2pt" svg:y="3pt" table:end-cell-address="Data.D3" table:end-x="5pt" table:end-y="4pt">' +
	'<draw:image xlink:href="Pictures/logo.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad" draw:mime-type="image/png"/></draw:frame>'
const PT = 12_700

async function objectNamed(session: SheetSessionApi, sheet: number, name: string): Promise<SheetDrawings["objects"][number]> {
	const found = (await drawingsOf(session, sheet))?.objects.find(object => object.name === name)

	if (found === undefined) throw new Error(`no ${name}`)

	return found
}

async function reopened(bytes: Uint8Array, name: string): Promise<SheetDrawings["objects"][number] | undefined> {
	const { session, sheet } = await open(bytes)
	const found = (await drawingsOf(session, sheet))?.objects.find(object => object.name === name)

	session.close()

	return found
}

describe("ODS shapes resized", () => {
	const typed = (type: string, modifiers: string): string =>
		`<draw:custom-shape draw:name="Sized" svg:width="6cm" svg:height="3cm" svg:x="1cm" svg:y="1cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="${type}" draw:modifiers="${modifiers}" draw:enhanced-path="M 0 0 L $0 21600 N"/></draw:custom-shape>`
	const rounded = '<draw:rect draw:name="Sized" svg:width="6cm" svg:height="3cm" svg:x="1cm" svg:y="1cm" draw:corner-radius="0.6cm"/>'
	const CM = 360_000

	async function guidesOf(bytes: Uint8Array): Promise<string | undefined> {
		const result = await odsToXlsx(bytes)

		if (!result.ok) throw new Error(result.message)

		const drawing = strFromU8(unzipSync(result.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))

		return /<a:avLst>(.*?)<\/a:avLst>/u.exec(drawing)?.[1]
	}

	async function placed(source: Uint8Array, box: { x: number; y: number; cx: number; cy: number }): Promise<Uint8Array> {
		const { session, sheet } = await open(source)
		const shape = await objectNamed(session, sheet, "Sized")
		const anchor = { mode: "absolute" as const, ...box }

		expect((await session.command({ type: "drawing.move", sheet, key: shape.key, stamp: shape.stamp, anchor })).ok).toBe(true)

		const bytes = await saved(session)

		session.close()

		return bytes
	}

	// 6 × 3 cm to 12 × 3 cm: what ODF measures on the width halves; to 6 × 1.5 cm: the shorter side does.
	it.each([
		["right-arrow", typed("right-arrow", "16200 5400"), { cx: 12 * CM, cy: 3 * CM }, 'draw:modifiers="18900 5400"'],
		["left-arrow", typed("left-arrow", "5400 7000"), { cx: 12 * CM, cy: 3 * CM }, 'draw:modifiers="2700 7000"'],
		["up-arrow", typed("up-arrow", "5400 7000"), { cx: 12 * CM, cy: 3 * CM }, 'draw:modifiers="5400 7000"'],
		["trapezoid", typed("trapezoid", "4000"), { cx: 12 * CM, cy: 3 * CM }, 'draw:modifiers="2000"'],
		["rounded rectangle", rounded, { cx: 6 * CM, cy: 1.5 * CM }, 'draw:corner-radius="0.3cm"']
	] as const)("keeps the adjustments of a %s it writes", async (_, markup, size, written) => {
		const source = workbook(markup)
		const bytes = await placed(source, { x: CM, y: CM, ...size })

		expect(entry(bytes, "content.xml")).toContain(written)
		expect(await guidesOf(bytes)).toBe(await guidesOf(source))
	})

	it("writes the nearest adjustment the type holds, as deep as the box", async () => {
		const bytes = await placed(workbook(typed("left-arrow", "21600 5400")), { x: CM, y: CM, cx: 3 * CM, cy: 3 * CM })

		expect(entry(bytes, "content.xml")).toContain('draw:modifiers="21600 5400"')
		expect(
			entry(await placed(workbook(typed("left-arrow", "16000 5400")), { x: CM, y: CM, cx: 3 * CM, cy: 3 * CM }), "content.xml")
		).toContain('draw:modifiers="21600 5400"')
	})

	it("leaves a shape that only moves as written", async () => {
		const bytes = await placed(workbook(typed("right-arrow", "12345.6 5000")), { x: 0, y: 0, cx: 6 * CM, cy: 3 * CM })

		expect(entry(bytes, "content.xml")).toContain('draw:modifiers="12345.6 5000"')
	})
})

describe("ODS objects in cells edited", () => {
	it("deletes an object anchored to a cell from its cell, the cell kept", async () => {
		const { session, sheet } = await open(grid(IMAGE_FRAME, 1, 1))
		const picture = await objectNamed(session, sheet, "Logo")

		expect((await session.command({ type: "drawing.delete", sheet, objects: [{ key: picture.key, stamp: picture.stamp }] })).ok).toBe(
			true
		)

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")

		expect(content).not.toContain('draw:name="Logo"')
		expect(content).toContain("<text:p>5</text:p>")
		session.close()
		expect(await reopened(bytes, "Logo")).toBeUndefined()
	})

	it("moves an object from cell to cell, taking it from the cell it was in", async () => {
		const { session, sheet } = await open(grid(IMAGE_FRAME, 1, 1, LINE))
		const picture = await objectNamed(session, sheet, "Logo")
		const anchor = { mode: "oneCell" as const, from: { row: 3, col: 2, rowOff: 2 * PT, colOff: 3 * PT }, cx: 40 * PT, cy: 20 * PT }

		expect((await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: picture.stamp, anchor })).ok).toBe(true)

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")

		// The page's objects as written.
		expect(content).toContain(`<table:shapes>${LINE}</table:shapes>`)
		expect(content).toMatch(/<text:p>14<\/text:p><draw:frame[^>]*draw:name="Logo"[^>]*svg:x="3pt" svg:y="2pt"/)
		expect(content.match(/draw:name="Logo"/g)?.length).toBe(1)
		session.close()
		expect((await reopened(bytes, "Logo"))?.anchor).toEqual(anchor)
	})

	it("carries an object in a cell, and its end cell, with rows and columns inserted and deleted", async () => {
		for (const [axis, at, count, from, to] of [
			["rows", 0, 1, { row: 1, col: 1 }, { row: 3, col: 3 }],
			["cols", 2, 2, { row: 0, col: 1 }, { row: 2, col: 5 }]
		] as const) {
			const { session, sheet } = await open(grid(SPANNING, 0, 1))

			expect((await session.command({ type: "axis.insert", sheet, axis, at, count })).ok).toBe(true)

			const bytes = await saved(session)

			session.close()
			expect((await reopened(bytes, "Spanning"))?.anchor).toMatchObject({
				mode: "twoCell",
				from: { ...from, colOff: 2 * PT, rowOff: 3 * PT },
				to: { ...to, colOff: 5 * PT, rowOff: 4 * PT }
			})
		}

		const { session, sheet } = await open(grid(SPANNING, 1, 1))

		expect((await session.command({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 1 })).ok).toBe(true)

		const bytes = await saved(session)

		session.close()
		expect(entry(bytes, "content.xml")).toContain('table:end-cell-address="Data.D2"')
		expect((await reopened(bytes, "Spanning"))?.anchor).toMatchObject({ from: { row: 0, col: 1 }, to: { row: 1, col: 3 } })
	})

	it("moves and resizes an object spanning cells after rows were inserted, writing its end cell where it is now", async () => {
		const { session, sheet } = await open(grid(SPANNING, 0, 1))

		expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })).ok).toBe(true)

		const picture = await objectNamed(session, sheet, "Spanning")
		const anchor = {
			mode: "twoCell" as const,
			from: { row: 1, col: 1, rowOff: 3 * PT, colOff: 2 * PT },
			to: { row: 4, col: 2, rowOff: 6 * PT, colOff: 7 * PT },
			editAs: "twoCell" as const
		}

		expect((await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: picture.stamp, anchor })).ok).toBe(true)

		const bytes = await saved(session)

		session.close()
		expect(entry(bytes, "content.xml")).toContain('table:end-cell-address="Data.C5"')
		expect((await reopened(bytes, "Spanning"))?.anchor).toMatchObject({ mode: "twoCell", from: anchor.from, to: anchor.to })
	})

	it("writes alternative text of objects on the page and in cells, and takes it away", async () => {
		const inCell = IMAGE_FRAME.replace('draw:name="Logo"', 'draw:name="Stamp"').replace("Company logo", "Stamp of approval")
		const { session, sheet } = await open(grid(inCell, 2, 2, `${IMAGE_FRAME}${SHAPE}`))

		for (const [name, alt] of [
			["Logo", "New logo"],
			["Stamp", ""],
			["Box", "A red box"]
		] as const) {
			const object = await objectNamed(session, sheet, name)

			expect((await session.command({ type: "drawing.alt", sheet, key: object.key, stamp: object.stamp, alt })).ok).toBe(true)
		}

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")

		expect(content).toContain("<svg:desc>New logo</svg:desc>")
		expect(content).not.toContain("Stamp of approval")
		expect(content).toMatch(/<draw:custom-shape[^>]*draw:name="Box"[^>]*><svg:desc>A red box<\/svg:desc>/)
		session.close()
		expect((await reopened(bytes, "Logo"))?.alt).toBe("New logo")
		expect((await reopened(bytes, "Stamp"))?.alt).toBe("")
		expect((await reopened(bytes, "Box"))?.alt).toBe("A red box")
	})
})

describe("ODS sheets with objects copied", () => {
	it("duplicates a sheet with pictures and shapes on the page and in cells, each where it is on the copy", async () => {
		const inCell = IMAGE_FRAME.replace('draw:name="Logo"', 'draw:name="Stamp"')
		const opened = await openOdsSession(
			bytesSource(grid(inCell, 1, 1, `${IMAGE_FRAME}${SHAPE}`)),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const session = opened.session

		await session.intent()

		const sheet = opened.info.sheets[0]?.id ?? 0

		await session.layout(sheet)
		await settle()

		const copied = await session.command({ type: "sheet.duplicate", sheet })

		expect(copied.ok).toBe(true)

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")
		const copy = content.slice(content.lastIndexOf("<table:table "))

		expect(copy).toMatch(/^<table:table [^>]*><table:shapes>/)
		// The object in a cell is in the copy's cell, at its offset into it.
		expect(copy).toMatch(/<text:p>5<\/text:p><draw:frame [^>]*draw:name="Stamp"[^>]*svg:x="28\.346457pt" svg:y="56\.692913pt"/)
		expect(copy.slice(0, copy.indexOf("</table:shapes>"))).not.toContain('draw:name="Stamp"')
		expect(copy).toContain('<draw:image xlink:href="Pictures/logo.png"')
		expect(copy).toContain('draw:style-name="gr1"')
		// The pictures are the file's own: none added.
		expect(Object.keys(unzipSync(bytes)).filter(name => name.startsWith("Pictures/"))).toEqual(["Pictures/logo.png"])
		session.close()

		const again = await openOdsSession(bytesSource(bytes), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (again.kind !== "opened") throw new Error(again.kind)

		await again.session.intent()

		const second = again.info.sheets[1]?.id ?? 0

		await again.session.layout(second)
		await settle()

		const objects = (await drawingsOf(again.session, second))?.objects ?? []

		expect(objects.map(object => [object.kind, object.name])).toEqual([
			["picture", "Logo"],
			["shape", "Box"],
			["picture", "Stamp"]
		])
		expect(objects[0]?.anchor).toEqual({ mode: "absolute", x: 360_000, y: 720_000, cx: 720_000, cy: 360_000 })
		expect(objects[2]?.anchor).toMatchObject({ mode: "oneCell", from: { row: 1, col: 1, colOff: 360_000, rowOff: 720_000 } })
		again.session.close()
	})

	it("duplicates a sheet with a chart, the copy's chart an object of its own reading the copy", async () => {
		const rows = ["Fruit,Sold", "Apple,3", "Pear,5"]
			.map(line => {
				const [label, value] = line.split(",")
				const number = Number(value)
				const second = Number.isNaN(number)
					? `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`
					: `<table:table-cell office:value-type="float" office:value="${number}"><text:p>${number}</text:p></table:table-cell>`

				return `<table:table-row><table:table-cell office:value-type="string"><text:p>${label}</text:p></table:table-cell>${second}</table:table-row>`
			})
			.join("")
		const { session, sheet } = await open(odsBytes({ body: table("Data", rows, COLUMNS) }))
		const range = { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }

		expect(
			(
				await session.command({
					type: "chart.insert",
					sheet,
					range,
					chart: "column",
					placement: { from: { row: 4, col: 0, rowOff: 0, colOff: 0 } }
				})
			).ok
		).toBe(true)
		expect((await session.command({ type: "sheet.duplicate", sheet })).ok).toBe(true)

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")
		const copy = content.slice(content.lastIndexOf("<table:table "))

		expect(copy).toMatch(
			/^<table:table [^>]*><table:shapes><draw:frame [^>]*><draw:object draw:notify-on-update-of-ranges="&apos;Data \(2\)&apos;\.B2/
		)
		expect(entry(bytes, "Object 2/content.xml")).toContain("<chart:chart")
		session.close()
	})
})

// An ODF chart object reading Data.A1:B3 (three-dimensional: a chart its chart part does not say whole).
function chartContent(threeD = false): Uint8Array {
	return new TextEncoder().encode(
		'<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
			'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
			'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" ' +
			'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.3"><office:automatic-styles>' +
			`<style:style style:name="ch1" style:family="chart"><style:chart-properties${threeD ? ' chart:three-dimensional="true"' : ""}/></style:style>` +
			'</office:automatic-styles><office:body><office:chart><chart:chart svg:width="10cm" svg:height="6cm" chart:class="chart:bar">' +
			'<chart:plot-area chart:style-name="ch1" table:cell-range-address="Data.A1:Data.B3">' +
			'<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="Data.A2:Data.A3"/></chart:axis>' +
			'<chart:axis chart:dimension="y" chart:name="primary-y"/>' +
			'<chart:series chart:values-cell-range-address="Data.B2:Data.B3" chart:label-cell-address="Data.B1" chart:class="chart:bar"/>' +
			"</chart:plot-area></chart:chart></office:chart></office:body></office:document-content>"
	)
}

function chartFrame(name: string, object: string): string {
	return (
		`<draw:frame draw:z-index="0" draw:name="${name}" svg:width="4cm" svg:height="3cm" svg:x="1cm" svg:y="1cm">` +
		`<draw:object xlink:href="./${object}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`
	)
}

// Fruit sold, a chart of it on the page (Object 1) and one in A5 (Object 2).
function chartsWorkbook(threeD = false): Uint8Array {
	const rows = [
		["Fruit", "Sold"],
		["Apple", "3"],
		["Pear", "5"],
		["", ""]
	]
		.map(
			([label = "", value = ""]) =>
				`<table:table-row><table:table-cell office:value-type="string"><text:p>${label}</text:p></table:table-cell>` +
				(Number.isNaN(Number(value)) || value === ""
					? `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`
					: `<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`) +
				"</table:table-row>"
		)
		.join("")
	const inCell = `<table:table-row><table:table-cell>${chartFrame("In cell", "Object 2")}</table:table-cell><table:table-cell/></table:table-row>`
	const entries = ["Object 1", "Object 2"]
		.map(
			object =>
				`<manifest:file-entry manifest:full-path="${object}/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>`
		)
		.join("")

	return odsBytes({
		body: table("Data", `${rows}${inCell}`, `<table:shapes>${chartFrame("On page", "Object 1")}</table:shapes>${COLUMNS}`),
		extra: [
			{ name: "Object 1/content.xml", data: chartContent(threeD) },
			{ name: "Object 2/content.xml", data: chartContent(threeD) }
		],
		manifestEntries: entries
	})
}

async function sheetObjects(bytes: Uint8Array, index: number): Promise<SheetDrawings["objects"]> {
	const opened = await openOdsSession(bytesSource(bytes), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	await opened.session.intent()

	const sheet = opened.info.sheets[index]?.id ?? 0

	await opened.session.layout(sheet)
	await settle()

	const objects = (await drawingsOf(opened.session, sheet))?.objects ?? []

	opened.session.close()

	return objects
}

describe("ODS sheets with objects of the file copied", () => {
	it("duplicates a sheet with charts read from the file, each the copy's own object where the chart is", async () => {
		const { session, sheet } = await open(chartsWorkbook())

		expect((await session.command({ type: "sheet.duplicate", sheet })).ok).toBe(true)

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")
		const copy = content.slice(content.lastIndexOf("<table:table "))

		session.close()
		// The file's objects as they were; the copy's two of their own, reading the copy.
		expect(entry(bytes, "Object 1/content.xml")).toBe(new TextDecoder().decode(chartContent()))
		expect(copy).toMatch(
			/^<table:table [^>]*><table:shapes><draw:frame [^>]*draw:name="On page"[^>]*><draw:object draw:notify-on-update-of-ranges="&apos;Data \(2\)&apos;\.[^"]*" xlink:href="\.\/Object 3"/
		)
		expect(copy).toMatch(/<table:table-cell[^>]*><draw:frame [^>]*draw:name="In cell"[^>]*><draw:object [^>]*xlink:href="\.\/Object 4"/)
		expect(entry(bytes, "Object 3/content.xml")).toContain("<chart:chart")
		expect(entry(bytes, "Object 4/content.xml")).toContain("<chart:chart")

		const objects = await sheetObjects(bytes, 1)

		expect(objects.map(object => [object.kind, object.name])).toEqual([
			["chart", "On page"],
			["chart", "In cell"]
		])
		expect(objects[1]?.anchor).toMatchObject({ mode: "oneCell", from: { row: 4, col: 0 } })
	})

	it("refuses duplicating a sheet whose chart of the file the copy's object cannot say whole", async () => {
		const { session, sheet } = await open(chartsWorkbook(true))

		expect(await session.command({ type: "sheet.duplicate", sheet })).toMatchObject({
			ok: false,
			refusal: { reason: "unsupported", detail: expect.stringContaining("three-dimensional") }
		})
		session.close()
	})

	it("inserts a chart on a new sheet after a refused copy, the copy's part names no clones", async () => {
		const { session, sheet } = await open(chartsWorkbook(true))

		expect((await session.command({ type: "sheet.duplicate", sheet })).ok).toBe(false)

		const added = await session.command({ type: "sheet.add", name: "New" })

		if (!added.ok) throw new Error(added.refusal.reason)

		const fresh = added.change.sheets?.find(summary => summary.name === "New")?.id

		if (fresh === undefined) throw new Error("no new sheet")

		expect(
			await session.command({
				type: "chart.insert",
				sheet: fresh,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				chart: "column",
				placement: { from: { row: 1, col: 1, rowOff: 0, colOff: 0 } }
			})
		).toMatchObject({ ok: true })

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")
		const copy = content.slice(content.lastIndexOf("<table:table "))

		session.close()
		// On the page, as inserted: no chart of the file's is taken for its origin.
		expect(copy).toMatch(/^<table:table [^>]*table:name="New"[^>]*><table:shapes><draw:frame /)
	})

	it("keeps a turned object in a cell turned on the copy, and refuses one spanning to an end cell", async () => {
		const turned =
			'<draw:custom-shape draw:z-index="0" draw:name="Turned" draw:style-name="gr1" svg:width="40pt" svg:height="20pt" ' +
			'draw:transform="rotate (-0.5235987755983) translate (2pt 3pt)" table:end-cell-address="Data.D3" table:end-x="5pt" table:end-y="4pt">' +
			'<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="ellipse"/></draw:custom-shape>'
		const plain = turned.replace(/ table:end-cell-address="[^"]*" table:end-x="5pt" table:end-y="4pt"/, "")

		for (const [shape, end] of [
			[plain, null],
			[turned, "'Data (2)'.D3"]
		] as const) {
			const { session, sheet } = await open(grid(shape, 1, 1))
			const copied = await session.command({ type: "sheet.duplicate", sheet })

			// An end cell names its cell by address, which a copy written from the model does not carry.
			if (end !== null) {
				expect(copied).toMatchObject({ ok: false, refusal: { detail: "keptReferences" } })
				session.close()

				continue
			}

			expect(copied.ok).toBe(true)

			const bytes = await saved(session)
			const content = entry(bytes, "content.xml")
			const copy = content.slice(content.lastIndexOf("<table:table "))

			session.close()
			expect(copy).toMatch(
				/<text:p>5<\/text:p><draw:custom-shape [^>]*draw:transform="rotate \(-0\.5235987755983\) translate \(2pt 3pt\)"/
			)
			expect((await sheetObjects(bytes, 1)).map(object => object.name)).toEqual(["Turned"])
		}
	})

	it("draws a shape turned by a quarter alike on the sheet, in its SpreadsheetML copy and back in OpenDocument", async () => {
		// 120 x 30 pt at (0, 10) pt in B4 (cells of 48 x 15 pt), turned clockwise about its centre; its end cell is the
		// unturned box's.
		const turned =
			'<draw:custom-shape draw:z-index="0" draw:name="Turned" draw:style-name="gr1" svg:width="120pt" svg:height="30pt" ' +
			'draw:transform="rotate (-1.5707963267949) translate (75pt -35pt)" table:end-cell-address="Data.D6" table:end-x="24pt" table:end-y="10pt">' +
			'<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>'
		const row = (cell: string): string =>
			`<table:table-row table:style-name="ro1"><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell><table:table-cell>${cell}</table:table-cell></table:table-row>`
		const source = odsBytes({
			automatic:
				AUTOMATIC +
				'<style:style style:name="co1" style:family="table-column"><style:table-column-properties style:column-width="48pt"/></style:style>' +
				'<style:style style:name="ro1" style:family="table-row"><style:table-row-properties style:row-height="15pt"/></style:style>',
			body: table(
				"Data",
				["", "", "", turned, "", "", "", "", ""].map(row).join(""),
				'<table:table-column table:style-name="co1" table:number-columns-repeated="8"/>'
			)
		})
		// The box its anchor gives it, and the size of the frame it is drawn in.
		const shown = async (session: SheetSessionApi, sheet: number) => {
			const object = await objectNamed(session, sheet, "Turned")
			const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })
			const layout = await session.layout(sheet)

			if (rendered?.kind !== "drawing") throw new Error("not drawn")

			session.close()

			return {
				anchor: object.anchor,
				box: anchorBox(object.anchor, axisPositions(layout.rows), axisPositions(layout.cols)),
				frame: [rendered.drawing.width, rendered.drawing.height]
			}
		}
		const middle = ({ box }: { box: AnchorBox }) => [box.x + box.cx / 2, box.y + box.cy / 2].map(at => Math.round(at / PT))
		const sides = ({ box }: { box: AnchorBox }) => [box.cx, box.cy].map(side => Math.round(side / PT))
		const opened = await open(source)
		const own = await shown(opened.session, opened.sheet)

		// On the sheet its anchor holds the box it has before its turn.
		expect(own.anchor).toMatchObject({ mode: "twoCell", from: { row: 3, col: 1, colOff: 0, rowOff: 10 * PT } })
		expect(own.frame).toEqual([160, 40])
		expect(sides(own)).toEqual([120, 30])

		const converted = await odsToXlsx(source)

		if (!converted.ok) throw new Error(converted.message)

		expect(entry(converted.bytes, "xl/drawings/drawing1.xml")).toContain(
			`<a:xfrm rot="5400000"><a:off x="0" y="0"/><a:ext cx="${String(120 * PT)}" cy="${String(30 * PT)}"/></a:xfrm>`
		)

		// The copy's holds that box turned, as Excel's do.
		const copy = await openDrawings(converted.bytes)
		const copied = await shown(copy.session, copy.sheets[0] ?? 0)

		expect(copied.anchor.mode).toBe("twoCell")
		expect(copied.frame).toEqual([40, 160])
		expect(middle(copied)).toEqual(middle(own))
		expect(sides(copied)).toEqual(sides(own).reverse())

		const back = await convertSheet(converted.bytes, "xlsx", "ods")

		if (!back.ok) throw new Error(back.message)

		expect(entry(back.bytes, "content.xml")).toMatch(/draw:transform="rotate \(-1\.57079632679\d*\) translate/)

		const last = await open(back.bytes)
		const again = await shown(last.session, last.sheet)

		expect(middle(again)).toEqual(middle(own))
		expect(sides(again)).toEqual(sides(own))
	})

	it("refuses duplicating a sheet holding an object the drawing leaves out, which the copy would not have", async () => {
		const group = '<draw:g><draw:rect svg:width="1cm" svg:height="1cm"/></draw:g>'
		// An element the content reader does not know in a cell: a link around a frame.
		const linked = `<draw:a xlink:type="simple" xlink:href="https://example.com/">${IMAGE_FRAME}</draw:a>`

		for (const bytes of [workbook(group), workbook(IMAGE_FRAME, group), workbook("", linked)]) {
			const { session, sheet } = await open(bytes)

			expect(await session.command({ type: "sheet.duplicate", sheet })).toMatchObject({
				ok: false,
				refusal: { reason: "unsupported", detail: "undrawnObjects" }
			})
			session.close()
		}
	})

	it("writes a picture inserted and copied with its sheet as one file", async () => {
		const { session, sheet } = await open(workbook(""))

		expect(
			(
				await session.command({
					type: "drawing.insertImage",
					sheet,
					placement: { from: { row: 1, col: 1, rowOff: 0, colOff: 0 }, cx: 12_700 * 40, cy: 12_700 * 20 },
					bytes: PNG,
					name: "Dot",
					alt: ""
				})
			).ok
		).toBe(true)
		expect((await session.command({ type: "sheet.duplicate", sheet })).ok).toBe(true)

		const bytes = await saved(session)
		const content = entry(bytes, "content.xml")

		session.close()
		expect(content.match(/xlink:href="Pictures\/image1\.png"/g)?.length).toBe(2)
		expect(Object.keys(unzipSync(bytes)).filter(name => name.startsWith("Pictures/image"))).toEqual(["Pictures/image1.png"])
	})
})

describe("ODS pictures and shapes converted", () => {
	it("carries pictures and shapes into the SpreadsheetML workbook without reporting them", async () => {
		const result = await odsToXlsx(workbook(`${IMAGE_FRAME}${SHAPE}`, IMAGE_FRAME))

		if (!result.ok) throw new Error(result.message)

		expect(result.lossy.filter(feature => feature.kind === "picture")).toEqual([])

		const files = unzipSync(result.bytes)

		expect(files["xl/media/image1.png"]).toEqual(PNG)
		expect(strFromU8(files["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))).toContain("<xdr:pic>")
		expect(strFromU8(files["[Content_Types].xml"] ?? new Uint8Array(0))).toContain(
			'PartName="/xl/media/image1.png" ContentType="image/png"'
		)
	})

	it("colours a shape from its graphic style, and writes the text of nested lists and headings", async () => {
		const nested =
			'<draw:frame draw:z-index="2" draw:name="Note" svg:width="3cm" svg:height="1cm" svg:x="0cm" svg:y="5cm"><draw:text-box>' +
			"<text:list><text:list-item><text:h>Heading</text:h><text:list><text:list-item><text:p>Deep</text:p></text:list-item></text:list></text:list-item></text:list>" +
			"</draw:text-box></draw:frame>"
		const result = await odsToXlsx(workbook(`${SHAPE}${nested}`))

		if (!result.ok) throw new Error(result.message)

		const drawing = strFromU8(unzipSync(result.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))

		expect(drawing).toContain('<a:solidFill><a:srgbClr val="ff0000"></a:srgbClr></a:solidFill><a:ln><a:noFill/></a:ln>')
		expect(drawing).toContain("<a:t>Heading</a:t>")
		expect(drawing).toContain("<a:t>Deep</a:t>")
	})

	it("carries the adjustments of shapes and the radius of rounded corners", async () => {
		const adjusted = (name: string, type: string, modifiers: string): string =>
			`<draw:custom-shape draw:name="${name}" svg:width="6cm" svg:height="3cm" svg:x="1cm" svg:y="1cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="${type}"${modifiers} draw:enhanced-path="M 0 0 L 21600 21600 N"/></draw:custom-shape>`
		const rounded = (radius: string): string =>
			`<draw:rect draw:name="Rect" svg:width="6cm" svg:height="3cm" svg:x="1cm" svg:y="1cm" draw:corner-radius="${radius}"/>`
		const bytes = workbook(
			adjusted("Arrow", "right-arrow", ' draw:modifiers="5000 9000"') +
				adjusted("Pill", "round-rectangle", ' draw:modifiers="10800"') +
				adjusted("Plain", "right-arrow", ' draw:modifiers="16200 5400"') +
				rounded("0.6cm") +
				rounded("0cm")
		)
		const result = await odsToXlsx(bytes)

		if (!result.ok) throw new Error(result.message)

		const drawing = strFromU8(unzipSync(result.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))

		expect(
			[...drawing.matchAll(/<a:prstGeom prst="(\w+)"><a:avLst>(.*?)<\/a:avLst>/gu)].map(([, preset, guides]) => [preset, guides])
		).toEqual([
			["rightArrow", '<a:gd name="adj1" fmla="val 16667"/><a:gd name="adj2" fmla="val 153704"/>'],
			["roundRect", '<a:gd name="adj" fmla="val 50000"/>'],
			["rightArrow", ""],
			["roundRect", '<a:gd name="adj" fmla="val 20000"/>'],
			["rect", ""]
		])
	})

	it("names a picture's cropping, and the objects past the limit", async () => {
		const cropped = IMAGE_FRAME.replace("<draw:frame ", '<draw:frame draw:style-name="gr2" ')
		const style =
			'<style:style style:name="gr2" style:family="graphic"><style:graphic-properties fo:clip="rect(0.1cm, 0cm, 0cm, 0cm)"/></style:style>'
		const many = Array.from(
			{ length: 16_385 },
			(_, k) => `<draw:line draw:z-index="${String(k)}" svg:x1="0cm" svg:y1="0cm" svg:x2="1cm" svg:y2="1cm"/>`
		).join("")
		const opened = await openOds(
			bytesSource(
				odsBytes({
					automatic: `${AUTOMATIC}${style}`,
					body: table("Data", ROWS, `<table:shapes>${cropped}${many}</table:shapes>${COLUMNS}`),
					extra: [{ name: "Pictures/logo.png", data: PNG }]
				})
			)
		)

		if (!opened.ok) throw new Error(opened.message)

		const details = opened.issues.filter(issue => issue.kind === "drawing").map(issue => [issue.detail, issue.count])

		expect(details).toEqual([
			["picture cropping", 1],
			["objects past the limit", 2]
		])
	})
})

describe("ODS LibreOffice Basic bindings", () => {
	const NS = `${ODS_NS} xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" xmlns:dom="http://www.w3.org/2001/xml-events"`
	const RUN = "vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document"
	const RUN_TEXT = "vnd.sun.star.script:Standard.Module1.Main?language=Basic&location=document"
	const listener = (event: string, target = RUN): string =>
		`<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="${event}" xlink:href="${target}" xlink:type="simple"/></office:event-listeners>`
	const shape = (name: string, listeners: string): string =>
		`<draw:custom-shape draw:z-index="0" draw:name="${name}" draw:style-name="gr1" svg:width="3cm" svg:height="2cm" svg:x="4cm" svg:y="1cm">` +
		`${listeners}<text:p>${name}</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
	const control = (id: string, name: string): string =>
		`<draw:control draw:z-index="1" draw:name="${name}" draw:control="${id}" svg:width="3cm" svg:height="1cm" svg:x="1cm" svg:y="4cm"/>`
	const FORMS =
		'<office:forms><form:form form:name="Standard">' +
		`<form:button form:name="Push" xml:id="control1" form:id="control1" form:label="Run it">${listener("form:performaction")}</form:button>` +
		`<form:button form:name="Focus" xml:id="control2" form:id="control2" form:label="Focus">${listener("form:on-focus")}</form:button>` +
		'<form:button form:name="Plain" xml:id="control3" form:id="control3" form:label="Plain"/>' +
		"</form:form></office:forms>"

	function bound(shapes: string, forms = ""): Uint8Array {
		return odsBytes({
			namespaces: NS,
			automatic: AUTOMATIC,
			body: table("Data", ROWS, `${forms}<table:shapes>${shapes}</table:shapes>${COLUMNS}`)
		})
	}

	it("carries a shape's click binding to a Basic procedure of the document as its macro, and nothing else", async () => {
		const { session, sheet } = await open(
			bound(
				shape("Click", listener("dom:click")) +
					shape("Hover", listener("dom:mouseover")) +
					shape("User library", listener("dom:click", RUN.replace("location=document", "location=application"))) +
					shape("Python", listener("dom:click", RUN.replace("language=Basic", "language=Python")))
			)
		)
		const objects = (await drawingsOf(session, sheet))?.objects ?? []

		expect(objects.map(object => [object.name, object.macro])).toEqual([
			["Click", RUN_TEXT],
			["Hover", undefined],
			["User library", undefined],
			["Python", undefined]
		])
		session.close()
	})

	it("draws a push button bound by its action as a button face carrying it; other controls stay named", async () => {
		const opened = await openOds(
			bytesSource(
				bound(control("control1", "Run button") + control("control2", "Focus button") + control("control3", "Plain button"), FORMS)
			)
		)

		if (!opened.ok) throw new Error(opened.message)

		expect(opened.issues.filter(issue => issue.kind === "drawing").map(issue => [issue.detail, issue.count])).toEqual([["control", 2]])

		const { session, sheet } = await open(bound(control("control1", "Run button"), FORMS))
		const [button] = (await drawingsOf(session, sheet))?.objects ?? []

		expect(button).toMatchObject({ kind: "shape", name: "Run button", macro: RUN_TEXT, hidden: false })

		if (button === undefined) throw new Error("no button")

		expect(await session.query("drawing.shapeText", { sheet, key: button.key, stamp: button.stamp })).toBe("Run it")
		session.close()
	})

	it("moves a drawn button as its control, and refuses copying its sheet, whose form a copy would not have", async () => {
		const { session, sheet } = await open(bound(control("control1", "Run button"), FORMS))
		const [button] = (await drawingsOf(session, sheet))?.objects ?? []

		if (button === undefined) throw new Error("no button")

		expect(await session.command({ type: "sheet.duplicate", sheet })).toMatchObject({
			ok: false,
			refusal: { reason: "unsupported", detail: "undrawnObjects" }
		})
		expect(
			(
				await session.command({
					type: "drawing.move",
					sheet,
					key: button.key,
					stamp: button.stamp,
					anchor: { mode: "absolute", x: 12_700 * 72, y: 12_700 * 36, cx: 12_700 * 100, cy: 12_700 * 50 }
				})
			).ok
		).toBe(true)

		const content = entry(await saved(session), "content.xml")

		expect(content).toMatch(
			/<draw:control [^>]*draw:control="control1"[^>]*svg:width="100pt" svg:height="50pt" svg:x="72pt" svg:y="36pt"/
		)
		expect(content).toContain('form:label="Run it"')
		session.close()
	})

	it("leaves the bindings out of a SpreadsheetML conversion, which has no project to run them", async () => {
		const result = await odsToXlsx(bound(shape("Click", listener("dom:click")) + control("control1", "Run button"), FORMS))

		if (!result.ok) throw new Error(result.message)

		const drawing = strFromU8(unzipSync(result.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))

		expect(drawing).toContain('name="Click"')
		expect(drawing).toContain('name="Run button"')
		expect(drawing).not.toContain("vnd.sun.star.script")
		expect(drawing).not.toMatch(/ macro="[^"]/)
	})

	it("keeps a shape's text that reads like a macro attribute as written in a SpreadsheetML conversion", async () => {
		const text = 'set macro="x'
		const quoted =
			'<draw:custom-shape draw:z-index="0" draw:name="Quoted" draw:style-name="gr1" svg:width="3cm" svg:height="2cm" svg:x="4cm" svg:y="1cm">' +
			`${listener("dom:click")}<text:p>${text}</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
		const result = await odsToXlsx(bound(quoted + shape("After", listener("dom:click"))))

		if (!result.ok) throw new Error(result.message)

		const drawing = strFromU8(unzipSync(result.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))

		expect(drawing).toContain(`<a:t>${text}</a:t>`)
		expect(drawing).toContain('name="After"')
		expect(drawing).not.toContain("vnd.sun.star.script")
		expect(drawing.match(/<xdr:sp macro="" textlink="">/g)).toHaveLength(2)
		expect(() => parseXml(new TextEncoder().encode(drawing))).not.toThrow()
	})
})

describe("ODS shape text", () => {
	const shape = (paragraphs: string): string => SHAPE.replace("<text:p>Hello</text:p>", paragraphs)
	const box = (paragraphs: string): string => TEXT_BOX.replace("<text:p>Remember</text:p>", paragraphs)

	// The drawing's paragraphs as text, a line break as "|".
	async function textOf(shapes: string): Promise<string[]> {
		const converted = await odsToXlsx(workbook(shapes))

		if (!converted.ok) throw new Error(converted.message)

		return [...entry(converted.bytes, "xl/drawings/drawing1.xml").matchAll(/<a:p>(.*?)<\/a:p>/gsu)].map(([, paragraph = ""]) =>
			paragraph.replace(/<a:br>.*?<\/a:br>/gsu, "|").replace(/<[^>]+>/gu, "")
		)
	}

	it("reads a paragraph in document order, its line breaks as breaks", async () => {
		const paragraphs =
			"<text:p>Total <text:span>net</text:span> amount</text:p>" +
			"<text:p>line one<text:line-break/>line two</text:p>" +
			'<text:p>a<text:s text:c="2"/>b</text:p>' +
			'<text:p>See <text:a xlink:href="https://example.com">the <text:span>site</text:span></text:a> now</text:p>' +
			"<text:p><text:span>one</text:span> <text:span>two<text:line-break/></text:span>three</text:p>"
		const expected = ["Total net amount", "line one|line two", "a  b", "See the site now", "one two|three"]

		expect(await textOf(shape(paragraphs))).toEqual(expected)
		expect(await textOf(box(paragraphs))).toEqual(expected)
	})

	it("reads a line end in the markup as white space", async () => {
		expect(await textOf(shape("<text:p>one\n\t\ttwo</text:p>"))).toEqual(["one two"])
		expect(await textOf(shape("<text:p>one \t \n two  three</text:p>"))).toEqual(["one two  three"])
	})

	it("reads a long run of spaces in linear time", async () => {
		const spaces = " ".repeat(200_000)
		const bytes = shape(`<text:p>a${spaces}b</text:p>`)
		const start = cpuMs()

		expect(await textOf(bytes)).toEqual([`a${spaces}b`])
		expect(cpuMs() - start).toBeLessThan(budget(2000))
	}, 60_000)
})
