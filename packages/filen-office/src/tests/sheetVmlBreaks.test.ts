import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openXlsxSession } from "../core/sheet/commands"
import type { SheetEvent, SheetSessionApi } from "../core/sheet/protocol"
import { closeBreaks } from "../core/xlsx/comments/breaks"
import { readVmlControls } from "../core/xlsx/controls/read"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { IMMEDIATE, buildFixture, cells, savedBytes } from "./sheetSessionFixtures"
import { NOTES, VML_HEAD, changeOf, entries, noteShape, settle } from "./sheetNotesFixtures"
import { TYPES } from "./xlsxRefsFixtures"

// Excel writes a line break in a control's text as "<br>", never closed, in a legacy drawing that is XML otherwise.

function button(id: number, text: string): string {
	return (
		`<v:shape id="_x0000_s${String(id)}" type="#_x0000_t201" style='position:absolute;z-index:1' o:button="t">\r\n` +
		`  <v:textbox style='mso-direction-alt:auto' o:singleclick="f">\r\n   <div style='text-align:center'><font face="Verdana" size="200"\r\n   color="#000000">${text}</font></div>\r\n  </v:textbox>\r\n` +
		'  <x:ClientData ObjectType="Button"><x:Anchor>\r\n    5, 42, 15, 7, 7, 51, 17, 16</x:Anchor></x:ClientData>\r\n </v:shape>'
	)
}

const TWO_FONTS = 'Line 1<br>\r\n      </font><font face="Verdana" size="200" color="#000000">Line 2'
const VML = `${VML_HEAD}${noteShape(1025, 1, 1)}${noteShape(1026, 4, 3, true)}${button(1027, TWO_FONTS)}${button(1028, "One<br>\r\n    Two")}</xml>`
const NAME = "xl/drawings/vmlDrawing1.vml"
const BYTES = buildFixture({ ...NOTES, parts: { ...NOTES.parts, [NAME]: { text: VML, type: TYPES.vml } } })

const SLICINGS = [
	["in one go", IMMEDIATE],
	["in slices", { ...IMMEDIATE, sliceMs: 0 }]
] as const

async function open(
	slicing: (typeof SLICINGS)[number][1],
	bytes: Uint8Array = BYTES
): Promise<{ session: SheetSessionApi; sheet: number; events: SheetEvent[] }> {
	const events: SheetEvent[] = []
	const opened = await openXlsxSession(bytesSource(bytes.slice()), { kind: "xlsx", slicing, settings: { author: "Jan" } }, event =>
		events.push(event)
	)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	return { session: opened.session, sheet: opened.info.sheets[0]?.id ?? 0, events }
}

async function texts(session: SheetSessionApi, sheet: number): Promise<string[] | undefined> {
	await session.layout(sheet)
	await settle()

	return (await session.layout(sheet)).extensions?.formControls?.controls.map(control => control.text)
}

function closed(text: string): string {
	return decodeUtf8(closeBreaks(encodeUtf8(text)))
}

describe("unclosed line breaks in a legacy drawing", () => {
	it.each(SLICINGS)("lists the controls and notes of a drawing read %s, and saves it as it was", async (_, slicing) => {
		const { session, sheet, events } = await open(slicing)

		expect(await texts(session, sheet)).toEqual(["Line 1\nLine 2", "One\nTwo"])
		expect(events.filter(event => event.type === "featureUnavailable")).toEqual([])
		expect((await session.query("note.get", { sheet, row: 4, col: 3 }))?.shown).toBe(true)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "x"]]) }))
		expect(entries(await savedBytes(session))[NAME]).toBe(VML)
		session.close()
	})

	it.each(SLICINGS)("moves the shapes of a drawing read %s with inserted and deleted rows and columns", async (_, slicing) => {
		const { session, sheet } = await open(slicing)

		await settle()
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
		expect(await texts(session, sheet)).toEqual(["Line 1\nLine 2", "One\nTwo"])
		changeOf(await session.command({ type: "axis.delete", sheet, axis: "cols", at: 0, count: 1 }))
		expect(await texts(session, sheet)).toEqual(["Line 1\nLine 2", "One\nTwo"])

		const saved = await savedBytes(session)
		const vml = entries(saved)[NAME] ?? ""

		expect(vml).toContain("<x:Row>5</x:Row><x:Column>2</x:Column>")
		expect(vml.match(/<br\/>/g)).toHaveLength(2)
		expect(vml).not.toContain("<br>")

		const again = await open(slicing, saved)

		expect(await texts(again.session, again.sheet)).toEqual(["Line 1\nLine 2", "One\nTwo"])
		again.session.close()

		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(entries(await savedBytes(session))[NAME]).toBe(VML)
		session.close()
	})

	it("leaves the drawing as it was when an edit moves nothing in it", async () => {
		const { session, sheet } = await open(IMMEDIATE)

		await settle()
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 200, count: 1 }))
		expect(entries(await savedBytes(session))[NAME]).toBe(VML)
		session.close()
	})

	it("takes a new note", async () => {
		const { session, sheet } = await open(IMMEDIATE)

		await settle()
		changeOf(await session.command({ type: "note.set", sheet, row: 8, col: 0, text: "third" }))

		const files = entries(await savedBytes(session))

		expect(Object.keys(files).filter(name => name.endsWith(".vml"))).toEqual([NAME])
		expect(files[NAME]?.match(/ObjectType="Note"/g)).toHaveLength(3)
		session.close()
	})

	it("closes only the breaks nothing closes, and returns the same bytes when there are none", () => {
		expect(closed('<x>a<br>b<br clear="all">c<br\r\n>d</x>')).toBe('<x>a<br/>b<br clear="all"/>c<br\r\n/>d</x>')
		expect(closed('<x><br title="a>b">é<br></x>')).toBe('<x><br title="a>b"/>é<br/></x>')

		for (const text of [
			"<x>a<br/>b<br />c<br></br>d<br>e</br><brush></brush></x>",
			"<x><!-- <br> --><![CDATA[<br>]]></x>",
			"<x>a<br",
			"<x>a<!-- <br>"
		]) {
			const bytes = encodeUtf8(text)

			expect(closeBreaks(bytes)).toBe(bytes)
		}
	})

	it("reads a break's own line, without the white space it is written with", () => {
		const read = (text: string): string | undefined =>
			readVmlControls(parseXml(closeBreaks(encodeUtf8(`${VML_HEAD}${button(1025, text)}</xml>`))))[0]?.text

		expect(read("a<br>\r\n  <br>\r\n  b c")).toBe("a\n\nb c")
		expect(read('a <br>\r\n </font><font face="X"> </font><font face="Y"> b')).toBe("a \nb")
		expect(read("a</font></div><div><font>  b")).toBe("a\n  b")
	})
})
