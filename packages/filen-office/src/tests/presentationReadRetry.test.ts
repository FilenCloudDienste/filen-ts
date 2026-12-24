import { describe, expect, it } from "vitest"
import type { ByteSource, ZipEntry } from "../core/opc/index"
import type { SlideRef } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { renderSlideFor } from "../dom/presentation/engine/view"
import type { SaveDependencies } from "../dom/presentation/save"
import { rgbaHex } from "../core/drawingml/displayList"
import { odpDeck } from "./odpWriteFixtures"
import { driveSession } from "./odpWriteDrive"
import { installTestRealm, openDeck } from "./presentationExportFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// A deck read over the network whose connection drops for a while: the read that failed is made again when the part is
// asked for again. A slide renders and a save writes, whichever of them met the failure first.

const CHART = "http://schemas.openxmlformats.org/drawingml/2006/chart"
const CHART_RELS = "ppt/charts/_rels/chart1.xml.rels"
const TABLE_STYLES = "ppt/tableStyles.xml"

const chartPart =
	`<c:chartSpace xmlns:c="${CHART}"><c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:order val="0"/>` +
	'<c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>' +
	'<c:catAx><c:axId val="1"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>'

const frame = (id: number, uri: string, data: string): string =>
	`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${String(id)}" name="Frame ${String(id)}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
	`<p:xfrm><a:off x="100000" y="900000"/><a:ext cx="3000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData uri="${uri}">${data}</a:graphicData></a:graphic></p:graphicFrame>`

const box = (text: string): string => sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para(text)))

// Slide 2 holds a chart, whose relationships nothing reads at open.
function chartDeck(): Uint8Array {
	return buildPptx({
		slides: [
			{ shapes: box("one") },
			{
				shapes: box("two") + frame(9, CHART, `<c:chart xmlns:c="${CHART}" r:id="rId5"/>`),
				rels: [["rId5", "chart", "../charts/chart1.xml"]]
			}
		],
		parts: {
			"ppt/charts/chart1.xml": { data: chartPart, type: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml" },
			[CHART_RELS]: { data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' }
		}
	})
}

// Fails the reads of `source` that touch [from, to) until told to stop; `failed` counts them.
function failReads(source: ByteSource, from: number, to: number): { failed: number; stop(): void } {
	const read = source.read.bind(source)
	const link = {
		failed: 0,
		stop: () => {
			source.read = read
		}
	}

	source.read = (offset, length) => {
		if (offset >= to || offset + length <= from) return read(offset, length)

		link.failed++

		return Promise.reject(new Error("range read timed out"))
	}

	return link
}

function failEntry(source: ByteSource, entry: ZipEntry | undefined): ReturnType<typeof failReads> {
	if (entry === undefined) throw new Error("no such part")

	return failReads(source, entry.localHeaderOffset, entry.localHeaderOffset + 30 + entry.name.length + entry.compressedSize)
}

// Fails the drive's own reads of `entry` from the file `bytes` until told to stop.
function failSlices(bytes: Uint8Array<ArrayBuffer>, entry: ZipEntry | undefined): { failed: number; stop(): void } {
	if (entry === undefined) throw new Error("no such part")

	const slice = bytes.slice.bind(bytes)
	const link = {
		failed: 0,
		stop: () => {
			bytes.slice = slice
		}
	}

	bytes.slice = (from = 0, to = bytes.length) => {
		if (from >= entry.localHeaderOffset + 30 + entry.name.length + entry.compressedSize || to <= entry.localHeaderOffset)
			return slice(from, to)

		link.failed++

		throw new Error("range read timed out")
	}

	return link
}

type Drive = Awaited<ReturnType<typeof driveSession>>

function slideRefAt(d: Drive, index: number): SlideRef {
	const ref = d.session.deck.slides[index]

	if (ref === undefined) throw new Error(`no slide ${String(index)}`)

	return ref
}

async function move(d: Drive, id: number, x: number, slide = 0): Promise<void> {
	const moved = await d.command({
		family: "shape",
		kind: "setXfrm",
		target: { slide: slideRefAt(d, slide), id },
		xfrm: { x, y: 100_000, cx: 3_000_000, cy: 500_000, rot: 0, flipH: false, flipV: false }
	})

	expect(moved.ok).toBe(true)
}

async function pptxSession(tuning: Parameters<typeof driveSession>[3] = {}) {
	const d = await driveSession(chartDeck(), "pptx", [], tuning)
	const parts = pptxParts(d.session.deck)

	if (parts === undefined) throw new Error("no parts")

	await parts.slide(slideRefAt(d, 0))

	return { d, parts }
}

const REFUSED = { kind: "refused", reason: "failed" }

describe("a deck whose connection dropped", () => {
	it("reads a slide whose chart relationships failed once, and saves", async () => {
		const { d, parts } = await pptxSession()
		const link = failEntry(d.session.package.source, parts.opc.entry(CHART_RELS))
		const chartSlide = slideRefAt(d, 1)

		await expect(parts.slide(chartSlide)).rejects.toThrow("range read timed out")

		link.stop()

		expect((await parts.slide(chartSlide)).shapes.map(shape => shape.frame?.kind)).toEqual([undefined, "chart"])

		await move(d, 2, 200_000)

		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("saves after a save that failed on a relationships part no slide had read", async () => {
		const { d, parts } = await pptxSession()

		await move(d, 2, 200_000)

		const link = failEntry(d.session.package.source, parts.opc.entry(CHART_RELS))

		expect((await d.save()).result).toEqual(REFUSED)
		expect(link.failed).toBe(1)

		link.stop()

		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("reads the source's diagram damage again after a first reading that failed", async () => {
		let readings = 0
		const { d } = await pptxSession({
			dependencies: (dependencies): SaveDependencies => {
				const saver = dependencies.savers.pptx
				const proof = saver?.proof

				if (saver === undefined || proof === undefined) throw new Error("no proof")

				return {
					...dependencies,
					savers: {
						...dependencies.savers,
						pptx: {
							...saver,
							proof: {
								...proof,
								baseline: source =>
									++readings === 1 ? Promise.reject(new Error("range read timed out")) : proof.baseline(source)
							}
						}
					}
				}
			}
		})

		await move(d, 2, 200_000)

		expect((await d.save()).result).toEqual(REFUSED)
		expect((await d.save()).result).toMatchObject({ kind: "written" })

		await move(d, 2, 300_000)

		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(readings).toBe(2)
	})

	it("saves an ODP deck after a save whose second reading of the source failed", async () => {
		const d = await driveSession(odpDeck())
		const slide = await odpParts(d.session.deck)?.slide(slideRefAt(d, 0))
		const shape = slide?.shapes.find(candidate => candidate.name === "Box")

		if (shape === undefined) throw new Error("no Box")

		await move(d, shape.id, 200_000)

		// The end of the central directory: only a reading of the whole package asks for it.
		const { source } = d.session.package
		const link = failReads(source, source.size - 22, source.size)

		expect((await d.save()).result).toEqual(REFUSED)
		expect(link.failed).toBeGreaterThan(0)

		link.stop()

		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})
})

const CHARTEX = "http://schemas.microsoft.com/office/drawing/2014/chartex"
const CHARTEX_PART = "ppt/charts/chartEx1.xml"

// Slide 2 holds a waterfall chart, drawn in place of its fallback shape once its part says it draws.
async function chartexSession(part: string, tuning: Parameters<typeof driveSession>[3] = {}) {
	const bytes = buildPptx({
		slides: [
			{ shapes: box("one") },
			{
				shapes:
					box("two") +
					'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
					'<mc:Choice xmlns:cx1="http://schemas.microsoft.com/office/drawing/2015/9/8/chartex" Requires="cx1">' +
					`${frame(9, CHARTEX, `<cx:chart xmlns:cx="${CHARTEX}" r:id="rId5"/>`)}</mc:Choice>` +
					`<mc:Fallback>${sp(9, "Fallback 9", undefined, xfrm(100_000, 900_000, 3_000_000, 3_000_000))}</mc:Fallback></mc:AlternateContent>`,
				rels: [["rId5", "http://schemas.microsoft.com/office/2014/relationships/chartEx", "../charts/chartEx1.xml"]]
			}
		],
		parts: { [CHARTEX_PART]: { data: part, type: "application/vnd.ms-office.chartex+xml" } }
	})
	const d = await driveSession(bytes, "pptx", [], tuning)
	const parts = pptxParts(d.session.deck)

	if (parts === undefined) throw new Error("no parts")

	const slide = slideRefAt(d, 1)

	return {
		d,
		bytes,
		fail: () => failEntry(d.session.package.source, parts.opc.entry(CHARTEX_PART)),
		names: async () => (await parts.slide(slide)).shapes.map(shape => shape.name),
		x: () => d.session.deck.nodes.get(slide)?.shapes[0]?.xfrm?.x
	}
}

describe("a slide with a chart drawn in place of its fallback", () => {
	const waterfall =
		`<cx:chartSpace xmlns:cx="${CHARTEX}"><cx:chartData><cx:data id="0"><cx:numDim type="val"><cx:lvl ptCount="1"><cx:pt idx="0">1</cx:pt></cx:lvl></cx:numDim></cx:data></cx:chartData>` +
		'<cx:chart><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="waterfall"><cx:dataId val="0"/></cx:series></cx:plotAreaRegion></cx:plotArea></cx:chart></cx:chartSpace>'

	it("is read again after its chart part failed to read, and saves", async () => {
		const { d, fail, names } = await chartexSession(waterfall)
		const link = fail()

		await expect(names()).rejects.toThrow("range read timed out")

		link.stop()

		expect(await names()).toEqual(["TextBox 1", "Frame 9"])

		await move(d, 2, 200_000, 1)

		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("keeps its edit when the save's read of the chart part failed, and saves it next", async () => {
		const { d, fail, names, x } = await chartexSession(waterfall)

		await names()
		await move(d, 2, 200_000, 1)

		const link = fail()

		expect((await d.save()).result).toEqual(REFUSED)
		expect(link.failed).toBeGreaterThan(0)
		expect(x()).toBe(200_000)

		link.stop()

		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(x()).toBe(200_000)
	})

	// A first save written but never committed, on a drive that keeps the file it replaced. fail() then fails that file's
	// reads of the chart part below the session's source, which answers for a file a save replaced.
	async function uncommitted(before?: (names: () => Promise<unknown>) => Promise<unknown>) {
		const { d, bytes, names, x } = await chartexSession(waterfall, { commitWaitMs: 5, inMemoryLimit: 0 })
		const parts = pptxParts(d.session.deck)

		await parts?.slide(slideRefAt(d, 0))
		await before?.(names)
		await move(d, 2, 150_000)

		expect((await d.begin()).result).toMatchObject({ kind: "written" })

		const kept = bytes.slice()
		const entry = parts?.opc.entry(CHARTEX_PART)

		d.drive.files.set("v1", kept)

		return { d, names, x, fail: () => failSlices(kept, entry) }
	}

	it("keeps its edit when the read of the chart part failed after a save the page did not commit", async () => {
		const { d, fail, x } = await uncommitted(names => names())

		await move(d, 2, 200_000, 1)

		const link = fail()

		expect((await d.save()).result).toEqual({ kind: "refused", reason: "stale" })
		expect(link.failed).toBeGreaterThan(0)
		expect(x()).toBe(200_000)

		link.stop()

		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(x()).toBe(200_000)
	})

	it("is read again after its chart part failed to read following a save the page did not commit", async () => {
		const { d, fail, names, x } = await uncommitted()

		// The uncommitted save's hold on the file's reads ends with the next save.
		expect((await d.begin()).result).toMatchObject({ kind: "written" })

		const link = fail()

		await expect(names()).rejects.toMatchObject({ reason: "stale" })

		link.stop()

		expect(await names()).toEqual(["TextBox 1", "Frame 9"])

		await move(d, 2, 200_000, 1)

		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(x()).toBe(200_000)
	})

	it("shows the fallback of a chart part that is not well-formed, and saves", async () => {
		const { d, names } = await chartexSession("<cx:chartSpace")

		expect(await names()).toEqual(["TextBox 1", "Fallback 9"])

		await move(d, 2, 200_000, 1)

		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})
})

describe("an OLE object whose preview the slide's VML drawing names", () => {
	const VML = "ppt/drawings/vmlDrawing1.vml"
	const VML_RELS = "ppt/drawings/_rels/vmlDrawing1.vml.rels"
	const drawing =
		'<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">' +
		'<v:shape id="x" o:spid="_x0000_s1026"><v:imagedata o:relid="rId1"/></v:shape></xml>'
	const related =
		'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
		'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.emf"/></Relationships>'
	const session = async (vml = drawing, rels = related) => {
		const object = '<p:oleObj spid="_x0000_s1026" name="Document" r:id="rId7" progId="Word.Document.8"><p:embed/></p:oleObj>'
		const bytes = buildPptx({
			slides: [
				{ shapes: box("one") },
				{
					shapes: frame(5, "http://schemas.openxmlformats.org/presentationml/2006/ole", object),
					rels: [
						["rId7", "oleObject", "../embeddings/doc1.doc"],
						["rId8", "vmlDrawing", "../drawings/vmlDrawing1.vml"]
					]
				}
			],
			parts: {
				[VML]: { data: vml, type: "application/vnd.openxmlformats-officedocument.vmlDrawing" },
				[VML_RELS]: { data: rels }
			}
		})
		const d = await driveSession(bytes, "pptx")
		const parts = pptxParts(d.session.deck)

		if (parts === undefined) throw new Error("no parts")

		return {
			fail: (part: string) => failEntry(d.session.package.source, parts.opc.entry(part)),
			preview: async () => {
				const shape = (await parts.slide(slideRefAt(d, 1))).shapes[0]

				return shape?.frame?.kind === "ole" ? (shape.frame.preview ?? "none") : undefined
			}
		}
	}

	it.each([VML, VML_RELS])("has it once the failed read of %s is made again", async part => {
		const { fail, preview } = await session()
		const link = fail(part)

		await expect(preview()).rejects.toThrow("range read timed out")

		link.stop()

		expect(await preview()).toBe("/ppt/media/image1.emf")
	})

	it("goes without it when the drawing or its relationships are damaged", async () => {
		expect(await (await session("<xml")).preview()).toBe("none")
		expect(await (await session(drawing, "<Other/>")).preview()).toBe("none")
	})
})

describe("a deck's table styles", () => {
	const STYLE = "{11111111-2222-3333-4444-555555555555}"
	const styles =
		`<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="${STYLE}"><a:tblStyle styleId="${STYLE}" styleName="Test">` +
		'<a:wholeTbl><a:tcStyle><a:tcBdr/><a:fill><a:solidFill><a:srgbClr val="12AB34"/></a:solidFill></a:fill></a:tcStyle></a:wholeTbl></a:tblStyle></a:tblStyleLst>'
	const table =
		`<a:tbl><a:tblPr><a:tableStyleId>${STYLE}</a:tableStyleId></a:tblPr><a:tblGrid><a:gridCol w="3000000"/></a:tblGrid>` +
		'<a:tr h="500000"><a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl>'
	const bytes = buildPptx({
		slides: [{ shapes: box("one") + frame(9, "http://schemas.openxmlformats.org/drawingml/2006/table", table) }],
		presentationRels: [["rIdTs", "tableStyles", "tableStyles.xml"]],
		parts: { [TABLE_STYLES]: { data: styles, type: "application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml" } }
	})
	const styled = async (context: Awaited<ReturnType<typeof openDeck>>): Promise<boolean> => {
		const ref = context.session.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const { layers } = await renderSlideFor(context, ref)
		const paints = layers.flatMap(layer => layer.drawing?.paints ?? [])

		return paints.some(paint => paint.kind === "solid" && rgbaHex(paint.color) === "12AB34")
	}

	it("draw once the read that failed is made again", async () => {
		installTestRealm()

		const context = await openDeck(bytes)
		const link = failEntry(context.session.package.source, context.session.package.archive?.get(TABLE_STYLES))

		await expect(styled(context)).rejects.toThrow("range read timed out")

		link.stop()

		expect(await styled(context)).toBe(true)
	})

	it("are in every slide rendered while they are read", async () => {
		installTestRealm()

		const context = await openDeck(bytes)

		expect(await Promise.all([styled(context), styled(context)])).toEqual([true, true])
	})

	it("leave the deck its slides when their part is damaged", async () => {
		installTestRealm()

		const damaged = bytes.slice()
		const entry = (await openDeck(bytes)).session.package.archive?.get(TABLE_STYLES)

		if (entry === undefined) throw new Error("no table styles")

		damaged.fill(
			0xff,
			entry.localHeaderOffset + 30 + entry.name.length,
			entry.localHeaderOffset + 30 + entry.name.length + entry.compressedSize
		)

		const context = await openDeck(damaged)

		expect(await styled(context)).toBe(false)
		expect(await styled(context)).toBe(false)
	})
})
