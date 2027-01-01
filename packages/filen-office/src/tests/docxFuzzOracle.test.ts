import { describe, expect, it } from "vitest"
import { buildDocx, p } from "./docxSynthetic"
import { editorSignatures, freshPages, markerCounts, moveStarts, openPaged, savePaged, settle, shownPages } from "./fuzz/harness"
import {
	bodyOf,
	droppedParts,
	paragraphSignature,
	parseXml,
	repeatedIds,
	storyParagraphs,
	type PackageView
} from "./fuzz/independentReader"

const encode = (xml: string): Uint8Array => new TextEncoder().encode(xml)
const control = (id: string): string => `<w:sdt><w:sdtPr><w:id w:val="${id}"/></w:sdtPr><w:sdtContent><w:p/></w:sdtContent></w:sdt>`
const textBox = (inner: string): string =>
	`<mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${inner}</w:drawing></mc:Choice><mc:Fallback><w:pict>${inner}</w:pict></mc:Fallback></mc:AlternateContent>`

describe("the paged fuzz's independent reader", () => {
	it("counts ids a text box's fallback repeats from its choice once, as Word writes them", () => {
		expect(repeatedIds(encode(`<w:body>${textBox(control("7"))}</w:body>`))).toEqual(new Map())
		// Nested in another text box's fallback, still the fallback's.
		expect(repeatedIds(encode(`<w:body>${textBox(control("7") + `<mc:Fallback>${control("7")}</mc:Fallback>`)}</w:body>`))).toEqual(
			new Map()
		)
	})

	it("reads a run's underline as the editor does, one giving a colour alone included", async () => {
		const run = (u: string): string => `<w:p><w:r><w:rPr><w:b/>${u}</w:rPr><w:t>text</w:t></w:r></w:p>`
		const document = run('<w:u w:color="0D0D0D"/>') + run('<w:u w:val="double" w:color="0D0D0D"/>') + run("")
		const opened = await openPaged(buildDocx({ body: document }), "sync", undefined)

		if ("refused" in opened) throw new Error(opened.refused)

		const parsed = bodyOf(parseXml(encode(body(document))))
		const read = parsed === undefined ? [] : storyParagraphs(parsed).map(paragraph => paragraphSignature(paragraph).fmt)

		expect(read).toEqual(["1|||;", "1||double|;", "1|||;"].map(format => format.repeat(4)))
		expect(read).toEqual(editorSignatures(opened.editor.body.session.state.doc).map(signature => signature.fmt))
	})

	it("counts ids repeated outside fallbacks", () => {
		expect(repeatedIds(encode(`<w:body>${control("7")}${textBox(control("7"))}</w:body>`))).toEqual(new Map([["sdt:7", 2]]))
		expect(repeatedIds(encode('<w:body><w:p w14:paraId="0A"/><mc:Fallback/><w:p w14:paraId="0A"/></w:body>'))).toEqual(
			new Map([["paraId:0A", 2]])
		)
	})
})

const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const TYPES = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const rels = (...relationships: [id: string, type: string, target: string][]): string =>
	`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships
		.map(([id, type, target]) => `<Relationship Id="${id}" Type="${TYPES}/${type}" Target="${target}"/>`)
		.join("")}</Relationships>`
const body = (inner: string): string =>
	`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${R_NS}" ` +
	'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
	`xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><w:body>${inner}</w:body></w:document>`
const view = (entries: Record<string, string>): PackageView => ({
	names: Object.keys(entries),
	read: name => (entries[name] === undefined ? undefined : encode(entries[name]))
})
const picture = '<w:p><w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:r></w:p>'
const source = {
	"word/document.xml": body(picture),
	"word/_rels/document.xml.rels": rels(["rId1", "styles", "styles.xml"], ["rId5", "image", "media/image1.png"]),
	"word/styles.xml": "<w:styles/>",
	"word/media/image1.png": "png"
}

describe("the damage fuzz's independent reader on parts a save leaves out", () => {
	it("lets a part go with the last relationship to it, once nothing uses that relationship", () => {
		const output = {
			"word/document.xml": body("<w:p/>"),
			"word/_rels/document.xml.rels": rels(["rId1", "styles", "styles.xml"]),
			"word/styles.xml": "<w:styles/>"
		}

		expect(droppedParts(view(source), view(output))).toEqual(new Set(["word/media/image1.png"]))
		// VML names its picture by o:relid.
		expect(
			droppedParts(
				view({ ...source, "word/document.xml": body('<w:p><w:r><w:pict><v:imagedata o:relid="rId5"/></w:pict></w:r></w:p>') }),
				view(output)
			)
		).toEqual(new Set(["word/media/image1.png"]))
	})

	it("lets a chart go with its relationships part and the parts only the chart pointed at", () => {
		const chart = {
			"word/document.xml": body('<w:p><w:r><w:drawing><c:chart r:id="rId5"/></w:drawing></w:r></w:p>'),
			"word/_rels/document.xml.rels": rels(["rId5", "chart", "charts/chart1.xml"]),
			"word/charts/chart1.xml": "<c:chartSpace/>",
			"word/charts/_rels/chart1.xml.rels": rels(["rId1", "package", "../embeddings/Sheet%201.xlsx"]),
			"word/embeddings/Sheet 1.xlsx": "xlsx"
		}
		const output = { "word/document.xml": body("<w:p/>"), "word/_rels/document.xml.rels": rels() }

		expect(droppedParts(view(chart), view(output))).toEqual(
			new Set(["word/charts/chart1.xml", "word/charts/_rels/chart1.xml.rels", "word/embeddings/Sheet 1.xlsx"])
		)
	})

	it("lets a SmartArt's drawing go with its data, which names it", () => {
		const data =
			'<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dsp:dataModelExt xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" relId="rId10"/></dgm:dataModel>'
		const smartArt = {
			"word/document.xml": body(
				'<w:p><w:r><w:drawing><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rId6"/></w:drawing></w:r></w:p>'
			),
			"word/_rels/document.xml.rels": rels(
				["rId6", "diagramData", "diagrams/data1.xml"],
				["rId10", "diagramDrawing", "diagrams/drawing1.xml"]
			),
			"word/diagrams/data1.xml": data,
			"word/diagrams/drawing1.xml": "<dsp:drawing/>"
		}

		expect(droppedParts(view(smartArt), view({ "word/document.xml": body("<w:p/>"), "word/_rels/document.xml.rels": rels() }))).toEqual(
			new Set(["word/diagrams/data1.xml", "word/diagrams/drawing1.xml"])
		)
		// The data stays, so its drawing must too.
		const { "word/diagrams/drawing1.xml": _drawing, ...withoutDrawing } = smartArt

		expect(
			droppedParts(
				view(smartArt),
				view({ ...withoutDrawing, "word/_rels/document.xml.rels": rels(["rId6", "diagramData", "diagrams/data1.xml"]) })
			)
		).toEqual(new Set())
	})

	it("lets the package's preview picture go with its relationship, and nothing else the package relates to", () => {
		const packageRels = (...relationships: [id: string, type: string, target: string][]): string =>
			`<Relationships>${relationships.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join("")}</Relationships>`
		const main: [string, string, string] = ["rId1", `${TYPES}/officeDocument`, "word/document.xml"]
		const preview: [string, string, string] = [
			"rId2",
			"http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail",
			"docProps/thumbnail.emf"
		]
		const custom: [string, string, string] = ["rId3", `${TYPES}/custom-properties`, "docProps/custom.xml"]
		const { "word/media/image1.png": _image, ...withoutImage } = source
		const packed = {
			...source,
			"_rels/.rels": packageRels(main, preview, custom),
			"docProps/thumbnail.emf": "emf",
			"docProps/custom.xml": "<Properties/>"
		}

		expect(droppedParts(view(packed), view({ ...source, "_rels/.rels": packageRels(main) }))).toEqual(
			new Set(["docProps/thumbnail.emf"])
		)
		// The relationship stayed, or the relationships part went.
		expect(droppedParts(view(packed), view({ ...source, "_rels/.rels": packageRels(main, preview, custom) }))).toEqual(new Set())
		expect(droppedParts(view(packed), view(source))).toEqual(new Set())
		// The document shows the picture too.
		expect(
			droppedParts(
				view({
					...packed,
					"word/_rels/document.xml.rels": rels(["rId1", "styles", "styles.xml"], ["rId5", "image", "../docProps/thumbnail.emf"])
				}),
				view({
					...withoutImage,
					"_rels/.rels": packageRels(main, custom),
					"word/_rels/document.xml.rels": rels(["rId1", "styles", "styles.xml"])
				})
			).has("docProps/thumbnail.emf")
		).toBe(false)
	})

	it("keeps a part markup still uses, one a relationship still targets, and one nothing pointed at", () => {
		const { "word/media/image1.png": _image, ...withoutImage } = source

		// The relationship went, but the picture is still there.
		expect(
			droppedParts(view(source), view({ ...withoutImage, "word/_rels/document.xml.rels": rels(["rId1", "styles", "styles.xml"]) }))
		).toEqual(new Set())
		// The relationship stayed.
		expect(droppedParts(view(source), view({ ...withoutImage, "word/document.xml": body("<w:p/>") }))).toEqual(new Set())
		// Another part still points at the picture.
		expect(
			droppedParts(
				view(source),
				view({
					"word/document.xml": body("<w:p/>"),
					"word/_rels/document.xml.rels": rels(["rId1", "styles", "styles.xml"]),
					"word/styles.xml": "<w:styles/>",
					"word/_rels/header1.xml.rels": rels(["rId1", "image", "media/image1.png"])
				})
			)
		).toEqual(new Set())
		// No relationship ever pointed at the styles part.
		const { "word/styles.xml": _styles, ...withoutStyles } = source

		expect(
			droppedParts(
				view({ ...source, "word/_rels/document.xml.rels": rels(["rId5", "image", "media/image1.png"]) }),
				view(withoutStyles)
			)
		).toEqual(new Set())
	})
})

describe("the damage fuzz's marker counts", () => {
	const written = (id: string, name = "move6"): Uint8Array =>
		encode(
			`<w:moveFromRangeStart w:id="${id}" w:name="${name}" w:author="A"/><w:moveFromRangeEnd w:id="${id}"/>` +
				`<w:bookmarkStart w:id="${id}" w:name="b"/><w:bookmarkEnd w:id="${id}"/>`
		)

	it("knows a new move range by its name, which the save keeps while it writes a w:id of its own", () => {
		const source = moveStarts(encode('<w:moveFromRangeStart w:id="7" w:name="move1" w:author="A"/>'))

		expect(source).toEqual(new Set(["moveFromRangeStart:7:move1"]))
		expect(markerCounts(written("2"), new Map(), source)).toEqual(
			new Map([
				["moveFromRangeStart:name:move6", 1],
				["bookmarkStart:2", 1],
				["bookmarkEnd:2", 1]
			])
		)
		// One the source has keeps its w:id, and is known by it.
		expect(markerCounts(written("7", "move1"), new Map(), source).get("moveFromRangeStart:7")).toBe(1)
		// Source bytes: every marker by its w:id.
		expect(markerCounts(written("2")).get("moveFromRangeStart:2")).toBe(1)
	})
})

describe("the paged fuzz's fresh layout", () => {
	const cell = (text: string): string => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc>`
	const table =
		'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
		`<w:tr>${cell("a1")}${cell("b1")}</w:tr><w:tr>${cell("a2")}${cell("b2")}</w:tr></w:tbl>`

	it("is laid out for editing, so a table's cell boxes are compared with the editor's", async () => {
		const bytes = buildDocx({ body: p("Before") + table + p("After") })

		for (const mode of ["sync", "race"] as const) {
			const run = await openPaged(bytes, mode, undefined)

			if ("refused" in run) throw new Error(run.refused)

			await settle(run.editor)

			const shown = shownPages(run.editor, bytes)
			const fresh = await freshPages((await savePaged(run)).bytes, run.editor)

			expect(shown.join("\n").match(/^gfx 8 /gm)).toHaveLength(4)
			expect(fresh).toEqual(shown)
		}
	})
})
