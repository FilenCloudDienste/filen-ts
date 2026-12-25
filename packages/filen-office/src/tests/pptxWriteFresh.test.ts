import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { memorySink } from "@filen/office/core/opc"
import { convertPresentation } from "../core/convert/presentation/index"
import { freshPptx, transitionalPart } from "../core/pptx/write/fresh"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import type { Deck, ShapeNode } from "../core/presentation/model"
import type { CorpusManifest } from "../scripts/corpusManifest"
import { CORPUS_DIR } from "./corpusDir"
import { body, buildPptx, para, sp, strictPptx, xfrm } from "./pptxFixtures"
import { budget } from "./timing"
import { openDeck, partsOf, shapeOf, slideNode, text } from "./pptxWriteFixtures"

// The fresh writer: a whole package from the model (every node parsed), the source's media and unmodeled markup
// copied. With FILEN_OFFICE_PPTX_FRESH_OUT set, every corpus output is written there for the Open XML SDK and
// LibreOffice runs.

const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "corpus", "manifest.json"), "utf8")) as CorpusManifest
const FILES = manifest.files.filter(file => /^(pptx|pptm|potx|potm|ppsx|ppsm)\//u.test(file.path) && file.password === undefined)
const PRESENT = FILES.filter(file => existsSync(join(CORPUS_DIR, file.path)))
const OUT = process.env["FILEN_OFFICE_PPTX_FRESH_OUT"]

async function fresh(deck: Deck, source: Parameters<typeof freshPptx>[1]): Promise<Uint8Array> {
	const sink = memorySink()
	const outcome = await freshPptx(deck, source, sink, {})

	if (outcome.kind !== "written")
		throw new Error(`${outcome.kind} ${outcome.kind === "refused" ? `${outcome.reason} ${outcome.detail ?? ""}` : ""}`)

	return sink.bytes()
}

// The editable copy of a gated deck, as the conversion writes it.
async function copyOf(bytes: Uint8Array): Promise<ReadonlyMap<string, string>> {
	const { deck, parts, source } = await openDeck(bytes)
	const sink = memorySink()
	const outcome = await convertPresentation(deck, { format: "pptx", parts, source }, "pptx", sink)

	if ("kind" in outcome) throw new Error(`${outcome.reason} ${outcome.detail ?? ""}`)

	return new Map([...(await partsOf(sink.bytes()))].map(([name, data]) => [name, text(data)]))
}

// A package with the text of its XML and .rels parts rewritten.
function rewritten(bytes: Uint8Array, edit: (xml: string, name: string) => string): Uint8Array {
	return zipSync(
		Object.fromEntries(
			Object.entries(unzipSync(bytes)).map(([name, data]) => [
				name,
				/\.(?:xml|rels)$/u.test(name) ? strToU8(edit(strFromU8(data), name)) : data
			])
		)
	)
}

function withSlideIds(bytes: Uint8Array, ids: readonly number[]): Uint8Array {
	return rewritten(bytes, (xml, name) =>
		name === "ppt/presentation.xml"
			? xml.replace(/<p:sldId id="(\d+)"/gu, (_, id: string) => `<p:sldId id="${String(ids[Number(id) - 256])}"`)
			: xml
	)
}

function slideIdsOf(presentation: string | undefined): number[] {
	return [...(presentation ?? "").matchAll(/<p:sldId id="(\d+)"/gu)].map(match => Number(match[1]))
}

function rootOf(xml: string | undefined): string {
	return /<[A-Za-z][^>]*>/u.exec(xml ?? "")?.[0] ?? ""
}

const RESERVED = '<p:modifyVerifier algorithmName="SHA-512" hashValue="AAAA" saltValue="AAAA" spinValue="100000"/>'

// What a shape is, for comparing a deck with its fresh rewrite.
function summary(shapes: readonly ShapeNode[]): unknown[] {
	return shapes.map(shape => ({
		kind: shape.kind,
		name: shape.name,
		ph: shape.ph?.type,
		xfrm: shape.xfrm === undefined ? undefined : [shape.xfrm.x, shape.xfrm.y, shape.xfrm.cx, shape.xfrm.cy, shape.xfrm.rot],
		text: shape.text?.paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "br" ? "\n" : run.text)).join("")).join("\n"),
		children: shape.children === undefined ? undefined : summary(shape.children)
	}))
}

describe("pptx fresh writer", () => {
	it("writes a deck whole from its model: slides, layouts, master, notes, sections; an edit shows", async () => {
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						sp(2, "Title 1", 'type="title"', "", body(para("Hello", ' b="1"'))) +
						sp(
							5,
							"Box",
							undefined,
							`${xfrm(100, 200, 300, 400)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>`,
							body(para("Box text"))
						),
					notes: para("Speaker notes")
				},
				{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Second"))), attributes: ' show="0"' }
			]
		})
		const opened = await openDeck(bytes)

		shapeOf(slideNode(opened, 0), 5).props = { fill: { kind: "solid", color: { kind: "scheme", slot: "accent1" } } }

		const out = await fresh(opened.deck, opened.source)
		const back = await openDeck(out)
		const parts = await partsOf(out)

		expect(back.deck.slides).toHaveLength(2)
		expect(slideNode(back, 1).hidden).toBe(true)
		expect(summary(slideNode(back, 0).shapes)).toEqual(summary(slideNode(opened, 0).shapes))
		expect(back.deck.layouts.map(ref => back.deck.nodes.get(ref)?.name)).toEqual(["Title and Content", "Blank"])
		expect(text(parts.get("ppt/slides/slide1.xml"))).toContain(
			'<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill>'
		)
		expect(text(parts.get("ppt/notesSlides/notesSlide1.xml"))).toContain("Speaker notes")
		expect(text(parts.get("ppt/notesSlides/_rels/notesSlide1.xml.rels"))).toContain("../slides/slide1.xml")
	})

	it("leaves out the source's preview picture, which may show the deck before an edit", async () => {
		const opened = await openDeck(
			buildPptx({
				slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Hello"))) }],
				parts: { "docProps/thumbnail.jpeg": { data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), type: "image/jpeg" } },
				packageRels: [
					["rId4", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail", "docProps/thumbnail.jpeg"]
				]
			})
		)
		const parts = await partsOf(await fresh(opened.deck, opened.source))

		expect([...parts.keys()].filter(name => /\.jpe?g$/u.test(name))).toEqual([])
		expect(text(parts.get("_rels/.rels"))).not.toContain("thumbnail")
	})

	it("is deterministic: the same deck gives the same bytes", async () => {
		const opened = await openDeck(buildPptx({ slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Same"))) }] }))

		expect(await fresh(opened.deck, opened.source)).toEqual(await fresh(opened.deck, opened.source))
	})

	it("hands its slicing to the zip writer and returns the zip's report, the bytes unchanged", async () => {
		const opened = await openDeck(buildPptx({ slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Sliced"))) }] }))
		let looks = 0
		const slicing = { sliceMs: 1_000_000, now: () => (looks++, 0), pause: () => Promise.resolve() }
		const plain = memorySink()
		const sliced = memorySink()
		const outcome = await freshPptx(opened.deck, opened.source, sliced, { slicing })

		await freshPptx(opened.deck, opened.source, plain, {})

		if (outcome.kind !== "written") throw new Error(outcome.kind)

		const bytes = sliced.bytes()

		expect(looks).toBeGreaterThan(0)
		expect(bytes).toEqual(plain.bytes())
		expect(outcome.report.size).toBe(bytes.length)
		expect(outcome.report.entries).toBe((await partsOf(bytes)).size)
		expect(outcome.report.crcs.size).toBe(outcome.report.entries)
	})

	it("writes a Strict deck's table as a Transitional one", async () => {
		const table =
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
			'<p:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="4000000" cy="370840"/></p:xfrm>' +
			'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="4000000"/></a:tblGrid>' +
			'<a:tr h="370840"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
		const opened = await openDeck(strictPptx(buildPptx({ slides: [{ shapes: table }] })))

		expect(opened.deck.gate).toEqual(["strict"])
		expect(shapeOf(slideNode(opened, 0), 4).frame).toMatchObject({ kind: "table" })

		const out = await fresh(opened.deck, opened.source)
		const back = await openDeck(out)

		expect([...(await partsOf(out)).values()].some(part => text(part).includes("purl.oclc.org/ooxml"))).toBe(false)
		expect(back.deck.gate).toEqual([])
		expect(shapeOf(slideNode(back, 0), 4).frame).toMatchObject({
			kind: "table",
			table: { rows: [{ cells: [{ text: { paragraphs: [{ runs: [{ text: "Cell" }] }] } }] }] }
		})
	})

	describe("slide ids", () => {
		const PSLZ = "http://schemas.microsoft.com/office/powerpoint/2016/slidezoom"
		const zoom = (id: number): string =>
			`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:pslz="${PSLZ}" Requires="pslz">` +
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Zoom"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
			`<p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData uri="${PSLZ}"><pslz:sldZm><pslz:sldZmObj sldId="${String(id)}" cId="5"/></pslz:sldZm></a:graphicData></a:graphic>` +
			`</p:graphicFrame></mc:Choice><mc:Fallback>${sp(4, "Zoom", undefined, xfrm(0, 0, 100, 100))}</mc:Fallback></mc:AlternateContent>`
		const sections = (ids: readonly number[]): string =>
			'<p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">' +
			`<p14:section name="A" id="{11111111-1111-1111-1111-111111111111}"><p14:sldIdLst>${ids.map(id => `<p14:sldId id="${String(id)}"/>`).join("")}</p14:sldIdLst></p14:section></p14:sectionLst></p:ext>`
		const NAMING = '<p:ext uri="{AAAAAAAA-0000-4000-8000-000000000001}"><x:marks xmlns:x="urn:marks" sldId="300"/></p:ext>'
		const deck = (ids: readonly number[], zoomTo: number): Uint8Array =>
			withSlideIds(
				buildPptx({
					slides: ids.map((_, index) => ({
						shapes:
							sp(2, "Title 1", 'type="title"', "", body(para(`Slide ${String(index)}`))) + (index === 0 ? zoom(zoomTo) : "")
					})),
					presentation: `${RESERVED}<p:extLst>${sections(ids)}${NAMING}</p:extLst>`
				}),
				ids
			)

		it.each([
			[[256, 300, 258], 300],
			[[256, 258, 257], 258]
		])("are the source's (%j), so a slide zoom still names its slide", async (ids, zoomTo) => {
			const parts = await copyOf(deck(ids, zoomTo))
			const presentation = parts.get("ppt/presentation.xml")

			expect(slideIdsOf(presentation)).toEqual(ids)
			expect([...(presentation ?? "").matchAll(/<p14:sldId id="(\d+)"/gu)].map(match => Number(match[1]))).toEqual(ids)
			expect(parts.get("ppt/slides/slide1.xml")).toContain(`<pslz:sldZmObj sldId="${String(zoomTo)}" cId="5"/>`)
			expect(presentation).toContain('sldId="300"')
		})

		it("are free ones where the source's repeats, is missing or is out of range, never one a later slide has", async () => {
			const presentation = (await copyOf(deck([256, 256, 0, 257, 2147483648], 256))).get("ppt/presentation.xml")

			expect(slideIdsOf(presentation)).toEqual([256, 258, 259, 257, 260])
			// An extension naming slides by id could name others now.
			expect(presentation).not.toContain("urn:marks")
		})

		it("fill the gaps when the source uses the top of the range", async () => {
			const presentation = (await copyOf(deck([2147483647, 0, 0, 257], 257))).get("ppt/presentation.xml")

			expect(slideIdsOf(presentation)).toEqual([2147483647, 256, 258, 257])
		})

		it("count from 256 for a deck without a source, and where the source gives none", async () => {
			const opened = await openDeck(deck([256, 300, 258], 300))

			for (const source of [undefined, { archive: opened.source.archive, package: opened.source.package }]) {
				const bytes = await fresh(opened.deck, source)

				expect(slideIdsOf(text((await partsOf(bytes)).get("ppt/presentation.xml")))).toEqual([256, 257, 258])
			}
		})
	})

	describe("the source's presentation settings", () => {
		const GUIDES =
			'<p:ext uri="{EFAFB233-063F-42B5-8137-9DF3F51BA10A}"><p15:sldGuideLst xmlns:p15="http://schemas.microsoft.com/office/powerpoint/2012/main"/></p:ext>'
		const deck = buildPptx({
			slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Hello"))) }],
			presentationAttributes:
				' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:mv="urn:schemas-microsoft-com:mac:vml" mc:Ignorable="mv"' +
				' serverZoom="50000" firstSlideNum="5" showSpecialPlsOnTitleSld="0" rtl="1" removePersonalInfoOnSave="1" strictFirstAndLastChars="0"' +
				' embedTrueTypeFonts="1" saveSubsetFonts="1" autoCompressPictures="0" conformance="transitional" unknown="1"',
			presentation:
				'<p:smartTags r:id="rId70"/><p:custShowLst><p:custShow name="Show" id="0"><p:sldLst><p:sld r:id="rId101"/></p:sldLst></p:custShow></p:custShowLst>' +
				'<p:photoAlbum layout="2pic"/><p:custDataLst><p:tags r:id="rId2"/></p:custDataLst><p:kinsoku lang="ja-JP" invalStChars="!" invalEndChars="("/>' +
				`<p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:defaultTextStyle>${RESERVED}<p:extLst>${GUIDES}</p:extLst>`,
			presentationRels: [["rId70", "smartTags", "smartTags.xml"]],
			parts: {
				"ppt/smartTags.xml": { data: '<p:smartTags xmlns:p="urn:x"/>', type: "application/vnd.ms-powerpoint.smartTags+xml" },
				"ppt/tags/tag1.xml": {
					data: '<p:tagLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:tag name="KEY" val="kept"/></p:tagLst>',
					type: "application/vnd.openxmlformats-officedocument.presentationml.tags+xml"
				}
			}
		})
		// rId2 names the tags, an id the copy gives another relationship.
		const source = rewritten(deck, (xml, name) =>
			name === "ppt/_rels/presentation.xml.rels"
				? xml
						.replace('Id="rId2"', 'Id="rId60"')
						.replace(
							"</Relationships>",
							'<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tags" Target="tags/tag1.xml"/></Relationships>'
						)
				: xml
		)

		it("are kept in schema order, their parts related, but for the write reservation", async () => {
			const parts = await copyOf(source)
			const presentation = parts.get("ppt/presentation.xml") ?? ""
			const root = rootOf(presentation)

			for (const attribute of [
				'serverZoom="50000"',
				'firstSlideNum="5"',
				'showSpecialPlsOnTitleSld="0"',
				'rtl="1"',
				'removePersonalInfoOnSave="1"',
				'strictFirstAndLastChars="0"',
				'embedTrueTypeFonts="1"',
				'saveSubsetFonts="1"',
				'autoCompressPictures="0"',
				'xmlns:mv="urn:schemas-microsoft-com:mac:vml"',
				'mc:Ignorable="mv"'
			])
				expect(root.split(attribute), attribute).toHaveLength(2)

			expect(root).not.toMatch(/conformance|unknown/u)
			expect(
				[
					...presentation.matchAll(
						/<p:(sldSz|notesSz|smartTags|custShowLst|photoAlbum|custDataLst|kinsoku|defaultTextStyle|modifyVerifier|extLst)[ >]/gu
					)
				].map(match => match[1])
			).toEqual([
				"sldSz",
				"notesSz",
				"smartTags",
				"custShowLst",
				"photoAlbum",
				"custDataLst",
				"kinsoku",
				"defaultTextStyle",
				"extLst"
			])
			expect(presentation).toContain('<p:kinsoku lang="ja-JP" invalStChars="!" invalEndChars="("/>')
			expect(presentation).toContain('<p:ext uri="{EFAFB233-063F-42B5-8137-9DF3F51BA10A}"><p15:sldGuideLst/></p:ext>')

			const rels = parts.get("ppt/_rels/presentation.xml.rels") ?? ""
			const target = (id: string | undefined): string | undefined =>
				[...rels.matchAll(/<Relationship [^>]*>/gu)]
					.map(match => match[0])
					.find(entry => entry.includes(`Id="${id ?? ""}"`))
					?.match(/Target="([^"]*)"/u)?.[1]

			expect(target(/<p:tags r:id="([^"]*)"/u.exec(presentation)?.[1])).toBe("tags/tag1.xml")
			expect(target(/<p:smartTags r:id="([^"]*)"/u.exec(presentation)?.[1])).toBe("smartTags.xml")
			expect(parts.get("ppt/tags/tag1.xml")).toContain('val="kept"')
		})

		it("give a Strict server zoom as Transitional writes it", async () => {
			const strict = rewritten(source, xml =>
				xml
					.replaceAll('serverZoom="50000"', 'serverZoom="50%"')
					.replaceAll('conformance="transitional"', 'conformance="strict"')
					.replaceAll(
						'"http://schemas.openxmlformats.org/presentationml/2006/main"',
						'"http://purl.oclc.org/ooxml/presentationml/main"'
					)
			)
			const root = rootOf((await copyOf(strict)).get("ppt/presentation.xml"))

			expect(root).toContain('serverZoom="50000"')
			expect(root).not.toContain("conformance")
		})
	})

	it("declares or renames every prefix a root's markup-compatibility attributes name", async () => {
		const MAC = "urn:schemas-microsoft-com:mac:vml"
		const root =
			` xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:mv="${MAC}" xmlns:n="http://schemas.microsoft.com/office/powerpoint/2010/main"` +
			' xmlns:p15="urn:other" mc:Ignorable="mv n p15 gone" mc:PreserveAttributes="mv:*" mc:PreserveElements="gone:*" mc:ProcessContent="n:media mv:a"'
		const parts = await copyOf(
			rewritten(
				buildPptx({
					slides: [
						{
							shapes: sp(2, "Title 1", 'type="title"', "", body(para("Hello"))),
							attributes: `${root} show="0"`,
							after: '<p:extLst><p:ext uri="{AAAAAAAA-0000-4000-8000-000000000001}" mv:mark="1"/></p:extLst>',
							notes: para("Note")
						}
					],
					presentation: RESERVED
				}),
				(xml, name) =>
					/\/(?:slideLayout1|slideMaster1|notesSlide1|notesMaster1)\.xml$/u.test(name)
						? xml.replace(/(<p:\w+) /u, `$1${root} `)
						: xml
			)
		)

		for (const name of [
			"ppt/slides/slide1.xml",
			"ppt/slideLayouts/slideLayout1.xml",
			"ppt/slideMasters/slideMaster1.xml",
			"ppt/notesSlides/notesSlide1.xml",
			"ppt/notesMasters/notesMaster1.xml"
		]) {
			const written = rootOf(parts.get(name))
			const names = [...written.matchAll(/\s([\w:]+)="/gu)].map(match => match[1])

			expect(new Set(names).size, name).toBe(names.length)
			expect(written, name).toContain(` xmlns:mv="${MAC}"`)

			const other = /xmlns:(\w+)="urn:other"/u.exec(written)?.[1]

			expect(other).toBeDefined()
			expect(other).not.toBe("p15")
			expect(written, name).toContain(` mc:Ignorable="mv p14 ${other ?? ""}"`)
			expect(written, name).toContain(' mc:PreserveAttributes="mv:*"')
			expect(written, name).toContain(' mc:ProcessContent="p14:media mv:a"')
			expect(written, name).not.toContain("gone")
		}

		expect(parts.get("ppt/slides/slide1.xml")).toMatch(/<p:ext [^>]*mv:mark="1"/u)
		expect(rootOf(parts.get("ppt/slides/slide1.xml"))).toContain(' show="0"')
	})

	it("copies a Strict deck with no Strict namespace, content type or relationship left", async () => {
		const TRANSITIONAL = "http://schemas.openxmlformats.org/"
		const CHART = `${TRANSITIONAL}drawingml/2006/chart`
		const OFFICE = `${TRANSITIONAL}officeDocument/2006`
		const MAIN = `${TRANSITIONAL}drawingml/2006/main`
		// Microsoft's own roots over DrawingML, as Office writes them in a Strict file.
		const CHART_STYLE = "http://schemas.microsoft.com/office/drawing/2012/chartStyle"
		const DIAGRAM_DRAWING = "http://schemas.microsoft.com/office/drawing/2008/diagram"
		const graphic = (id: number, uri: string, content: string): string =>
			`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${String(id)}" name="Frame ${String(id)}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
			`<p:xfrm><a:off x="100000" y="100000"/><a:ext cx="4000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData uri="${uri}">${content}</a:graphicData></a:graphic></p:graphicFrame>`
		const transitional = buildPptx({
			slides: [
				{
					shapes:
						sp(
							2,
							"Equation",
							undefined,
							xfrm(0, 0, 100, 100),
							body(
								`<a:p><a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"><m:oMathPara xmlns:m="${OFFICE}/math"><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></m:oMathPara></a14:m></a:p>`
							)
						) +
						graphic(
							3,
							`${TRANSITIONAL}drawingml/2006/table`,
							`<a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="4000000"/></a:tblGrid><a:tr h="370840"><a:tc><a:txBody>${body(para("Cell"))}</a:txBody><a:tcPr/></a:tc></a:tr></a:tbl>`
						) +
						graphic(4, CHART, `<c:chart xmlns:c="${CHART}" r:id="rId9"/>`) +
						graphic(
							5,
							`${TRANSITIONAL}presentationml/2006/ole`,
							'<p:oleObj name="Object" progId="Package" r:id="rId10"><p:embed/></p:oleObj>'
						),
					rels: [
						["rId9", "chart", "../charts/chart1.xml"],
						["rId10", "oleObject", "../embeddings/oleObject1.bin"],
						["rId11", "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing", "../diagrams/drawing1.xml"]
					]
				}
			],
			parts: {
				"ppt/charts/chart1.xml": {
					data: `<c:chartSpace xmlns:c="${CHART}" xmlns:r="${OFFICE}/relationships"><c:chart><c:plotArea/></c:chart><c:userShapes r:id="rId1"/></c:chartSpace>`,
					type: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"
				},
				"ppt/charts/_rels/chart1.xml.rels": {
					data:
						`<Relationships xmlns="${TRANSITIONAL}package/2006/relationships"><Relationship Id="rId1" Type="${OFFICE}/relationships/chartUserShapes" Target="../drawings/drawing1.xml"/>` +
						'<Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2011/relationships/chartStyle" Target="style1.xml"/></Relationships>'
				},
				"ppt/charts/style1.xml": {
					data:
						`<cs:chartStyle xmlns:cs="${CHART_STYLE}" xmlns:a="${MAIN}" id="201"><cs:title><cs:fontRef idx="minor"><a:schemeClr val="tx1"><a:lumMod val="65%"/></a:schemeClr></cs:fontRef>` +
						'<cs:defRPr sz="1400" baseline="30%"/><cs:bodyPr lIns="0.1in"/></cs:title></cs:chartStyle>',
					type: "application/vnd.ms-office.chartstyle+xml"
				},
				"ppt/diagrams/drawing1.xml": {
					data:
						`<dsp:drawing xmlns:dgm="${TRANSITIONAL}drawingml/2006/diagram" xmlns:dsp="${DIAGRAM_DRAWING}" xmlns:a="${MAIN}"><dsp:spTree><dsp:sp modelId="{1}"><dsp:spPr>` +
						'<a:solidFill><a:schemeClr val="accent1"><a:alphaOff val="50%"/></a:schemeClr></a:solidFill></dsp:spPr></dsp:sp></dsp:spTree></dsp:drawing>',
					type: "application/vnd.ms-office.drawingml.diagramDrawing+xml"
				},
				"ppt/drawings/drawing1.xml": {
					data: `<c:userShapes xmlns:c="${CHART}"><cdr:relSizeAnchor xmlns:cdr="${TRANSITIONAL}drawingml/2006/chartDrawing"><cdr:from><cdr:x>0</cdr:x></cdr:from></cdr:relSizeAnchor></c:userShapes>`,
					type: "application/vnd.openxmlformats-officedocument.drawingml.chartshapes+xml"
				},
				"ppt/embeddings/oleObject1.bin": {
					data: new Uint8Array([1, 2, 3]),
					type: "application/vnd.openxmlformats-officedocument.oleObject"
				},
				"docProps/custom.xml": {
					data:
						`<Properties xmlns="${OFFICE}/custom-properties" xmlns:vt="${OFFICE}/docPropsVTypes">` +
						'<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Label"><vt:lpwstr>Secret</vt:lpwstr></property></Properties>',
					type: "application/vnd.openxmlformats-officedocument.custom-properties+xml"
				},
				"docProps/thumbnail.jpeg": { data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), type: "image/jpeg" },
				"customXml/item1.xml": { data: '<note xmlns="urn:note"/>', type: "application/xml" },
				"customXml/_rels/item1.xml.rels": {
					data: `<Relationships xmlns="${TRANSITIONAL}package/2006/relationships"><Relationship Id="rId1" Type="${OFFICE}/relationships/customXmlProps" Target="itemProps1.xml"/></Relationships>`
				},
				"customXml/itemProps1.xml": {
					data: `<ds:datastoreItem ds:itemID="{11111111-1111-1111-1111-111111111111}" xmlns:ds="${OFFICE}/customXml"><ds:schemaRefs><ds:schemaRef ds:uri="${OFFICE}/custom-properties"/></ds:schemaRefs></ds:datastoreItem>`,
					type: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml"
				}
			},
			presentationRels: [["rId50", "customXml", "../customXml/item1.xml"]],
			packageRels: [
				["rId3", "custom-properties", "docProps/custom.xml"],
				["rId4", `${TRANSITIONAL}package/2006/relationships/metadata/thumbnail`, "docProps/thumbnail.jpeg"]
			]
		})
		const strict = rewritten(transitional, (xml, name) =>
			name === "[Content_Types].xml"
				? xml
				: xml
						.replaceAll(`${OFFICE}/relationships/custom-properties`, `${OFFICE}/relationships/customProperties`)
						.replaceAll(`${OFFICE}/custom-properties`, `${OFFICE}/customProperties`)
						.replaceAll(
							`${TRANSITIONAL}package/2006/relationships/metadata/thumbnail`,
							`${OFFICE}/relationships/metadata/thumbnail`
						)
						.replace(
							/http:\/\/schemas\.openxmlformats\.org\/(drawingml|presentationml|officeDocument)\/2006\//gu,
							"http://purl.oclc.org/ooxml/$1/"
						)
		)
		const source = await openDeck(strict)

		expect(source.deck.gate).toEqual(["strict"])

		const parts = await copyOf(strict)

		expect([...parts].filter(([, xml]) => xml.includes("purl.oclc.org/ooxml")).map(([name]) => name)).toEqual([])
		expect([...parts.keys()].filter(name => name.includes("thumbnail"))).toEqual([])

		const slide = parts.get("ppt/slides/slide1.xml")

		expect(slide).toContain(`<m:oMathPara xmlns:m="${OFFICE}/math"><m:oMath>`)

		for (const uri of ["drawingml/2006/table", "drawingml/2006/chart", "presentationml/2006/ole"])
			expect(slide).toContain(`<a:graphicData uri="${TRANSITIONAL}${uri}">`)

		expect(parts.get("ppt/drawings/drawing1.xml")).toContain(
			`<cdr:relSizeAnchor xmlns:cdr="${TRANSITIONAL}drawingml/2006/chartDrawing">`
		)
		expect(parts.get("ppt/charts/style1.xml")).toContain('<a:lumMod val="65000"/>')
		expect(parts.get("ppt/charts/style1.xml")).toContain('<cs:defRPr sz="1400" baseline="30000"/><cs:bodyPr lIns="91440"/>')
		expect(parts.get("ppt/diagrams/drawing1.xml")).toContain('<a:alphaOff val="50000"/>')
		expect(rootOf(parts.get("docProps/custom.xml"))).toContain(`="${OFFICE}/custom-properties"`)
		expect(parts.get("docProps/custom.xml")).toContain(`<vt:lpwstr xmlns:vt="${OFFICE}/docPropsVTypes">Secret`)
		expect(parts.get("customXml/itemProps1.xml")).toContain(`ds:uri="${OFFICE}/custom-properties"`)
	})

	describe("a Strict part copied as Transitional", () => {
		const STRICT_A = "http://purl.oclc.org/ooxml/drawingml/main"
		const STRICT_C = "http://purl.oclc.org/ooxml/drawingml/chart"
		const STRICT_P = "http://purl.oclc.org/ooxml/presentationml/main"
		const transitional = (xml: string): string => {
			const out = transitionalPart(encodeUtf8(xml))

			return decodeUtf8(out, 0, out.length)
		}

		it("converts a diagram's minimum version and a locked canvas", () => {
			const DGM = "http://purl.oclc.org/ooxml/drawingml/diagram"
			const LC = "http://purl.oclc.org/ooxml/drawingml/lockedCanvas"

			expect(transitional(`<dgm:layoutDef xmlns:dgm="${DGM}" minVer="${DGM}"/>`)).toContain(
				' minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"'
			)
			expect(
				transitional(`<a:graphicData xmlns:a="${STRICT_A}" uri="${LC}"><lc:lockedCanvas xmlns:lc="${LC}"/></a:graphicData>`)
			).toMatch(/ uri="(http:\/\/schemas\.openxmlformats\.org\/drawingml\/2006\/lockedCanvas)"><lc:lockedCanvas xmlns:lc="\1"\/>/u)
		})

		it("leaves a part of a Microsoft namespace that holds nothing Strict as it is", () => {
			const style =
				'<cs:colorStyle xmlns:cs="http://schemas.microsoft.com/office/drawing/2012/chartStyle" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" meth="cycle"><!-- kept --><a:schemeClr val="accent1"/></cs:colorStyle>'

			expect(transitional(style)).toBe(style)
		})

		it("gives two namespaces two prefixes when the source's are the ones it makes up", () => {
			const out = transitional(`<p:presentationPr xmlns:p="${STRICT_P}" xmlns:x2="urn:one" xmlns:p15="urn:two" x2:a="1" p15:b="2"/>`)

			expect(out).toContain(' xmlns:x2="urn:one" xmlns:x3="urn:two" x2:a="1" x3:b="2"')
		})

		it("converts DrawingML percentages and universal measures as before", () => {
			const out = transitional(
				`<p:sld xmlns:p="${STRICT_P}" xmlns:a="${STRICT_A}"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="1in" y="2.5cm"/><a:ext cx="914400" cy="72pt"/></a:xfrm>` +
					'<a:solidFill><a:schemeClr val="accent1"><a:lumMod val="75%"/><a:lumOff val="-12.5%"/></a:schemeClr></a:solidFill>' +
					'<a:gradFill><a:gsLst><a:gs pos="50%"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100%"><a:scrgbClr r="50%" g="0%" b="25%"/></a:gs></a:gsLst>' +
					'<a:fillToRect l="50%" t="50%" r="50%" b="50%"/></a:gradFill><a:ln w="1pt"><a:miter lim="800%"/></a:ln></p:spPr>' +
					'<p:txBody><a:bodyPr lIns="0.1in"><a:normAutofit fontScale="92.5%" lnSpcReduction="10%"/></a:bodyPr><a:p><a:pPr marL="0.5in"><a:buSzPct val="100%"/></a:pPr>' +
					'<a:r><a:rPr baseline="30%"/><a:t>100%</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
			)

			expect(out).toContain('<a:off x="914400" y="900000"/><a:ext cx="914400" cy="914400"/>')
			expect(out).toContain('<a:lumMod val="75000"/><a:lumOff val="-12500"/>')
			expect(out).toContain('<a:gs pos="50000">')
			expect(out).toContain('<a:fillToRect l="50000" t="50000" r="50000" b="50000"/>')
			expect(out).toContain('<a:scrgbClr r="50000" g="0" b="25000"/>')
			expect(out).toContain('<a:ln w="12700"><a:miter lim="800000"/></a:ln>')
			expect(out).toContain('<a:bodyPr lIns="91440"><a:normAutofit fontScale="92500" lnSpcReduction="10000"/>')
			expect(out).toContain('<a:pPr marL="457200"><a:buSzPct val="100000"/>')
			expect(out).toContain('<a:rPr baseline="30000"/><a:t>100%</a:t>')
			expect(out).toContain('<a:schemeClr val="accent1">')
		})

		it("leaves names, descriptions and other text attributes that read as a percentage or measure as they are", () => {
			const out = transitional(
				`<p:sld xmlns:p="${STRICT_P}" xmlns:a="${STRICT_A}"><p:cSld name="50%"><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="100%" descr="5in" title="12pt"/>` +
					'<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:pPr><a:buChar char="%"/></a:pPr><a:r><a:rPr><a:latin typeface="2in"/></a:rPr><a:t>x</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
			)

			expect(out).toContain('<p:cSld name="50%">')
			expect(out).toContain('<p:cNvPr id="2" name="100%" descr="5in" title="12pt"/>')
			expect(out).toContain('<a:latin typeface="2in"/>')
		})

		it("gives an element or attribute named after an Object prototype key no conversion", () => {
			const out = transitional(
				`<p:sld xmlns:p="${STRICT_P}" xmlns:a="${STRICT_A}"><p:cSld><p:spTree><a:constructor val="50%"/><a:__proto__ val="50%"/>` +
					'<a:off constructor="1in" toString="50%" x="1in" y="0"/></p:spTree></p:cSld></p:sld>'
			)

			expect(out).toContain('<a:constructor val="50%"/><a:__proto__ val="50%"/>')
			expect(out).toContain('<a:off constructor="1in" toString="50%" x="914400" y="0"/>')
		})

		it("names a graphic's content by its Transitional URI, and leaves the same URI elsewhere as it is", () => {
			const table = "http://purl.oclc.org/ooxml/drawingml/table"
			const out = transitional(
				`<p:sld xmlns:p="${STRICT_P}" xmlns:a="${STRICT_A}"><p:cSld name="${table}">` +
					["drawingml/table", "drawingml/chart", "drawingml/diagram", "drawingml/picture", "presentationml/ole"]
						.map(name => `<a:graphicData uri="http://purl.oclc.org/ooxml/${name}"/>`)
						.join("") +
					`<a:graphicData uri="urn:other"/><a:ext uri="${table}"/></p:cSld></p:sld>`
			)

			expect([...out.matchAll(/<a:graphicData uri="([^"]*)"/gu)].map(match => match[1])).toEqual([
				"http://schemas.openxmlformats.org/drawingml/2006/table",
				"http://schemas.openxmlformats.org/drawingml/2006/chart",
				"http://schemas.openxmlformats.org/drawingml/2006/diagram",
				"http://schemas.openxmlformats.org/drawingml/2006/picture",
				"http://schemas.openxmlformats.org/presentationml/2006/ole",
				"urn:other"
			])
			expect(out).toContain(`<p:cSld name="${table}">`)
			expect(out).toContain(`<a:ext uri="${table}"/>`)
		})

		it("strips the percent sign of chart percentages, never scaling them, and keeps number formats", () => {
			const out = transitional(
				`<c:chartSpace xmlns:c="${STRICT_C}" xmlns:a="${STRICT_A}"><c:chart><c:plotArea><c:barChart><c:gapWidth val="150%"/><c:overlap val="-20%"/>` +
					'<c:ser><c:spPr><a:solidFill><a:srgbClr val="4472C4"><a:alpha val="50%"/></a:srgbClr></a:solidFill></c:spPr>' +
					'<c:dLbls><c:numFmt formatCode="0%" sourceLinked="0"/></c:dLbls></c:ser></c:barChart>' +
					'<c:valAx><c:numFmt formatCode="0.0%" sourceLinked="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>'
			)

			expect(out).toContain('<c:gapWidth val="150"/><c:overlap val="-20"/>')
			expect(out).toContain('<a:alpha val="50000"/>')
			expect(out).toContain('<c:numFmt formatCode="0%" sourceLinked="0"/>')
			expect(out).toContain('<c:numFmt formatCode="0.0%" sourceLinked="1"/>')
		})
	})

	describe.skipIf(PRESENT.length === 0)("over the corpus", () => {
		it("rewrites every deck: it reopens with the same slides, shapes and text", { timeout: budget(600_000) }, async () => {
			const failures: string[] = []
			let written = 0

			if (OUT !== undefined) mkdirSync(OUT, { recursive: true })

			for (const file of PRESENT) {
				const opened = await openDeck(new Uint8Array(readFileSync(join(CORPUS_DIR, file.path))))
				let out: Uint8Array

				try {
					out = await fresh(opened.deck, opened.source)
				} catch (error) {
					failures.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`)

					continue
				}

				let back: Awaited<ReturnType<typeof openDeck>>

				try {
					back = await openDeck(out)
				} catch (error) {
					failures.push(`${file.path}: reopen ${error instanceof Error ? error.message : String(error)}`)

					continue
				}

				if (back.deck.slides.length !== opened.deck.slides.length)
					failures.push(`${file.path}: ${String(back.deck.slides.length)} slides`)

				for (let index = 0; index < opened.deck.slides.length; index++) {
					const before = summary(slideNode(opened, index).shapes)
					const after = summary(slideNode(back, index).shapes)

					if (JSON.stringify(before) !== JSON.stringify(after)) {
						failures.push(`${file.path}: slide ${String(index + 1)} differs`)

						break
					}
				}

				if (OUT !== undefined) writeFileSync(join(OUT, `fresh__${basename(file.path)}`), out)

				written++
			}

			expect(failures).toEqual([])
			expect(written).toBe(PRESENT.length)
		})
	})
})
