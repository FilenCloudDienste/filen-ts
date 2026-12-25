import { describe, expect, it } from "vitest"
import { SML, buildFixture, savedBytes } from "./sheetSessionFixtures"
import { NOTES, VML_HEAD, changeOf, entries, noteShape, openAnnotated, settle } from "./sheetNotesFixtures"
import { DRAWINGS, PNG, XDR, openDrawings, withMedia, wsDr } from "./sheetDrawingsFixtures"
import { MC, R, TYPES, relationship } from "./xlsxRefsFixtures"
import { controlRelationships } from "../core/xlsx/controls/read"
import type { Fixture } from "./xlsxWriteFixtures"

// Valid XML from a writer other than Excel: the ids that tie a sheet to its drawings in single quotes.

function singleQuoted(fixture: Fixture): Fixture {
	return {
		...fixture,
		sheets: fixture.sheets.map(sheet => ({ ...sheet, body: (sheet.body ?? "").replace(/r:id="([^"]*)"/g, "r:id='$1'") }))
	}
}

const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"

function markers(prefix: string): string {
	const marker = (name: string, col: number, row: number): string =>
		`<${prefix}${name}><xdr:col>${String(col)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></${prefix}${name}>`

	return marker("from", 1, 1) + marker("to", 2, 2)
}

// A check box with everything that describes it, in single quotes: its shape, its <controls> entry, its properties part
// and the drawing part's hidden copy of it.
const CHECK_BOX: Fixture = {
	sheets: [
		{
			name: "One",
			xml:
				`<worksheet xmlns='${SML}' xmlns:r='${R}' xmlns:xdr='${XDR}'><sheetData/><drawing r:id='rId3'/><legacyDrawing r:id='rId1'/>` +
				`<mc:AlternateContent xmlns:mc='${MC}'><mc:Choice Requires='x14'><controls><mc:AlternateContent><mc:Choice Requires='x14'>` +
				`<control shapeId='1025' r:id='rId2' name='Check Box 1'><controlPr defaultSize='0'><anchor>${markers("")}</anchor></controlPr></control>` +
				"</mc:Choice></mc:AlternateContent></controls></mc:Choice></mc:AlternateContent></worksheet>",
			rels:
				relationship("rId1", "vmlDrawing", "../drawings/vmlDrawing1.vml") +
				relationship("rId2", "ctrlProp", "../ctrlProps/ctrlProp1.xml") +
				relationship("rId3", "drawing", "../drawings/drawing1.xml")
		}
	],
	parts: {
		"xl/drawings/vmlDrawing1.vml": {
			text:
				VML_HEAD.replace('data="1"', "data='1'") +
				"<v:shapetype id='_x0000_t201' coordsize='21600,21600' o:spt='201' path='m,l,21600r21600,l21600,xe'/>" +
				"<v:shape id='_x0000_s1025' type='#_x0000_t201' style='position:absolute'><x:ClientData ObjectType='Checkbox'>" +
				"<x:Anchor>1, 0, 1, 0, 2, 0, 2, 0</x:Anchor></x:ClientData></v:shape></xml>",
			type: TYPES.vml
		},
		"xl/ctrlProps/ctrlProp1.xml": { text: `<formControlPr xmlns='${X14}' objectType='CheckBox'/>`, type: TYPES.controlProperties },
		"xl/drawings/drawing1.xml": {
			text: wsDr(
				`<mc:AlternateContent xmlns:mc='${MC}'><mc:Choice xmlns:a14='http://schemas.microsoft.com/office/drawing/2010/main' Requires='a14'>` +
					`<xdr:twoCellAnchor>${markers("xdr:")}<xdr:sp macro='' textlink=''><xdr:nvSpPr><xdr:cNvPr id='1025' name='Check Box 1' hidden='1'>` +
					"<a:extLst><a:ext uri='{63B3BB69-23CF-44E3-9099-C40C66FF867C}'><a14:compatExt spid='_x0000_s1025'/></a:ext></a:extLst></xdr:cNvPr>" +
					"<xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr/></xdr:sp><xdr:clientData/></xdr:twoCellAnchor></mc:Choice></mc:AlternateContent>"
			),
			type: TYPES.drawing
		}
	}
}

async function openCheckBox() {
	const { session, sheets } = await openAnnotated(CHECK_BOX)
	const sheet = sheets[0] ?? 0

	await session.layout(sheet)
	await settle()

	const box = (await session.layout(sheet)).extensions?.formControls?.controls[0]

	if (box === undefined) throw new Error("no control")

	return { session, sheet, box }
}

describe("single-quoted relationship ids", () => {
	it("reads a sheet's note shapes and adds a new one to the same legacy drawing", async () => {
		const { session, sheets } = await openAnnotated(singleQuoted(NOTES))
		const sheet = sheets[0] ?? 0

		await settle()

		expect((await session.query("note.get", { sheet, row: 4, col: 3 }))?.shown).toBe(true)

		changeOf(await session.command({ type: "note.set", sheet, row: 8, col: 0, text: "third" }))

		const files = entries(await savedBytes(session))

		expect(Object.keys(files).filter(name => name.endsWith(".vml"))).toEqual(["xl/drawings/vmlDrawing1.vml"])
		expect(files["xl/drawings/vmlDrawing1.vml"]?.match(/<v:shape /g)).toHaveLength(3)
		expect(files["xl/worksheets/sheet1.xml"]).toContain("<legacyDrawing r:id='rId2'/>")
		session.close()
	})

	it("adds a form control to the legacy drawing the sheet has", async () => {
		const { session, sheets } = await openAnnotated(singleQuoted(NOTES))
		const sheet = sheets[0] ?? 0

		await settle()
		changeOf(
			await session.command({
				type: "formControl.insert",
				sheet,
				kind: "checkBox",
				from: { row: 6, col: 1, rowOff: 0, colOff: 0 },
				text: "Done"
			})
		)

		const files = entries(await savedBytes(session))

		expect(Object.keys(files).filter(name => name.endsWith(".vml"))).toEqual(["xl/drawings/vmlDrawing1.vml"])
		expect(files["xl/drawings/vmlDrawing1.vml"]?.match(/ObjectType="Note"/g)).toHaveLength(2)
		session.close()
	})

	it("gives a new legacy drawing an id block another's single-quoted idmap does not name", async () => {
		const vml = `${VML_HEAD.replace('data="1"', "data='1,2'")}${noteShape(1025, 1, 1)}${noteShape(1026, 4, 3, true)}</xml>`
		const { session, sheets } = await openAnnotated({
			...NOTES,
			parts: { ...NOTES.parts, "xl/drawings/vmlDrawing1.vml": { text: vml, type: TYPES.vml } }
		})

		await settle()
		changeOf(await session.command({ type: "note.set", sheet: sheets[1] ?? 0, row: 0, col: 0, text: "new" }))
		expect(entries(await savedBytes(session))["xl/drawings/vmlDrawing2.vml"]).toContain('data="3"')
		session.close()
	})

	it("gives a duplicated sheet's note shapes ids of their own", async () => {
		const vml = `${VML_HEAD.replace('data="1"', "data='1'")}${noteShape(1025, 1, 1)}${noteShape(1026, 4, 3, true)}</xml>`
		const { session, sheets } = await openAnnotated({
			...NOTES,
			parts: { ...NOTES.parts, "xl/drawings/vmlDrawing1.vml": { text: vml, type: TYPES.vml } }
		})

		await settle()
		changeOf(await session.command({ type: "sheet.duplicate", sheet: sheets[0] ?? 0, index: 1, name: "Copy" }))

		const files = entries(await savedBytes(session))
		const ids = Object.keys(files)
			.filter(name => name.endsWith(".vml"))
			.flatMap(name => files[name]?.match(/_x0000_s\d+/g) ?? [])

		expect(ids).toHaveLength(4)
		expect(new Set(ids).size).toBe(4)
		session.close()
	})

	it("lists a sheet's drawings and appends an inserted shape to the same part", async () => {
		const { session, sheets } = await openDrawings(withMedia(buildFixture(singleQuoted(DRAWINGS)), { "xl/media/image1.png": PNG }))
		const sheet = sheets[0] ?? 0

		await session.layout(sheet)
		await settle()

		expect((await session.layout(sheet)).extensions?.drawings?.objects.map(object => object.name)).toEqual([
			"Picture 1",
			"TextBox 2",
			"Chart 3",
			"Straight Connector 4"
		])

		changeOf(
			await session.command({
				type: "drawing.insertShape",
				sheet,
				placement: { from: { row: 20, col: 1, rowOff: 0, colOff: 0 } },
				preset: "rect",
				text: ""
			})
		)

		const files = entries(await savedBytes(session))

		expect(Object.keys(files).filter(name => /^xl\/drawings\/[^/]*\.xml$/.test(name))).toEqual(["xl/drawings/drawing1.xml"])
		expect(files["xl/drawings/drawing1.xml"]?.match(/<xdr:(?:twoCell|oneCell|absolute)Anchor\b/g)).toHaveLength(5)
		expect(files["xl/worksheets/sheet1.xml"]).toContain("<drawing r:id='rId1'/>")
		session.close()
	})

	it("deletes a form control with its <controls> entry, properties part and drawing copy", async () => {
		const { session, sheet, box } = await openCheckBox()

		changeOf(await session.command({ type: "formControl.delete", sheet, key: box.key, stamp: box.stamp }))

		const files = entries(await savedBytes(session))

		expect(files["xl/worksheets/sheet1.xml"]).not.toMatch(/<control\b|rId2/)
		expect(files["xl/worksheets/_rels/sheet1.xml.rels"]).not.toContain("ctrlProp")
		expect(files["xl/ctrlProps/ctrlProp1.xml"]).toBeUndefined()
		expect(files["xl/drawings/vmlDrawing1.vml"]).not.toContain("_x0000_s1025")
		expect(files["xl/drawings/drawing1.xml"]).not.toContain("compatExt")
		session.close()
	})

	it("moves a form control with its <controls> entry and drawing copy", async () => {
		const { session, sheet, box } = await openCheckBox()
		const anchor = {
			mode: "twoCell" as const,
			editAs: "twoCell" as const,
			from: { row: 5, col: 2, rowOff: 0, colOff: 0 },
			to: { row: 6, col: 3, rowOff: 0, colOff: 0 }
		}

		changeOf(await session.command({ type: "formControl.move", sheet, key: box.key, stamp: box.stamp, anchor }))

		const files = entries(await savedBytes(session))
		const from = "<xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row>"

		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain("<x:Anchor>2, 0, 5, 0, 3, 0, 6, 0</x:Anchor>")
		expect(files["xl/worksheets/sheet1.xml"]).toContain(`<from>${from}`)
		expect(files["xl/drawings/drawing1.xml"]).toContain(`<xdr:from>${from}`)
		session.close()
	})

	it("adds a form control without repeating the shape type the legacy drawing defines", async () => {
		const { session, sheet } = await openCheckBox()

		changeOf(
			await session.command({
				type: "formControl.insert",
				sheet,
				kind: "checkBox",
				from: { row: 6, col: 1, rowOff: 0, colOff: 0 },
				text: "Done"
			})
		)

		const vml = entries(await savedBytes(session))["xl/drawings/vmlDrawing1.vml"]

		expect(vml?.match(/<v:shape /g)).toHaveLength(2)
		expect(vml?.match(/<v:shapetype [^>]*_x0000_t201/g)).toHaveLength(1)
		session.close()
	})

	it("reads the control properties part of each shape in either quotes", () => {
		expect([
			...controlRelationships([
				"<controls><control shapeId='1025' r:id='rId2' name='Check Box 1'/></controls>",
				'<controls><control shapeId="1026" r:id="rId3" name="Check Box 2"/></controls>'
			])
		]).toEqual([
			[1025, "rId2"],
			[1026, "rId3"]
		])
	})
})
