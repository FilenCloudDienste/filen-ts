import { describe, expect, it } from "vitest"
import type { DocumentLayout } from "@filen/office/core/docx"
import { buildDocx, p } from "./docxSynthetic"
import { STYLES_PART } from "./docxEditFixtures"
import { pageLines } from "./layoutFixtures"
import { editedLayout, pageDigest, savedDigest, type EditedLayout } from "./pagedFixtures"

// Table rows kept with the next move to the next page with the row that does not fit: an edit of one of them, or of
// that row, lays out again from the page they left, where they may fit now.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const LONG = "aaaa ".repeat(120).trim()
const lines = (count: number): string => Array.from({ length: count }, (_, k) => p(`line ${String(k)}`)).join("")

interface RowSpec {
	readonly text: string
	readonly long?: boolean
	readonly keep?: boolean
}

function row({ text, long = false, keep = false }: RowSpec, keepNext: string): string {
	const pPr = keep ? keepNext : ""

	return `<w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc>${p(text, pPr)}</w:tc><w:tc>${p(long ? LONG : "short", pPr)}</w:tc></w:tr>`
}

function table(rows: readonly RowSpec[], keepNext = "<w:keepNext/>"): string {
	return `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>${rows.map(spec => row(spec, keepNext)).join("")}</w:tbl>`
}

const plain = (count: number): RowSpec[] => Array.from({ length: count }, (_, k) => ({ text: `row ${String(k)}` }))
const kept = (...names: readonly string[]): RowSpec[] => names.map(text => ({ text, keep: true }))

// The page each text first shows on.
function pagesOf(layout: DocumentLayout, texts: readonly string[]): number[] {
	return texts.map(text => layout.pages.findIndex((_, page) => pageLines(layout, page).some(line => line.text === text)))
}

// Shortens the `nth` long cell to a few letters.
async function shorten(edited: EditedLayout, nth = 0): Promise<void> {
	const found: number[] = []

	edited.session.state.doc.descendants((node, pos) => {
		if (node.isText && node.text === LONG) found.push(pos)
	})

	const at = found[nth] ?? -1

	expect(at).toBeGreaterThan(0)
	await edited.edit(edited.session.state.tr.delete(at + 4, at + LONG.length))
}

async function expectFresh(edited: EditedLayout): Promise<void> {
	expect(pageDigest(edited.layout)).toEqual(await savedDigest(await edited.save()))
}

describe("an edit of table rows a keep-with-next chain moved to the next page", () => {
	const CHAIN = ["k1", "k2", "k3", "END"]

	it("lays out again from the page a chain opening the table left", async () => {
		for (const count of [44, 47]) {
			const edited = await editedLayout(
				buildDocx({ body: lines(count) + table([...kept("k1", "k2", "k3"), { text: "END", long: true }]) + p("after") + SECTION })
			)

			expect(pagesOf(edited.layout, CHAIN)).toEqual([1, 1, 1, 1])
			await shorten(edited)
			expect(pagesOf(edited.layout, CHAIN)).toEqual([0, 0, 0, 0])
			await expectFresh(edited)
		}
	})

	it("lays out again from the page a chain in the middle of the table left", async () => {
		const edited = await editedLayout(
			buildDocx({
				body: table([...plain(46), ...kept("k1", "k2", "k3"), { text: "END", long: true }, ...plain(60)]) + p("after") + SECTION
			})
		)

		expect(pagesOf(edited.layout, CHAIN)).toEqual([1, 1, 1, 1])
		await shorten(edited)
		expect(pagesOf(edited.layout, CHAIN)).toEqual([0, 0, 0, 0])
		await expectFresh(edited)
	})

	it("lays out again from there for a row in the middle of the chain", async () => {
		const rows: RowSpec[] = [...kept("k1"), { text: "k2", long: true, keep: true }, ...kept("k3"), { text: "END" }]
		const edited = await editedLayout(buildDocx({ body: lines(44) + table(rows) + p("after") + SECTION }))

		expect(pagesOf(edited.layout, CHAIN)).toEqual([1, 1, 1, 1])
		await shorten(edited)
		expect(pagesOf(edited.layout, CHAIN)).toEqual([0, 0, 0, 0])
		await expectFresh(edited)
	})

	it("lays out again from there for the row after the chain when that opens the page after", async () => {
		// The row after the chain fits on no page with it: it opens the third.
		const tall = `<w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc>${p("END")}</w:tc><w:tc>${p(LONG)}${lines(46).replaceAll("line ", "line  ").replace("line  45", "line 45")}</w:tc></w:tr>`
		const body = lines(44) + table(kept("k1", "k2", "k3")).replace("</w:tbl>", `${tall}</w:tbl>`) + p("after") + SECTION
		const edited = await editedLayout(buildDocx({ body }))

		expect(pagesOf(edited.layout, CHAIN)).toEqual([1, 1, 1, 2])

		const state = edited.session.state
		let from = -1
		let to = -1

		state.doc.descendants((node, pos) => {
			if (node.isText && node.text === LONG) from = pos
			if (node.isText && node.text === "line 45") to = pos + node.nodeSize
		})

		expect(from).toBeGreaterThan(0)
		await edited.edit(state.tr.delete(from + 4, to))
		expect(pagesOf(edited.layout, CHAIN)).toEqual([0, 0, 0, 0])
		await expectFresh(edited)
	})

	it("knows rows kept with the next by their table style and by an edit", async () => {
		const styles =
			'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
			'<w:style w:type="table" w:styleId="Kept"><w:name w:val="Kept"/><w:tblStylePr w:type="firstCol"><w:pPr><w:keepNext/></w:pPr></w:tblStylePr></w:style>'
		const styled = table([...kept("k1", "k2", "k3"), { text: "END", long: true }], "").replaceAll(
			/<w:tc><w:p><w:r><w:t[^>]*>short<\/w:t><\/w:r><\/w:p><\/w:tc>/g,
			""
		)
		const edited = await editedLayout(
			buildDocx({
				body:
					lines(44) +
					styled
						.replace("<w:tblPr/>", '<w:tblPr><w:tblStyle w:val="Kept"/><w:tblLook w:val="0080" w:firstColumn="1"/></w:tblPr>')
						.replace("</w:tbl>", `${row({ text: "last" }, "")}</w:tbl>`) +
					p("after") +
					SECTION,
				parts: [STYLES_PART(styles)],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})
		)

		expect(pagesOf(edited.layout, CHAIN)).toEqual([1, 1, 1, 1])
		await shorten(edited)
		expect(pagesOf(edited.layout, CHAIN)).toEqual([0, 0, 0, 0])
		await expectFresh(edited)

		// Rows kept by an edit.
		const later = await editedLayout(
			buildDocx({
				body: lines(44) + table([{ text: "k1" }, ...kept("k2", "k3"), { text: "END", long: true }]) + p("after") + SECTION
			})
		)

		expect(pagesOf(later.layout, CHAIN)).toEqual([0, 1, 1, 1])

		const tr = later.session.state.tr
		let done = 0

		later.session.state.doc.descendants((node, pos) => {
			if (!node.isTextblock || done >= 2) return
			if (node.textContent === "k1" || (done === 1 && node.textContent === "short")) {
				tr.setNodeAttribute(pos, "keepNext", true)
				done++
			}
		})

		await later.edit(tr)
		expect(pagesOf(later.layout, CHAIN)).toEqual([1, 1, 1, 1])
		await shorten(later)
		expect(pagesOf(later.layout, CHAIN)).toEqual([0, 0, 0, 0])
		await expectFresh(later)
	})

	it("goes back one page at most in a long table of rows kept with the next", async () => {
		const edited = await editedLayout(
			buildDocx({
				body: table([...kept(...Array.from({ length: 300 }, (_, k) => `k${String(k)}`)), { text: "END", long: true }]) + SECTION
			})
		)
		const last = edited.layout.pages.length - 1

		expect(last).toBeGreaterThan(3)
		await shorten(edited)
		expect(edited.last.restart).toBeGreaterThanOrEqual(last - 1)
		await expectFresh(edited)
	})
})
