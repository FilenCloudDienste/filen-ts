import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { describe, expect, it } from "vitest"
import { PdfWriter } from "../core/pdfwrite"
import { PARENT_TREE_FANOUT } from "../core/pdfwrite/tagged"
import { inflatedStreams } from "./pdfWriteFixtures"

// The structure tree at the scale of a large tagged export: elements held in typed arrays, the parent tree split into a
// balanced number tree, and nothing recorded at all in an untagged document.

async function bytesOf(writer: PdfWriter): Promise<Uint8Array> {
	const output = await writer.finish()
	const chunks: Uint8Array[] = []

	for (const part of output.parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return Buffer.concat(chunks)
}

interface Tree {
	readonly role?: string
	readonly type?: string
	readonly id?: string
	readonly children?: readonly Tree[]
}

function roles(tree: Tree | null | undefined, out: string[] = []): string[] {
	if (tree === null || tree === undefined) return out
	if (tree.role !== undefined) out.push(tree.role)
	if (tree.type !== undefined) out.push(`${tree.type}:${tree.id ?? ""}`)

	for (const child of tree.children ?? []) roles(child, out)

	return out
}

// A table row per page: a TR of a TH and a TD (the TD linked), plus a paragraph that runs on to the next page.
async function tablePages(pages: number): Promise<Uint8Array> {
	const writer = await PdfWriter.create({ tagged: true, deterministic: true, deflate: null })
	const table = writer.open("Table")
	let carried: number | undefined

	for (let index = 0; index < pages; index++) {
		const page = writer.beginPage(100, 100)

		if (carried !== undefined) {
			page.beginContent(carried)
			page.rect(0, 90, 1, 1).fill()
			page.endContent()
			writer.close(carried)
			carried = undefined
		}

		const row = writer.open("TR")
		const header = writer.open("TH", { scope: "Row" })

		page.beginContent(header)
		page.rect(0, 0, 1, 1).fill()
		page.endContent()
		writer.close(header)

		const cell = writer.open("TD")

		page.beginContent(cell)
		page.rect(2, 0, 1, 1).fill()
		page.endContent()
		page.link([2, 0, 1, 1], { page: 0 })
		writer.close(cell)
		writer.close(row)

		if (index < pages - 1) {
			carried = writer.open("P")
			page.beginContent(carried)
			page.rect(4, 0, 1, 1).fill()
			page.endContent()
		}

		await writer.endPage(page)
	}

	writer.close(table)

	return bytesOf(writer)
}

describe("the structure tree at scale", () => {
	it("records nothing for an untagged document", async () => {
		const writer = await PdfWriter.create({ deterministic: true, deflate: null })
		const page = writer.beginPage(100, 100)

		for (let index = 0; index < 1000; index++) {
			const node = writer.open("TD")

			page.beginContent(node)
			page.endContent()
			writer.close(node)
		}

		expect(writer.struct.size).toBe(1)
		await writer.endPage(page)
		expect(inflatedStreams(await bytesOf(writer))).not.toContain("StructTreeRoot")
	})

	it("keeps one flat /Nums for a few parent tree keys", async () => {
		const text = inflatedStreams(await tablePages(3))

		expect(text).toMatch(/\/ParentTree \d+ 0 R/)
		expect(text).toMatch(/\/Nums \[0 \[/)
		expect(text).not.toContain("/Limits")
		// Three pages and three links.
		expect(text).toContain("/ParentTreeNextKey 6")
	})

	it("splits a large parent tree into balanced levels pdf.js resolves on every page", async () => {
		// Two keys per page (its MCIDs and its link): over FANOUT² keys, so leaves, a middle level and the root.
		const pages = Math.ceil((PARENT_TREE_FANOUT * PARENT_TREE_FANOUT) / 2) + 40
		const bytes = await tablePages(pages)
		const text = inflatedStreams(bytes)
		const keys = pages * 2

		expect(text).toContain(`/ParentTreeNextKey ${keys}`)
		// Leaves of FANOUT keys each, the last one partial.
		expect(text).toContain(`/Limits [0 ${PARENT_TREE_FANOUT - 1}] /Nums [0 [`)
		expect(text).toMatch(
			new RegExp(`/Limits \\[${Math.floor((keys - 1) / PARENT_TREE_FANOUT) * PARENT_TREE_FANOUT} ${keys - 1}\\] /Nums`)
		)
		// A middle level over the first FANOUT leaves.
		expect(text).toContain(`/Limits [0 ${PARENT_TREE_FANOUT * PARENT_TREE_FANOUT - 1}] /Kids [`)

		const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise

		for (const number of [1, 40, pages - 1, pages]) {
			const page = await doc.getPage(number)
			const found = roles((await page.getStructTree()) as unknown as Tree)

			expect(found).toContain("TR")
			expect(found).toContain("TH")
			expect(found).toContain("TD")
			// Content marked on this page, and its link annotation.
			expect(found.some(entry => entry.startsWith("content:"))).toBe(true)
			expect(found.some(entry => entry.startsWith("annotation:"))).toBe(true)

			// A paragraph begun on the page before carries on here (an MCR of another page).
			if (number > 1) expect(found).toContain("P")
		}
	}, 60_000)

	it("writes kids in the order they came: elements, marked content and annotations interleaved", async () => {
		const writer = await PdfWriter.create({ tagged: true, deterministic: true, deflate: null })
		const page = writer.beginPage(100, 100)
		const link = writer.open("Link")

		page.beginContent(link)
		page.endContent()

		const span = writer.open("Span")

		page.beginContent(span)
		page.endContent()
		writer.close(span)
		page.link([0, 0, 10, 10], { page: 0 }, { node: link })
		page.beginContent(link)
		page.endContent()
		writer.close(link)
		await writer.endPage(page)

		const text = inflatedStreams(await bytesOf(writer))
		const linkElement = /\/S \/Link \/P \d+ 0 R \/Pg \d+ 0 R \/K \[([^\]]*)\]/.exec(text)

		// MCID 0, the Span, the annotation, MCID 2.
		expect(linkElement?.[1]).toMatch(/^0 \d+ 0 R <<\/Type \/OBJR \/Pg \d+ 0 R \/Obj \d+ 0 R>> 2$/)
		expect(text).toMatch(/\/S \/Span \/P \d+ 0 R \/Pg \d+ 0 R \/K 1/)
	})
})
