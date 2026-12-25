import { describe, expect, it } from "vitest"
import type { SheetFormControl } from "../core/sheet/index"
import { SheetValueKind, type SheetCommandResult, type SheetSessionApi } from "../core/sheet/protocol"
import { CONTROL_SHAPE_TYPE } from "../core/xlsx/controls/markup"
import { readControlPart, readVmlControls, vmlAnchor } from "../core/xlsx/controls/read"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { buildFixture as buildFixtureBytes, cells, firstTile, savedBytes, SML, tileTexts, workerPair } from "./sheetSessionFixtures"
import { VML_HEAD, changeOf, entries, noteShape, openAnnotated, refusalOf, settle } from "./sheetNotesFixtures"
import { MC, R, TYPES, relationship } from "./xlsxRefsFixtures"
import { XDR, wsDr } from "./sheetDrawingsFixtures"
import { STYLES, type Fixture } from "./xlsxWriteFixtures"

// Form controls (ECMA-376 Part 4 §14.2.2 x:ClientData; [MS-XLSX] CT_FormControlPr): listed from the legacy drawing with
// their control properties parts, their state read from linked cells, operated, inserted, formatted, moved and
// deleted, and written back without loss.

const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"

function control(id: number, type: string, anchor: string, data: string, text = ""): string {
	return (
		`<v:shape id="_x0000_s${String(id)}" type="#_x0000_t201" style="position:absolute;z-index:1" filled="f" stroked="f">` +
		(text === ""
			? ""
			: `<v:textbox style="mso-direction-alt:auto">\n  <div style="text-align:left"><font face="Segoe UI" size="160" color="auto">${text}</font></div>\n</v:textbox>`) +
		`<x:ClientData ObjectType="${type}"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>${anchor}</x:Anchor>${data}</x:ClientData></v:shape>`
	)
}

const SHAPES = [
	control(1025, "Checkbox", "1, 0, 1, 0, 2, 64, 2, 0", "<x:FmlaLink>$C$1</x:FmlaLink>", "Done"),
	control(
		1026,
		"Drop",
		"1, 0, 3, 0, 2, 0, 4, 0",
		"<x:FmlaLink>$D$1</x:FmlaLink><x:FmlaRange>$A$1:$A$3</x:FmlaRange><x:Sel>1</x:Sel><x:DropLines>8</x:DropLines>"
	),
	control(
		1027,
		"Spin",
		"3, 0, 1, 0, 3, 20, 3, 0",
		"<x:FmlaLink>$E$1</x:FmlaLink><x:Val>0</x:Val><x:Min>0</x:Min><x:Max>10</x:Max><x:Inc>2</x:Inc>"
	),
	control(1028, "Radio", "5, 4, 6, 4, 6, 60, 6, 18", "<x:FmlaLink>$F$1</x:FmlaLink><x:FirstButton/>", "One"),
	control(1029, "Radio", "5, 4, 7, 4, 6, 60, 7, 18", "", "Two"),
	control(1031, "GBox", "5, 0, 5, 0, 7, 0, 9, 0", "", "Pick"),
	control(1032, "Button", "8, 0, 1, 0, 9, 0, 2, 0", "<x:FmlaMacro>[0]!Run</x:FmlaMacro>", "Run"),
	control(1033, "Checkbox", "8, 0, 3, 0, 9, 0, 4, 0", "<x:Checked>1</x:Checked>", "Free")
]

const VML = `${VML_HEAD}${noteShape(1030, 10, 0)}${SHAPES.join("")}</xml>`

const CONTROLS =
	`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14"><controls>` +
	`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14"><control shapeId="1025" r:id="rId2" name="Check Box 1">` +
	'<controlPr defaultSize="0" autoFill="0" autoLine="0" autoPict="0"><anchor moveWithCells="1">' +
	"<from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></from>" +
	"<to><xdr:col>2</xdr:col><xdr:colOff>609600</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></to>" +
	"</anchor></controlPr></control></mc:Choice></mc:AlternateContent></controls></mc:Choice></mc:AlternateContent>"

const CTRL_PROP = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<formControlPr xmlns="${X14}" objectType="CheckBox" checked="Checked" fmlaLink="$C$1" lockText="1" noThreeD="1"/>`

// Office 2010's copy of the check box in the drawing part, hidden and named by its shape.
const COMPAT =
	'<mc:AlternateContent xmlns:mc="' +
	MC +
	'"><mc:Choice xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" Requires="a14"><xdr:twoCellAnchor editAs="oneCell">' +
	"<xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
	"<xdr:to><xdr:col>2</xdr:col><xdr:colOff>609600</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
	'<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="1025" name="Check Box 1" hidden="1"><a:extLst><a:ext uri="{63B3BB69-23CF-44E3-9099-C40C66FF867C}"><a14:compatExt spid="_x0000_s1025"/></a:ext></a:extLst></xdr:cNvPr><xdr:cNvSpPr/></xdr:nvSpPr>' +
	'<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:sp><xdr:clientData/></xdr:twoCellAnchor></mc:Choice></mc:AlternateContent>'

function cell(ref: string, value: string): string {
	return /^\d+$/.test(value)
		? `<c r="${ref}"><v>${value}</v></c>`
		: value === "TRUE" || value === "FALSE"
			? `<c r="${ref}" t="b"><v>${value === "TRUE" ? "1" : "0"}</v></c>`
			: `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
}

const SHEET =
	`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${SML}" xmlns:r="${R}" xmlns:xdr="${XDR}"><sheetData>` +
	`<row r="1">${cell("A1", "Red")}${cell("C1", "FALSE")}${cell("D1", "2")}${cell("E1", "7")}${cell("F1", "2")}</row>` +
	`<row r="2">${cell("A2", "Green")}</row><row r="3">${cell("A3", "Blue")}</row>` +
	`</sheetData><drawing r:id="rId3"/><legacyDrawing r:id="rId1"/>${CONTROLS}</worksheet>`

const FORMS: Fixture = {
	sheets: [
		{
			name: "One",
			xml: SHEET,
			rels:
				relationship("rId1", "vmlDrawing", "../drawings/vmlDrawing1.vml") +
				relationship("rId2", "ctrlProp", "../ctrlProps/ctrlProp1.xml") +
				relationship("rId3", "drawing", "../drawings/drawing1.xml")
		},
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>5</v></c></row></sheetData>' }
	],
	parts: {
		"xl/drawings/vmlDrawing1.vml": { text: VML, type: TYPES.vml },
		"xl/ctrlProps/ctrlProp1.xml": { text: CTRL_PROP, type: TYPES.controlProperties },
		"xl/drawings/drawing1.xml": { text: wsDr(COMPAT), type: TYPES.drawing }
	}
}

// The layout once the sheet's parts have landed.
async function listed(session: SheetSessionApi, sheet: number): Promise<readonly SheetFormControl[]> {
	await session.layout(sheet)
	await settle()

	return (await session.layout(sheet)).extensions?.formControls?.controls ?? []
}

async function values(session: SheetSessionApi, sheet: number): Promise<Map<number, { value: number; items?: readonly string[] }>> {
	const result = await session.query("formControl.values", { sheet })

	return new Map((result?.values ?? []).map(entry => [entry.key, entry]))
}

function byText(controls: readonly SheetFormControl[], text: string): SheetFormControl {
	const found = controls.find(entry => entry.text === text)

	if (found === undefined) throw new Error(`no control ${text}`)

	return found
}

function byKind(controls: readonly SheetFormControl[], kind: SheetFormControl["kind"]): SheetFormControl {
	const found = controls.find(entry => entry.kind === kind)

	if (found === undefined) throw new Error(`no ${kind}`)

	return found
}

async function open(fixture: Fixture | Uint8Array = FORMS) {
	const opened = await openAnnotated(fixture instanceof Uint8Array ? fixture : buildBytes(fixture))

	await settle()

	return opened
}

// FORMS with its first sheet's markup, legacy drawing or check box part changed.
function variant(changes: { readonly sheet?: string; readonly vml?: string; readonly part?: string; readonly styles?: string }): Fixture {
	return {
		...FORMS,
		...(changes.styles === undefined ? {} : { styles: changes.styles }),
		sheets: [{ ...FORMS.sheets[0], name: "One", xml: changes.sheet ?? SHEET }, ...FORMS.sheets.slice(1)],
		parts: {
			...FORMS.parts,
			"xl/drawings/vmlDrawing1.vml": { text: changes.vml ?? VML, type: TYPES.vml },
			"xl/ctrlProps/ctrlProp1.xml": { text: changes.part ?? CTRL_PROP, type: TYPES.controlProperties }
		}
	}
}

async function set(session: SheetSessionApi, sheet: number, control: SheetFormControl, value: number): Promise<void> {
	changeOf(await session.command({ type: "formControl.set", sheet, key: control.key, stamp: control.stamp, value }))
}

function shapeOf(files: Record<string, string>, id: number, vml = 1): string {
	return (
		new RegExp(`<v:shape id="_x0000_s${String(id)}"[\\s\\S]*?</v:shape>`).exec(
			files[`xl/drawings/vmlDrawing${String(vml)}.vml`] ?? ""
		)?.[0] ?? ""
	)
}

let built: Uint8Array | null = null

function buildBytes(fixture: Fixture): Uint8Array {
	if (fixture !== FORMS) return buildFixtureBytes(fixture)

	built ??= buildFixtureBytes(FORMS)

	return built
}

describe("form controls: reading", () => {
	it("reads every kind from a legacy drawing, its text, anchor and properties, and leaves notes out", () => {
		const read = readVmlControls(parseXml(encodeUtf8(VML)))

		expect(read.map(entry => entry.kind)).toEqual([
			"checkBox",
			"dropDown",
			"spinner",
			"optionButton",
			"optionButton",
			"groupBox",
			"button",
			"checkBox"
		])
		expect(read[0]?.text).toBe("Done")
		expect(read[0]?.spid).toBe(1025)
		expect(read[0]?.properties.link).toBe("$C$1")
		expect(read[1]?.properties.range).toBe("$A$1:$A$3")
		expect(read[2]?.properties).toMatchObject({ min: 0, max: 10, step: 2 })
		expect(read[3]?.properties.first).toBe(true)
		expect(read[6]?.properties.macro).toBe("[0]!Run")
		expect(read[7]?.properties.checked).toBe(1)
		expect(vmlAnchor("1, 0, 1, 0, 2, 64, 2, 0")).toEqual({
			mode: "twoCell",
			editAs: "twoCell",
			from: { col: 1, colOff: 0, row: 1, rowOff: 0 },
			to: { col: 2, colOff: 64 * 9525, row: 2, rowOff: 0 }
		})
		expect(vmlAnchor("1, 0, 1")).toBeNull()
	})

	it("reads a control properties part's state over the shape's", () => {
		const part = readControlPart(parseXml(encodeUtf8(CTRL_PROP)))

		expect(part?.kind).toBe("checkBox")
		expect(part?.properties).toMatchObject({ checked: 1, link: "$C$1", flat: true })
	})

	it("skips an object type that names an Object.prototype member, so the layout stays cloneable", () => {
		const hostile = ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]
		const shapes = hostile.map((type, k) => control(1040 + k, type, "1, 0, 1, 0, 2, 0, 2, 0", "")).join("")
		const read = readVmlControls(parseXml(encodeUtf8(`${VML_HEAD}${shapes}</xml>`)))

		expect(read).toEqual([])

		for (const type of hostile) {
			const part = readControlPart(parseXml(encodeUtf8(`<formControlPr xmlns="${X14}" objectType="${type}"/>`)))

			expect(part?.kind).toBeNull()
			expect(() => structuredClone(part)).not.toThrow()
		}
	})

	it("lists the sheet's controls in the layout, with option buttons grouped by their group box", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)

		expect(controls.map(entry => entry.kind)).toEqual([
			"checkBox",
			"dropDown",
			"spinner",
			"optionButton",
			"optionButton",
			"groupBox",
			"button",
			"checkBox"
		])

		const box = byKind(controls, "groupBox")

		expect(byText(controls, "One").group).toBe(box.key)
		expect(byText(controls, "Two").group).toBe(box.key)
		expect(byText(controls, "Run").macro).toBe("[0]!Run")
		expect((await listed(session, sheets[1] ?? 0)).length).toBe(0)
		session.close()
	})

	it("reads each control's state from its linked cell, and a list's items from its input range", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const shown = await values(session, sheet)

		// C1 is FALSE: the cell wins over the part's "Checked".
		expect(shown.get(byText(controls, "Done").key)?.value).toBe(0)
		expect(shown.get(byKind(controls, "dropDown").key)).toEqual({
			key: byKind(controls, "dropDown").key,
			value: 2,
			items: ["Red", "Green", "Blue"]
		})
		expect(shown.get(byKind(controls, "spinner").key)?.value).toBe(7)
		expect(shown.get(byText(controls, "One").key)?.value).toBe(0)
		expect(shown.get(byText(controls, "Two").key)?.value).toBe(1)
		// Unlinked: its own state.
		expect(shown.get(byText(controls, "Free").key)?.value).toBe(1)
		session.close()
	})
})

describe("form controls: operating", () => {
	it("writes a check box's state into its linked cell, saves the shape and part as the cell says, and undoes it", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const box = byText(await listed(session, sheet), "Done")

		changeOf(await session.command({ type: "formControl.set", sheet, key: box.key, stamp: box.stamp, value: 1 }))
		expect(tileTexts(await firstTile(session, sheet)).get("0,2")).toBe("TRUE")
		expect((await values(session, sheet)).get(box.key)?.value).toBe(1)

		const files = entries(await savedBytes(session))

		expect(files["xl/ctrlProps/ctrlProp1.xml"]).toContain('checked="Checked"')
		expect(/<v:shape id="_x0000_s1025"[\s\S]*?<\/v:shape>/.exec(files["xl/drawings/vmlDrawing1.vml"] ?? "")?.[0]).toContain(
			"<x:Checked>1</x:Checked>"
		)

		changeOf(await session.undo())
		expect(tileTexts(await firstTile(session, sheet)).get("0,2")).toBe("FALSE")

		expect((await values(session, sheet)).get(box.key)?.value).toBe(0)
		session.close()
	})

	it("writes a drop-down's item, a spin button's value (within its bounds) and an option button's place into their cells", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const drop = byKind(controls, "dropDown")
		const spin = byKind(controls, "spinner")
		const one = byText(controls, "One")

		changeOf(await session.command({ type: "formControl.set", sheet, key: drop.key, stamp: drop.stamp, value: 3 }))
		changeOf(await session.command({ type: "formControl.set", sheet, key: spin.key, stamp: spin.stamp, value: 40 }))
		changeOf(await session.command({ type: "formControl.set", sheet, key: one.key, stamp: one.stamp, value: 1 }))

		const texts = tileTexts(await firstTile(session, sheet))

		expect(texts.get("0,3")).toBe("3")
		expect(texts.get("0,4")).toBe("10")
		expect(texts.get("0,5")).toBe("1")

		const shown = await values(session, sheet)

		expect(shown.get(one.key)?.value).toBe(1)
		expect(shown.get(byText(controls, "Two").key)?.value).toBe(0)
		session.close()
	})

	it("keeps an unlinked control's own state in its shape, and refuses a button (it runs nothing)", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const free = byText(controls, "Free")
		const run = byText(controls, "Run")

		changeOf(await session.command({ type: "formControl.set", sheet, key: free.key, stamp: free.stamp, value: 0 }))
		expect((await values(session, sheet)).get(free.key)?.value).toBe(0)
		expect(refusalOf(await session.command({ type: "formControl.set", sheet, key: run.key, stamp: run.stamp, value: 1 }))).toBe(
			"unsupported"
		)

		const files = entries(await savedBytes(session))
		const shape = /<v:shape id="_x0000_s1033"[\s\S]*?<\/v:shape>/.exec(files["xl/drawings/vmlDrawing1.vml"] ?? "")?.[0] ?? ""

		expect(shape).not.toContain("x:Checked")
		session.close()
	})

	it("on a protected sheet, refuses writing a locked linked cell and inserting controls, and still operates an unlinked one", async () => {
		const protectedSheet = SHEET.replace("</sheetData>", '</sheetData><sheetProtection sheet="1" objects="1"/>')
		const { session, sheets } = await open({
			...FORMS,
			sheets: [{ ...FORMS.sheets[0], name: "One", xml: protectedSheet }, ...FORMS.sheets.slice(1)]
		})
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const done = byText(controls, "Done")
		const free = byText(controls, "Free")

		expect(refusalOf(await session.command({ type: "formControl.set", sheet, key: done.key, stamp: done.stamp, value: 1 }))).toBe(
			"protectedSheet"
		)
		changeOf(await session.command({ type: "formControl.set", sheet, key: free.key, stamp: free.stamp, value: 0 }))
		expect(
			refusalOf(
				await session.command({
					type: "formControl.insert",
					sheet,
					kind: "checkBox",
					from: { row: 0, col: 0, rowOff: 0, colOff: 0 },
					text: ""
				})
			)
		).toBe("protectedSheet")
		session.close()
	})

	it("writes a linked cell formatted as Text as the boolean, number or error the control reads back", async () => {
		const styles = STYLES.replace('<xf numFmtId="14"', '<xf numFmtId="49"')
		const { session, sheets } = await open(variant({ styles, sheet: SHEET.replace(/<c r="([C-F]1)"/g, '<c r="$1" s="1"') }))
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const done = byText(controls, "Done")
		const drop = byKind(controls, "dropDown")
		const spin = byKind(controls, "spinner")
		const one = byText(controls, "One")
		const stateOf = async (control: SheetFormControl): Promise<number | undefined> =>
			(await values(session, sheet)).get(control.key)?.value
		const linked = async (): Promise<[number[], number[]]> => {
			const block = await session.query("cells.block", {
				sheet,
				range: { startRow: 0, startCol: 2, endRow: 0, endCol: 5 },
				what: "values"
			})

			if (!("kinds" in block)) throw new Error("no block")

			return [[...block.kinds], [...block.numbers]]
		}

		await set(session, sheet, done, 1)
		await set(session, sheet, drop, 3)
		await set(session, sheet, spin, 5)
		await set(session, sheet, spin, 9)
		await set(session, sheet, one, 1)

		expect(await stateOf(done)).toBe(1)
		expect(await stateOf(drop)).toBe(3)
		expect(await stateOf(spin)).toBe(9)
		expect(await stateOf(one)).toBe(1)
		expect(await stateOf(byText(controls, "Two"))).toBe(0)
		expect(await linked()).toEqual([
			[SheetValueKind.BOOLEAN, SheetValueKind.NUMBER, SheetValueKind.NUMBER, SheetValueKind.NUMBER],
			[1, 3, 9, 1]
		])

		await set(session, sheet, done, 2)
		expect(await stateOf(done)).toBe(2)
		expect(tileTexts(await firstTile(session, sheet)).get("0,2")).toBe("#N/A")
		session.close()
	})

	it("refuses a control named by a stale stamp", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const box = byText(await listed(session, sheet), "Free")

		expect(refusalOf(await session.command({ type: "formControl.set", sheet, key: box.key, stamp: "0:0", value: 1 }))).toBe(
			"unsupported"
		)
		session.close()
	})
})

describe("form controls: several edits sent at once", () => {
	const answers = async (sent: readonly Promise<SheetCommandResult>[]): Promise<boolean[]> =>
		(await Promise.all(sent)).map(answer => answer.ok)

	it("operates an unlinked control again, as it was listed before the first time", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const { key, stamp } = byText(await listed(session, sheet), "Free")
		const set = (value: number) => session.command({ type: "formControl.set", sheet, key, stamp, value })

		expect(await answers([set(0), set(1), set(0), set(2)])).toEqual([true, true, true, true])
		expect((await values(session, sheet)).get(key)?.value).toBe(2)
		expect(byText(await listed(session, sheet), "Free").stamp).toBe(stamp)
		session.close()
	})

	it("operates an unlinked control that has a properties part again", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const box = byText(await listed(session, sheet), "Done")

		changeOf(await session.command({ type: "formControl.format", sheet, key: box.key, stamp: box.stamp, format: { link: "" } }))

		const { key, stamp, link } = byText(await listed(session, sheet), "Done")
		const set = (value: number) => session.command({ type: "formControl.set", sheet, key, stamp, value })

		expect(link).toBeNull()
		expect(await answers([set(0), set(2), set(0), set(1)])).toEqual([true, true, true, true])
		expect((await values(session, sheet)).get(key)?.value).toBe(1)
		expect(entries(await savedBytes(session))["xl/ctrlProps/ctrlProp1.xml"]).toContain('checked="Checked"')
		session.close()
	})

	it("chooses one button of an unlinked group after the other", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const linked = byText(await listed(session, sheet), "One")

		changeOf(await session.command({ type: "formControl.format", sheet, key: linked.key, stamp: linked.stamp, format: { link: "" } }))

		const choose = (text: string) => {
			const { key, stamp } = byText(controls, text)

			return session.command({ type: "formControl.set", sheet, key, stamp, value: 1 })
		}
		let controls = await listed(session, sheet)

		changeOf(await choose("One"))
		controls = await listed(session, sheet)

		expect(await answers([choose("Two"), choose("One")])).toEqual([true, true])

		const shown = await values(session, sheet)

		expect([shown.get(byText(controls, "One").key)?.value, shown.get(byText(controls, "Two").key)?.value]).toEqual([1, 0])
		session.close()
	})

	// Undoes every step, telling how many there were.
	async function undoAll(session: SheetSessionApi): Promise<number> {
		for (let steps = 0; ; steps++) if (!changeOf(await session.undo()).state.canUndo) return steps + 1
	}

	it("runs a control's values sent faster than they are calculated as few steps, ending at the last", async () => {
		const { host, close } = workerPair()
		const opened = await host.open(buildBytes(FORMS).slice(), { kind: "xlsx" }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const { session } = opened

		await firstTile(session, 0)

		const { key, stamp } = byKind(await listed(session, 0), "spinner")
		const set = (value: number) => session.command({ type: "formControl.set", sheet: 0, key, stamp, value })
		const results = await Promise.all(Array.from({ length: 30 }, (_, k) => set(k % 2 === 0 ? 4 : 9)))

		const versions = results.map(result => changeOf(result).state.version)

		expect(versions).toEqual(versions.toSorted((a, b) => a - b))
		// What the step changed comes with its first answer only.
		expect(results.filter(result => changeOf(result).patches.length > 0)).toHaveLength(new Set(versions).size)
		expect((await values(session, 0)).get(key)?.value).toBe(9)
		expect(tileTexts(await firstTile(session, 0)).get("0,4")).toBe("9")
		expect(await undoAll(session)).toBeLessThan(5)
		expect((await values(session, 0)).get(key)?.value).toBe(7)
		close()
	})

	it("keeps an edit, an undo and another control's value sent between two values in their place", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const spin = byKind(controls, "spinner")
		const drop = byKind(controls, "dropDown")
		const set = ({ key, stamp }: SheetFormControl, value: number) =>
			session.command({ type: "formControl.set", sheet, key, stamp, value })
		const enter = (input: string) => session.command({ type: "cells.set", sheet, cells: cells([[0, 4, input]]) })

		expect(await answers([set(spin, 1), set(spin, 2), enter("5"), session.undo(), set(spin, 3), set(spin, 4)])).toEqual(
			Array.from({ length: 6 }, () => true)
		)
		expect((await values(session, sheet)).get(spin.key)?.value).toBe(4)
		changeOf(await session.undo())
		expect((await values(session, sheet)).get(spin.key)?.value).toBe(2)

		expect(await answers([set(spin, 1), set(drop, 3), set(spin, 6), enter("5"), set(drop, 1)])).toEqual(
			Array.from({ length: 5 }, () => true)
		)

		const shown = await values(session, sheet)

		expect([shown.get(spin.key)?.value, shown.get(drop.key)?.value]).toEqual([5, 1])
		session.close()
	})

	it("clears an option group whose button was chosen just before", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const { key, stamp } = byText(await listed(session, sheet), "One")
		const set = (value: number) => session.command({ type: "formControl.set", sheet, key, stamp, value })

		// F1 holds 2: the other button is chosen.
		expect(await answers([set(1), set(0)])).toEqual([true, true])
		expect(tileTexts(await firstTile(session, sheet)).get("0,5")).toBe("0")
		session.close()
	})

	it("formats and deletes a control just operated, and refuses one formatted since it was listed", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const { key, stamp } = byText(await listed(session, sheet), "Free")

		expect(
			await answers([
				session.command({ type: "formControl.set", sheet, key, stamp, value: 0 }),
				session.command({ type: "formControl.format", sheet, key, stamp, format: { text: "Other" } }),
				session.command({ type: "formControl.set", sheet, key, stamp, value: 1 }),
				session.command({ type: "formControl.delete", sheet, key, stamp })
			])
		).toEqual([true, true, false, false])

		const other = byText(await listed(session, sheet), "Other")

		expect(
			await answers([
				session.command({ type: "formControl.set", sheet, key, stamp: other.stamp, value: 1 }),
				session.command({ type: "formControl.delete", sheet, key, stamp: other.stamp })
			])
		).toEqual([true, true])
		session.close()
	})
})

describe("form controls: editing", () => {
	it("saves an untouched workbook's controls byte for byte", async () => {
		const { session, bytes } = await open()
		const before = entries(bytes)
		const files = entries(await savedBytes(session))

		for (const name of ["xl/drawings/vmlDrawing1.vml", "xl/ctrlProps/ctrlProp1.xml", "xl/drawings/drawing1.xml"])
			expect(files[name]).toBe(before[name])

		expect(files["xl/worksheets/sheet1.xml"]).toContain('<control shapeId="1025" r:id="rId2" name="Check Box 1">')
		session.close()
	})

	it("inserts a check box on a sheet without a legacy drawing, and reads it back once saved", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[1] ?? 0

		changeOf(
			await session.command({
				type: "formControl.insert",
				sheet,
				kind: "checkBox",
				from: { row: 2, col: 1, rowOff: 0, colOff: 0 },
				text: ""
			})
		)

		const inserted = await listed(session, sheet)

		expect(inserted).toHaveLength(1)
		expect(inserted[0]).toMatchObject({ kind: "checkBox", text: "Check Box 1", link: null })
		expect(inserted[0]?.anchor).toMatchObject({ mode: "twoCell", from: { row: 2, col: 1 } })

		const saved = await savedBytes(session)
		const files = entries(saved)

		expect(files["xl/worksheets/sheet2.xml"]).toMatch(/<legacyDrawing xmlns:r="[^"]*" r:id="rId\d+"\/>/)
		expect(files["xl/drawings/vmlDrawing2.vml"]).toContain('<o:idmap v:ext="edit" data="2"/>')
		expect(files["xl/drawings/vmlDrawing2.vml"]).toContain(`id="${CONTROL_SHAPE_TYPE}"`)
		expect(files["xl/drawings/vmlDrawing2.vml"]).toContain('<x:ClientData ObjectType="Checkbox">')

		session.close()

		const reopened = await open(saved)
		const back = await listed(reopened.session, reopened.sheets[1] ?? 0)

		expect(back.map(entry => [entry.kind, entry.text])).toEqual([["checkBox", "Check Box 1"]])
		reopened.session.close()
	})

	it("inserts into an existing legacy drawing beside its notes and controls", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({
				type: "formControl.insert",
				sheet,
				kind: "scrollBar",
				from: { row: 12, col: 2, rowOff: 0, colOff: 0 },
				text: ""
			})
		)

		const controls = await listed(session, sheet)

		expect(controls.at(-1)).toMatchObject({ kind: "scrollBar", min: 0, max: 100, step: 1, page: 10, horizontal: false })

		const vml = entries(await savedBytes(session))["xl/drawings/vmlDrawing1.vml"] ?? ""

		expect(vml).toContain('<x:ClientData ObjectType="Note">')
		expect(vml).toContain('<x:ClientData ObjectType="Scroll">')
		// The control shape type is there once.
		expect(vml.split(`id="${CONTROL_SHAPE_TYPE}"`).length - 1).toBe(1)
		session.close()
	})

	it("formats a control: its text, linked cell and bounds, in the shape and its properties part", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const box = byText(await listed(session, sheet), "Done")

		changeOf(
			await session.command({
				type: "formControl.format",
				sheet,
				key: box.key,
				stamp: box.stamp,
				format: { text: "Finished", link: "=Two!$B$2" }
			})
		)

		const after = byText(await listed(session, sheet), "Finished")

		expect(after.link).toBe("Two!$B$2")
		expect(
			refusalOf(
				await session.command({
					type: "formControl.format",
					sheet,
					key: after.key,
					stamp: after.stamp,
					format: { link: "nonsense(" }
				})
			)
		).toBe("formula")

		const spin = byKind(await listed(session, sheet), "spinner")

		expect(
			refusalOf(
				await session.command({ type: "formControl.format", sheet, key: spin.key, stamp: spin.stamp, format: { min: 9, max: 3 } })
			)
		).toBe("tooLarge")

		const files = entries(await savedBytes(session))

		expect(files["xl/ctrlProps/ctrlProp1.xml"]).toContain('fmlaLink="Two!$B$2"')
		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain("<x:FmlaLink>Two!$B$2</x:FmlaLink>")
		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain(">Finished</font>")
		session.close()
	})

	it("moves a control: its shape's anchor, its <controls> anchor and its drawing copy", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const box = byText(await listed(session, sheet), "Done")
		const anchor = {
			mode: "twoCell" as const,
			editAs: "twoCell" as const,
			from: { row: 5, col: 2, rowOff: 0, colOff: 0 },
			to: { row: 6, col: 3, rowOff: 0, colOff: 9525 * 10 }
		}

		changeOf(await session.command({ type: "formControl.move", sheet, key: box.key, stamp: box.stamp, anchor }))
		expect(byText(await listed(session, sheet), "Done").anchor).toEqual(anchor)

		const files = entries(await savedBytes(session))

		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain("<x:Anchor>2, 0, 5, 0, 3, 10, 6, 0</x:Anchor>")
		expect(files["xl/worksheets/sheet1.xml"]).toContain("<from><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row>")
		expect(files["xl/drawings/drawing1.xml"]).toContain("<xdr:from><xdr:col>2</xdr:col>")
		session.close()
	})

	it("leaves a control's drawing copy where the control is as a column under both is resized", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({ type: "axis.resize", sheet, axis: "cols", indices: Uint32Array.of(1), sizes: Float32Array.of(200) })
		)

		const files = entries(await savedBytes(session))

		expect(files["xl/drawings/drawing1.xml"]).toBe(wsDr(COMPAT))
		session.close()
	})

	it("deletes a control with its <controls> entry, properties part and drawing copy; undo brings them back", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const box = byText(await listed(session, sheet), "Done")

		changeOf(await session.command({ type: "formControl.delete", sheet, key: box.key, stamp: box.stamp }))
		expect((await listed(session, sheet)).some(entry => entry.text === "Done")).toBe(false)

		const files = entries(await savedBytes(session))

		expect(files["xl/ctrlProps/ctrlProp1.xml"]).toBeUndefined()
		expect(files["xl/worksheets/sheet1.xml"]).not.toContain("<controls>")
		expect(files["xl/worksheets/_rels/sheet1.xml.rels"]).not.toContain("ctrlProp")
		expect(files["xl/drawings/drawing1.xml"]).not.toContain("compatExt")
		expect(files["xl/drawings/vmlDrawing1.vml"]).not.toContain("_x0000_s1025")
		// The notes and other controls stay.
		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain("_x0000_s1030")

		changeOf(await session.undo())
		expect(byText(await listed(session, sheet), "Done").kind).toBe("checkBox")

		const restored = entries(await savedBytes(session))

		expect(restored["xl/ctrlProps/ctrlProp1.xml"]).toBe(entries(buildBytes(FORMS))["xl/ctrlProps/ctrlProp1.xml"])
		session.close()
	})

	it("moves a linked cell with a structure edit", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "cols", at: 0, count: 1 }))

		const box = (await listed(session, sheet))[0]

		expect(box?.link).toBe("$D$1")
		session.close()
	})
})

describe("form controls: state edges", () => {
	it("clears a chosen option button (its group's cell set to 0), and leaves a group alone when the button cleared is not chosen", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		const controls = await listed(session, sheet)
		const one = byText(controls, "One")
		const two = byText(controls, "Two")

		await session.command({ type: "formControl.set", sheet, key: one.key, stamp: one.stamp, value: 0 })
		expect(tileTexts(await firstTile(session, sheet)).get("0,5")).toBe("2")

		changeOf(await session.command({ type: "formControl.set", sheet, key: two.key, stamp: two.stamp, value: 0 }))
		expect(tileTexts(await firstTile(session, sheet)).get("0,5")).toBe("0")

		const shown = await values(session, sheet)

		expect(shown.get(one.key)?.value).toBe(0)
		expect(shown.get(two.key)?.value).toBe(0)
		session.close()
	})

	it("lists an input range's blank cells past the sheet's used rows, and keeps a selection of one at save", async () => {
		const vml = VML.replace(
			"<x:FmlaRange>$A$1:$A$3</x:FmlaRange><x:Sel>1</x:Sel>",
			"<x:FmlaRange>$A$1:$A$5</x:FmlaRange><x:Sel>5</x:Sel>"
		)
		const sheetXml = SHEET.replace(cell("D1", "2"), cell("D1", "5"))
		const { session, sheets } = await open({
			...FORMS,
			sheets: [{ ...FORMS.sheets[0], name: "One", xml: sheetXml }, ...FORMS.sheets.slice(1)],
			parts: { ...FORMS.parts, "xl/drawings/vmlDrawing1.vml": { text: vml, type: TYPES.vml } }
		})
		const sheet = sheets[0] ?? 0
		const drop = byKind(await listed(session, sheet), "dropDown")

		expect((await values(session, sheet)).get(drop.key)).toEqual({ key: drop.key, value: 5, items: ["Red", "Green", "Blue", "", ""] })
		expect(entries(await savedBytes(session))["xl/drawings/vmlDrawing1.vml"]).toContain("<x:Sel>5</x:Sel>")
		session.close()
	})

	it("keeps an unlinked spin button's value within new bounds", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[1] ?? 0

		changeOf(
			await session.command({
				type: "formControl.insert",
				sheet,
				kind: "spinner",
				from: { row: 1, col: 1, rowOff: 0, colOff: 0 },
				text: ""
			})
		)

		const spin = byKind(await listed(session, sheet), "spinner")

		changeOf(
			await session.command({ type: "formControl.format", sheet, key: spin.key, stamp: spin.stamp, format: { min: 20, max: 30 } })
		)
		expect((await values(session, sheet)).get(spin.key)?.value).toBe(20)
		expect(entries(await savedBytes(session))["xl/drawings/vmlDrawing2.vml"]).toContain("<x:Val>20</x:Val>")
		session.close()
	})

	it("keeps the state each control shows when its cell link is removed", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[0] ?? 0
		let controls = await listed(session, sheet)
		const names: readonly (readonly [string, (from: readonly SheetFormControl[]) => SheetFormControl, number])[] = [
			["check box", from => byText(from, "Done"), 0],
			["drop-down", from => byKind(from, "dropDown"), 3],
			["spin button", from => byKind(from, "spinner"), 8],
			// "Two" names no link itself: the group's is removed.
			["option button", from => byText(from, "Two"), 1]
		]

		await set(session, sheet, byKind(controls, "dropDown"), 3)
		await set(session, sheet, byKind(controls, "spinner"), 8)

		for (const [name, find, value] of names) {
			const target = find(controls)

			changeOf(
				await session.command({ type: "formControl.format", sheet, key: target.key, stamp: target.stamp, format: { link: "" } })
			)
			controls = await listed(session, sheet)
			expect(find(controls).link, name).toBeNull()
			expect((await values(session, sheet)).get(target.key)?.value, name).toBe(value)
		}

		expect(byText(controls, "One").link).toBeNull()
		expect((await values(session, sheet)).get(byText(controls, "One").key)?.value).toBe(0)

		const files = entries(await savedBytes(session))

		// C1 is FALSE over the part's own "Checked".
		expect(files["xl/ctrlProps/ctrlProp1.xml"]).not.toContain(" checked=")
		expect(files["xl/ctrlProps/ctrlProp1.xml"]).not.toContain("fmlaLink")
		expect(shapeOf(files, 1026)).toContain("<x:Sel>3</x:Sel>")
		expect(shapeOf(files, 1027)).toContain("<x:Val>8</x:Val>")
		expect(shapeOf(files, 1028)).not.toContain("x:Checked")
		expect(shapeOf(files, 1029)).toContain("<x:Checked>1</x:Checked>")

		// One step each: link and state come back together.
		for (let k = 0; k < names.length; k++) changeOf(await session.undo())

		const restored = await listed(session, sheet)

		expect(byText(restored, "Done").link).toBe("$C$1")
		expect(byKind(restored, "spinner").link).toBe("$E$1")
		session.close()
	})

	it("reads the removed link on a sheet not shown yet, and clamps its value to bounds given with it", async () => {
		const { session, sheets } = await open(variant({ vml: VML.replace("$E$1", "Two!$A$1") }))
		const sheet = sheets[0] ?? 0
		const spin = byKind(await listed(session, sheet), "spinner")

		changeOf(
			await session.command({
				type: "formControl.format",
				sheet,
				key: spin.key,
				stamp: spin.stamp,
				format: { link: "", min: 1, max: 4 }
			})
		)
		expect((await values(session, sheet)).get(spin.key)?.value).toBe(4)
		expect(shapeOf(entries(await savedBytes(session)), 1027)).toContain("<x:Val>4</x:Val>")
		session.close()
	})

	it("keeps a control's own state when the removed link names no cell", async () => {
		const { session, sheets } = await open(
			variant({ vml: VML.replace("$E$1", "Gone!$A$1").replace("<x:Val>0</x:Val>", "<x:Val>6</x:Val>") })
		)
		const sheet = sheets[0] ?? 0
		const spin = byKind(await listed(session, sheet), "spinner")

		changeOf(await session.command({ type: "formControl.format", sheet, key: spin.key, stamp: spin.stamp, format: { link: "" } }))
		expect((await values(session, sheet)).get(spin.key)?.value).toBe(6)
		session.close()
	})

	it("keeps a list's stored selection at save when its input range cannot be read, and still follows its cell", async () => {
		const ranges = ["<x:FmlaRange>[1]Lists!$A$1:$A$9</x:FmlaRange>", "<x:FmlaRange>#REF!</x:FmlaRange>", ""]

		for (const range of ranges) {
			const vml = VML.replace("<x:FmlaRange>$A$1:$A$3</x:FmlaRange><x:Sel>1</x:Sel>", `${range}<x:Sel>2</x:Sel>`)
			const { session, sheets } = await open(variant({ vml }))
			const sheet = sheets[0] ?? 0
			const drop = byKind(await listed(session, sheet), "dropDown")
			const type = async (col: number, input: string): Promise<void> => {
				changeOf(
					await session.command({
						type: "cells.set",
						sheet,
						cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(col), inputs: [input] }
					})
				)
			}

			await type(6, "x")
			expect((await values(session, sheet)).get(drop.key), range).toEqual({ key: drop.key, value: 2, items: [] })
			expect(shapeOf(entries(await savedBytes(session)), 1026), range).toContain("<x:Sel>2</x:Sel>")

			await type(3, "7")
			expect(shapeOf(entries(await savedBytes(session)), 1026), range).toContain("<x:Sel>7</x:Sel>")

			// More than a list ever holds names no item.
			await type(3, "1e21")
			expect(shapeOf(entries(await savedBytes(session)), 1026), range).toContain("<x:Sel>0</x:Sel>")

			await type(3, "7")
			expect(shapeOf(entries(await savedBytes(session)), 1026), range).toContain("<x:Sel>7</x:Sel>")

			await type(3, "")
			expect(shapeOf(entries(await savedBytes(session)), 1026), range).toContain("<x:Sel>0</x:Sel>")
			session.close()
		}
	})
})

describe("form controls: a scroll bar's direction", () => {
	const box = (row: number, col: number, rows: number, cols: number, colOff = 0) => ({
		mode: "twoCell" as const,
		editAs: "twoCell" as const,
		from: { row, col, rowOff: 0, colOff: 0 },
		to: { row: row + rows, col: col + cols, rowOff: 0, colOff }
	})
	const move = async (session: SheetSessionApi, sheet: number, anchor: ReturnType<typeof box>): Promise<SheetFormControl> => {
		const bar = byKind(await listed(session, sheet), "scrollBar")

		changeOf(await session.command({ type: "formControl.move", sheet, key: bar.key, stamp: bar.stamp, anchor }))

		return byKind(await listed(session, sheet), "scrollBar")
	}

	it("follows its box when resized wider than tall and back, and undoes with the resize", async () => {
		const { session, sheets } = await open()
		const sheet = sheets[1] ?? 0

		changeOf(
			await session.command({
				type: "formControl.insert",
				sheet,
				kind: "scrollBar",
				from: { row: 2, col: 1, rowOff: 0, colOff: 0 },
				text: ""
			})
		)
		expect(byKind(await listed(session, sheet), "scrollBar").horizontal).toBe(false)
		expect((await move(session, sheet, box(2, 1, 1, 5))).horizontal).toBe(true)
		expect(entries(await savedBytes(session))["xl/drawings/vmlDrawing2.vml"]).toContain("<x:Horiz/>")

		changeOf(await session.undo())
		expect(byKind(await listed(session, sheet), "scrollBar").horizontal).toBe(false)
		changeOf(await session.redo())
		expect(byKind(await listed(session, sheet), "scrollBar").horizontal).toBe(true)

		// Without a height (its rows hidden) a box says nothing.
		expect((await move(session, sheet, box(2, 1, 0, 3))).horizontal).toBe(true)
		expect((await move(session, sheet, box(2, 1, 8, 1))).horizontal).toBe(false)
		expect(entries(await savedBytes(session))["xl/drawings/vmlDrawing2.vml"]).not.toContain("x:Horiz")
		session.close()
	})

	it("writes it in the properties part too, and a move alone keeps the file's own", async () => {
		const { session, sheets } = await open(
			variant({
				vml: `${VML_HEAD}${control(1025, "Scroll", "1, 0, 1, 0, 6, 0, 2, 0", "<x:Val>0</x:Val>")}</xml>`,
				part: `<formControlPr xmlns="${X14}" objectType="Scroll" val="0"/>`
			})
		)
		const sheet = sheets[0] ?? 0

		// Wide yet vertical, as the file has it.
		expect((await move(session, sheet, box(8, 2, 1, 5))).horizontal).toBe(false)
		expect((await move(session, sheet, box(8, 2, 1, 6))).horizontal).toBe(true)

		const wide = entries(await savedBytes(session))

		expect(wide["xl/ctrlProps/ctrlProp1.xml"]).toContain('horiz="1"')
		expect(shapeOf(wide, 1025)).toContain("<x:Horiz/>")

		expect((await move(session, sheet, box(8, 2, 9, 0, 9525 * 20))).horizontal).toBe(false)

		const tall = entries(await savedBytes(session))

		expect(tall["xl/ctrlProps/ctrlProp1.xml"]).not.toContain("horiz")
		expect(shapeOf(tall, 1025)).not.toContain("x:Horiz")
		session.close()
	})
})
