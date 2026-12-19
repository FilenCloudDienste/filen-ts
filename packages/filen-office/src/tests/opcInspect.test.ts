import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { OpcPackage, bytesSource, cleanPackage, inspectPackage, memorySink, writeZip } from "@filen/office/core/opc"
import { buildZip, text } from "./zipBuilder"

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const P = "http://schemas.openxmlformats.org/package/2006/relationships"
const MS = "http://schemas.microsoft.com/office/2006/relationships"

const rels = (items: string[]): string =>
	`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${P}">${items.join("")}</Relationships>`
const rel = (id: string, type: string, target: string, external = false): string =>
	`<Relationship Id="${id}" Type="${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`

const CONTENT_TYPES =
	'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/><Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/><Override PartName="/word/vbaData.xml" ContentType="application/vnd.ms-word.vbaData+xml"/><Override PartName="/customXml/itemProps1.xml" ContentType="application/vnd.openxmlformats-officedocument.customXmlProperties+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/><Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>'

const CORE =
	'<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Plan</dc:title><dc:creator>Jane Roe</dc:creator><cp:lastModifiedBy>Jane Roe</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">2024-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2024-01-02T00:00:00Z</dcterms:modified></cp:coreProperties>'
const APP =
	'<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Template>C:\\Users\\jane\\Normal.dotm</Template><Pages>1</Pages><Company>Acme</Company><Application>Microsoft Office Word</Application></Properties>'

function sample(): Uint8Array {
	return buildZip([
		{ name: "[Content_Types].xml", data: text(CONTENT_TYPES) },
		{
			name: "_rels/.rels",
			data: text(
				rels([
					rel("rId1", `${R}/officeDocument`, "word/document.xml"),
					rel("rId2", `${P}/metadata/core-properties`, "docProps/core.xml"),
					rel("rId3", `${R}/extended-properties`, "docProps/app.xml"),
					rel("rId4", `${R}/custom-properties`, "docProps/custom.xml"),
					rel("rId5", `${P}/metadata/thumbnail`, "docProps/thumbnail.jpeg"),
					rel("rId6", `${P}/digital-signature/origin`, "_xmlsignatures/origin.sigs"),
					rel(
						"rId7",
						"http://schemas.microsoft.com/office/2011/relationships/webextensiontaskpanes",
						"word/webextensions/taskpanes.xml"
					)
				])
			)
		},
		{ name: "word/document.xml", data: text("<w:document/>") },
		{
			name: "word/_rels/document.xml.rels",
			data: text(
				rels([
					rel("rId1", `${R}/styles`, "styles.xml"),
					rel("rId2", `${MS}/vbaProject`, "vbaProject.bin"),
					rel("rId3", `${R}/customXml`, "../customXml/item1.xml"),
					rel("rId4", `${R}/comments`, "comments.xml"),
					rel("rId5", `${R}/attachedTemplate`, "file:///C:/Users/jane/Normal.dotm", true),
					rel("rId6", `${R}/hyperlink`, "https://example.com/", true),
					rel("rId7", `${R}/oleObject`, "embeddings/oleObject1.bin"),
					rel("rId8", `${MS}/attachedToolbars`, "attachedToolbars.bin")
				])
			)
		},
		{ name: "word/styles.xml", data: text("<w:styles/>") },
		{ name: "word/comments.xml", data: text("<w:comments/>") },
		{ name: "word/embeddings/oleObject1.bin", data: text("ole") },
		{ name: "word/vbaProject.bin", data: text("vba") },
		{ name: "word/attachedToolbars.bin", data: text("bars") },
		{ name: "word/_rels/vbaProject.bin.rels", data: text(rels([rel("rId1", `${MS}/wordVbaData`, "vbaData.xml")])) },
		{ name: "word/vbaData.xml", data: text("<wne:vbaSuppData/>") },
		{ name: "customXml/item1.xml", data: text("<b:Sources/>") },
		{ name: "customXml/_rels/item1.xml.rels", data: text(rels([rel("rId1", `${R}/customXmlProps`, "itemProps1.xml")])) },
		{ name: "customXml/itemProps1.xml", data: text("<ds:datastoreItem/>") },
		{ name: "docProps/core.xml", data: text(CORE) },
		{ name: "docProps/app.xml", data: text(APP) },
		{ name: "docProps/custom.xml", data: text("<Properties/>") },
		{ name: "docProps/thumbnail.jpeg", data: text("jpeg") },
		{ name: "_xmlsignatures/origin.sigs", data: text("") },
		{ name: "_xmlsignatures/_rels/origin.sigs.rels", data: text(rels([rel("rId1", `${P}/digital-signature/signature`, "sig1.xml")])) },
		{ name: "_xmlsignatures/sig1.xml", data: text("<Signature/>") },
		{ name: "word/webextensions/taskpanes.xml", data: text("<wetp:taskpanes/>") },
		{
			name: "word/webextensions/_rels/taskpanes.xml.rels",
			data: text(rels([rel("rId1", "http://schemas.microsoft.com/office/2011/relationships/webextension", "webextension1.xml")]))
		},
		{ name: "word/webextensions/webextension1.xml", data: text("<we:webextension/>") }
	])
}

async function written(opc: OpcPackage, changes: Awaited<ReturnType<typeof cleanPackage>>): Promise<Record<string, Uint8Array>> {
	const sink = memorySink()

	await writeZip(await opc.plan(changes), opc.zip, sink)

	return unzipSync(sink.bytes())
}

const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes)

describe("package inspection", () => {
	it("lists what the package carries besides its content", async () => {
		const opc = await OpcPackage.open(bytesSource(sample()))
		const { items } = await inspectPackage(opc)
		const by = new Map(items.map(item => [item.category, item]))

		expect(items.map(item => item.category)).toEqual([
			"documentProperties",
			"thumbnail",
			"customXml",
			"macros",
			"signatures",
			"addIns",
			"comments",
			"embeddedObjects",
			"externalLinks"
		])
		expect(by.get("documentProperties")?.parts).toEqual(["docProps/core.xml", "docProps/app.xml", "docProps/custom.xml"])
		expect(by.get("documentProperties")?.properties).toEqual(["title", "creator", "lastModifiedBy", "Template", "Company"])
		expect(by.get("documentProperties")?.customProperties).toEqual([])
		expect(by.get("macros")?.parts).toEqual(["word/vbaProject.bin", "word/attachedToolbars.bin", "word/vbaData.xml"])
		expect(by.get("addIns")).toMatchObject({ removable: true, referenced: [] })
		expect(by.get("customXml")?.parts).toEqual(["customXml/item1.xml", "customXml/itemProps1.xml"])
		expect(by.get("signatures")?.parts).toEqual(["_xmlsignatures/origin.sigs", "_xmlsignatures/sig1.xml"])
		expect(by.get("externalLinks")?.external).toEqual(["file:///C:/Users/jane/Normal.dotm"])
		expect(by.get("comments")?.removable).toBe(false)
		expect(by.get("macros")?.removable).toBe(true)
	})

	it("finds nothing in a package that carries nothing", async () => {
		const opc = await OpcPackage.open(
			bytesSource(
				buildZip([
					{ name: "[Content_Types].xml", data: text(CONTENT_TYPES) },
					{ name: "_rels/.rels", data: text(rels([rel("rId1", `${R}/officeDocument`, "word/document.xml")])) },
					{ name: "word/document.xml", data: text("<w:document/>") }
				])
			)
		)

		expect((await inspectPackage(opc)).items).toEqual([])
		expect(await cleanPackage(opc, ["documentProperties", "macros", "customXml"])).toEqual({})
	})

	it("writes a cleaned copy without the chosen categories", async () => {
		const opc = await OpcPackage.open(bytesSource(sample()))
		const files = await written(opc, await cleanPackage(opc, ["documentProperties", "macros", "customXml", "thumbnail", "addIns"]))

		for (const gone of [
			"word/vbaProject.bin",
			"word/_rels/vbaProject.bin.rels",
			"word/vbaData.xml",
			"word/attachedToolbars.bin",
			"customXml/item1.xml",
			"customXml/_rels/item1.xml.rels",
			"customXml/itemProps1.xml",
			"docProps/custom.xml",
			"docProps/thumbnail.jpeg",
			"word/webextensions/taskpanes.xml",
			"word/webextensions/webextension1.xml",
			// Any change breaks signatures, so they go too.
			"_xmlsignatures/origin.sigs",
			"_xmlsignatures/sig1.xml"
		]) {
			expect(files[gone], gone).toBeUndefined()
		}

		for (const kept of ["word/document.xml", "word/styles.xml", "word/comments.xml", "word/embeddings/oleObject1.bin"]) {
			expect(files[kept], kept).toBeDefined()
		}

		const core = decode(files["docProps/core.xml"])

		expect(core).not.toContain("Jane")
		expect(core).not.toContain("Plan")
		expect(core).toContain("<dcterms:created")
		expect(core).toContain("<dcterms:modified")

		const app = decode(files["docProps/app.xml"])

		expect(app).not.toContain("Acme")
		expect(app).not.toContain("Normal.dotm")
		expect(app).toContain("<Pages>1</Pages>")

		const documentRels = decode(files["word/_rels/document.xml.rels"])

		expect(documentRels).not.toContain("vbaProject")
		expect(documentRels).not.toContain("customXml")
		expect(documentRels).toContain("styles.xml")
		expect(documentRels).toContain("comments.xml")

		const packageRels = decode(files["_rels/.rels"])

		expect(packageRels).toContain("word/document.xml")
		expect(packageRels).toContain("docProps/core.xml")
		expect(packageRels).not.toContain("custom.xml")
		expect(packageRels).not.toContain("thumbnail")
		expect(packageRels).not.toContain("origin.sigs")
		expect(packageRels).not.toContain("taskpanes")

		const types = decode(files["[Content_Types].xml"])

		expect(types).not.toContain("vbaProject.bin")
		expect(types).not.toContain("itemProps1")
		expect(types).not.toContain("custom.xml")
		expect(types).toContain("/word/comments.xml")

		// The copy opens and has nothing left of the cleaned categories.
		const copy = OpcPackage.fromParts(new Map(Object.entries(files)))
		const left = (await inspectPackage(copy)).items.map(item => item.category)

		expect(left).toEqual(["comments", "embeddedObjects", "externalLinks"])
	})

	it("removes only the signatures when they alone are chosen", async () => {
		const opc = await OpcPackage.open(bytesSource(sample()))
		const changes = await cleanPackage(opc, ["signatures"])

		expect(changes.remove).toEqual(["_xmlsignatures/origin.sigs", "_xmlsignatures/_rels/origin.sigs.rels", "_xmlsignatures/sig1.xml"])

		const files = await written(opc, changes)

		expect(files["word/vbaProject.bin"]).toBeDefined()
		expect(decode(files["_rels/.rels"])).not.toContain("origin")
	})
})

// Every r:id a kept part's markup names resolves in its relationships part.
function expectNoDanglingIds(files: Record<string, Uint8Array>): void {
	for (const [name, bytes] of Object.entries(files)) {
		if (!name.endsWith(".xml") || name.includes("_rels/")) continue

		const slash = name.lastIndexOf("/")
		const relsName = `${name.slice(0, slash + 1)}_rels/${name.slice(slash + 1)}.rels`
		const relsText = decode(files[relsName])

		for (const [, id] of decode(bytes).matchAll(/\br:id="([^"]+)"/gu)) {
			expect(relsText, `${name} ${id}`).toContain(`Id="${id}"`)
		}
	}
}

const WE = "http://schemas.microsoft.com/office/2011/relationships/webextension"
const CUSTOM_PROPERTIES =
	'<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="MSIP_Label_1_Enabled"><vt:lpwstr>true</vt:lpwstr></property><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="Client"><vt:lpwstr>Acme</vt:lpwstr></property></Properties>'

function presentation(): Uint8Array {
	const types =
		'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/commentAuthors.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml"/><Override PartName="/ppt/webextensions/webextension1.xml" ContentType="application/vnd.ms-office.webextension+xml"/></Types>'
	const r = `xmlns:r="${R}"`

	return buildZip([
		{ name: "[Content_Types].xml", data: text(types) },
		{ name: "_rels/.rels", data: text(rels([rel("rId1", `${R}/officeDocument`, "ppt/presentation.xml")])) },
		{
			name: "ppt/presentation.xml",
			data: text(`<p:presentation ${r}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`)
		},
		{
			name: "ppt/_rels/presentation.xml.rels",
			data: text(
				rels([
					rel("rId1", `${R}/slide`, "slides/slide1.xml"),
					rel("rId2", `${R}/customXml`, "../customXml/item1.xml"),
					rel("rId3", `${R}/commentAuthors`, "commentAuthors.xml")
				])
			)
		},
		{
			name: "ppt/slides/slide1.xml",
			data: text(
				`<p:sld ${r}><p:cSld><p:custDataLst><p:custData r:id="rId2"/></p:custDataLst><p:spTree><p:graphicFrame><a:graphic><a:graphicData><we:webextensionref r:id="rId3"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`
			)
		},
		{
			name: "ppt/slides/_rels/slide1.xml.rels",
			data: text(
				rels([
					rel("rId1", `${R}/slideLayout`, "../slideLayouts/slideLayout1.xml"),
					rel("rId2", `${R}/customXml`, "../../customXml/item2.xml"),
					rel("rId3", WE, "../webextensions/webextension1.xml")
				])
			)
		},
		{ name: "ppt/slideLayouts/slideLayout1.xml", data: text("<p:sldLayout/>") },
		{ name: "ppt/commentAuthors.xml", data: text("<p:cmAuthorLst/>") },
		{ name: "ppt/webextensions/webextension1.xml", data: text("<we:webextension/>") },
		{ name: "customXml/item1.xml", data: text("<ct:contentTypeSchema/>") },
		{ name: "customXml/_rels/item1.xml.rels", data: text(rels([rel("rId1", `${R}/customXmlProps`, "itemProps1.xml")])) },
		{ name: "customXml/itemProps1.xml", data: text("<ds:datastoreItem/>") },
		{ name: "customXml/item2.xml", data: text("<tags/>") },
		{ name: "customXml/_rels/item2.xml.rels", data: text(rels([rel("rId1", `${R}/customXmlProps`, "itemProps2.xml")])) },
		{ name: "customXml/itemProps2.xml", data: text("<ds:datastoreItem/>") }
	])
}

function workbook(): Uint8Array {
	const types =
		'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/><Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/><Override PartName="/xl/vbaProjectSignature.bin" ContentType="application/vnd.ms-office.vbaProjectSignature"/><Override PartName="/xl/vbaProjectSignatureAgile.bin" ContentType="application/vnd.ms-office.vbaProjectSignatureAgile"/><Override PartName="/xl/vbaProjectSignatureV3.bin" ContentType="application/vnd.ms-office.vbaProjectSignatureV3"/><Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>'
	const r = `xmlns:r="${R}"`

	return buildZip([
		{ name: "[Content_Types].xml", data: text(types) },
		{
			name: "_rels/.rels",
			data: text(
				rels([rel("rId1", `${R}/officeDocument`, "xl/workbook.xml"), rel("rId2", `${R}/custom-properties`, "docProps/custom.xml")])
			)
		},
		{ name: "docProps/custom.xml", data: text(CUSTOM_PROPERTIES) },
		{
			name: "xl/workbook.xml",
			data: text(
				`<workbook ${r}><sheets><sheet name="A" sheetId="1" r:id="rId1"/></sheets><externalReferences><externalReference r:id="rId2"/></externalReferences></workbook>`
			)
		},
		{
			name: "xl/_rels/workbook.xml.rels",
			data: text(
				rels([
					rel("rId1", `${R}/worksheet`, "worksheets/sheet1.xml"),
					rel("rId2", `${R}/externalLink`, "externalLinks/externalLink1.xml"),
					rel("rId3", `${MS}/vbaProject`, "vbaProject.bin")
				])
			)
		},
		{ name: "xl/vbaProject.bin", data: text("vba") },
		{
			name: "xl/_rels/vbaProject.bin.rels",
			data: text(
				rels([
					rel("rId1", `${MS}/vbaProjectSignature`, "vbaProjectSignature.bin"),
					rel("rId2", `${MS}/vbaProjectSignatureAgile`, "vbaProjectSignatureAgile.bin"),
					rel("rId3", `${MS}/vbaProjectSignatureV3`, "vbaProjectSignatureV3.bin")
				])
			)
		},
		{ name: "xl/vbaProjectSignature.bin", data: text("sig") },
		{ name: "xl/vbaProjectSignatureAgile.bin", data: text("sig") },
		{ name: "xl/vbaProjectSignatureV3.bin", data: text("sig") },
		{ name: "xl/externalLinks/externalLink1.xml", data: text(`<externalLink ${r}><externalBook r:id="rId1"/></externalLink>`) },
		{
			name: "xl/externalLinks/_rels/externalLink1.xml.rels",
			data: text(rels([rel("rId1", `${R}/externalLinkPath`, "file:///C:/Users/jane/Budget.xlsx", true)]))
		},
		{
			name: "xl/worksheets/sheet1.xml",
			data: text(
				`<worksheet ${r}><drawing r:id="rId1"/><controls><control shapeId="1025" r:id="rId2" name="Button1"/></controls></worksheet>`
			)
		},
		{
			name: "xl/worksheets/_rels/sheet1.xml.rels",
			data: text(
				rels([rel("rId1", `${R}/drawing`, "../drawings/drawing1.xml"), rel("rId2", `${R}/control`, "../activeX/activeX1.xml")])
			)
		},
		{ name: "xl/activeX/activeX1.xml", data: text(`<ax:ocx ${r} r:id="rId1"/>`) },
		{ name: "xl/activeX/_rels/activeX1.xml.rels", data: text(rels([rel("rId1", `${MS}/activeXControlBinary`, "activeX1.bin")])) },
		{ name: "xl/activeX/activeX1.bin", data: text("ocx") },
		{
			name: "xl/drawings/drawing1.xml",
			data: text(
				`<xdr:wsDr ${r}><xdr:graphicFrame><a:graphic><a:graphicData><we:webextensionref r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:wsDr>`
			)
		},
		{ name: "xl/drawings/_rels/drawing1.xml.rels", data: text(rels([rel("rId1", WE, "../webextensions/webextension1.xml")])) },
		{ name: "xl/webextensions/webextension1.xml", data: text("<we:webextension/>") }
	])
}

describe("package inspection across formats", () => {
	it("keeps custom XML that a slide's custData names, and content add-ins", async () => {
		const opc = await OpcPackage.open(bytesSource(presentation()))
		const by = new Map((await inspectPackage(opc)).items.map(item => [item.category, item]))

		expect(by.get("customXml")).toMatchObject({
			removable: true,
			parts: ["customXml/item1.xml", "customXml/itemProps1.xml"],
			referenced: ["customXml/item2.xml", "customXml/itemProps2.xml"]
		})
		expect(by.get("addIns")).toMatchObject({ removable: false, parts: [], referenced: ["ppt/webextensions/webextension1.xml"] })
		expect(by.get("comments")?.parts).toEqual(["ppt/commentAuthors.xml"])

		const files = await written(opc, await cleanPackage(opc, ["customXml", "addIns"]))

		expect(files["customXml/item1.xml"]).toBeUndefined()
		expect(files["customXml/itemProps1.xml"]).toBeUndefined()

		for (const kept of ["customXml/item2.xml", "customXml/itemProps2.xml", "ppt/webextensions/webextension1.xml"]) {
			expect(files[kept], kept).toBeDefined()
		}

		expect(decode(files["ppt/_rels/presentation.xml.rels"])).not.toContain("item1.xml")
		expectNoDanglingIds(files)
	})

	it("lists a workbook's links, controls, add-ins and custom properties and cleans it without dangling ids", async () => {
		const opc = await OpcPackage.open(bytesSource(workbook()))
		const { items } = await inspectPackage(opc)
		const by = new Map(items.map(item => [item.category, item]))

		expect(items.map(item => item.category)).toEqual(["documentProperties", "macros", "controls", "addIns", "externalLinks"])
		expect(by.get("documentProperties")).toMatchObject({
			removable: true,
			parts: ["docProps/custom.xml"],
			properties: [],
			customProperties: ["MSIP_Label_1_Enabled", "Client"]
		})
		// A signed VBA project: the clean removes its signatures with it, so the listing names them too.
		expect(by.get("macros")).toMatchObject({
			removable: true,
			parts: ["xl/vbaProject.bin", "xl/vbaProjectSignature.bin", "xl/vbaProjectSignatureAgile.bin", "xl/vbaProjectSignatureV3.bin"]
		})
		expect(by.get("controls")).toMatchObject({ removable: false, parts: ["xl/activeX/activeX1.xml", "xl/activeX/activeX1.bin"] })
		expect(by.get("addIns")).toMatchObject({ removable: false, parts: [], referenced: ["xl/webextensions/webextension1.xml"] })
		expect(by.get("externalLinks")).toMatchObject({
			removable: false,
			parts: ["xl/externalLinks/externalLink1.xml"],
			external: ["file:///C:/Users/jane/Budget.xlsx"]
		})

		const files = await written(opc, await cleanPackage(opc, ["documentProperties", "macros", "addIns"]))

		for (const gone of [
			"xl/vbaProject.bin",
			"xl/_rels/vbaProject.bin.rels",
			"xl/vbaProjectSignature.bin",
			"xl/vbaProjectSignatureAgile.bin",
			"xl/vbaProjectSignatureV3.bin",
			"docProps/custom.xml"
		]) {
			expect(files[gone], gone).toBeUndefined()
		}

		for (const kept of ["xl/webextensions/webextension1.xml", "xl/activeX/activeX1.bin", "xl/externalLinks/externalLink1.xml"]) {
			expect(files[kept], kept).toBeDefined()
		}

		// The copy stays a macro-enabled workbook, now without a VBA project: the main part's type matches the
		// file's extension.
		const types = decode(files["[Content_Types].xml"])

		expect(types).toContain("application/vnd.ms-excel.sheet.macroEnabled.main+xml")
		expect(types).not.toContain("vbaProject")
		expect(decode(files["xl/_rels/workbook.xml.rels"])).not.toContain("vbaProject")
		expectNoDanglingIds(files)

		const copy = OpcPackage.fromParts(new Map(Object.entries(files)))

		expect((await inspectPackage(copy)).items.map(item => item.category)).toEqual(["controls", "addIns", "externalLinks"])
	})
})
