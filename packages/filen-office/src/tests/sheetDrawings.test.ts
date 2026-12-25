import { describe, expect, it, vi } from "vitest"
import type { SheetChange, SheetCommand, SheetSessionApi } from "../core/sheet/protocol"
import type { DrawingAnchor } from "../core/xlsx/drawings/anchor"
import type { SheetDrawingObject, SheetDrawings } from "../core/xlsx/drawings/feature"
import { anchorBox, axisPositions, type AnchorBox } from "../core/xlsx/drawings/geometry"
import { ItemFloat, ItemKind, ItemInt, ITEM_FLOATS, ITEM_INTS } from "../core/drawingml/displayList"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { buildFixture, cells, savedBytes } from "./sheetSessionFixtures"
import { changeOf, entries, refusalOf, settle } from "./sheetNotesFixtures"
import {
	CONNECTOR,
	DRAWINGS,
	DRAWINGS_BYTES,
	PICTURE,
	PNG,
	SVG,
	TEXT_BOX,
	bitmapEmf,
	openDrawings,
	strictOf,
	withMedia,
	wsDr
} from "./sheetDrawingsFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// Drawing objects: listed with their anchors, drawn as display lists, moved, resized, deleted, given alternative
// text and inserted as pictures, saved through the gate and read back.

// A sheet's objects once its drawing is read (asking for its layout starts that).
async function drawingsOf(session: SheetSessionApi, sheet: number): Promise<SheetDrawings | undefined> {
	await session.layout(sheet)
	await settle()

	return (await session.layout(sheet)).extensions?.drawings
}

function objectOf(drawings: SheetDrawings | undefined, name: string): SheetDrawingObject {
	const found = drawings?.objects.find(object => object.name === name)

	if (found === undefined) throw new Error(`no object ${name}`)

	return found
}

const MOVED: DrawingAnchor = {
	mode: "twoCell",
	editAs: "oneCell",
	from: { row: 10, col: 2, rowOff: 9525, colOff: 0 },
	to: { row: 14, col: 4, rowOff: 9525, colOff: 0 }
}

describe("sheet drawings", () => {
	it("lists every anchored object in z-order with its kind, name, alternative text and anchor", async () => {
		const { session, sheets } = await openDrawings()
		const drawings = await drawingsOf(session, sheets[0] ?? 0)

		expect(drawings?.part).toBe("xl/drawings/drawing1.xml")
		expect(drawings?.objects.map(object => [object.key, object.kind, object.name])).toEqual([
			[0, "picture", "Picture 1"],
			[1, "shape", "TextBox 2"],
			[2, "chart", "Chart 3"],
			[3, "connector", "Straight Connector 4"]
		])
		expect(objectOf(drawings, "Picture 1").alt).toBe("A red dot")
		expect(objectOf(drawings, "Picture 1").anchor).toEqual({
			mode: "twoCell",
			editAs: "oneCell",
			from: { row: 1, col: 1, rowOff: 0, colOff: 0 },
			to: { row: 5, col: 3, rowOff: 0, colOff: 0 }
		})
		expect(objectOf(drawings, "Chart 3").chartPart).toBe("xl/charts/chart1.xml")
		expect(objectOf(drawings, "Straight Connector 4").anchor).toEqual({ mode: "absolute", x: 0, y: 0, cx: 952500, cy: 0 })
		// A sheet without a drawing lists nothing.
		expect(await drawingsOf(session, sheets[1] ?? 0)).toBeUndefined()
		session.close()
	})

	it("draws a picture as an image of its media part and a text box as a filled shape with text; charts are left to their renderer", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const drawings = await drawingsOf(session, sheet)
		const picture = objectOf(drawings, "Picture 1")
		const rendered = await session.query("drawing.render", { sheet, key: picture.key, stamp: picture.stamp })

		expect(rendered?.kind).toBe("drawing")

		if (rendered?.kind !== "drawing") return

		const kinds = Array.from(
			{ length: rendered.drawing.itemCount },
			(_, item) => rendered.drawing.itemInts[item * ITEM_INTS + ItemInt.KIND]
		)

		expect(kinds).toContain(ItemKind.IMAGE)
		expect(rendered.drawing.images.map(image => image.partName)).toEqual(["xl/media/image1.png"])
		// Drawn at the frame its xfrm records: 1,219,200 × 762,000 EMU.
		expect([rendered.drawing.width, rendered.drawing.height]).toEqual([128, 80])

		const box = objectOf(drawings, "TextBox 2")
		const text = await session.query("drawing.render", { sheet, key: box.key, stamp: box.stamp })

		expect(text?.kind === "drawing" && text.drawing.texts.length).toBe(1)
		expect(text?.kind === "drawing" && text.drawing.paints.length).toBeGreaterThan(0)

		const chart = objectOf(drawings, "Chart 3")

		expect(await session.query("drawing.render", { sheet, key: chart.key, stamp: chart.stamp })).toEqual({
			kind: "placeholder",
			reason: "chart"
		})
		// A stamp the object no longer has draws nothing.
		expect(await session.query("drawing.render", { sheet, key: picture.key, stamp: "0:0:0" })).toBeNull()
		session.close()
	})

	it("hands out a picture's bytes, and nothing for parts that are not pictures", async () => {
		const { session } = await openDrawings()

		expect(await session.query("drawing.media", { partName: "xl/media/image1.png" })).toEqual({ bytes: PNG, type: "image/png" })
		expect(await session.query("drawing.media", { partName: "xl/workbook.xml" })).toBeNull()
		expect(await session.query("drawing.media", { partName: "xl/media/none.png" })).toBeNull()
		session.close()
	})

	it("moves a picture: its anchor and its own frame written, other parts kept, and an undo saves the source again", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const picture = objectOf(await drawingsOf(session, sheet), "Picture 1")

		changeOf(await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: picture.stamp, anchor: MOVED }))
		expect(objectOf(await drawingsOf(session, sheet), "Picture 1").anchor).toEqual(MOVED)

		const files = entries(await savedBytes(session))
		const drawing = files["xl/drawings/drawing1.xml"] ?? ""

		expect(drawing).toContain(
			'<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>10</xdr:row><xdr:rowOff>9525</xdr:rowOff></xdr:from><xdr:to><xdr:col>4</xdr:col>'
		)
		// The frame follows: columns of 64 px, rows of 20 px, at 9,525 EMU per px.
		expect(drawing).toContain('<a:off x="1219200" y="1914525"/><a:ext cx="1219200" cy="762000"/>')
		// The other objects keep their markup.
		expect(drawing).toContain(TEXT_BOX)
		expect(drawing).toContain(CONNECTOR)
		expect(files["xl/drawings/_rels/drawing1.xml.rels"]).toBe(entries(DRAWINGS_BYTES)["xl/drawings/_rels/drawing1.xml.rels"])

		const reopened = await openDrawings(await savedBytes(session))

		expect(objectOf(await drawingsOf(reopened.session, reopened.sheets[0] ?? 0), "Picture 1").anchor).toEqual(MOVED)
		reopened.session.close()

		changeOf(await session.undo())
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toBe(entries(DRAWINGS_BYTES)["xl/drawings/drawing1.xml"])
		session.close()
	})

	it("keeps only the drawing's current version parsed: an undo reads the earlier one again", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const before = await drawingsOf(session, sheet)
		const picture = objectOf(before, "Picture 1")

		changeOf(await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: picture.stamp, anchor: MOVED }))
		await drawingsOf(session, sheet)
		changeOf(await session.undo())

		const after = await drawingsOf(session, sheet)

		expect(after).toEqual(before)
		// Listed from a parse of its own, not one held since the source was shown.
		expect(after).not.toBe(before)
		session.close()
	})

	it("refuses a move of an object that changed since it was listed, and one of another anchor kind", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const picture = objectOf(await drawingsOf(session, sheet), "Picture 1")

		expect(refusalOf(await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: "stale", anchor: MOVED }))).toBe(
			"unsupported"
		)
		expect(
			refusalOf(
				await session.command({
					type: "drawing.move",
					sheet,
					key: picture.key,
					stamp: picture.stamp,
					anchor: {
						mode: "oneCell",
						from: MOVED.mode === "twoCell" ? MOVED.from : { row: 0, col: 0, rowOff: 0, colOff: 0 },
						cx: 1,
						cy: 1
					}
				})
			)
		).toBe("unsupported")
		expect(
			refusalOf(
				await session.command({
					type: "drawing.move",
					sheet,
					key: picture.key,
					stamp: picture.stamp,
					anchor: { ...MOVED, from: { row: 20, col: 0, rowOff: 0, colOff: 0 } }
				})
			)
		).toBe("tooLarge")
		session.close()
	})

	it("refuses to move an object the file locks, and keeps letting it be resized", async () => {
		const locked = wsDr(PICTURE.replace('<a:picLocks noChangeAspect="1"/>', '<a:picLocks noChangeAspect="1" noMove="1"/>'))
		const bytes = withMedia(
			buildFixture({ ...DRAWINGS, parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: locked, type: TYPES.drawing } } }),
			{ "xl/media/image1.png": PNG }
		)
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const picture = objectOf(await drawingsOf(session, sheet), "Picture 1")

		expect(picture.noMove).toBe(true)
		expect(
			refusalOf(await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: picture.stamp, anchor: MOVED }))
		).toBe("objectLocked")
		changeOf(
			await session.command({
				type: "drawing.move",
				sheet,
				key: picture.key,
				stamp: picture.stamp,
				anchor: {
					mode: "twoCell",
					editAs: "oneCell",
					from: { row: 1, col: 1, rowOff: 0, colOff: 0 },
					to: { row: 7, col: 4, rowOff: 0, colOff: 0 }
				}
			})
		)
		session.close()
	})

	it("sets and removes alternative text", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const box = objectOf(await drawingsOf(session, sheet), "TextBox 2")

		changeOf(await session.command({ type: "drawing.alt", sheet, key: box.key, stamp: box.stamp, alt: 'Says "hello" & more' }))

		const named = objectOf(await drawingsOf(session, sheet), "TextBox 2")

		expect(named.alt).toBe('Says "hello" & more')
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toContain(
			'<xdr:cNvPr id="3" name="TextBox 2" descr="Says &quot;hello&quot; &amp; more"/>'
		)
		changeOf(await session.command({ type: "drawing.alt", sheet, key: named.key, stamp: named.stamp, alt: "" }))
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toContain('<xdr:cNvPr id="3" name="TextBox 2"/>')
		session.close()
	})

	it("clears alternative text that comes from an object's title, alone or behind a description, and an undo brings it back", async () => {
		for (const attributes of ['title="Old title"', 'descr="Now" title="Old title"', 'descr="" title="Old title"']) {
			const box = TEXT_BOX.replace('name="TextBox 2"', `name="TextBox 2" ${attributes}`)
			const { session, sheets } = await openDrawings(
				buildFixture({
					...DRAWINGS,
					parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(box), type: TYPES.drawing } }
				})
			)
			const sheet = sheets[0] ?? 0
			const before = objectOf(await drawingsOf(session, sheet), "TextBox 2")
			const alt = attributes.includes("Now") ? "Now" : "Old title"

			expect(before.alt).toBe(alt)
			// The text it shows already: nothing to change.
			expect(await session.command({ type: "drawing.alt", sheet, key: before.key, stamp: before.stamp, alt })).toMatchObject({
				ok: true
			})
			expect(objectOf(await drawingsOf(session, sheet), "TextBox 2").stamp).toBe(before.stamp)

			changeOf(await session.command({ type: "drawing.alt", sheet, key: before.key, stamp: before.stamp, alt: "" }))
			expect(objectOf(await drawingsOf(session, sheet), "TextBox 2").alt).toBe("")
			expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toContain('<xdr:cNvPr id="3" name="TextBox 2"/>')

			changeOf(await session.undo())
			expect(objectOf(await drawingsOf(session, sheet), "TextBox 2").alt).toBe(alt)
			session.close()
		}
	})

	it("clears alternative text in every branch of alternate content", async () => {
		const wrapped = PICTURE.replace(/<xdr:pic>.*<\/xdr:pic>/, picture => {
			const branch = (attributes: string): string => picture.replace(' descr="A red dot"', attributes)

			return `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"><mc:Choice Requires="a14">${branch("")}</mc:Choice><mc:Fallback>${branch(' title="Old title"')}</mc:Fallback></mc:AlternateContent>`
		})
		const { session, sheets } = await openDrawings(
			withMedia(
				buildFixture({
					...DRAWINGS,
					parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(wrapped), type: TYPES.drawing } }
				}),
				{ "xl/media/image1.png": PNG }
			)
		)
		const sheet = sheets[0] ?? 0
		const picture = objectOf(await drawingsOf(session, sheet), "Picture 1")

		changeOf(await session.command({ type: "drawing.alt", sheet, key: picture.key, stamp: picture.stamp, alt: "" }))
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).not.toContain("Old title")
		session.close()
	})

	it("deletes objects with the relationships only they used; a source picture's media stays", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const drawings = await drawingsOf(session, sheet)
		const picture = objectOf(drawings, "Picture 1")
		const box = objectOf(drawings, "TextBox 2")

		changeOf(
			await session.command({
				type: "drawing.delete",
				sheet,
				objects: [
					{ key: picture.key, stamp: picture.stamp },
					{ key: box.key, stamp: box.stamp }
				]
			})
		)
		expect((await drawingsOf(session, sheet))?.objects.map(object => object.name)).toEqual(["Chart 3", "Straight Connector 4"])

		const files = entries(await savedBytes(session))

		expect(files["xl/drawings/drawing1.xml"]).not.toContain("Picture 1")
		expect(files["xl/drawings/_rels/drawing1.xml.rels"]).not.toContain("image1.png")
		expect(files["xl/drawings/_rels/drawing1.xml.rels"]).toContain("chart1.xml")
		expect(files["xl/media/image1.png"]).toBeDefined()

		changeOf(await session.undo())
		expect((await drawingsOf(session, sheet))?.objects).toHaveLength(4)
		expect(entries(await savedBytes(session))["xl/drawings/_rels/drawing1.xml.rels"]).toBe(
			entries(DRAWINGS_BYTES)["xl/drawings/_rels/drawing1.xml.rels"]
		)
		session.close()
	})

	it("inserts a picture on a sheet without a drawing: media, drawing part, relationships and <drawing>, read back", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[1] ?? 0

		changeOf(
			await session.command({
				type: "drawing.insertImage",
				sheet,
				placement: { from: { row: 2, col: 1, rowOff: 0, colOff: 0 }, cx: 1219200, cy: 381000 },
				bytes: PNG,
				name: "",
				alt: "Logo"
			})
		)

		const listed = await drawingsOf(session, sheet)

		expect(listed?.objects.map(object => [object.kind, object.name, object.alt])).toEqual([["picture", "Picture 1", "Logo"]])
		// Two columns of 64 px and one row of 20 px: the picture ends at C4's top left.
		expect(listed?.objects[0]?.anchor).toEqual({
			mode: "twoCell",
			editAs: "oneCell",
			from: { row: 2, col: 1, rowOff: 0, colOff: 0 },
			to: { row: 4, col: 3, rowOff: 0, colOff: 0 }
		})

		const saved = await savedBytes(session)
		const files = entries(saved)

		expect(files["xl/worksheets/sheet2.xml"]).toMatch(/<drawing xmlns:r="[^"]*" r:id="rId\d+"\/><\/worksheet>$/)
		expect(files["xl/worksheets/_rels/sheet2.xml.rels"]).toMatch(/Type="[^"]*\/drawing" Target="\.\.\/drawings\/drawing2\.xml"/)
		expect(files["xl/drawings/_rels/drawing2.xml.rels"]).toMatch(/Type="[^"]*\/image" Target="\.\.\/media\/image2\.png"/)
		expect(files["[Content_Types].xml"]).toContain(
			'PartName="/xl/drawings/drawing2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"'
		)
		// The package's Default for png types the new media.
		expect(files["[Content_Types].xml"]).toContain('<Default Extension="png" ContentType="image/png"/>')
		expect(files["[Content_Types].xml"]).not.toContain("/xl/media/image2.png")

		const reopened = await openDrawings(saved)
		const read = await drawingsOf(reopened.session, reopened.sheets[1] ?? 0)

		expect(read?.objects.map(object => object.alt)).toEqual(["Logo"])
		expect(await reopened.session.query("drawing.media", { partName: "xl/media/image2.png" })).toEqual({
			bytes: PNG,
			type: "image/png"
		})
		reopened.session.close()

		// Undone: the sheet saves as its source.
		changeOf(await session.undo())
		const undone = entries(await savedBytes(session))

		expect(undone["xl/worksheets/sheet2.xml"]).toBe(entries(DRAWINGS_BYTES)["xl/worksheets/sheet2.xml"])
		expect(undone["xl/media/image2.png"]).toBeUndefined()
		expect(undone["xl/drawings/drawing2.xml"]).toBeUndefined()
		session.close()
	})

	it("inserts an SVG with the PNG Office shows where it cannot draw SVG, and appends to an existing drawing", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({
				type: "drawing.insertImage",
				sheet,
				placement: { from: { row: 0, col: 8, rowOff: 0, colOff: 0 } },
				bytes: SVG,
				fallback: PNG,
				name: "icon.svg",
				alt: ""
			})
		)

		const listed = await drawingsOf(session, sheet)
		const added = listed?.objects.at(-1)

		expect(added?.name).toBe("icon.svg")
		// cNvPr ids are unique in the part: past the source's highest (5).
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toContain('<xdr:cNvPr id="6" name="icon.svg"/>')

		const rendered = added === undefined ? null : await session.query("drawing.render", { sheet, key: added.key, stamp: added.stamp })

		expect(rendered?.kind === "drawing" && rendered.drawing.images.map(image => [image.partName, image.svgPartName])).toEqual([
			["xl/media/image2.png", "xl/media/image3.svg"]
		])
		session.close()
	})

	it("refuses bytes that are not a picture, and an SVG without its PNG", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[1] ?? 0
		const placement = { from: { row: 0, col: 0, rowOff: 0, colOff: 0 } }

		expect(
			refusalOf(
				await session.command({
					type: "drawing.insertImage",
					sheet,
					placement,
					bytes: new TextEncoder().encode("<html>"),
					name: "",
					alt: ""
				})
			)
		).toBe("unsupported")
		expect(refusalOf(await session.command({ type: "drawing.insertImage", sheet, placement, bytes: SVG, name: "", alt: "" }))).toBe(
			"unsupported"
		)
		session.close()
	})

	it("deletes a picture this session inserted together with its media", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({
				type: "drawing.insertImage",
				sheet,
				placement: { from: { row: 0, col: 8, rowOff: 0, colOff: 0 } },
				bytes: PNG,
				name: "",
				alt: ""
			})
		)

		const added = (await drawingsOf(session, sheet))?.objects.at(-1)

		if (added === undefined) throw new Error("not inserted")

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: added.key, stamp: added.stamp }] }))

		const files = entries(await savedBytes(session))

		expect(files["xl/media/image2.png"]).toBeUndefined()
		expect(files["xl/drawings/_rels/drawing1.xml.rels"]).not.toContain("image2.png")
		session.close()
	})

	describe("of a picture inserted this session on a sheet then duplicated", () => {
		// Sheet Two holding an inserted picture (an SVG with its PNG for `svg`), and its copy.
		async function duplicated(svg = false): Promise<{ session: SheetSessionApi; two: number; copy: number }> {
			const { session, sheets } = await openDrawings()
			const two = sheets[1] ?? 0

			changeOf(await session.command(insertion(two, svg ? SVG : PNG, svg ? PNG : undefined)))

			const copied = changeOf(await session.command({ type: "sheet.duplicate", sheet: two }))
			const copy = copied.sheets?.find(sheet => !sheets.includes(sheet.id))?.id ?? -1

			return { session, two, copy }
		}

		function insertion(sheet: number, bytes: Uint8Array, fallback?: Uint8Array): Parameters<SheetSessionApi["command"]>[0] {
			return {
				type: "drawing.insertImage",
				sheet,
				placement: { from: { row: 0, col: 0, rowOff: 0, colOff: 0 }, cx: 914400, cy: 914400 },
				bytes,
				...(fallback === undefined ? {} : { fallback }),
				name: "",
				alt: ""
			}
		}

		async function deleteLast(session: SheetSessionApi, sheet: number): Promise<void> {
			const object = (await drawingsOf(session, sheet))?.objects.at(-1)

			if (object === undefined) throw new Error("no object")

			changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: object.key, stamp: object.stamp }] }))
		}

		it("the other sheet keeps its picture, and the media goes with the last of the two", async () => {
			for (const first of ["two", "copy"] as const) {
				const opened = await duplicated()
				const { session } = opened
				const other = first === "two" ? opened.copy : opened.two

				await deleteLast(session, opened[first])
				expect((await session.query("drawing.media", { partName: "xl/media/image2.png" }))?.bytes).toEqual(PNG)
				expect(entries(await savedBytes(session))["xl/media/image2.png"]).toBeDefined()

				await deleteLast(session, other)
				expect(entries(await savedBytes(session))["xl/media/image2.png"]).toBeUndefined()

				changeOf(await session.undo())
				expect((await session.query("drawing.media", { partName: "xl/media/image2.png" }))?.bytes).toEqual(PNG)
				expect(entries(await savedBytes(session))["xl/media/image2.png"]).toBeDefined()

				changeOf(await session.redo())
				expect(entries(await savedBytes(session))["xl/media/image2.png"]).toBeUndefined()
				session.close()
			}
		})

		it("an SVG keeps its PNG too", async () => {
			const { session, two, copy } = await duplicated(true)

			await deleteLast(session, two)

			const files = entries(await savedBytes(session))

			expect(files["xl/media/image2.png"]).toBeDefined()
			expect(files["xl/media/image3.svg"]).toBeDefined()

			await deleteLast(session, copy)

			const rest = entries(await savedBytes(session))

			expect(rest["xl/media/image2.png"]).toBeUndefined()
			expect(rest["xl/media/image3.svg"]).toBeUndefined()
			session.close()
		})

		it("a picture inserted afterwards takes a name of its own", async () => {
			const { session, two, copy } = await duplicated()
			const other = bitmapEmf()

			await deleteLast(session, two)
			changeOf(await session.command(insertion(two, other)))
			expect((await session.query("drawing.media", { partName: "xl/media/image2.png" }))?.bytes).toEqual(PNG)

			const files = entries(await savedBytes(session))

			expect(files["xl/media/image3.emf"]).toBeDefined()
			expect((await drawingsOf(session, copy))?.objects).toHaveLength(1)
			session.close()
		})

		it("the media goes with the copy's picture once the duplicated sheet is deleted", async () => {
			const { session, two, copy } = await duplicated()

			changeOf(await session.command({ type: "sheet.delete", sheet: two }))
			await deleteLast(session, copy)
			expect(entries(await savedBytes(session))["xl/media/image2.png"]).toBeUndefined()
			session.close()
		})
	})

	it("moves anchors with inserted rows, and the listed objects follow", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 }))

		const drawings = await drawingsOf(session, sheet)

		expect(objectOf(drawings, "Picture 1").anchor).toMatchObject({ from: { row: 3 }, to: { row: 7 } })
		// An absolute anchor stays.
		expect(objectOf(drawings, "Straight Connector 4").anchor).toEqual({ mode: "absolute", x: 0, y: 0, cx: 952500, cy: 0 })

		const picture = objectOf(drawings, "Picture 1")

		expect((await session.query("drawing.render", { sheet, key: picture.key, stamp: picture.stamp }))?.kind).toBe("drawing")
		session.close()
	})

	it("refuses object edits on a sheet that protects its objects", async () => {
		const bytes = withMedia(
			buildFixture({
				...DRAWINGS,
				sheets: [
					{
						name: "One",
						body: '<sheetData/><sheetProtection sheet="1" objects="1"/><drawing r:id="rId1"/>',
						rels: relationship("rId1", "drawing", "../drawings/drawing1.xml")
					}
				]
			}),
			{ "xl/media/image1.png": PNG }
		)
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const picture = objectOf(await drawingsOf(session, sheet), "Picture 1")

		expect(
			refusalOf(await session.command({ type: "drawing.move", sheet, key: picture.key, stamp: picture.stamp, anchor: MOVED }))
		).toBe("protectedSheet")
		session.close()
	})

	it("deletes a chart frame with its chart part, and an undo brings both back", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const chart = objectOf(await drawingsOf(session, sheet), "Chart 3")

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: chart.key, stamp: chart.stamp }] }))

		const files = entries(await savedBytes(session))

		expect(files["xl/charts/chart1.xml"]).toBeUndefined()
		expect(files["xl/drawings/_rels/drawing1.xml.rels"]).not.toContain("chart1.xml")
		expect(files["[Content_Types].xml"]).not.toContain("/xl/charts/chart1.xml")

		changeOf(await session.undo())

		const restored = entries(await savedBytes(session))

		expect(restored["xl/charts/chart1.xml"]).toBe(entries(DRAWINGS_BYTES)["xl/charts/chart1.xml"])
		expect(restored["xl/drawings/drawing1.xml"]).toBe(entries(DRAWINGS_BYTES)["xl/drawings/drawing1.xml"])
		session.close()
	})

	it("draws a group's shapes in the group's frame", async () => {
		const group =
			"<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
			"<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group 1"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			'<xdr:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1219200" cy="381000"/><a:chOff x="0" y="0"/><a:chExt cx="1219200" cy="381000"/></a:xfrm></xdr:grpSpPr>' +
			'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="3" name="A"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm><a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></xdr:spPr></xdr:sp>' +
			'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="4" name="B"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="609600" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></xdr:spPr></xdr:sp>' +
			"</xdr:grpSp><xdr:clientData/></xdr:twoCellAnchor>"
		const bytes = buildFixture({
			...DRAWINGS,
			parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(group), type: TYPES.drawing } }
		})
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const object = objectOf(await drawingsOf(session, sheet), "Group 1")
		const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })

		expect(object.kind).toBe("group")
		expect(rendered?.kind === "drawing" && rendered.drawing.itemCount).toBe(2)
		session.close()
	})

	it("draws a group of lines without height, and a line, at their anchor", async () => {
		const line = (id: number, name: string, x: number, y: number, w: number): string =>
			`<xdr:cxnSp macro=""><xdr:nvCxnSpPr><xdr:cNvPr id="${String(id)}" name="${name}"/><xdr:cNvCxnSpPr/></xdr:nvCxnSpPr>` +
			`<xdr:spPr><a:xfrm><a:off x="${String(x)}" y="${String(y)}"/><a:ext cx="${String(w)}" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln></xdr:spPr></xdr:cxnSp>`
		const anchored = (content: string): string =>
			`<xdr:absoluteAnchor><xdr:pos x="4286250" y="3780000"/><xdr:ext cx="1905000" cy="0"/>${content}<xdr:clientData/></xdr:absoluteAnchor>`
		const group =
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group 1"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			'<xdr:grpSpPr><a:xfrm><a:off x="4286250" y="3780000"/><a:ext cx="1905000" cy="0"/><a:chOff x="952500" y="190500"/><a:chExt cx="1905000" cy="0"/></a:xfrm></xdr:grpSpPr>' +
			`${line(3, "A", 952500, 190500, 762000)}${line(4, "B", 2095500, 190500, 762000)}</xdr:grpSp>`
		const { session, sheets } = await openDrawings(
			buildFixture({
				...DRAWINGS,
				parts: {
					...DRAWINGS.parts,
					"xl/drawings/drawing1.xml": {
						text: wsDr(anchored(group), anchored(line(5, "Line", 4286250, 3780000, 1905000))),
						type: TYPES.drawing
					}
				}
			})
		)
		const sheet = sheets[0] ?? 0
		const drawings = await drawingsOf(session, sheet)
		const places = async (name: string): Promise<number[][]> => {
			const object = objectOf(drawings, name)
			const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })
			const drawing = rendered?.kind === "drawing" ? rendered.drawing : undefined

			return Array.from({ length: drawing?.itemCount ?? 0 }, (_, item) =>
				[ItemFloat.E, ItemFloat.F, ItemFloat.WIDTH].map(field => Math.round(drawing?.itemFloats[item * ITEM_FLOATS + field] ?? NaN))
			)
		}

		expect(await places("Group 1")).toEqual([
			[0, 0, 80],
			[120, 0, 80]
		])
		expect(await places("Line")).toEqual([[0, 0, 200]])
		session.close()
	})

	it("draws a shape's effects: its outer shadow on its item, a glow and a reflection around the drawing", async () => {
		const shape =
			"<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
			"<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
			'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="2" name="Glowing"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1219200" cy="381000"/></a:xfrm>' +
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>' +
			'<a:effectLst><a:glow rad="63500"><a:srgbClr val="00B0F0"/></a:glow><a:outerShdw blurRad="50800" dist="38100" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>' +
			'<a:reflection blurRad="6350" stA="50000" endA="300" endPos="55000" dir="5400000" sy="-100000" algn="bl" rotWithShape="0"/></a:effectLst></xdr:spPr></xdr:sp>' +
			"<xdr:clientData/></xdr:twoCellAnchor>"
		const bytes = buildFixture({
			...DRAWINGS,
			parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(shape), type: TYPES.drawing } }
		})
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const object = objectOf(await drawingsOf(session, sheet), "Glowing")
		const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })
		const drawing = rendered?.kind === "drawing" ? rendered.drawing : undefined

		expect(drawing?.shadows.length).toBe(1)
		expect(drawing?.itemInts[ItemInt.SHADOW]).toBe(0)
		expect(drawing?.effects?.map(effect => effect.kind).sort()).toEqual(["glow", "reflection"])
		session.close()
	})

	it("draws a grouped shape's effects around its own items", async () => {
		const group =
			"<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
			"<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group 1"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			'<xdr:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1219200" cy="381000"/><a:chOff x="0" y="0"/><a:chExt cx="1219200" cy="381000"/></a:xfrm></xdr:grpSpPr>' +
			'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="3" name="A"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>' +
			'<a:effectLst><a:glow rad="63500"><a:srgbClr val="00B0F0"/></a:glow></a:effectLst></xdr:spPr></xdr:sp>' +
			'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="4" name="B"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="609600" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></xdr:spPr></xdr:sp>' +
			"</xdr:grpSp><xdr:clientData/></xdr:twoCellAnchor>"
		const bytes = buildFixture({
			...DRAWINGS,
			parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(group), type: TYPES.drawing } }
		})
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const object = objectOf(await drawingsOf(session, sheet), "Group 1")
		const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })
		const drawing = rendered?.kind === "drawing" ? rendered.drawing : undefined

		expect(drawing?.effects).toBeUndefined()
		expect(drawing?.elementEffects?.map(entry => entry.effects.map(effect => effect.kind))).toEqual([["glow"]])
		expect([...(drawing?.itemEffects ?? [])]).toEqual([0, -1])
		session.close()
	})

	it("shows no objects on a sheet whose drawing part does not read, and refuses inserting there", async () => {
		const bytes = withMedia(
			buildFixture({
				...DRAWINGS,
				parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: "<xdr:wsDr", type: TYPES.drawing } }
			}),
			{ "xl/media/image1.png": PNG }
		)
		const { session, sheets, events } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0

		expect(await drawingsOf(session, sheet)).toBeUndefined()
		expect(events.some(event => event.type === "featureUnavailable" && event.feature === "drawings")).toBe(true)
		expect(
			refusalOf(
				await session.command({
					type: "drawing.insertImage",
					sheet,
					placement: { from: { row: 0, col: 0, rowOff: 0, colOff: 0 } },
					bytes: PNG,
					name: "",
					alt: ""
				})
			)
		).toBe("drawingUnavailable")
		// Saved as it was.
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toBe("<xdr:wsDr")
		session.close()
	})

	it("tells the client the sheet's last object is gone", async () => {
		const { session, sheets } = await openDrawings(
			withMedia(
				buildFixture({
					...DRAWINGS,
					parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(CONNECTOR), type: TYPES.drawing } }
				}),
				{
					"xl/media/image1.png": PNG
				}
			)
		)
		const sheet = sheets[0] ?? 0
		const connector = objectOf(await drawingsOf(session, sheet), "Straight Connector 4")
		const change = changeOf(
			await session.command({ type: "drawing.delete", sheet, objects: [{ key: connector.key, stamp: connector.stamp }] })
		)

		// A patch keeps what it leaves out: the extensions come whole, without the drawings.
		expect(change.layouts[0]?.layout.extensions).toEqual({})
		session.close()
	})

	it("reads, moves and inserts in a Strict workbook, writing the file's own namespaces", async () => {
		const { session, sheets } = await openDrawings(strictOf(DRAWINGS_BYTES))
		const one = sheets[0] ?? 0
		const two = sheets[1] ?? 0
		const drawings = await drawingsOf(session, one)

		expect(drawings?.objects.map(object => object.kind)).toEqual(["picture", "shape", "chart", "connector"])
		expect(objectOf(drawings, "Chart 3").chartPart).toBe("xl/charts/chart1.xml")

		await session.intent()

		const picture = objectOf(drawings, "Picture 1")

		changeOf(await session.command({ type: "drawing.move", sheet: one, key: picture.key, stamp: picture.stamp, anchor: MOVED }))
		changeOf(
			await session.command({
				type: "drawing.insertImage",
				sheet: two,
				placement: { from: { row: 0, col: 0, rowOff: 0, colOff: 0 } },
				bytes: PNG,
				name: "",
				alt: ""
			})
		)

		const files = entries(await savedBytes(session))

		expect(files["xl/drawings/drawing2.xml"]).toContain('xmlns:xdr="http://purl.oclc.org/ooxml/drawingml/spreadsheetDrawing"')
		expect(files["xl/drawings/drawing2.xml"]).toContain('xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships"')
		expect(files["xl/drawings/_rels/drawing2.xml.rels"]).toContain(
			'Type="http://purl.oclc.org/ooxml/officeDocument/relationships/image"'
		)
		expect(files["xl/worksheets/_rels/sheet2.xml.rels"]).toContain(
			'Type="http://purl.oclc.org/ooxml/officeDocument/relationships/drawing"'
		)
		expect(files["xl/worksheets/sheet2.xml"]).toContain('<drawing xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships"')
		session.close()
	})

	it("moves both branches of an object in alternate content, and deletes the whole of it", async () => {
		const branch = (name: string): string => PICTURE.replace('name="Picture 1"', `name="${name}"`)
		const wrapped = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"><mc:Choice Requires="a14">${branch("Choice")}</mc:Choice><mc:Fallback>${branch("Fallback")}</mc:Fallback></mc:AlternateContent>`
		const bytes = withMedia(
			buildFixture({
				...DRAWINGS,
				parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(wrapped), type: TYPES.drawing } }
			}),
			{ "xl/media/image1.png": PNG }
		)
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const object = objectOf(await drawingsOf(session, sheet), "Choice")

		changeOf(await session.command({ type: "drawing.move", sheet, key: object.key, stamp: object.stamp, anchor: MOVED }))

		const drawing = entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""

		expect(drawing.match(/<xdr:from><xdr:col>2<\/xdr:col><xdr:colOff>0<\/xdr:colOff><xdr:row>10<\/xdr:row>/g)).toHaveLength(2)

		const moved = objectOf(await drawingsOf(session, sheet), "Choice")

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: moved.key, stamp: moved.stamp }] }))
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).not.toContain("AlternateContent")
		session.close()
	})
})

describe("sheet WordArt", () => {
	it("tells which warps a shape draws only approximately", async () => {
		const arch = TEXT_BOX.replace("<a:bodyPr/>", '<a:bodyPr><a:prstTxWarp prst="textArchUp"><a:avLst/></a:prstTxWarp></a:bodyPr>')
		const bytes = withMedia(
			buildFixture({
				...DRAWINGS,
				parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(PICTURE, arch), type: TYPES.drawing } }
			}),
			{ "xl/media/image1.png": PNG }
		)
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const drawings = await drawingsOf(session, sheet)
		const render = async (name: string): Promise<unknown> => {
			const object = objectOf(drawings, name)
			const rendered = await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })

			return rendered?.kind === "drawing" ? rendered.approximated : null
		}

		expect(await render("TextBox 2")).toEqual(["prstTxWarp:textArchUp"])
		expect(await render("Picture 1")).toBeUndefined()
		session.close()
	})
})

describe("objects that keep their size", () => {
	// Picture 1 of the fixture ("oneCell", B2 to D6) with row 4 150 px high, a text box that sizes with its cells, and a
	// picture that stays where it is.
	const FIXED = PICTURE.replace('editAs="oneCell"', 'editAs="absolute"').replace('name="Picture 1"', 'name="Fixed"')

	async function openTall(): Promise<{ session: SheetSessionApi; sheet: number; box: (name: string) => Promise<AnchorBox> }> {
		const bytes = withMedia(
			buildFixture({
				...DRAWINGS,
				parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(PICTURE, TEXT_BOX, FIXED), type: TYPES.drawing } }
			}),
			{ "xl/media/image1.png": PNG }
		)
		const { session, sheets } = await openDrawings(bytes)
		const sheet = sheets[0] ?? 0
		const box = async (name: string): Promise<AnchorBox> => {
			const object = objectOf(await drawingsOf(session, sheet), name)
			const layout = await session.layout(sheet)

			return anchorBox(object.anchor, axisPositions(layout.rows), axisPositions(layout.cols))
		}

		return { session, sheet, box }
	}

	const px = (box: AnchorBox): number[] => [box.x, box.y, box.cx, box.cy].map(emu => emu / 9525)
	const resize = (sheet: number, axis: "rows" | "cols", index: number, size: number): SheetCommand => ({
		type: "axis.resize",
		sheet,
		axis,
		indices: Uint32Array.of(index),
		sizes: Float32Array.of(size)
	})

	it("keeps a picture's size as rows and columns under it are resized, hidden, shown, deleted and inserted", async () => {
		const { session, sheet, box } = await openTall()
		const edits: readonly SheetCommand[] = [
			resize(sheet, "rows", 3, 150),
			resize(sheet, "cols", 1, 300),
			{ type: "axis.insert", sheet, axis: "rows", at: 3, count: 1 },
			{ type: "axis.hide", sheet, axis: "rows", spans: [{ start: 2, end: 3 }], hidden: true },
			{ type: "axis.hide", sheet, axis: "rows", spans: [{ start: 2, end: 3 }], hidden: false },
			{ type: "axis.delete", sheet, axis: "rows", at: 4, count: 1 },
			resize(sheet, "cols", 1, 10),
			{ type: "axis.delete", sheet, axis: "cols", at: 1, count: 1 }
		]
		const start = (await drawingsOf(session, sheet))?.objects

		expect(px(await box("Picture 1"))).toEqual([64, 20, 128, 80])

		const texts: string[] = []

		for (const edit of edits) {
			changeOf(await session.command(edit))
			expect(px(await box("Picture 1"))).toEqual([64, 20, 128, 80])
			// Always where it was.
			expect(px(await box("Fixed"))).toEqual([64, 20, 128, 80])
			texts.push(JSON.stringify(await drawingsOf(session, sheet)))
		}

		for (let k = edits.length - 1; k >= 0; k--) {
			await session.undo()
			expect(JSON.stringify((await drawingsOf(session, sheet))?.objects)).toBe(
				k === 0 ? JSON.stringify(start) : JSON.stringify((JSON.parse(texts[k - 1] ?? "") as SheetDrawings).objects)
			)
		}

		for (const text of texts) {
			await session.redo()
			expect(JSON.stringify(await drawingsOf(session, sheet))).toBe(text)
		}

		const bytes = await savedBytes(session)

		session.close()

		const reopened = await openDrawings(bytes)
		const layout = await reopened.session.layout(reopened.sheets[0] ?? 0)
		const { anchor } = objectOf(await drawingsOf(reopened.session, reopened.sheets[0] ?? 0), "Picture 1")

		expect(px(anchorBox(anchor, axisPositions(layout.rows), axisPositions(layout.cols)))).toEqual([64, 20, 128, 80])
		reopened.session.close()
	})

	it("moves a picture with its first cell, and sizes the others with theirs", async () => {
		const { session, sheet, box } = await openTall()

		changeOf(await session.command(resize(sheet, "rows", 0, 50)))
		changeOf(await session.command(resize(sheet, "rows", 2, 100)))
		expect(px(await box("Picture 1"))).toEqual([64, 50, 128, 80])
		expect(px(await box("Fixed"))).toEqual([64, 20, 128, 80])
		expect(px(await box("TextBox 2"))).toEqual([320, 50, 128, 120])
		session.close()
	})

	it("leaves the drawing as it is where no kept size changes", async () => {
		const { session, sheet } = await openTall()
		const before = JSON.stringify((await drawingsOf(session, sheet))?.objects)

		changeOf(await session.command(resize(sheet, "rows", 20, 150)))
		changeOf(await session.command(resize(sheet, "cols", 9, 150)))
		expect(JSON.stringify((await drawingsOf(session, sheet))?.objects)).toBe(before)
		session.close()
	})

	it("keeps a picture's size as shifted cells move it past rows of other heights", async () => {
		const { session, sheet, box } = await openTall()

		changeOf(await session.command(resize(sheet, "rows", 7, 150)))
		changeOf(
			await session.command({
				type: "cells.shift",
				sheet,
				range: { startRow: 0, startCol: 1, endRow: 3, endCol: 2 },
				edit: "insert",
				axis: "rows"
			})
		)
		expect(px(await box("Picture 1"))).toEqual([64, 100, 128, 80])
		session.close()
	})

	it("places a picture where it is moved to, one that stays where it is too", async () => {
		const { session, sheet, box } = await openTall()

		changeOf(await session.command(resize(sheet, "rows", 7, 150)))

		const fixed = objectOf(await drawingsOf(session, sheet), "Fixed")
		const anchor: DrawingAnchor = {
			mode: "twoCell",
			editAs: "absolute",
			from: { row: 5, col: 1, rowOff: 0, colOff: 0 },
			to: { row: 9, col: 3, rowOff: 0, colOff: 0 }
		}

		changeOf(await session.command({ type: "drawing.move", sheet, key: fixed.key, stamp: fixed.stamp, anchor }))
		expect(px(await box("Fixed"))).toEqual([64, 100, 128, 210])
		session.close()
	})

	// A picture on each of `count` rows, 80 px high over the four rows from its own.
	async function openCatalogue(count: number): Promise<{ session: SheetSessionApi; sheet: number }> {
		const pictures = Array.from({ length: count }, (_, k) =>
			PICTURE.replace("<xdr:row>5<", `<xdr:row>${String(k + 5)}<`)
				.replace("<xdr:row>1<", `<xdr:row>${String(k + 1)}<`)
				.replace('name="Picture 1"', `name="P${String(k)}"`)
		)
		const { session, sheets } = await openDrawings(
			withMedia(
				buildFixture({
					...DRAWINGS,
					sheets: DRAWINGS.sheets.map((sheet, k) =>
						k === 0
							? {
									...sheet,
									body: `<sheetData>${Array.from({ length: count + 1 }, (_, r) => `<row r="${String(r + 1)}"><c r="A${String(r + 1)}"><v>${String(r)}</v></c></row>`).join("")}</sheetData><drawing r:id="rId1"/>`
								}
							: sheet
					),
					parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(...pictures), type: TYPES.drawing } }
				}),
				{ "xl/media/image1.png": PNG }
			)
		)
		const sheet = sheets[0] ?? 0

		await drawingsOf(session, sheet)
		await settle()

		return { session, sheet }
	}

	async function heightsOf(session: SheetSessionApi, sheet: number, change?: SheetChange): Promise<Set<number>> {
		const layout = change === undefined ? await session.layout(sheet) : change.layouts[0]?.layout
		const drawings = layout?.extensions?.drawings
		const { rows, cols } = await session.layout(sheet)

		expect(drawings?.objects.length).toBeGreaterThan(0)

		return new Set(
			(drawings?.objects ?? []).map(object =>
				Math.round(anchorBox(object.anchor, axisPositions(rows), axisPositions(cols)).cy / 9525)
			)
		)
	}

	it("keeps the sizes through a group of hundreds of resizes and hides, whatever the drawing's bytes, as one step", async () => {
		const count = 300
		const { session, sheet } = await openCatalogue(count)
		const start = JSON.stringify(await drawingsOf(session, sheet))

		expect(await heightsOf(session, sheet)).toEqual(new Set([80]))
		expect((await session.group("begin")).ok).toBe(true)

		for (let row = 1; row <= count; row++) {
			changeOf(await session.command(resize(sheet, "rows", row, 60)))

			if (row % 3 === 0)
				changeOf(await session.command({ type: "axis.hide", sheet, axis: "rows", spans: [{ start: row, end: row }], hidden: true }))
		}

		const committed = await session.group("commit")

		if (!committed.ok) throw new Error("refused")

		// The commit gives the client the anchors.
		expect(await heightsOf(session, sheet, committed.change)).toEqual(new Set([80]))

		const done = JSON.stringify(await drawingsOf(session, sheet))

		await session.undo()
		expect(JSON.stringify(await drawingsOf(session, sheet))).toBe(start)
		expect(await heightsOf(session, sheet)).toEqual(new Set([80]))
		await session.redo()
		expect(JSON.stringify(await drawingsOf(session, sheet))).toBe(done)
		session.close()
	})

	it("keeps the sizes through a group that inserts and deletes rows and works on objects between, and rolls it back", async () => {
		const { session, sheet } = await openCatalogue(12)
		const start = JSON.stringify(await drawingsOf(session, sheet))
		const run = async (): Promise<void> => {
			expect((await session.group("begin")).ok).toBe(true)
			changeOf(await session.command(resize(sheet, "rows", 6, 150)))
			changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 4, count: 2 }))
			changeOf(await session.command(resize(sheet, "rows", 5, 7)))

			// Saved with the anchors, the group open.
			const saved = await openDrawings(await savedBytes(session))

			expect(await heightsOf(saved.session, saved.sheets[0] ?? 0)).toEqual(new Set([80]))
			saved.session.close()
			changeOf(await session.command(resize(sheet, "rows", 8, 90)))

			// Refused for its stale stamp, after the anchors that waited were written.
			const { key, stamp } = objectOf(await drawingsOf(session, sheet), "P11")

			expect(refusalOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key, stamp: `${stamp}x` }] }))).toBe(
				"unsupported"
			)
			expect(await heightsOf(session, sheet)).toEqual(new Set([80]))

			const last = objectOf(await drawingsOf(session, sheet), "P0")

			changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: last.key, stamp: last.stamp }] }))
			changeOf(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 7, count: 2 }))
		}

		await run()

		const committed = await session.group("commit")

		if (!committed.ok) throw new Error("refused")

		expect(await heightsOf(session, sheet, committed.change)).toEqual(new Set([80]))

		const done = JSON.stringify(await drawingsOf(session, sheet))

		await session.undo()
		expect(JSON.stringify(await drawingsOf(session, sheet))).toBe(start)
		await session.redo()
		expect(JSON.stringify(await drawingsOf(session, sheet))).toBe(done)
		await session.undo()
		await run()
		expect((await session.group("rollback")).ok).toBe(true)
		expect(JSON.stringify(await drawingsOf(session, sheet))).toBe(start)

		// Nothing of the group is left over for the next edit.
		changeOf(await session.command(resize(sheet, "rows", 3, 100)))
		expect(await heightsOf(session, sheet)).toEqual(new Set([80]))
		session.close()
	})

	it("reads the rows' places once for edits that change no size, and again after one was undone", async () => {
		const { session, sheet, box } = await openTall()
		const layouts = vi.spyOn(XlsxDocument.prototype, "axisLayouts")
		const type = async (row: number): Promise<void> => {
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[row, 0, "x"]]) }))
		}

		await type(0)
		layouts.mockClear()
		for (let row = 1; row < 20; row++) await type(row)

		expect(layouts).not.toHaveBeenCalled()
		layouts.mockRestore()

		changeOf(await session.command(resize(sheet, "rows", 0, 50)))
		await type(20)
		await session.undo()
		await session.undo()
		await type(21)
		changeOf(await session.command(resize(sheet, "rows", 2, 100)))
		expect(px(await box("Picture 1"))).toEqual([64, 20, 128, 80])
		expect(px(await box("Fixed"))).toEqual([64, 20, 128, 80])
		session.close()
	})
})
