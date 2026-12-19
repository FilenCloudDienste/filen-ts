import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { PdfWriter } from "../core/pdfwrite"
import { latin1 } from "./pdfWriteFixtures"

async function bytesOf(writer: PdfWriter): Promise<Uint8Array> {
	const output = await writer.finish()
	const chunks: Uint8Array[] = []

	for (const part of output.parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return Buffer.concat(chunks)
}

async function annotationsOf(bytes: Uint8Array, password?: string): Promise<Record<string, unknown>[]> {
	const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, ...(password === undefined ? {} : { password }) })
		.promise

	return (await (await doc.getPage(1)).getAnnotations()) as Record<string, unknown>[]
}

async function threadPdf(options: { readonly tagged?: boolean; readonly password?: string } = {}): Promise<Uint8Array> {
	const writer = await PdfWriter.create({
		deterministic: true,
		deflate: null,
		title: "Notes",
		tagged: options.tagged ?? false,
		...(options.password === undefined ? {} : { password: options.password })
	})
	const page = writer.beginPage(816, 1056)
	const first = await page.note(100, 200, {
		contents: "Tighten this paragraph.",
		author: "Ana Müller",
		date: new Date(Date.UTC(2026, 0, 2, 3, 4, 5))
	})

	await page.note(100, 200, { contents: "Done — shortened.", author: "Bo", inReplyTo: first })
	// Past the page's right and bottom edges: the icon stays on the page.
	await page.note(900, 2000, { contents: "Edge" })
	await writer.endPage(page)

	return bytesOf(writer)
}

describe("PDF writer comments", () => {
	it("writes threaded text annotations with pop-ups that pdf.js reads back", async () => {
		const annotations = await annotationsOf(await threadPdf())
		const notes = annotations.filter(annotation => annotation["subtype"] === "Text")
		const popups = annotations.filter(annotation => annotation["subtype"] === "Popup")

		expect(notes.map(note => [(note["contentsObj"] as { str: string }).str, (note["titleObj"] as { str: string }).str])).toEqual([
			["Tighten this paragraph.", "Ana Müller"],
			["Done — shortened.", "Bo"],
			["Edge", ""]
		])

		const [first, reply, edge] = notes

		expect(first?.["modificationDate"]).toBe("D:20260102030405Z")
		expect(first?.["rect"]).toEqual([75, 1056 * 0.75 - 150 - 20, 95, 1056 * 0.75 - 150])
		expect(first?.["color"]).toEqual(new Uint8ClampedArray([0xff, 0xd4, 0x00]))
		expect(reply?.["inReplyTo"]).toBe(first?.["id"])
		expect(reply?.["replyType"]).toBe("R")
		expect(edge?.["rect"]).toEqual([816 * 0.75 - 20, 0, 816 * 0.75, 20])
		// One pop-up per thread (the reply shows in its parent's), not for the reply.
		expect(popups.map(popup => [popup["parentRect"], (popup["contentsObj"] as { str: string }).str])).toEqual([
			[first?.["rect"], "Tighten this paragraph."],
			[edge?.["rect"], "Edge"]
		])
		expect(first?.["popupRef"]).toBe(popups[0]?.["id"])
	})

	it("gives every note an appearance stream, flags for print, and one icon for all", async () => {
		const text = latin1(await threadPdf())

		expect(text.match(/\/Subtype \/Text/g)).toHaveLength(3)
		expect(text.match(/\/F 28/g)).toHaveLength(3)
		expect(text.match(/\/AP <<\/N \d+ 0 R>>/g)).toHaveLength(3)
		// The icon is written once and shared.
		expect(text.match(/\/BBox \[0 0 20 20\]/g)).toHaveLength(1)
	})

	it("tags each note as an Annot structure element and orders annotations by structure", async () => {
		const text = latin1(await threadPdf({ tagged: true }))

		expect(text.match(/\/S \/Annot/g)).toHaveLength(3)
		expect(text.match(/\/StructParent \d+/g)).toHaveLength(3)
		expect(text).toContain("/Tabs /S")
	})

	it("keeps the notes in an encrypted file", async () => {
		const annotations = await annotationsOf(await threadPdf({ password: "secret" }), "secret")

		expect(
			annotations.filter(annotation => annotation["subtype"] === "Text").map(note => (note["contentsObj"] as { str: string }).str)
		).toEqual(["Tighten this paragraph.", "Done — shortened.", "Edge"])
	})

	it("writes a year below 1000 in four digits and leaves out dates PDF cannot hold", async () => {
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, title: "Notes", tagged: false })
		const page = writer.beginPage(816, 1056)
		const early = new Date(Date.parse("0099-01-01T00:00:00Z"))

		await page.note(10, 10, { contents: "Early", date: early })
		await page.note(10, 40, { contents: "Late", date: new Date(Date.UTC(10000, 0, 1)) })
		await page.note(10, 70, { contents: "Invalid", date: new Date(Number.NaN) })
		await writer.endPage(page)

		const text = latin1(await bytesOf(writer))

		expect(text).toContain("/M (D:00990101000000Z)")
		expect(text.match(/\/M \(/g)).toHaveLength(1)
		expect(text.match(/\/CreationDate \(D:0099/g)).toHaveLength(1)
	})
})
