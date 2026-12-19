import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { parsePageRanges, pageRangesPages } from "../core/pdfedit/pageRanges"
import { PdfWriteError, PdfWriter } from "../core/pdfwrite"

async function bytesOf(writer: PdfWriter): Promise<Uint8Array> {
	const output = await writer.finish()
	const chunks: Uint8Array[] = []

	for (const part of output.parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return Buffer.concat(chunks)
}

function indicesOf(text: string, pageCount: number): number[] {
	const parsed = parsePageRanges(text, pageCount)

	if (!parsed.ok) throw new Error(`not a page range: ${text}`)

	return [...pageRangesPages(parsed.ranges)].map(page => page - 1)
}

// A document of `total` pages, each `100 + index` px tall, painted as a caller honouring the page set does: every
// page's links, destinations and bookmarks are declared, only the pages written are painted.
async function exportPages(total: number, pages: readonly number[] | undefined): Promise<{ bytes: Uint8Array; links: boolean[] }> {
	const writer = await PdfWriter.create({ deterministic: true, deflate: null, ...(pages === undefined ? {} : { pages }) })
	const links: boolean[] = []

	// By name, before the name is declared.
	writer.outline("Last by name", 1, `page-${String(total - 1)}`)

	for (let index = 0; index < total; index++) {
		writer.destination(`page-${String(index)}`, { page: index, y: 10 })
		writer.outline(`Page ${String(index + 1)}`, 1, { page: index, y: 10 })
	}

	writer.outline("First by name", 1, "page-0")
	writer.outline("Fifth by name", 1, "page-4")
	writer.outline("Nowhere", 1, "missing")

	for (let index = 0; index < total; index++) {
		if (!writer.includesPage(index)) continue

		const page = writer.beginPage(100, 100 + index)

		// To the first, last and second-to-last page of the document, and by name to the next one.
		links.push(page.link([0, 0, 10, 10], { page: 0 }))
		links.push(page.link([0, 20, 10, 10], { page: total - 1 }))
		links.push(page.link([0, 30, 10, 10], { page: total - 2 }))
		page.link([0, 40, 10, 10], { dest: `page-${String(index + 1)}` })
		await writer.endPage(page)
	}

	return { bytes: await bytesOf(writer), links }
}

async function open(bytes: Uint8Array): Promise<pdfjs.PDFDocumentProxy> {
	return pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise
}

// The 0-based page a destination (a name or an explicit array) goes to; null for none.
async function pageOf(doc: pdfjs.PDFDocumentProxy, dest: unknown): Promise<number | null> {
	const explicit: unknown = typeof dest === "string" ? await doc.getDestination(dest) : dest
	const ref: unknown = Array.isArray(explicit) ? explicit[0] : undefined

	return ref !== null && typeof ref === "object" ? doc.getPageIndex(ref as { num: number; gen: number }) : null
}

describe("PDF writer page set", () => {
	it("writes only the pages a range keeps, with links and bookmarks remapped and those to pages left out dropped", async () => {
		const { bytes, links } = await exportPages(6, indicesOf("2-3, 5", 6))
		const doc = await open(bytes)

		expect(doc.numPages).toBe(3)

		const heights: number[] = []

		for (let number = 1; number <= doc.numPages; number++) heights.push((await doc.getPage(number)).view[3] ?? 0)

		// Document pages 2, 3 and 5 (101, 102 and 104 px tall, at 0.75 pt per px).
		expect(heights).toEqual([75.75, 76.5, 78])
		// Document pages 1 and 6 are left out: no link goes to them; the one to page 5 is written.
		expect(links).toEqual([false, false, true, false, false, true, false, false, true])

		// Bookmarks to pages left out, by position or by name, are dropped; the rest go to the written pages, and
		// one to a name never declared has no destination.
		const outline = await doc.getOutline()

		expect(outline.map(item => item.title)).toEqual(["Page 2", "Page 3", "Page 5", "Fifth by name", "Nowhere"])
		expect(await Promise.all(outline.map(item => pageOf(doc, item.dest)))).toEqual([0, 1, 2, 2, null])

		// Named destinations resolve to the written pages; those on pages left out are gone.
		expect(await Promise.all(["page-0", "page-1", "page-2", "page-3", "page-4", "page-5"].map(name => pageOf(doc, name)))).toEqual([
			null,
			0,
			1,
			null,
			2,
			null
		])

		// Each page's explicit link to document page 5 goes to written page 3; page 2's link by name to page 3
		// resolves, those of pages 3 and 5 by names declared on pages 4 and 6 (left out) are refused.
		const annotations = await Promise.all([1, 2, 3].map(async number => (await doc.getPage(number)).getAnnotations()))

		expect(
			await Promise.all(annotations.map(list => Promise.all(list.map(annotation => pageOf(doc, annotation.dest ?? null)))))
		).toEqual([[2, 1], [2], [2]])
	})

	it("refuses a link by a name declared on a page left out, and keeps one by a name declared later", async () => {
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, pages: [0] })

		writer.destination("gone", { page: 1 })

		const page = writer.beginPage(100, 100)

		expect(page.link([0, 0, 10, 10], { dest: "gone" })).toBe(false)
		expect(page.link([0, 10, 10, 10], { uri: "#gone" })).toBe(false)
		expect(page.link([0, 20, 10, 10], { dest: "kept" })).toBe(true)
		await writer.endPage(page)
		writer.destination("kept", { page: 0 })

		const doc = await open(await bytesOf(writer))
		const annotations = await (await doc.getPage(1)).getAnnotations()

		expect(await Promise.all(annotations.map(annotation => pageOf(doc, annotation.dest ?? null)))).toEqual([0])
	})

	it("moves the kept children of a bookmark left out to its place in the outline", async () => {
		// Pages 0 and 4 of 5 are written.
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, pages: [0, 4] })

		writer.destination("chapter-3", { page: 2 })
		writer.outline("Chapter 1", 1, { page: 0 })
		writer.outline("1.1", 2, { page: 0 })
		writer.outline("Chapter 2", 1, { page: 3 })
		writer.outline("2.1", 2, { page: 4 })
		writer.outline("2.1.1", 3, { page: 4 })
		writer.outline("2.2", 2, { page: 3 })
		writer.outline("2.2.1", 3, { page: 4 })
		writer.outline("Chapter 3", 1, "chapter-3")
		writer.outline("3.1", 2, { page: 4 })
		writer.outline("Chapter 4", 1, { page: 4 })

		for (const index of [0, 4]) await writer.endPage(writer.beginPage(100, 100 + index))

		interface Entry {
			readonly title: string
			readonly items: readonly Entry[]
		}

		const shape = (items: readonly Entry[]): unknown[] =>
			items.map(item => (item.items.length === 0 ? item.title : [item.title, shape(item.items)]))

		const doc = await open(await bytesOf(writer))

		expect(shape(await doc.getOutline())).toEqual([["Chapter 1", ["1.1"]], ["2.1", ["2.1.1"]], "2.2.1", "3.1", "Chapter 4"])
	})

	it("writes every page and link without a page set", async () => {
		const { bytes, links } = await exportPages(3, undefined)
		const doc = await open(bytes)

		expect(doc.numPages).toBe(3)
		expect(links.every(Boolean)).toBe(true)
		// Every bookmark is kept, "Fifth by name" and "Nowhere" without a destination.
		expect((await doc.getOutline()).map(item => item.title)).toEqual([
			"Last by name",
			"Page 1",
			"Page 2",
			"Page 3",
			"First by name",
			"Fifth by name",
			"Nowhere"
		])
	})

	it("refuses a page set that is empty, unordered or repeats a page, and more or fewer pages than it holds", async () => {
		for (const pages of [[], [2, 1], [1, 1], [-1], [0.5]]) {
			await expect(PdfWriter.create({ pages })).rejects.toBeInstanceOf(PdfWriteError)
		}

		const writer = await PdfWriter.create({ deterministic: true, deflate: null, pages: [3] })

		await writer.endPage(writer.beginPage(100, 100))
		expect(() => writer.beginPage(100, 100)).toThrow(PdfWriteError)

		const short = await PdfWriter.create({ deterministic: true, deflate: null, pages: [0, 7] })

		short.outline("Past the end", 1, { page: 7, y: 10 })
		await short.endPage(short.beginPage(100, 100))
		await expect(short.finish()).rejects.toBeInstanceOf(PdfWriteError)
	})
})
