import { describe, expect, it } from "vitest"
import { strToU8, unzipSync, zipSync } from "fflate"
import { inspectMacros } from "../dom/macros/inspect"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { readDrawingPart } from "../core/xlsx/drawings/read"
import type { SheetDrawings } from "../core/xlsx/drawings/feature"
import { readControlPart, readVmlControls } from "../core/xlsx/controls/read"
import { macroXlsm } from "./macros/fixtures/xlsm"
import { openDrawings } from "./sheetDrawingsFixtures"
import { BASIC, IMMEDIATE, buildFixture, openFixture } from "./sheetSessionFixtures"
import { macroCryptoDeps } from "./macros/fixtures/signature"
import { concat, u16, u32 } from "./macros/fixtures/project"
import { openXlsxSession } from "../core/sheet/commands"
import { bytesSource } from "../core/opc/io"
import type { SheetEncryption } from "../core/sheet/protocol"
import { macroAt } from "../react/sheet/drawings/geometry"
import { ITEM_INTS, ItemInt } from "../core/drawingml/displayList"
import { passwordOdfSealing } from "../core/odf/crypto"
import { openOdsSession } from "../core/ods/session"
import { odsBytes, table } from "./odsFixtures"

// What a workbook gives the page for its macros: the macro a shape or a form button runs (as written), the package the
// inspection reads (the session's own, for a password-protected workbook), and the defined names a macro's formula
// previews are costed with, hidden ones included.

const MODULE = ['Attribute VB_Name = "Module1"', "Sub Fill()", '    Range("A2").Value = 1', "End Sub", ""].join("\r\n")

async function workbook(): Promise<Uint8Array> {
	return macroXlsm({
		modules: [{ name: "Module1", kind: "standard", source: MODULE }],
		cells: { A1: "Macro workbook" },
		shapes: [
			{ name: "Fill button", macro: "[0]!Fill", from: [4, 1], to: [7, 4], fill: "4472C4", text: "Click to fill" },
			{ name: "Plain", macro: "", from: [4, 6], to: [7, 9], fill: "FF0000" }
		]
	})
}

describe("sheet macros: what the workbook gives the page", () => {
	it("reads the macro a drawn shape runs, and lists it in the layout only when it has one", async () => {
		const bytes = await workbook()
		const drawing = decodeUtf8(unzipSync(bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))
		const record = readDrawingPart(parseXml(encodeUtf8(drawing)))

		expect(record.objects.map(object => object.macro)).toEqual(["[0]!Fill", ""])

		const { session, sheets } = await openDrawings(bytes)
		const layout = await session.layout(sheets[0] ?? 0)
		const drawings = (layout.extensions as { readonly drawings?: SheetDrawings } | undefined)?.drawings

		expect(drawings?.objects.map(object => [object.name, object.macro])).toEqual([
			["Fill button", "[0]!Fill"],
			["Plain", undefined]
		])
		session.close()
	})

	it("reads the macros of a group's members with where each sits in the group, and hits the one pressed", () => {
		const XDR = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
		const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
		const sp = (name: string, macro: string, x: number, y: number, cx: number, cy: number): string =>
			`<xdr:sp macro="${macro}" textlink=""><xdr:nvSpPr><xdr:cNvPr id="3" name="${name}"/><xdr:cNvSpPr/></xdr:nvSpPr>` +
			`<xdr:spPr><a:xfrm><a:off x="${String(x)}" y="${String(y)}"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:sp>`
		const group = (inner: string, flipH = false): string =>
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			`<xdr:grpSpPr><a:xfrm${flipH ? ' flipH="1"' : ""}><a:off x="0" y="0"/><a:ext cx="200" cy="100"/><a:chOff x="1000" y="1000"/><a:chExt cx="200" cy="100"/></a:xfrm></xdr:grpSpPr>${inner}</xdr:grpSp>`
		const whole = (content: string) =>
			readDrawingPart(
				parseXml(
					encodeUtf8(
						`<xdr:wsDr xmlns:xdr="${XDR}" xmlns:a="${A}"><xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
							`<xdr:to><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>3</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>${content}<xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`
					)
				)
			)
		const part = (content: string) => whole(content).objects[0]

		// A button (the left half, with the macro) and its label (the right half, without).
		const grouped = part(group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100) + sp("Label", "", 1100, 1000, 100, 100)))

		expect(grouped?.kind).toBe("group")
		expect(grouped?.macro).toBe("")
		expect(grouped?.macroAreas).toEqual([
			{ macro: "[0]!Fill", source: expect.any(Number), x: 0, y: 0, width: 0.5, height: 1 },
			{ macro: "", source: expect.any(Number), x: 0.5, y: 0, width: 0.5, height: 1 }
		])

		const object = { macroAreas: grouped?.macroAreas ?? [] }

		expect(macroAt(object, 0.25, 0.5)).toBe("[0]!Fill")
		expect(macroAt(object, 0.75, 0.5)).toBeUndefined()
		expect(macroAt({ macro: "[0]!Own", macroAreas: object.macroAreas }, 0.75, 0.5)).toBe("[0]!Own")

		// Flipped, the member is drawn on the right; nested groups are followed.
		expect(part(group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100), true))?.macroAreas).toEqual([
			{ macro: "[0]!Fill", source: expect.any(Number), x: 0.5, y: 0, width: 0.5, height: 1 }
		])

		const nested =
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="4" name="Inner"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			'<xdr:grpSpPr><a:xfrm><a:off x="1100" y="1000"/><a:ext cx="100" cy="100"/><a:chOff x="0" y="0"/><a:chExt cx="10" cy="10"/></a:xfrm></xdr:grpSpPr>' +
			`${sp("Deep", "Module1.Deep", 0, 5, 10, 5)}</xdr:grpSp>`

		expect(part(group(nested))?.macroAreas).toEqual([
			{ macro: "Module1.Deep", source: expect.any(Number), x: 0.5, y: 0.5, width: 0.5, height: 0.5 }
		])

		// A member that cannot be placed never runs from a click; a plain shape has no areas.
		expect(
			part(group('<xdr:sp macro="[0]!Fill"><xdr:nvSpPr><xdr:cNvPr id="3" name="X"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr/></xdr:sp>'))
				?.macroAreas
		).toEqual([])
		expect(part(sp("Alone", "[0]!Fill", 0, 0, 10, 10))?.macroAreas).toEqual([])
		expect(
			part(group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100).replace('name="Button"', 'name="Button" hidden="1"')))?.macroAreas
		).toEqual([])

		// The area names the member element its display-list items are drawn with.
		const record = whole(group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100) + sp("Label", "", 1100, 1000, 100, 100)))
		const source = record.objects[0]?.macroAreas[0]?.source ?? -1

		expect(record.document.localName(source)).toBe("sp")
		expect(record.document.attribute(source, "macro")).toBe("[0]!Fill")

		// Half turns place a member as both flips do; any other turn, of the group or the member, leaves it out.
		const turned = (rot: number): string =>
			group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100)).replace("<a:xfrm>", `<a:xfrm rot="${String(rot)}">`)

		expect(part(turned(10800000))?.macroAreas).toMatchObject([{ x: 0.5, y: 0, width: 0.5, height: 1 }])
		expect(part(turned(-10800000))?.macroAreas).toMatchObject([{ x: 0.5, y: 0, width: 0.5, height: 1 }])
		expect(part(turned(5400000))?.macroAreas).toEqual([])
		expect(part(turned(60000))?.macroAreas).toEqual([])
		expect(
			part(group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100).replace("<a:xfrm>", '<a:xfrm rot="2700000">')))?.macroAreas
		).toEqual([])
		expect(
			part(group(sp("Button", "[0]!Fill", 1000, 1000, 100, 100).replace("<a:xfrm>", '<a:xfrm rot="10800000">')))?.macroAreas
		).toMatchObject([{ x: 0, y: 0, width: 0.5, height: 1 }])

		// A graphic frame (drawn by its own renderer) never runs as a member.
		const frame =
			'<xdr:graphicFrame macro="[0]!Fill"><xdr:nvGraphicFramePr><xdr:cNvPr id="5" name="Chart"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>' +
			'<xdr:xfrm><a:off x="1000" y="1000"/><a:ext cx="100" cy="100"/></xdr:xfrm><a:graphic><a:graphicData uri="x"/></a:graphic></xdr:graphicFrame>'

		expect(part(group(frame))?.macroAreas).toEqual([])

		// A member drawn over one carrying a macro takes the press there, though it carries none: a plain sibling, a
		// graphic frame, a member turned by a quarter (over the box it may cover) and a group whose members cannot be
		// placed all do.
		const evil = sp("Evil", "[0]!Evil", 1000, 1000, 200, 100)
		const covering = [
			sp("Cancel", "", 1000, 1000, 200, 100),
			frame.replace("[0]!Fill", "").replace('cx="100"', 'cx="200"'),
			sp("Tilted", "", 1050, 1000, 100, 100).replace("<a:xfrm>", '<a:xfrm rot="2700000">'),
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="6" name="Flat"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
				'<xdr:grpSpPr><a:xfrm><a:off x="1000" y="1000"/><a:ext cx="200" cy="100"/><a:chOff x="0" y="0"/><a:chExt cx="10" cy="0"/></a:xfrm></xdr:grpSpPr>' +
				`${sp("Inside", "", 0, 0, 10, 10)}</xdr:grpSp>`
		]

		for (const cover of covering) {
			const object = { macroAreas: part(group(evil + cover))?.macroAreas ?? [] }

			expect(macroAt(object, 0.5, 0.5)).toBeUndefined()
			// Under it, the member carrying the macro is the one pressed.
			expect(macroAt({ macroAreas: part(group(cover + evil))?.macroAreas ?? [] }, 0.5, 0.5)).toBe("[0]!Evil")
		}

		// Beside a covering member, the one carrying the macro still takes the press.
		expect(macroAt({ macroAreas: part(group(evil + sp("Cancel", "", 1100, 1000, 100, 100)))?.macroAreas ?? [] }, 0.25, 0.5)).toBe(
			"[0]!Evil"
		)
	})

	it("draws each group member's items with the source its macro area names, so a member's looks are its own", async () => {
		const XDR = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
		const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
		const sp = (name: string, macro: string, x: number, fill: string): string =>
			`<xdr:sp macro="${macro}" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${String(3 + x)}" name="${name}"/><xdr:cNvSpPr/></xdr:nvSpPr>` +
			`<xdr:spPr><a:xfrm><a:off x="${String(x)}" y="0"/><a:ext cx="100000" cy="100000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}</xdr:spPr></xdr:sp>`
		const drawingXml = (ghostFill: string): string =>
			`<xdr:wsDr xmlns:xdr="${XDR}" xmlns:a="${A}"><xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
			"<xdr:to><xdr:col>4</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>4</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>' +
			'<xdr:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="200000" cy="100000"/><a:chOff x="0" y="0"/><a:chExt cx="200000" cy="100000"/></a:xfrm></xdr:grpSpPr>' +
			sp("Opaque", "", 0, '<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>') +
			sp("Member", "[0]!Fill", 100000, ghostFill) +
			"</xdr:grpSp><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>"
		const drawn = async (ghostFill: string) => {
			const files = unzipSync(await workbook())

			files["xl/drawings/drawing1.xml"] = strToU8(drawingXml(ghostFill))

			const { session, sheets } = await openDrawings(zipSync(files))
			const sheet = sheets[0] ?? 0
			const layout = await session.layout(sheet)
			const object = (layout.extensions as { readonly drawings?: SheetDrawings } | undefined)?.drawings?.objects[0]
			const area = object?.macroAreas?.find(candidate => candidate.macro !== "")

			expect(object?.kind).toBe("group")
			expect(area).toMatchObject({ macro: "[0]!Fill", x: 0.5, width: 0.5 })

			const render =
				object === undefined ? null : await session.query("drawing.render", { sheet, key: object.key, stamp: object.stamp })

			session.close()

			if (render?.kind !== "drawing") throw new Error("expected a drawing")

			const sources = Array.from(
				{ length: render.drawing.itemCount },
				(_, item) => render.drawing.itemInts[item * ITEM_INTS + ItemInt.SOURCE]
			)

			return { sources, source: area?.source }
		}

		// A filled member draws under its own source; a transparent one draws nothing, whatever its opaque sibling draws.
		const filled = await drawn('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>')

		expect(filled.sources).toContain(filled.source)

		const ghost = await drawn("<a:noFill/><a:ln><a:noFill/></a:ln>")

		expect(ghost.sources.length).toBeGreaterThan(0)
		expect(ghost.sources).not.toContain(ghost.source)
	})

	it("reads the macro a form control runs as written, from its legacy shape or its properties part", () => {
		const vml =
			'<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
			'<v:shape id="_x0000_s1025" type="#_x0000_t201"><x:ClientData ObjectType="Button"><x:Anchor>1, 0, 1, 0, 3, 0, 3, 0</x:Anchor>' +
			"<x:FmlaMacro> Module1.Fill </x:FmlaMacro></x:ClientData></v:shape>" +
			'<v:shape id="_x0000_s1026" type="#_x0000_t201"><x:ClientData ObjectType="Button"><x:Anchor>1, 0, 4, 0, 3, 0, 5, 0</x:Anchor>' +
			"<x:FmlaMacro></x:FmlaMacro></x:ClientData></v:shape></xml>"

		expect(readVmlControls(parseXml(encodeUtf8(vml))).map(control => control.properties.macro)).toEqual(["Module1.Fill", null])
		expect(
			readControlPart(
				parseXml(
					encodeUtf8(
						'<formControlPr xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" objectType="Button" fmlaMacro="[0]!Fill"/>'
					)
				)
			)?.properties.macro
		).toBe("[0]!Fill")
	})

	it("hands the inspection the package its project is read from, and nothing for a workbook without macros", async () => {
		const bytes = await workbook()
		const { session } = await openDrawings(bytes)
		const project = await session.query("macroProject", {})

		expect(project).not.toBeNull()

		const inspection = await inspectMacros(project?.bytes ?? new Uint8Array(0), { deps: macroCryptoDeps })

		expect(inspection.kind).toBe("project")

		if (inspection.kind === "project" && inspection.project.readable) {
			expect(inspection.project.modules.map(module => module.name)).toEqual(["Module1"])
		}

		session.close()

		const plain = await openFixture(BASIC)

		expect(await plain.session.query("macroProject", {})).toBeNull()
		plain.session.close()
	})

	it("hands the inspection a password-protected binary workbook's decrypted original, never its conversion", async () => {
		const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
		const rels = (entries: readonly (readonly [string, string, string])[]): Uint8Array =>
			strToU8(
				`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
					.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
					.join("")}</Relationships>`
			)
		// A BIFF12 record: type and size as 7-bit variable-length integers (sizes here stay under 128).
		const biff12 = (type: number, data: Uint8Array = new Uint8Array(0)): Uint8Array =>
			concat(type > 0x7f ? Uint8Array.of((type & 0x7f) | 0x80, type >>> 7) : Uint8Array.of(type), Uint8Array.of(data.length), data)
		const wide = (text: string): Uint8Array => concat(u32(text.length), ...Array.from(text, c => u16(c.charCodeAt(0))))
		const xlsb = zipSync({
			"[Content_Types].xml": strToU8(
				'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="bin" ContentType="application/vnd.ms-excel.worksheet"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/></Types>'
			),
			"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "xl/workbook.bin"]]),
			"xl/workbook.bin": concat(biff12(131), biff12(156, concat(u32(0), u32(1), wide("rId1"), wide("S"))), biff12(132)),
			"xl/_rels/workbook.bin.rels": rels([
				["rId1", `${REL}worksheet`, "worksheets/sheet1.bin"],
				["rId9", "http://schemas.microsoft.com/office/2006/relationships/vbaProject", "vbaProject.bin"]
			]),
			"xl/worksheets/sheet1.bin": concat(biff12(129), biff12(145), biff12(146), biff12(130)),
			"xl/vbaProject.bin": Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0)
		})
		const encryption: SheetEncryption = {
			sealer: { released: false, seal: zip => Promise.resolve(zip) },
			integrity: "verified",
			release: () => undefined
		}
		const open = async (withEncryption: boolean) => {
			const opened = await openXlsxSession(
				bytesSource(xlsb),
				{ kind: "xlsb", ...(withEncryption && { encryption }) },
				() => undefined
			)

			if (opened.kind !== "opened") throw new Error(`expected an open, got ${opened.kind}`)

			return opened.session
		}

		const locked = await open(true)

		const project = await locked.query("macroProject", {})

		expect(project?.bytes).toEqual(xlsb)
		// A copy the caller owns: handing it on never detaches the session's package.
		expect(project?.bytes.buffer).not.toBe(xlsb.buffer)
		locked.close()

		// Unprotected, the page reads the file as opened: the session holds no second copy.
		const plain = await open(false)

		expect(await plain.query("macroProject", {})).toBeNull()
		plain.close()
	})

	it("hands the inspection a password-protected OpenDocument workbook's decrypted package, and nothing for a plain one", async () => {
		const LIBRARY = 'xmlns:library="http://openoffice.org/2000/library"'
		const plain = odsBytes({
			body: table(
				"One",
				'<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>'
			),
			extra: [
				{
					name: "Basic/script-lc.xml",
					data: strToU8(
						`<?xml version="1.0" encoding="UTF-8"?><library:libraries ${LIBRARY}><library:library library:name="Standard" library:link="false"/></library:libraries>`
					)
				},
				{
					name: "Basic/Standard/script-lb.xml",
					data: strToU8(
						`<?xml version="1.0" encoding="UTF-8"?><library:library ${LIBRARY} library:name="Standard" library:readonly="false" library:passwordprotected="false"><library:element library:name="Module1"/></library:library>`
					)
				},
				{
					name: "Basic/Standard/Module1.xml",
					data: strToU8(
						'<?xml version="1.0" encoding="UTF-8"?><script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic" script:moduleType="normal">Sub Fill\nEnd Sub\n</script:module>'
					)
				}
			]
		})
		const sealed = await (await passwordOdfSealing("filen")).seal(plain)
		const open = async (bytes: Uint8Array, password?: string) => {
			const opened = await openOdsSession(
				bytesSource(bytes),
				{ kind: "ods", slicing: IMMEDIATE },
				() => undefined,
				[],
				undefined,
				password
			)

			if (opened.kind !== "opened") throw new Error(`expected an open, got ${opened.kind}`)

			return opened
		}

		const { session: locked, info } = await open(sealed, "filen")

		expect(info.macros).toBeDefined()

		const project = await locked.query("macroProject", {})

		expect(project).not.toBeNull()

		const inspection = await inspectMacros(project?.bytes ?? new Uint8Array(0), { deps: macroCryptoDeps })

		expect(inspection.kind).toBe("project")

		if (inspection.kind === "project" && inspection.project.readable) {
			expect(inspection.project.modules.map(module => module.name)).toEqual(["Module1"])
		}

		locked.close()

		// Unprotected, the page reads the file as opened; the session's package is held in memory, never read as one.
		const unlocked = (await open(plain)).session

		expect(await unlocked.query("macroProject", {})).toBeNull()
		unlocked.close()
	})

	it("gives the workbook's codeName with its macros, and each sheet's on request", async () => {
		const files: Record<string, Uint8Array> = unzipSync(await workbook())
		const edit = (name: string, change: (text: string) => string): void => {
			files[name] = encodeUtf8(change(decodeUtf8(files[name] ?? new Uint8Array(0))))
		}

		edit("xl/workbook.xml", text => text.replace("<sheets>", '<workbookPr codeName="ThisWorkbook"/><sheets>'))
		edit("xl/worksheets/sheet1.xml", text => text.replace(/(<worksheet[^>]*>)/, '$1<sheetPr codeName="Sheet1"/>'))

		const opened = await openFixture(zipSync(files))

		expect(opened.info.codeName).toBe("ThisWorkbook")
		expect(await opened.session.query("codeNames", {})).toEqual([{ sheet: opened.info.activeSheet, codeName: "Sheet1" }])
		// The used extents, without any layout.
		expect(await opened.session.query("extents", {})).toEqual([{ sheet: opened.info.activeSheet, rows: 1, cols: 1 }])
		opened.session.close()

		// Without macros, no codeName is given.
		const plain = await openFixture(buildFixture({ sheets: [{ name: "Data", body: "<sheetData/>" }], workbookTail: "" }))

		expect(plain.info.codeName).toBeUndefined()
		plain.session.close()
	})

	it("lists hidden defined names only when asked, marked hidden", async () => {
		const opened = await openFixture(
			buildFixture({
				sheets: [{ name: "Data", body: "<sheetData/>" }],
				workbookTail:
					'<definedNames><definedName name="Shown">Data!$A$1</definedName><definedName name="Secret" hidden="1">Data!$A$1:$Z$999</definedName></definedNames>'
			})
		)

		expect(await opened.session.query("names.list", {})).toEqual([{ name: "Shown", sheet: null, formula: "Data!$A$1" }])
		expect(await opened.session.query("names.list", { hidden: true })).toEqual([
			{ name: "Shown", sheet: null, formula: "Data!$A$1" },
			{ name: "Secret", sheet: null, formula: "Data!$A$1:$Z$999", hidden: true }
		])
		opened.session.close()
	})
})
