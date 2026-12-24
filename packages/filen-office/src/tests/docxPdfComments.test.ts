import { describe, expect, it, vi } from "vitest"
import { bytesSource } from "../core/opc/index"
import type { DocxEngineServices } from "../dom/docx/index"
import { inThreadEditingHost } from "../dom/docx/editing"
import { exportDocxPdf, paintDocxPdf } from "../dom/docx/pdf"
import { docxPdfSnapshot, type DocxPdfExportOptions } from "../dom/docx/pdfClient"
import { DocxEngine } from "../dom/docx/engine"
import { DOCX_MARKUP_FILTER_ALL, markupInfo, type DocxMarkupFilter, type DocxMarkupMode } from "../dom/docx/annotations"
import type { DocxPdfDocument } from "../core/docx/pdf/types"
import { buildDocx } from "./docxSynthetic"
import { openPdf, pageText, pdfAssets } from "./docxPdfFixtures"
import { engineServices } from "./engineFixtures"
import { inflatedStreams, latin1 } from "./pdfWriteFixtures"

const W15 = "http://schemas.microsoft.com/office/word/2012/wordml"

// A comment with a reply on "world", a second page with a comment of its own, and a tracked insertion and deletion.
const COMMENTED = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:commentRangeStart w:id="1"/><w:r><w:t>world</w:t></w:r>' +
		'<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r><w:r><w:commentReference w:id="2"/></w:r></w:p>' +
		'<w:p><w:ins w:id="10" w:author="Bob" w:date="2024-01-02T03:04:05Z"><w:r><w:t>Inserted</w:t></w:r></w:ins>' +
		'<w:r><w:t xml:space="preserve"> kept </w:t></w:r>' +
		'<w:del w:id="11" w:author="Carol" w:date="2024-01-02T03:04:05Z"><w:r><w:delText>Removed</w:delText></w:r></w:del></w:p>' +
		'<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:commentRangeStart w:id="3"/><w:r><w:t>Second page</w:t></w:r>' +
		'<w:commentRangeEnd w:id="3"/><w:r><w:commentReference w:id="3"/></w:r></w:p>',
	comments:
		'<w:comment w:id="1" w:author="Alice" w:initials="A" w:date="2024-01-01T00:00:00Z"><w:p>' +
		'<w:r><w:t xml:space="preserve">Nice </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>point</w:t></w:r></w:p>' +
		// commentsExtended keys a comment on its last paragraph.
		'<w:p w14:paraId="00000001"><w:r><w:t>Second line</w:t></w:r></w:p></w:comment>' +
		'<w:comment w:id="2" w:author="Bob" w:date="2024-01-01T01:00:00Z"><w:p w14:paraId="00000002"><w:r><w:t>Agreed</w:t></w:r></w:p></w:comment>' +
		'<w:comment w:id="3" w:author="Carol"><w:p w14:paraId="00000003"><w:r><w:t>On page two</w:t></w:r></w:p></w:comment>',
	commentsExtended:
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w15:commentsEx xmlns:w15="${W15}">` +
		'<w15:commentEx w15:paraId="00000001" w15:done="0"/><w15:commentEx w15:paraId="00000002" w15:paraIdParent="00000001" w15:done="0"/>' +
		'<w15:commentEx w15:paraId="00000003" w15:done="0"/></w15:commentsEx>'
})

function services(): DocxEngineServices {
	return engineServices({ yield: () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs: 8 })
}

async function bytesOf(blob: { arrayBuffer(): Promise<ArrayBuffer> }): Promise<Uint8Array> {
	return new Uint8Array(await blob.arrayBuffer())
}

async function exported(options: Partial<DocxPdfExportOptions> = {}): Promise<Uint8Array> {
	const result = await exportDocxPdf(COMMENTED, services(), pdfAssets, {
		options: { title: "Reviewed", deterministic: true, ...options },
		signal: { aborted: false }
	})

	return bytesOf(result.blob)
}

type Annotation = Record<string, unknown>

// The file's objects, those in object streams included.
function objectsText(bytes: Uint8Array): string {
	return latin1(bytes) + inflatedStreams(bytes)
}

async function annotationsOf(bytes: Uint8Array): Promise<Annotation[][]> {
	const pdf = await openPdf(bytes)
	const pages: Annotation[][] = []

	for (let page = 1; page <= pdf.numPages; page++) pages.push((await (await pdf.getPage(page)).getAnnotations()) as Annotation[])

	return pages
}

function notes(annotations: readonly Annotation[]): { text: string; author: string; reply: boolean; id: unknown; to: unknown }[] {
	return annotations
		.filter(annotation => annotation["subtype"] === "Text")
		.map(annotation => ({
			text: (annotation["contentsObj"] as { str: string }).str,
			author: (annotation["titleObj"] as { str: string }).str,
			reply: annotation["replyType"] === "R",
			id: annotation["id"],
			to: annotation["inReplyTo"]
		}))
}

describe("PDF export of a document's comments", () => {
	it("writes no notes for the Final view", async () => {
		const bytes = await exported()
		const text = objectsText(bytes)

		expect(text).not.toContain("/Subtype /Text")
		expect(text).not.toContain("/Subtype /Popup")
		expect((await annotationsOf(bytes)).flat().filter(annotation => annotation["subtype"] === "Text")).toEqual([])
	})

	it("writes each comment as a note where its text starts, replies threaded under it, on the page it is on", async () => {
		vi.stubEnv("TZ", "Asia/Tokyo")

		const bytes = await exported({ markup: "simple" })
		const text = objectsText(bytes)
		const [first, second] = await annotationsOf(bytes)
		const firstNotes = notes(first ?? [])

		expect(text).toContain("/Subtype /Text")
		expect(text).toContain("/Subtype /Popup")
		expect(text).toContain("/IRT")
		expect(firstNotes.map(({ text, author, reply }) => ({ text, author, reply }))).toEqual([
			{ text: "Nice point\nSecond line", author: "Alice", reply: false },
			{ text: "Agreed", author: "Bob", reply: true }
		])
		expect(firstNotes[1]?.to).toBe(firstNotes[0]?.id)
		expect(notes(second ?? []).map(({ text, author }) => ({ text, author }))).toEqual([{ text: "On page two", author: "Carol" }])
		// One pop-up per thread.
		expect((first ?? []).filter(annotation => annotation["subtype"] === "Popup")).toHaveLength(1)

		const note = (first ?? []).find(annotation => annotation["subtype"] === "Text")
		const rect = note?.["rect"] as number[]

		// At "world" on the first line, right of "Hello ".
		expect(rect[0]).toBeGreaterThan(72)
		expect(rect[3]).toBeGreaterThan(600)
		// Midnight on the author's clock (w:date names no zone, whatever its "Z" says), as an instant.
		expect(note?.["modificationDate"]).toBe("D:20231231150000Z")
	})

	it("keeps only what Show Markup shows: threads by their first comment's author, changes by kind and author", async () => {
		const [first, second] = await annotationsOf(
			await exported({ markup: "simple", markupFilter: { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Bob", "Carol"]) } })
		)

		// Bob's reply stays with Alice's thread; Carol's thread goes.
		expect(notes(first ?? []).map(note => note.author)).toEqual(["Alice", "Bob"])
		expect(notes(second ?? [])).toEqual([])
		expect(
			notes(
				(
					await annotationsOf(await exported({ markup: "simple", markupFilter: { ...DOCX_MARKUP_FILTER_ALL, comments: false } }))
				)[0] ?? []
			)
		).toEqual([])

		const noCarol = { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Carol"]) }
		const colors = (document: DocxPdfDocument): Set<number> => new Set(document.styles.map(style => style.color >>> 8))
		const marked = colors(await snapshotOf(COMMENTED, "all"))
		const unmarked = colors(await snapshotOf(COMMENTED, "all", noCarol))
		const barred = (text: string): number => text.split("/Artifact <</Type /Layout>> BDC").length
		const unbarred = await exported({ markup: "simple", markupFilter: { ...DOCX_MARKUP_FILTER_ALL, insertionsDeletions: false } })

		// Carol's deletion is laid out unmarked (her colour gone), its text kept; with insertions and deletions off no
		// change has a bar.
		expect([...marked].filter(color => !unmarked.has(color))).toHaveLength(1)
		expect(await pageText(await openPdf(await exported({ markup: "all", markupFilter: noCarol })), 1)).toContain("Removed")
		expect(barred(objectsText(unbarred))).toBe(barred(objectsText(await exported({ markup: "none" }))))
	})

	it("keeps the notes of the pages written only", async () => {
		const [only] = await annotationsOf(await exported({ markup: "simple", pages: [{ first: 2, last: 2 }] }))

		expect(notes(only ?? []).map(note => note.text)).toEqual(["On page two"])
	})

	it("keeps the notes in an archival PDF/A file", async () => {
		const bytes = await exported({ markup: "simple", pdfa: true })

		expect(objectsText(bytes)).toContain("pdfaid:part")
		expect(notes((await annotationsOf(bytes))[0] ?? [])).toHaveLength(2)
	})

	it("lays out tracked changes inline for all markup, and leaves notes out where the mode shows no comments", async () => {
		const all = await exported({ markup: "all" })
		const final = await exported()

		expect(await pageText(await openPdf(all), 1)).toContain("Removed")
		expect(await pageText(await openPdf(final), 1)).not.toContain("Removed")
		expect(notes((await annotationsOf(all))[0] ?? [])).toHaveLength(2)
		expect(objectsText(await exported({ markup: "none" }))).not.toContain("/Subtype /Text")
	})

	it("writes an editor's comments where its pages show them", async () => {
		const editing = inThreadEditingHost(() => services())
		const session = editing.host(bytesSource(COMMENTED), () => undefined)
		const editor = await editing.editor

		await editor.layout.done

		const live = await editing.pdfSource(undefined, "simple")

		expect(live?.markup?.kind).toBe("placed")

		if (live === undefined) return

		const document = await docxPdfSnapshot(live, { title: "Reviewed", copy: true })
		const result = await paintDocxPdf(document, pdfAssets, {
			options: { title: "Reviewed", deterministic: true },
			signal: { aborted: false }
		})
		const [first, second] = await annotationsOf(await bytesOf(result.blob))

		expect(notes(first ?? []).map(({ text, reply }) => ({ text, reply }))).toEqual([
			{ text: "Nice point\nSecond line", reply: false },
			{ text: "Agreed", reply: true }
		])
		expect(notes(second ?? []).map(note => note.text)).toEqual(["On page two"])
		expect((await editing.pdfSource())?.markup).toBeUndefined()
		session.close()
	})

	it("marks changed lines with bars in the mode's colour, and colours changed text by its author in all markup", async () => {
		const simple = await snapshotOf(COMMENTED, "simple")
		const all = await snapshotOf(COMMENTED, "all")
		const none = await snapshotOf(COMMENTED, "none")

		expect(simple.changeBarColor).toBe(0xe7000b)
		expect(all.changeBarColor).toBe(0x1447e6)
		expect(simple.pages[0]?.changeBars?.length).toBeGreaterThanOrEqual(2)
		expect(all.pages[0]?.changeBars?.length).toBeGreaterThanOrEqual(2)
		// Only the first page has changes.
		expect(simple.pages[1]?.changeBars).toBeUndefined()
		expect(none.changeBarColor).toBeUndefined()
		expect(none.pages.some(page => page.changeBars !== undefined)).toBe(false)

		// Bob's insertion and Carol's deletion in their authors' colours (Alice, Bob, Carol: slots 1, 2, 3).
		const colors = new Set(all.styles.map(style => style.color >>> 8))

		expect(colors).toContain(0x2563eb)
		expect(colors).toContain(0x0e8a3f)
		expect(new Set(simple.styles.map(style => style.color >>> 8))).not.toContain(0x2563eb)
	})

	it("paints the bars into the PDF as layout artifacts", async () => {
		const simple = objectsText(await exported({ markup: "simple" }))
		const none = objectsText(await exported({ markup: "none" }))
		const layout = (text: string): number => text.split("/Artifact <</Type /Layout>> BDC").length

		expect(layout(simple)).toBeGreaterThan(layout(none))
	})

	it("keeps no pages for markup a document does not have", async () => {
		const plain = buildDocx({ body: "<w:p><w:r><w:t>Plain</w:t></w:r></w:p>" })
		const engine = new DocxEngine(bytesSource(plain), services(), () => undefined, { view: "final", retain: true })

		await engine.run()

		expect(engine.pdfSource(markupInfo("simple"))?.markup).toBeUndefined()
		engine.close()

		// Comments without changes: a mode with comments reads them, one without none.
		const commented = buildDocx({
			body:
				'<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>Text</w:t></w:r><w:commentRangeEnd w:id="1"/>' +
				'<w:r><w:commentReference w:id="1"/></w:r></w:p>',
			comments: '<w:comment w:id="1" w:author="Alice"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
		})
		const second = new DocxEngine(bytesSource(commented), services(), () => undefined, { view: "final", retain: true })

		await second.run()

		expect(second.pdfSource(markupInfo("simple"))?.markup?.kind).toBe("pages")
		expect(second.pdfSource(markupInfo("none"))?.markup).toBeUndefined()
		second.close()
	})

	it("marks an editor's changed lines and places its notes where the comments start", async () => {
		const editing = inThreadEditingHost(() => services())
		const session = editing.host(bytesSource(COMMENTED), () => undefined)
		const editor = await editing.editor

		await editor.layout.done

		const live = await editing.pdfSource(undefined, "simple")

		if (live === undefined) throw new Error("No PDF source")

		const document = await docxPdfSnapshot(live, { title: "Reviewed", copy: true })

		expect(document.changeBarColor).toBe(0xe7000b)
		expect(document.pages[0]?.changeBars?.length).toBeGreaterThanOrEqual(2)
		expect(document.pages[1]?.changeBars).toBeUndefined()
		expect(document.comments?.map(comment => comment.page)).toEqual([0, 0, 1])
		session.close()
	})
})

async function snapshotOf(bytes: Uint8Array, mode: DocxMarkupMode, markupFilter?: DocxMarkupFilter): Promise<DocxPdfDocument> {
	const shown = markupInfo(mode)
	const engine = new DocxEngine(bytesSource(bytes), services(), () => undefined, {
		view: shown.view,
		retain: true,
		...(markupFilter === undefined ? {} : { markupFilter })
	})

	try {
		await engine.run()

		const live = engine.pdfSource(shown)

		if (live === undefined) throw new Error("No PDF source")

		return await docxPdfSnapshot(live, { title: "Reviewed" })
	} finally {
		engine.close()
	}
}
