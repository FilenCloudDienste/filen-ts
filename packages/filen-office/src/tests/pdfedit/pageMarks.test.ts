import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { layoutPageMarks } from "../../core/pdfedit/pageMarkLayout"
import {
	batesNumber,
	expandMarkText,
	pageMarkTexts,
	parsePageMarks,
	placeMarkLines,
	type PdfBatesSpec,
	type PdfHeaderFooterSpec,
	type PdfMarkStyle,
	type PdfWatermarkSpec
} from "../../core/pdfedit/pageMarks"
import { PdfEngineError } from "../../dom/pdfedit/client"
import { graftOverlayPages, PdfOverlayError } from "../../dom/pdfedit/overlay"
import { nodeFontAssets } from "../sheetPdfFixtures"
import { budget } from "../timing"
import { startEngine, stopEngines } from "./harness"
import { LATIN_CONTENT, makeDocument, pageChars, pageString, reopen, save, SECOND } from "./textEditFixtures"

afterEach(stopEngines)

const TIMEOUT = budget(60_000)

const STYLE: PdfMarkStyle = { face: "sans", bold: false, size: 10, color: 0x333333, opacity: 1 }

const FOOTER: PdfHeaderFooterSpec = {
	kind: "headerFooter",
	slots: { bottomCenter: "Page {page} of {pages}", topRight: "Draft" },
	firstNumber: 1,
	margin: { x: 36, y: 36 },
	style: STYLE
}

const BATES: PdfBatesSpec = {
	kind: "bates",
	prefix: "ABC",
	suffix: "",
	start: 1,
	digits: 6,
	slot: "bottomRight",
	margin: { x: 36, y: 36 },
	style: STYLE
}

const WATERMARK: PdfWatermarkSpec = {
	kind: "watermark",
	text: "CONFIDENTIAL",
	angle: 45,
	style: { ...STYLE, size: 60, color: 0xff0000, opacity: 0.3 }
}

function displaySize(document: mupdf.PDFDocument, index: number): { width: number; height: number } {
	const page = document.loadPage(index)
	const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = page.getBounds()

	page.destroy()

	return { width: x1 - x0, height: y1 - y0 }
}

// The characters of `text` on a page, where it first occurs.
function charsOf(document: mupdf.PDFDocument, index: number, text: string) {
	const chars = pageChars(document, index)
	const string = chars.map(char => char.c).join("")
	const at = string.indexOf(text)

	if (at === -1) throw new Error(`"${text}" is not on page ${String(index + 1)}: ${string}`)

	return chars.slice(at, at + text.length)
}

describe("page mark specs", () => {
	it("number Bates pages with padding, prefix and suffix", () => {
		expect(batesNumber(BATES, 0)).toBe("ABC000001")
		expect(batesNumber({ ...BATES, suffix: "-X", start: 998 }, 3)).toBe("ABC001001-X")
		// A number wider than the padding is kept whole.
		expect(batesNumber({ ...BATES, digits: 2, start: 99 }, 1)).toBe("ABC100")
	})

	it("expand page tokens from the first number over the marked pages", () => {
		expect(expandMarkText("Page {page} of {pages}", 1, 0, 3)).toBe("Page 1 of 3")
		expect(expandMarkText("{page}/{pages} {other}", 5, 2, 4)).toBe("7/8 {other}")
		expect(pageMarkTexts(FOOTER, 1, 3)).toEqual([
			{ slot: "topRight", text: "Draft" },
			{ slot: "bottomCenter", text: "Page 2 of 3" }
		])
		expect(pageMarkTexts(WATERMARK, 0, 1)).toEqual([{ slot: "center", text: "CONFIDENTIAL" }])
	})

	it("accept well-formed specs and refuse malformed or empty ones", () => {
		expect(parsePageMarks(structuredClone(FOOTER))).toEqual(FOOTER)
		expect(parsePageMarks(structuredClone(BATES))).toEqual(BATES)
		expect(parsePageMarks(structuredClone(WATERMARK))).toEqual(WATERMARK)
		// Blank slots are dropped; a header with none left draws nothing.
		expect(parsePageMarks({ ...FOOTER, slots: { topLeft: "  ", bottomLeft: "x" } })).toMatchObject({ slots: { bottomLeft: "x" } })
		expect(parsePageMarks({ ...FOOTER, slots: { topLeft: " " } })).toBeNull()
		expect(parsePageMarks({ ...FOOTER, slots: { middle: "x" } })).toBeNull()
		expect(parsePageMarks({ ...WATERMARK, text: "" })).toBeNull()
		expect(parsePageMarks({ ...WATERMARK, style: { ...STYLE, opacity: 2 } })).toBeNull()
		expect(parsePageMarks({ ...WATERMARK, style: { ...STYLE, size: 0 } })).toBeNull()
		expect(parsePageMarks({ ...WATERMARK, style: { ...STYLE, face: "Comic" } })).toBeNull()
		expect(parsePageMarks({ ...BATES, digits: 0 })).toBeNull()
		expect(parsePageMarks({ ...BATES, start: 1.5 })).toBeNull()
		expect(parsePageMarks({ ...BATES, slot: "center" })).toBeNull()
		expect(parsePageMarks({ ...BATES, margin: { x: -1, y: 0 } })).toBeNull()
		expect(parsePageMarks({ ...BATES, kind: "stamp" })).toBeNull()
		expect(parsePageMarks(null)).toBeNull()
	})

	it("place header lines from the top margin, footer lines up from the bottom one, aligned in their slot", () => {
		const page = { width: 600, height: 800 }
		const margin = { x: 30, y: 20 }

		expect(placeMarkLines("topLeft", [100], page, 10, margin)).toEqual([{ origin: [30, 28], direction: [1, 0] }])
		expect(placeMarkLines("topRight", [100], page, 10, margin)[0]?.origin).toEqual([470, 28])
		expect(placeMarkLines("bottomCenter", [100, 50], page, 10, margin).map(line => line.origin)).toEqual([
			[250, 766],
			[275, 778]
		])
	})

	it("centre a watermark on the page and turn it about the centre", () => {
		const page = { width: 600, height: 800 }
		const [flat] = placeMarkLines("center", [200], page, 50, { x: 0, y: 0 }, 0)
		const [upright] = placeMarkLines("center", [200], page, 50, { x: 0, y: 0 }, 90)

		expect(flat?.origin[0]).toBeCloseTo(200, 6)
		expect(flat?.origin[1]).toBeCloseTo(417.5, 6)
		// Rising up the page: the baseline runs towards smaller y, starting below the centre.
		expect(upright?.direction[0]).toBeCloseTo(0, 6)
		expect(upright?.direction[1]).toBeCloseTo(-1, 6)
		expect(upright?.origin[0]).toBeCloseTo(317.5, 6)
		expect(upright?.origin[1]).toBeCloseTo(500, 6)
	})
})

describe("page marks on pages", () => {
	it(
		"draws numbered footers where they belong on plain and turned pages, embedding the face once, as pagination artifacts",
		async () => {
			const document = makeDocument({
				pages: [
					{ content: LATIN_CONTENT },
					{ content: LATIN_CONTENT, mediaBox: [0, 0, 600, 800], cropBox: [50, 100, 550, 700], rotate: 90 },
					{ content: LATIN_CONTENT }
				]
			})
			const targets = [0, 1, 2]
			const sizes = targets.map(index => displaySize(document, index))
			const layout = await layoutPageMarks({ pages: sizes, spec: FOOTER, assets: nodeFontAssets })

			expect(layout.missing).toBe(0)

			graftOverlayPages(mupdf, document, targets, layout.bytes, {})

			const saved = reopen(save(document))

			for (const index of targets) {
				const size = sizes[index] ?? { width: 0, height: 0 }
				const footer = charsOf(saved, index, `Page ${String(index + 1)} of 3`)
				const first = footer[0]
				const last = footer[footer.length - 1]

				// Centred, its baseline 36 pt + the descent above the bottom of the page as it shows.
				expect(Math.abs((first?.x ?? 0) + ((last?.quad[2] ?? 0) - (first?.x ?? 0)) / 2 - size.width / 2)).toBeLessThan(2)
				expect(first?.y).toBeCloseTo(size.height - 36 - 2, 0)
				expect(pageString(saved, index)).toContain("Draft")
				// The page's own text is still there.
				expect(pageString(saved, index)).toContain(SECOND)
			}

			// The overlays share one embedded face.
			const fontOf = (index: number): number => {
				const xobjects = saved.loadPage(index).getObject().get("Resources").get("XObject")
				let number = -1

				xobjects.forEach(value => {
					value
						.resolve()
						.get("Resources")
						.get("Font")
						.forEach(font => {
							number = font.asIndirect()
						})
				})

				return number
			}

			expect(fontOf(0)).toBeGreaterThan(0)
			expect(fontOf(1)).toBe(fontOf(0))
			expect(fontOf(2)).toBe(fontOf(0))

			const contents = saved.loadPage(0).getObject().get("Contents")
			const tail = contents
				.get(contents.length - 1)
				.readStream()
				.asString()

			expect(tail).toMatch(/\/Artifact <<\/Type \/Pagination>> BDC q \/FoOv\d+ Do Q EMC/u)
			saved.destroy()
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"refuses an overlay whose pages do not fit the pages, changing nothing",
		async () => {
			const document = makeDocument({ pages: [{ content: LATIN_CONTENT }, { content: LATIN_CONTENT, mediaBox: [0, 0, 300, 300] }] })
			const layout = await layoutPageMarks({ pages: [displaySize(document, 0)], spec: BATES, assets: nodeFontAssets })
			const before = pageString(document, 1)

			expect(() => {
				graftOverlayPages(mupdf, document, [1], layout.bytes)
			}).toThrow(PdfOverlayError)
			expect(() => {
				graftOverlayPages(mupdf, document, [0, 1], layout.bytes)
			}).toThrow(PdfOverlayError)
			expect(pageString(document, 1)).toBe(before)
			expect(document.loadPage(1).getObject().get("Resources").get("XObject").isNull()).toBe(true)
			document.destroy()
		},
		TIMEOUT
	)
})

describe("page marks in the engine", () => {
	it(
		"lays out and adds Bates numbers and a watermark as single undoable steps",
		async () => {
			const bytes = save(
				makeDocument({ pages: [{ content: LATIN_CONTENT }, { content: LATIN_CONTENT }, { content: LATIN_CONTENT }] })
			)
			const engine = startEngine(bytes)

			await engine.open()

			const { bytes: overlay, missing } = await engine.client.call("marksPrepare", { pages: [0, 2], spec: BATES })
			let result = await engine.client.call("dispatch", { command: "pageMarks.add", args: { pages: [0, 2], overlay, kind: "bates" } })

			expect(missing).toBe(false)
			expect(result.pages).toEqual([0, 2])
			expect(result.state).toMatchObject({ dirty: true, canUndo: true, undoLabel: "pageMarks.add" })

			const text = async (page: number): Promise<string> =>
				(await engine.client.call("text", { page })).lines.map(line => line.str).join("\n")

			expect(await text(0)).toContain("ABC000001")
			expect(await text(1)).not.toContain("ABC")
			expect(await text(2)).toContain("ABC000002")

			const watermark = await engine.client.call("marksPrepare", { pages: [1], spec: WATERMARK })

			await engine.client.call("dispatch", {
				command: "pageMarks.add",
				args: { pages: [1], overlay: watermark.bytes, kind: "watermark" }
			})
			expect(await text(1)).toContain("CONFIDENTIAL")

			await engine.client.call("undo", {})
			expect(await text(1)).not.toContain("CONFIDENTIAL")
			result = await engine.client.call("undo", {})
			expect(result.state.canUndo).toBe(false)
			expect(await text(0)).not.toContain("ABC")

			// An overlay with more pages than it is given, a malformed spec, a page the document lacks.
			const failure = async (call: Promise<unknown>): Promise<string> => {
				try {
					await call
				} catch (error) {
					if (error instanceof PdfEngineError) return error.failure

					throw error
				}

				return "none"
			}

			expect(
				await failure(engine.client.call("dispatch", { command: "pageMarks.add", args: { pages: [0], overlay, kind: "bates" } }))
			).toBe("badRequest")
			expect(await failure(engine.client.call("marksPrepare", { pages: [0], spec: { ...BATES, digits: 0 } }))).toBe("badRequest")
			expect(await failure(engine.client.call("marksPrepare", { pages: [7], spec: BATES }))).toBe("badRequest")
			expect((await engine.client.call("state", {})).canUndo).toBe(false)
		},
		TIMEOUT
	)
})
