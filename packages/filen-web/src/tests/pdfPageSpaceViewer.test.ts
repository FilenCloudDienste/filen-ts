import { describe, expect, it } from "vitest"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { pageLayerStyle, pageSpace, viewerAnnotationInfos } from "@/features/pdf/annotations/pageSpace.logic"

// Page space over pdf.js's own viewports and annotation data: a page's /UserUnit, and text only a rich text entry holds.

const close = (actual: readonly number[], expected: readonly number[]): void => {
	expect(actual).toHaveLength(expected.length)
	actual.forEach((value, index) => {
		expect(value).toBeCloseTo(expected[index] ?? NaN, 6)
	})
}

// A one-page document (600 × 800 user space units) as pdf.js reads it. `more`: further objects, from 5 on.
async function pageOf(page: string, annotation: string, more: readonly string[] = []): Promise<pdfjs.PDFPageProxy> {
	const objects = [
		"<</Type/Catalog/Pages 2 0 R>>",
		"<</Type/Pages/Kids[3 0 R]/Count 1>>",
		`<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Annots[4 0 R]${page}>>`,
		`<</Type/Annot/F 4${annotation}>>`,
		...more
	]
	let source = "%PDF-1.7\n"
	const offsets = objects.map((object, index) => {
		const offset = source.length

		source += `${String(index + 1)} 0 obj\n${object}\nendobj\n`

		return `${String(offset).padStart(10, "0")} 00000 n \n`
	})

	source += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${offsets.join("")}trailer<</Size ${String(objects.length + 1)}/Root 1 0 R>>\nstartxref\n${String(source.length)}\n%%EOF`

	return (await pdfjs.getDocument({ data: new TextEncoder().encode(source), verbosity: 0 }).promise).getPage(1)
}

describe("page space over pdf.js's viewport", () => {
	it("counts a page's /UserUnit in, as MuPDF's page space does", async () => {
		const page = await pageOf("/UserUnit 2", "/Subtype/Square/Rect[50 700 100 750]")
		const space = pageSpace(page.getViewport({ scale: 1.5 }), page.rotate)

		close(space.box, [0, 0, 1200, 1600])
		expect(space.scale).toBe(1.5)
		expect(pageLayerStyle(space)).toMatchObject({ width: "1800px", height: "2400px", left: "0px", top: "0px" })
		close(space.toPage(300, 150), [200, 100])
		close(space.toView(200, 100), [300, 150])
		close(viewerAnnotationInfos(await page.getAnnotations(), 0, space)[0]?.rect ?? [], [100, 100, 200, 200])
	})

	it("counts it in on a page with its own /Rotate, seen turned further", async () => {
		const page = await pageOf("/UserUnit 2/Rotate 90", "/Subtype/Square/Rect[50 700 100 750]")
		const space = pageSpace(page.getViewport({ scale: 1, rotation: 180 }), page.rotate)

		close(space.box, [0, 0, 1600, 1200])
		expect(space.rotation).toBe(90)
		expect(pageLayerStyle(space)).toMatchObject({ width: "1600px", height: "1200px", left: "-200px", top: "200px" })
		// The page's top left is the view's top right once turned clockwise.
		close(space.toPage(1200, 0), [0, 0])
		close(space.toView(200, 100), [1100, 200])
		close(viewerAnnotationInfos(await page.getAnnotations(), 0, space)[0]?.rect ?? [], [1400, 100, 1500, 200])
	})
})

describe("the viewer's redaction marks", () => {
	it("are selected but never moved, as pdf.js reports no quads that tell a mark over text", async () => {
		const page = await pageOf("", "/Subtype/Redact/Rect[50 700 100 750]")
		const space = pageSpace(page.getViewport({ scale: 1 }), page.rotate)

		expect(viewerAnnotationInfos(await page.getAnnotations(), 0, space)).toMatchObject([{ id: 4, type: "Redact", geometry: null }])
	})
})

describe("the viewer's text boxes", () => {
	const infoOf = async (entries: string, more?: readonly string[]) => {
		const page = await pageOf(
			"",
			`/Subtype/FreeText/Rect[50 700 100 750]${entries.includes("/Contents") ? "" : "/Contents(x)"}${entries}`,
			more
		)

		return viewerAnnotationInfos(await page.getAnnotations(), 0, pageSpace(page.getViewport({ scale: 1 }), page.rotate))[0]
	}

	it("carry their text's colour, size and face, and their background", async () => {
		const red = await infoOf("/DA(1 0 0 rg /TiRo 24 Tf)")

		expect(red).toMatchObject({ color: [1, 0, 0], interiorColor: null, size: 24, font: "TiRo" })
		expect(red).not.toHaveProperty("align")
		expect(await infoOf("/DA(0 g /Other 12 Tf)/C[0 0 1]")).toMatchObject({ color: [0, 0, 0], interiorColor: [0, 0, 1], size: 12 })
		expect(await infoOf("/DA(0 g /Other 12 Tf)")).not.toHaveProperty("font")
	})

	it("name no size or colour where the appearance draws the text in a form of its own, which pdf.js does not read", async () => {
		const stream = (dict: string, content: string): string =>
			`<</Type/XObject/Subtype/Form/BBox[0 0 50 50]${dict}/Length ${String(content.length)}>>\nstream\n${content}\nendstream`
		const laidOut = [stream("/Resources<</XObject<</FoTx 6 0 R>>>>", "q /FoTx Do Q"), stream("", "BT ET")]

		for (const [entries, font] of [
			["/DA(1 0 0 rg /FoCarlito 24 Tf)/AP<</N 5 0 R>>", "Carlito"],
			["/Contents<FEFF041F0440>/DA(1 0 0 rg /Helv 24 Tf)/AP<</N 5 0 R>>", "Helv"]
		] as const) {
			const info = await infoOf(entries, laidOut)

			expect(info).toMatchObject({ color: null, font })
			expect(info).not.toHaveProperty("size")
		}

		// A standard face's own appearance holds its text.
		const own = [stream("", "BT 1 0 0 rg /Helv 24 Tf (x) Tj ET")]

		expect(await infoOf("/DA(0 g /Helv 12 Tf)/AP<</N 5 0 R>>", own)).toMatchObject({ color: [1, 0, 0], size: 24 })
	})

	it("tell a callout, whose rect takes in its leader", async () => {
		expect(await infoOf("/DA(0 g /Helv 12 Tf)/IT/FreeTextCallout")).toMatchObject({ withLeader: true })
		expect(await infoOf("/DA(0 g /Helv 12 Tf)")).not.toHaveProperty("withLeader")
	})
})

describe("the viewer's annotation text", () => {
	const RICH = '/RC(<body xmlns="http://www.w3.org/1999/xhtml"><p>Bold <b>red</b></p><p>blue</p></body>)'

	const textOf = async (entries: string): Promise<string | undefined> => {
		const page = await pageOf("", `/Subtype/FreeText/Rect[50 700 100 750]/DA(0 g /Helv 12 Tf)${entries}`)

		return viewerAnnotationInfos(await page.getAnnotations(), 0, pageSpace(page.getViewport({ scale: 1 }), page.rotate))[0]?.text
	}

	it("falls back to the rich text when /Contents is empty, as the editor does", async () => {
		expect(await textOf(RICH)).toBe("Bold red\nblue")
		expect(await textOf(`/Contents()${RICH}`)).toBe("Bold red\nblue")
		expect(await textOf(`/Contents(Plain)${RICH}`)).toBe("Plain")
		expect(await textOf("")).toBe("")
	})
})
