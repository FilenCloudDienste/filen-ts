import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { describe, expect, it, vi } from "vitest"
import { DocxEngine, type DocxEngineServices, type DocxWorkerLike } from "../dom/docx/index"
import { exportDocxPdf, serveDocxPdfWorker } from "../dom/docx/pdf"
import { docxPdfSnapshot, exportDocxPdfInWorker } from "../dom/docx/pdfClient"
import { writeDocxPdf } from "../core/docx/pdf/write"
import { bytesSource } from "../core/opc/index"
import { buildDocx } from "./docxSynthetic"
import { pdfAssets } from "./docxPdfFixtures"
import { encodePng, latin1, ScalingDecoder } from "./pdfWriteFixtures"
import { pdfBytes } from "./sheetPdfFixtures"
import { engineServices } from "./engineFixtures"

// PDF export reads a document's pictures as the painter reaches their pages, and lets each go after the last page
// drawing it, rather than holding every picture of the document before the first page is written.

const PICTURE = "http://schemas.openxmlformats.org/drawingml/2006/picture"
const BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
const FIRST = "word/media/image1.png"
const SECOND = "word/media/image2.png"

function picture(id: number, rel: string): string {
	return (
		`<w:p><w:r><w:drawing><wp:inline><wp:extent cx="476250" cy="476250"/><wp:docPr id="${String(id)}" name="d${String(id)}"/>` +
		`<a:graphic><a:graphicData uri="${PICTURE}"><pic:pic><pic:nvPicPr><pic:cNvPr id="${String(id)}" name="p"/><pic:cNvPicPr/></pic:nvPicPr>` +
		`<pic:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/>` +
		'<a:ext cx="476250" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
	)
}

function image(red: number): Uint8Array {
	return encodePng({ width: 2, height: 2, colorType: 2, pixel: () => [red, 0, 0] })
}

// Pages 1 to 3: the first picture on pages 1 and 2, the second on page 3.
function picturesDocx(): Uint8Array {
	return buildDocx({
		body: picture(1, "rIdA") + BREAK + picture(2, "rIdA") + BREAK + picture(3, "rIdB"),
		relationships: [
			{ id: "rIdA", type: "image", target: "media/image1.png" },
			{ id: "rIdB", type: "image", target: "media/image2.png" }
		],
		parts: [
			{ name: FIRST, data: image(200) },
			{ name: SECOND, data: image(100) }
		]
	})
}

function services(): DocxEngineServices {
	return engineServices({ yield: () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs: 8 })
}

async function laidOut(): Promise<DocxEngine> {
	const engine = new DocxEngine(bytesSource(picturesDocx()), services(), () => undefined, { retain: true, view: "final" })

	await engine.run()

	return engine
}

// The page and the worker on one realm: each side's posts reach the other a turn later.
function channel(posted: unknown[]): () => DocxWorkerLike {
	return () => {
		let toPage: ((data: unknown) => void) | undefined
		let toWorker: ((data: unknown) => void) | undefined

		serveDocxPdfWorker(
			{
				post: message => {
					posted.push(message)
					setTimeout(() => toPage?.(message), 0)
				},
				listen: onMessage => {
					toWorker = onMessage
				}
			},
			() => services(),
			pdfAssets
		)

		return {
			post: message => setTimeout(() => toWorker?.(message), 0),
			listen: onMessage => {
				toPage = onMessage
			},
			terminate: () => {
				toPage = undefined
			}
		}
	}
}

describe("PDF export pictures", () => {
	it("plans each picture from the first to the last page drawing it, holding none in the snapshot", async () => {
		const engine = await laidOut()
		const live = engine.pdfSource()

		expect(live).toBeDefined()

		if (live === undefined) return

		const document = await docxPdfSnapshot(live, { title: "Pictures" })

		engine.close()

		expect(document.pages.length).toBe(3)
		expect(document.media.size).toBe(0)
		expect([...(document.mediaPages ?? [])]).toEqual([
			[FIRST, [0, 1]],
			[SECOND, [2, 2]]
		])
	})

	it("reads a picture once, just before the first page drawing it, and lets it go after its last page", async () => {
		const engine = await laidOut()
		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const snapshot = await docxPdfSnapshot(live, { title: "Pictures" })
		const events: string[] = []
		const result = await writeDocxPdf(
			{
				...snapshot,
				readMedia: async part => {
					events.push(`read ${part}`)

					return (await snapshot.readMedia?.(part)) ?? null
				}
			},
			{ assets: pdfAssets, deterministic: true, onProgress: done => events.push(`page ${String(done)}`) }
		)

		engine.close()

		expect(events).toEqual([`read ${FIRST}`, "page 1", "page 2", `read ${SECOND}`, "page 3"])
		expect(result.report.refused.get("image")).toBeUndefined()
	})

	it("writes only the pages of a page set, reading a picture before the first of them that draws it", async () => {
		const engine = await laidOut()
		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const snapshot = await docxPdfSnapshot(live, { title: "Pictures" })
		const events: string[] = []
		const write = async (pages: readonly number[]): Promise<void> => {
			const result = await writeDocxPdf(
				{
					...snapshot,
					readMedia: async part => {
						events.push(`read ${part}`)

						return (await snapshot.readMedia?.(part)) ?? null
					}
				},
				{
					assets: pdfAssets,
					deterministic: true,
					pages,
					onProgress: (done, total) => events.push(`page ${String(done)}/${String(total)}`)
				}
			)

			expect(result.report.refused.get("image")).toBeUndefined()
		}

		// The first picture's first page is left out: it is read for page 2. The second picture is on no page written.
		await write([1])
		expect(events).toEqual([`read ${FIRST}`, "page 1/1"])

		events.length = 0
		await write([0, 2])
		expect(events).toEqual([`read ${FIRST}`, "page 1/2", `read ${SECOND}`, "page 2/2"])

		engine.close()
	})

	it("lets a picture go after the last page its plan names", async () => {
		const engine = await laidOut()
		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const snapshot = await docxPdfSnapshot(live, { title: "Pictures" })
		const reads: string[] = []
		const write = async (firstLast: number): Promise<number | undefined> => {
			const result = await writeDocxPdf(
				{
					...snapshot,
					// The first picture planned as on pages 1 to `firstLast` + 1 (it is drawn on pages 1 and 2).
					mediaPages: new Map([
						[FIRST, [0, firstLast]],
						[SECOND, [2, 2]]
					]),
					readMedia: async part => {
						reads.push(part)

						return (await snapshot.readMedia?.(part)) ?? null
					}
				},
				{ assets: pdfAssets, deterministic: true }
			)

			return result.report.refused.get("image")
		}

		// Held to its last page, it is drawn on both; let go after page 1, page 2 has none to draw (and it is not
		// read again).
		expect(await write(1)).toBeUndefined()
		expect(await write(0)).toBe(1)
		expect(reads).toEqual([FIRST, SECOND, FIRST, SECOND])

		engine.close()
	})

	it("draws an editor's snapshot's pictures in the worker, read on the page's side as it asks, after the editor closed", async () => {
		const engine = await laidOut()
		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const document = await docxPdfSnapshot(live, { title: "Pictures", copy: true })

		// The export outlives the editor that gave the snapshot.
		engine.close()

		const posted: unknown[] = []
		const result = await exportDocxPdfInWorker(channel(posted), {
			input: { kind: "snapshot", document },
			options: { title: "Pictures" }
		})
		const asked = posted.flatMap(message => {
			const data = message as { type?: string; part?: string }

			return data.type === "media" && data.part !== undefined ? [data.part] : []
		})

		expect(asked).toEqual([FIRST, SECOND])
		expect(result.report.refused.find(([kind]) => kind === "image")).toBeUndefined()
	})

	it("exports the pages typed for a document laid out in the worker, and refuses a range past its last page", async () => {
		const progress: number[] = []
		const result = await exportDocxPdfInWorker(channel([]), {
			input: { kind: "bytes", bytes: picturesDocx() },
			options: { title: "Pictures", pages: [{ first: 3, last: Number.MAX_SAFE_INTEGER }] },
			onProgress: value => {
				if (value.phase === "pages") progress.push(value.total)
			}
		})

		expect(result.blob.size).toBeGreaterThan(0)
		expect(new Set(progress)).toEqual(new Set([1]))
		await expect(
			exportDocxPdfInWorker(channel([]), {
				input: { kind: "bytes", bytes: picturesDocx() },
				options: { title: "Pictures", pages: [{ first: 4, last: 9 }] }
			})
		).rejects.toMatchObject({ reason: "noPages" })
	})

	it("writes a large picture drawn small with the pixels its drawn size needs, not every pixel of its source", async () => {
		// 1200 × 900 opaque RGB drawn 50 px (476250 EMU) square: 157 pixels each way at 300 ppi.
		const large = encodePng({ width: 1200, height: 900, colorType: 2, pixel: (x, y) => [x & 255, y & 255, 9] })
		const docx = buildDocx({
			body: picture(1, "rIdA"),
			relationships: [{ id: "rIdA", type: "image", target: "media/image1.png" }],
			parts: [{ name: FIRST, data: large }]
		})
		const engine = new DocxEngine(bytesSource(docx), services(), () => undefined, { retain: true, view: "final" })

		await engine.run()

		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const snapshot = await docxPdfSnapshot(live, { title: "Picture" })
		const decoder = new ScalingDecoder()
		const result = await writeDocxPdf(snapshot, { assets: pdfAssets, deterministic: true, decoder })

		engine.close()

		expect(result.report.refused.get("image")).toBeUndefined()
		expect(decoder.targets).toEqual([{ width: 157, height: 157 }])

		const text = latin1(pdfBytes(result.parts))

		expect(text).toMatch(/\/Subtype \/Image[^>]*\/Height 157\b/)
		expect(text).not.toMatch(/\/Width 1200\b/)
	})

	it("reports a drawing whose shadow or effects the PDF leaves out", async () => {
		const glow = '<a:effectLst><a:glow rad="63500"><a:srgbClr val="FF0000"/></a:glow></a:effectLst></pic:spPr>'
		const bytes = buildDocx({
			body: picture(1, "rIdA").replace("</pic:spPr>", glow) + picture(2, "rIdA"),
			relationships: [{ id: "rIdA", type: "image", target: "media/image1.png" }],
			parts: [{ name: FIRST, data: image(200) }]
		})
		const engine = new DocxEngine(bytesSource(bytes), services(), () => undefined, { retain: true, view: "final" })

		await engine.run()

		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const snapshot = await docxPdfSnapshot(live, { title: "Effects" })
		const result = await writeDocxPdf(snapshot, { assets: pdfAssets, deterministic: true })

		engine.close()

		expect(result.report.refused.get("effects")).toBe(1)
	})

	it("closes the engine of a document given as bytes before the first page is painted, its picture and font still drawn", async () => {
		const officeDocument = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
		const bytes = buildDocx({
			body:
				'<w:p><w:r><w:rPr><w:rFonts w:ascii="Doc Font" w:hAnsi="Doc Font"/></w:rPr><w:t>Text</w:t></w:r></w:p>' +
				picture(1, "rIdA"),
			relationships: [
				{ id: "rIdA", type: "image", target: "media/image1.png" },
				{ id: "rIdF", type: "fontTable", target: "fontTable.xml" }
			],
			parts: [
				{ name: FIRST, data: image(200) },
				{
					name: "word/fontTable.xml",
					contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml",
					data:
						'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
						`xmlns:r="${officeDocument}"><w:font w:name="Doc Font"><w:embedRegular r:id="rIdE"/></w:font></w:fonts>`
				},
				{
					name: "word/_rels/fontTable.xml.rels",
					data:
						'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
						`<Relationship Id="rIdE" Type="${officeDocument}/font" Target="fonts/font1.ttf"/></Relationships>`
				},
				{
					name: "word/fonts/font1.ttf",
					data: new Uint8Array(
						gunzipSync(readFileSync(new URL("../../assets/fonts/arimo/Arimo-Regular.ttf.gz", import.meta.url)))
					)
				}
			]
		})
		const options = { title: "Closed", deterministic: true }

		// What the pages paint to while the engine is still open.
		const engine = new DocxEngine(bytesSource(bytes), services(), () => undefined, { retain: true, view: "final" })

		await engine.run()

		const live = engine.pdfSource()

		if (live === undefined) throw new Error("not laid out")

		const document = await docxPdfSnapshot(live, options)
		const open = await writeDocxPdf(document, { assets: pdfAssets, deterministic: true })

		engine.close()
		expect(document.faces.some(face => face.kind === "embedded")).toBe(true)
		expect(open.report.refused.get("image")).toBeUndefined()

		const close = vi.spyOn(DocxEngine.prototype, "close")

		try {
			const closed: number[] = []
			const result = await exportDocxPdf(bytes, services(), pdfAssets, {
				options,
				signal: { aborted: false },
				onProgress: phase => {
					if (phase === "pages") closed.push(close.mock.calls.length)
				}
			})
			const buffer = await (result.blob as unknown as Blob).arrayBuffer()

			expect(closed[0]).toBe(1)
			expect(Buffer.from(buffer).equals(Buffer.from(pdfBytes(open.parts)))).toBe(true)
		} finally {
			close.mockRestore()
		}
	})
})
