import { describe, expect, it } from "vitest"
import type { SheetSessionApi } from "../core/sheet/protocol"
import type { SheetDrawingObject, SheetDrawings } from "../core/xlsx/drawings/feature"
import { buildFixture, savedBytes } from "./sheetSessionFixtures"
import { changeOf, entries, refusalOf, settle } from "./sheetNotesFixtures"
import { DRAWINGS, openDrawings, wsDr } from "./sheetDrawingsFixtures"
import { TYPES } from "./xlsxRefsFixtures"

// A group on a sheet taken apart: each member an object of its own where the group showed it, undone whole, saved and
// read back.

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

const MEMBERS =
	'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="3" name="A"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm><a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom></xdr:spPr></xdr:sp>' +
	'<xdr:sp><xdr:nvSpPr><xdr:cNvPr id="4" name="B"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="609600" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></xdr:spPr></xdr:sp>'

function groupAnchor(xfrmAttributes: string, locks = "", name = ' name="Group 1"'): string {
	return (
		'<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
		"<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
		`<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2"${name}/><xdr:cNvGrpSpPr>${locks}</xdr:cNvGrpSpPr></xdr:nvGrpSpPr>` +
		`<xdr:grpSpPr><a:xfrm${xfrmAttributes}><a:off x="0" y="0"/><a:ext cx="1219200" cy="381000"/><a:chOff x="0" y="0"/><a:chExt cx="1219200" cy="381000"/></a:xfrm></xdr:grpSpPr>` +
		`${MEMBERS}</xdr:grpSp><xdr:clientData fPrintsWithSheet="0"/></xdr:twoCellAnchor>`
	)
}

function bytesOf(...objects: string[]): Uint8Array {
	return buildFixture({
		...DRAWINGS,
		parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { text: wsDr(...objects), type: TYPES.drawing } }
	})
}

describe("ungrouping a sheet's group", () => {
	it("makes each member an object anchored where the group showed it; an undo puts the group back", async () => {
		const source = bytesOf(groupAnchor(""))
		const { session, sheets } = await openDrawings(source)
		const sheet = sheets[0] ?? 0
		const group = objectOf(await drawingsOf(session, sheet), "Group 1")

		changeOf(await session.command({ type: "drawing.ungroup", sheet, key: group.key, stamp: group.stamp }))

		const drawings = await drawingsOf(session, sheet)

		expect(drawings?.objects.map(object => [object.key, object.kind, object.name])).toEqual([
			[0, "shape", "A"],
			[1, "shape", "B"]
		])
		// Columns of 64 px and rows of 20 px: each member a column wide, two rows high.
		expect(objectOf(drawings, "B").anchor).toEqual({
			mode: "twoCell",
			editAs: "oneCell",
			from: { row: 0, col: 1, rowOff: 0, colOff: 0 },
			to: { row: 2, col: 2, rowOff: 0, colOff: 0 }
		})

		// Drawn in its own frame.
		const b = objectOf(drawings, "B")
		const rendered = await session.query("drawing.render", { sheet, key: b.key, stamp: b.stamp })

		expect(rendered?.kind === "drawing" && [rendered.drawing.width, rendered.drawing.height, rendered.drawing.itemCount]).toEqual([
			64, 40, 1
		])
		// The whole of its frame, wherever it is on the sheet.
		expect(rendered?.kind === "drawing" && [...rendered.drawing.coords]).toEqual([0, 0, 64, 0, 64, 40, 0, 40])

		const drawing = entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""

		expect(drawing).not.toContain("grpSp")
		// The anchor's clientData goes with each member.
		expect(drawing.split('<xdr:clientData fPrintsWithSheet="0"/>').length).toBe(3)

		const reopened = await openDrawings(await savedBytes(session))

		expect((await drawingsOf(reopened.session, reopened.sheets[0] ?? 0))?.objects.map(object => object.name)).toEqual(["A", "B"])
		reopened.session.close()

		changeOf(await session.undo())
		expect((await drawingsOf(session, sheet))?.objects.map(object => object.name)).toEqual(["Group 1"])
		expect(entries(await savedBytes(session))["xl/drawings/drawing1.xml"]).toBe(entries(source)["xl/drawings/drawing1.xml"])
		session.close()
	})

	it("composes a turned, mirrored group's transform into each member", async () => {
		// Two columns by two rows about (609600, 762000), its anchor that box turned as Excel writes it: 40 px wide, 128 tall.
		const turned = groupAnchor(' rot="5400000" flipH="1"')
			.replace(
				'<a:off x="0" y="0"/><a:ext cx="1219200" cy="381000"/><a:chOff',
				'<a:off x="0" y="571500"/><a:ext cx="1219200" cy="381000"/><a:chOff'
			)
			.replace(
				/<xdr:from>.*<\/xdr:to>/,
				"<xdr:from><xdr:col>0</xdr:col><xdr:colOff>419100</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>152400</xdr:rowOff></xdr:from>" +
					"<xdr:to><xdr:col>1</xdr:col><xdr:colOff>190500</xdr:colOff><xdr:row>7</xdr:row><xdr:rowOff>38100</xdr:rowOff></xdr:to>"
			)
		const { session, sheets } = await openDrawings(bytesOf(turned))
		const sheet = sheets[0] ?? 0
		const group = objectOf(await drawingsOf(session, sheet), "Group 1")

		changeOf(await session.command({ type: "drawing.ungroup", sheet, key: group.key, stamp: group.stamp }))

		const drawings = await drawingsOf(session, sheet)
		const drawing = entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""

		// A's middle (304800, 762000) mirrored about the group's (609600, 762000), then turned a quarter about it: the lower
		// half of the group's anchor, A's own box turned.
		expect(drawing).toContain('<a:xfrm rot="5400000" flipH="1"><a:off x="304800" y="876300"/><a:ext cx="609600" cy="381000"/></a:xfrm>')
		expect(objectOf(drawings, "A").anchor).toEqual({
			mode: "twoCell",
			editAs: "oneCell",
			from: { row: 4, col: 0, rowOff: 0, colOff: 419100 },
			to: { row: 7, col: 1, rowOff: 38100, colOff: 190500 }
		})

		const a = objectOf(drawings, "A")
		const rendered = await session.query("drawing.render", { sheet, key: a.key, stamp: a.stamp })

		expect(rendered?.kind === "drawing" && [rendered.drawing.width, rendered.drawing.height]).toEqual([40, 64])
		session.close()
	})

	it("scales a member on its side along the group's axes", async () => {
		// Twice as wide as its child space, as high: the member is 381000 long on its side, as high as the group.
		const stretched = groupAnchor("")
			.replace('<a:chExt cx="1219200"', '<a:chExt cx="609600"')
			.replace(
				'<a:xfrm><a:off x="0" y="0"/><a:ext cx="609600" cy="381000"/></a:xfrm>',
				'<a:xfrm rot="5400000"><a:off x="0" y="95250"/><a:ext cx="381000" cy="190500"/></a:xfrm>'
			)
		const { session, sheets } = await openDrawings(bytesOf(stretched))
		const sheet = sheets[0] ?? 0
		const group = objectOf(await drawingsOf(session, sheet), "Group 1")

		changeOf(await session.command({ type: "drawing.ungroup", sheet, key: group.key, stamp: group.stamp }))

		const drawing = entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""

		expect(drawing).toContain('<a:xfrm rot="5400000"><a:off x="190500" y="0"/><a:ext cx="381000" cy="381000"/></a:xfrm>')
		session.close()
	})

	it("hides the members of a hidden group", async () => {
		const { session, sheets } = await openDrawings(bytesOf(groupAnchor("", "", ' name="Group 1" hidden="1"')))
		const sheet = sheets[0] ?? 0
		const group = objectOf(await drawingsOf(session, sheet), "Group 1")

		changeOf(await session.command({ type: "drawing.ungroup", sheet, key: group.key, stamp: group.stamp }))
		expect((await drawingsOf(session, sheet))?.objects.map(object => object.hidden)).toEqual([true, true])
		session.close()
	})

	it("refuses a group the file locks against ungrouping, and an object that is no group", async () => {
		const { session, sheets } = await openDrawings(bytesOf(groupAnchor("", '<a:grpSpLocks noUngrp="1"/>')))
		const sheet = sheets[0] ?? 0
		const group = objectOf(await drawingsOf(session, sheet), "Group 1")

		expect(refusalOf(await session.command({ type: "drawing.ungroup", sheet, key: group.key, stamp: group.stamp }))).toBe(
			"objectLocked"
		)
		session.close()

		const plain = await openDrawings()
		const picture = objectOf(await drawingsOf(plain.session, plain.sheets[0] ?? 0), "Picture 1")

		expect(
			refusalOf(
				await plain.session.command({
					type: "drawing.ungroup",
					sheet: plain.sheets[0] ?? 0,
					key: picture.key,
					stamp: picture.stamp
				})
			)
		).toBe("unsupported")
		plain.session.close()
	})
})
