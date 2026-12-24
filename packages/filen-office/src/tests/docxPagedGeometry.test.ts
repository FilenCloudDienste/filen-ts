import type { Node } from "prosemirror-model"
import { describe, expect, it, vi } from "vitest"
import { Region, RevisionView, SOURCE_INTS, SourceInt, type PageDisplayList } from "@filen/office/core/docx"
import { docxSchema } from "@filen/office/core/docx/edit"
import { MarkBoxes, PagedGeometry, type PagedEditor, type PageRect } from "@filen/office/core/docx/paged"
import { FRAGMENT_FLOATS, FRAGMENT_INTS, HitTester, LINE_FLOATS, LINE_INTS, LineFlag, LineInt } from "@filen/office/core/text"
import { buildDocx } from "./docxSynthetic"
import { readBytes } from "./layoutFixtures"
import { editedLayout, pagedEditor, settleAll, type EditedLayout } from "./pagedFixtures"

// Positions of the editing document and points on the laid-out pages map onto each other exactly.

const FIXTURES = new URL("./fixtures/", import.meta.url).pathname

// The boxes rangesBoxes() gives for `ranges` on page `page`, as rects() gives them, the index of each box's range
// added to `owners`.
function boxesOf(
	geometry: PagedGeometry,
	ranges: readonly { readonly from: number; readonly to: number }[],
	longest: number,
	page: number,
	owners: number[] = []
): PageRect[] {
	const boxes = new MarkBoxes()
	const out: PageRect[] = []

	geometry.rangesBoxes(ranges, longest, page, boxes)

	for (let b = 0; b < boxes.count; b++) {
		const at = b * 4

		out.push({
			page,
			x: boxes.values[at + 2] ?? 0,
			y: boxes.values[at] ?? 0,
			width: boxes.values[at + 3] ?? 0,
			height: boxes.values[at + 1] ?? 0
		})
		owners.push(boxes.owners[b] ?? -1)
	}

	return out
}

function geometryOf(edited: EditedLayout): PagedGeometry {
	const { layout } = edited

	return new PagedGeometry(
		edited.story,
		edited.index,
		{ page: index => layout.pages[index], cell: key => layout.laidTables.cellOf(key) },
		new HitTester(layout.styles)
	)
}

interface Probe {
	readonly page: number
	readonly line: number
	readonly x: number
	readonly y: number
}

// Points at the start, middle and end of every body line.
function probes(pages: readonly PageDisplayList[], story: number): Probe[] {
	const out: Probe[] = []

	for (const page of pages) {
		const text = page.text

		for (let line = 0; line < text.lineCount; line++) {
			const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

			if (page.sourceInts[source * SOURCE_INTS + SourceInt.REGION] !== Region.BODY) continue
			if (page.sourceInts[source * SOURCE_INTS + SourceInt.STORY] !== story) continue

			const top = text.lineFloats[line * LINE_FLOATS] ?? 0
			const height = text.lineFloats[line * LINE_FLOATS + 1] ?? 0
			const x = text.lineFloats[line * LINE_FLOATS + 3] ?? 0
			const width = text.lineFloats[line * LINE_FLOATS + 4] ?? 0

			for (const at of [x + 0.5, x + width / 2, x + width - 0.5]) out.push({ page: page.index, line, x: at, y: top + height / 2 })
		}
	}

	return out
}

// Hit -> position -> drawn box -> hit again lands on the same position, on the same line.
function roundTrips(edited: EditedLayout): { total: number; errors: string[] } {
	const geometry = geometryOf(edited)
	const errors: string[] = []
	const list = probes(edited.layout.pages, edited.story.story.story.index)

	for (const probe of list) {
		const hit = geometry.hitTest(probe.page, probe.x, probe.y)

		if (hit === undefined || hit.atom) continue

		const box = geometry.locate(hit.pos, hit.affinity)

		if (box === undefined) {
			errors.push(`unlocated ${hit.pos} from page ${probe.page} line ${probe.line}`)

			continue
		}

		const again = geometry.hitTest(box.page, box.x, box.top + box.height / 2)

		if (box.page !== probe.page || box.line !== probe.line || again?.pos !== hit.pos)
			errors.push(`${probe.page}/${probe.line} x ${probe.x.toFixed(1)}: pos ${hit.pos} -> ${box.page}/${box.line} -> ${again?.pos}`)
	}

	return { total: list.length, errors }
}

// Every body line's text equals the editing document's text between the line's ends (generated text and
// atoms aside).
function lineTexts(edited: EditedLayout): string[] {
	const geometry = geometryOf(edited)
	const doc = edited.session.state.doc
	const errors: string[] = []

	for (const page of edited.layout.pages) {
		const text = page.text

		for (let line = 0; line < text.lineCount; line++) {
			const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

			if (page.sourceInts[source * SOURCE_INTS + SourceInt.REGION] !== Region.BODY) continue

			const x = text.lineFloats[line * LINE_FLOATS + 3] ?? 0
			const width = text.lineFloats[line * LINE_FLOATS + 4] ?? 0
			const start = geometry.atLine(page, line, x - 1)
			const end = geometry.atLine(page, line, x + width + 1)

			if (start === undefined || end === undefined || start.atom) continue

			const laid = (page.sourceTexts[source] ?? "").slice(
				text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0,
				text.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0
			)
			let plain = true

			// Lines of plain text only: atoms show generated text (note marks, field results) or nothing (range
			// markers), deleted text is hidden in the final view.
			doc.nodesBetween(start.pos, end.pos, node => {
				if (node.isInline && (!node.isText || node.marks.some(mark => mark.type === docxSchema.marks.deletion))) plain = false

				return plain
			})

			const edited = doc.textBetween(start.pos, end.pos)
			const last = ((text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.LAST) !== 0

			if (plain && !last && laid.replace(/\s+$/, "") !== edited.replace(/\s+$/, ""))
				errors.push(`${page.index}/${line}: ${JSON.stringify(laid)} != ${JSON.stringify(edited)}`)
		}
	}

	return errors
}

function paragraphAt(doc: Node, index: number): { node: Node; pos: number } {
	let found: { node: Node; pos: number } | undefined
	let k = 0

	doc.descendants((node, pos) => {
		if (found !== undefined) return false

		if (node.type === docxSchema.nodes.paragraph && node.textContent.length > 20) {
			if (k++ === index) found = { node, pos }

			return false
		}

		return true
	})

	if (found === undefined) throw new Error("no paragraph")

	return found
}

const p = (text: string, pPr = ""): string =>
	`<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`

describe("paged geometry", () => {
	for (const name of ["01-plain.docx", "03-header-footer-footnotes.docx", "05-fields-toc.docx", "04-comments-tracked.docx"]) {
		it(`maps every line of ${name} both ways`, async () => {
			const edited = await editedLayout(readBytes(FIXTURES + name))
			const result = roundTrips(edited)

			expect(result.total).toBeGreaterThan(10)
			expect(result.errors.slice(0, 5)).toEqual([])
			expect(lineTexts(edited).slice(0, 5)).toEqual([])
		})
	}

	it("maps edited paragraphs through their overlays", async () => {
		const body =
			Array.from({ length: 30 }, (_, k) => p(`Paragraph ${k} ${"lorem ipsum dolor sit amet ".repeat(8)}`)).join("") +
			'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' +
			p("first cell with some words in it") +
			"</w:tc><w:tc>" +
			p("second cell") +
			"</w:tc></w:tr></w:tbl>" +
			p("after")
		const edited = await editedLayout(buildDocx({ body }))
		const target = paragraphAt(edited.session.state.doc, 5)

		await edited.edit(edited.session.state.tr.insertText("inserted text ", target.pos + 4))
		await edited.edit(edited.session.state.tr.split(target.pos + 30))

		const cell = paragraphAt(edited.session.state.doc, 31)

		await edited.edit(edited.session.state.tr.insertText("typed ", cell.pos + 1))

		const result = roundTrips(edited)

		expect(result.errors.slice(0, 5)).toEqual([])
		expect(lineTexts(edited).slice(0, 5)).toEqual([])

		// The caret after the inserted text is drawn right after it.
		const geometry = geometryOf(edited)
		const at = paragraphAt(edited.session.state.doc, 5).pos + 4 + "inserted text ".length
		const box = geometry.locate(at, 1)

		expect(box).toBeDefined()

		const hit = geometry.hitTest(box?.page ?? 0, box?.x ?? 0, (box?.top ?? 0) + 2)

		expect(hit?.pos).toBe(at)
	})

	it("keeps a line's end apart from the next line's start", async () => {
		const edited = await editedLayout(buildDocx({ body: p("word ".repeat(80)) }))
		const geometry = geometryOf(edited)
		const page = edited.layout.pages[0]

		if (page === undefined) throw new Error("no page")

		const end = geometry.atLine(page, 0, 10000)

		expect(end?.affinity).toBe(-1)

		const upstream = geometry.locate(end?.pos ?? 0, -1)
		const downstream = geometry.locate(end?.pos ?? 0, 1)

		expect(upstream?.line).toBe(0)
		expect(downstream?.line).toBe(1)
		expect(downstream?.x ?? 0).toBeLessThan(upstream?.x ?? 0)
	})

	it("moves by lines keeping the column and selects across lines and pages", async () => {
		const edited = await editedLayout(
			buildDocx({ body: Array.from({ length: 40 }, (_, k) => p(`Line ${k} ${"text ".repeat(60)}`)).join("") })
		)
		const geometry = geometryOf(edited)
		const start = geometry.hitTest(0, 300, 100)

		if (start === undefined) throw new Error("no hit")

		let pos = start.pos
		let affinity = start.affinity
		let page = 0
		let moves = 0

		while (page < 1 && moves < 200) {
			const next = geometry.verticalMove(pos, affinity, 300, 1)

			if (next === undefined) break

			const box = geometry.locate(next.pos, next.affinity)

			expect(Math.abs((box?.x ?? 0) - 300)).toBeLessThan(25)
			pos = next.pos
			affinity = next.affinity
			page = next.page
			moves++
		}

		expect(page).toBe(1)

		const rects0 = geometry.rects(start.pos, pos, 0)
		const rects1 = geometry.rects(start.pos, pos, 1)

		expect(rects0.length).toBeGreaterThan(10)
		expect(rects1.length).toBeGreaterThanOrEqual(1)

		const back = geometry.verticalMove(pos, affinity, 300, -1)

		expect(back?.page).toBe(0)
		expect(geometry.wordRange(start.pos + 1).to).toBeGreaterThan(geometry.wordRange(start.pos + 1).from)
	})

	it("draws many ranges in one pass as rects() draws each, again after an edit", async () => {
		const body =
			Array.from({ length: 30 }, (_, k) => p(`Paragraph ${k} ${"lorem ipsum dolor sit amet ".repeat(8)}`)).join("") +
			'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>' +
			p("first cell with some words in it") +
			"</w:tc><w:tc>" +
			p("second cell") +
			"</w:tc></w:tr></w:tbl>" +
			p("after")
		const edited = await editedLayout(buildDocx({ body }))
		// Every word (as spelling marks are), plus ranges across lines and paragraphs, and an empty one.
		const rangesOf = (doc: Node): { from: number; to: number }[] => {
			const out: { from: number; to: number }[] = []

			doc.descendants((node, pos) => {
				if (!node.isText) return true

				for (const match of (node.text ?? "").matchAll(/\S+/g))
					out.push({ from: pos + match.index, to: pos + match.index + match[0].length })

				return false
			})
			out.push({ from: 40, to: 400 }, { from: 7, to: 7 })

			return out.sort((a, b) => a.from - b.from)
		}
		const compare = (geometry: PagedGeometry, ranges: readonly { from: number; to: number }[]): number => {
			const longest = Math.max(...ranges.map(range => range.to - range.from))
			let boxes = 0

			for (let page = 0; page < edited.layout.pages.length; page++) {
				const owners: number[] = []
				const many = boxesOf(geometry, ranges, longest, page, owners)

				boxes += many.length

				for (let k = 0; k < ranges.length; k++) {
					const range = ranges[k]

					if (range === undefined) continue

					expect(many.filter((_, index) => owners[index] === k)).toEqual(geometry.rects(range.from, range.to, page))
				}
			}

			return boxes
		}
		const geometry = geometryOf(edited)

		expect(compare(geometry, rangesOf(edited.session.state.doc))).toBeGreaterThan(200)
		// Remembered boxes come back the same.
		expect(compare(geometry, rangesOf(edited.session.state.doc))).toBeGreaterThan(200)

		await edited.edit(edited.session.state.tr.insertText("typed words ", paragraphAt(edited.session.state.doc, 2).pos + 3))

		expect(compare(geometryOf(edited), rangesOf(edited.session.state.doc))).toBeGreaterThan(200)
		// The same geometry after the edit: what it located and measured before the edit is not reused wrongly.
		expect(compare(geometry, rangesOf(edited.session.state.doc))).toBeGreaterThan(200)

		// And after undoing it: lines laid out as they were before measure as they did.
		await edited.edit(session => session.execute({ type: "history.undo" }))
		expect(compare(geometry, rangesOf(edited.session.state.doc))).toBeGreaterThan(200)
		await edited.edit(session => session.execute({ type: "history.redo" }))
		expect(compare(geometry, rangesOf(edited.session.state.doc))).toBeGreaterThan(200)

		// Another edit: only the lines it changed are measured again (lines laid out as before keep their boxes).
		await edited.edit(edited.session.state.tr.insertText("x", paragraphAt(edited.session.state.doc, 5).pos + 3))

		const ranges = rangesOf(edited.session.state.doc)
		const longest = Math.max(...ranges.map(range => range.to - range.from))
		const measured = vi.spyOn(geometry.tester, "xAtOffset")
		let boxes = 0

		for (let page = 0; page < edited.layout.pages.length; page++) boxes += boxesOf(geometry, ranges, longest, page).length

		expect(boxes).toBeGreaterThan(200)
		expect(measured.mock.calls.length).toBeLessThan(boxes / 4)
	})

	it("covers words of the other direction alone, each on its own text", async () => {
		const bidi = (inner: string): string => `<w:p><w:pPr><w:bidi/></w:pPr>${inner}</w:p>`
		const rtl = (text: string): string => `<w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`
		const ltr = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
		const edited = await editedLayout(
			buildDocx({
				body: `<w:p>${ltr("aaa ")}${rtl("אבג דהו")}${ltr(" aaa")}</w:p>${bidi(`${rtl("שלום ")}${ltr("2024")}${rtl(" שלום")}`)}`
			})
		)
		const geometry = geometryOf(edited)
		const page = edited.layout.pages[0]
		const doc = edited.session.state.doc

		if (page === undefined) throw new Error("no page")

		for (let line = 0; line < 2; line++) {
			const first = page.text.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
			const count = page.text.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
			const start = line === 0 ? 1 : doc.child(0).nodeSize + 1

			expect(count).toBeGreaterThan(2)

			// The text of each fragment, and of its halves, covers its own part of the line.
			for (let f = first; f < first + count; f++) {
				const from = page.text.fragmentInts[f * FRAGMENT_INTS] ?? 0
				const to = page.text.fragmentInts[f * FRAGMENT_INTS + 1] ?? 0
				const x = page.text.fragmentFloats[f * FRAGMENT_FLOATS] ?? 0
				const width = page.text.fragmentFloats[f * FRAGMENT_FLOATS + 1] ?? 0
				const whole = geometry.rects(start + from, start + to, 0)

				expect(whole).toHaveLength(1)
				expect(whole[0]?.x).toBeCloseTo(x, 3)
				expect(whole[0]?.width).toBeCloseTo(width, 3)
				expect(boxesOf(geometry, [{ from: start + from, to: start + to }], to - from, 0)).toEqual(whole)

				const middle = (from + to) >> 1
				const halves = [...geometry.rects(start + from, start + middle, 0), ...geometry.rects(start + middle, start + to, 0)]

				expect(halves.reduce((sum, half) => sum + half.width, 0)).toBeCloseTo(width, 3)

				for (const half of halves) {
					expect(half.x).toBeGreaterThanOrEqual(x - 0.01)
					expect(half.x + half.width).toBeLessThanOrEqual(x + width + 0.01)
				}
			}
		}
	})
})

const cell = (inner: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/>${tcPr}</w:tcPr>${inner}</w:tc>`
const table = (...rows: readonly (readonly string[])[]): string =>
	`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>${rows.map(row => `<w:tr>${row.join("")}</w:tr>`).join("")}</w:tbl>`

// The text of the paragraph a point on the first page is in.
function hitText(edited: EditedLayout, geometry: PagedGeometry, x: number, y: number): string {
	return edited.session.state.doc.resolve(geometry.hitTest(0, x, y)?.pos ?? 0).parent.textContent
}

function boxOf(
	edited: EditedLayout,
	geometry: PagedGeometry,
	text: string
): { page: number; line: number; x: number; top: number; height: number } {
	let pos = -1

	edited.session.state.doc.descendants((node, at) => {
		if (pos < 0 && node.isTextblock && node.textContent.startsWith(text)) pos = at + 1

		return pos < 0
	})

	const box = pos < 0 ? undefined : geometry.locate(pos)

	if (box === undefined) throw new Error(`no ${text}`)

	return box
}

describe("points in blank parts of a page", () => {
	const TALL = "word ".repeat(70)

	it("are in the cell they lie in, below and beside its text", async () => {
		const edited = await editedLayout(
			buildDocx({
				body:
					table(
						[cell(p("Short")), cell(p(TALL))],
						[cell(p(TALL)), cell(p("Brief"))],
						[cell(p("Middle"), '<w:vAlign w:val="center"/>'), cell(p(TALL))],
						[cell(p("Name")), cell(p(""))]
					) + p("After")
			})
		)
		const geometry = geometryOf(edited)

		for (const text of ["Short", "Brief", "Middle"]) {
			const box = boxOf(edited, geometry, text)

			for (const dy of text === "Middle" ? [-60, -20, 20, 60] : [5, 20, 60, 100])
				for (const dx of [2, 60, 200]) expect(hitText(edited, geometry, box.x + dx, box.top + dy), `${text} ${dx} ${dy}`).toBe(text)
		}

		// Level with its line, whatever the cell beside it holds.
		const name = boxOf(edited, geometry, "Name")

		expect(hitText(edited, geometry, name.x + 200, name.top + 4)).toBe("Name")
		expect(hitText(edited, geometry, name.x + 290, name.top + 4)).toBe("")
	})

	it("are in the merged cell whose rows go on under its text", async () => {
		const merged = (value: string, inner: string, tcPr = ""): string => cell(inner, `<w:vMerge w:val="${value}"/>${tcPr}`)
		const rows = (tcPr: string): string =>
			table(
				[cell(p("Above")), cell(p("row 0"))],
				[merged("restart", p("Merged"), tcPr), cell(p(`one ${TALL}`))],
				[merged("continue", p("")), cell(p(`two ${TALL}`))],
				[merged("continue", p("")), cell(p(`three ${TALL}`))],
				[cell(p("Below")), cell(p("row 4"))]
			)

		for (const tcPr of ["", '<w:vAlign w:val="center"/>']) {
			const edited = await editedLayout(buildDocx({ body: p("Top") + rows(tcPr) }))
			const geometry = geometryOf(edited)
			const x = boxOf(edited, geometry, "Merged").x

			for (const text of ["one", "two", "three"]) {
				const box = boxOf(edited, geometry, text)

				for (const dy of [5, 60, 100])
					expect(hitText(edited, geometry, x + 30, box.top + dy), `${tcPr} ${text} ${dy}`).toBe("Merged")
			}

			expect(hitText(edited, geometry, x + 30, boxOf(edited, geometry, "Below").top + 4)).toBe("Below")
			expect(hitText(edited, geometry, x + 30, boxOf(edited, geometry, "Above").top + 4)).toBe("Above")
		}
	})

	it("are each in its own of merged cells standing right under each other", async () => {
		const label = (text: string, k: number, align: string): string =>
			cell(p(k === 0 ? text : ""), `<w:vMerge w:val="${k === 0 ? "restart" : "continue"}"/><w:vAlign w:val="${align}"/>`)

		for (const align of ["top", "center", "bottom"])
			for (const count of [2, 3, 4]) {
				const groups = ["A", "B", "C"]
				const rows = groups.flatMap(group =>
					Array.from({ length: count }, (_, k) => [label(`Group ${group}`, k, align), cell(p(`item ${group}${k}`))])
				)
				const edited = await editedLayout(
					buildDocx({ body: p("Top") + table([cell(p("Heading")), cell(p("Items"))], ...rows) + p("End") })
				)
				const geometry = geometryOf(edited)
				const x = boxOf(edited, geometry, "Heading").x + 60

				for (const group of groups)
					for (let k = 0; k < count; k++) {
						const item = boxOf(edited, geometry, `item ${group}${k}`)

						expect(hitText(edited, geometry, x, item.top + 6), `${align} ${count} ${group}${k}`).toBe(`Group ${group}`)
					}
			}
	})

	it("are at the end of a cell's text its row goes on without on the next page", async () => {
		const nested = table([cell(p("In"))]).replaceAll("4000", "1500")

		for (const [inner, end] of [
			[p("one") + p("Left end"), "Left end"],
			[p("one") + nested + p("Under"), "Under"]
		] as const) {
			const edited = await editedLayout(
				buildDocx({
					body: table(
						[cell(p("Above")), cell(p("Beside"))],
						[cell(inner), cell(p(`Long ${"word ".repeat(2500)}`))],
						[cell(p("Last left")), cell(p("Last right"))]
					)
				})
			)
			const geometry = geometryOf(edited)
			const own = boxOf(edited, geometry, end)

			expect(own.page).toBe(0)
			expect(edited.layout.pages.length).toBeGreaterThan(1)

			const hit = geometry.hitTest(1, own.x + 30, 300)

			expect(hit).toMatchObject({ affinity: 1, page: 0, line: own.line, atom: false })
			expect(edited.story.document.resolve(hit?.pos ?? 0).parent.textContent).toBe(end)
			expect(edited.story.document.resolve(hit?.pos ?? 0).parentOffset).toBe(end.length)
			// The page's own lines alone when asked for them, and beside its text the cell going on.
			expect(geometry.hitTest(1, own.x + 30, 300, true)?.page).toBe(1)
			expect(geometry.hitTest(1, own.x + 400, 300)?.page).toBe(1)
		}
	})

	it("are at the start of a cell's text its row begins without on this page", async () => {
		const big = '<w:p><w:r><w:rPr><w:sz w:val="144"/></w:rPr><w:t>Big</w:t></w:r></w:p>'
		const short = Array.from({ length: 51 }, (_, k) => [cell(p(`left ${k}`)), cell(p(`right ${k}`))])
		const edited = await editedLayout(
			buildDocx({ body: table(...short, [cell(big), cell(p(`Long ${"word ".repeat(1500)}`))], [cell(p("Low")), cell(p(""))]) })
		)
		const geometry = geometryOf(edited)
		const own = boxOf(edited, geometry, "Big")
		const beside = boxOf(edited, geometry, "Long")

		expect([beside.page, own.page]).toEqual([0, 1])

		for (const dy of [4, 40]) {
			const hit = geometry.hitTest(0, own.x + 30, beside.top + dy)

			expect(hit).toMatchObject({ affinity: 1, page: 1, line: own.line, atom: false })
			expect(edited.story.document.resolve(hit?.pos ?? 0).parent.textContent).toBe("Big")
			expect(edited.story.document.resolve(hit?.pos ?? 0).parentOffset).toBe(0)
		}

		expect(geometry.hitTest(0, own.x + 30, beside.top + 4, true)?.page).toBe(0)
	})

	it("are at the end of that text whatever the cells beside it hold, and not in a repeated header row", async () => {
		const header = (...cells: readonly string[]): string => `<w:tr><w:trPr><w:tblHeader/></w:trPr>${cells.join("")}</w:tr>`
		const headed = (...rows: readonly (readonly string[])[]): string =>
			table(...rows).replace(
				"</w:tblGrid>",
				`</w:tblGrid>${header(cell(p("Head left"), '<w:vMerge w:val="restart"/>'), cell(p("Head right")))}` +
					header(cell(p(""), "<w:vMerge/>"), cell(p("Head under")))
			)
		const nested = table(...Array.from({ length: 200 }, (_, k) => [cell(p(`n${k}`))])).replaceAll("4000", "1500")
		const last = [cell(p("Last left")), cell(p("Last right"))]
		const long = `Long ${"word ".repeat(2500)}`

		for (const [name, rows, end] of [
			["nested table", [[cell(p("Label")), cell(p("Intro") + nested + p("Under"))], last], "Label"],
			[
				"merged cell beside",
				[[cell(p("Label")), cell(p(long), '<w:vMerge w:val="restart"/>')], [cell(p("Low")), cell(p(""), "<w:vMerge/>")], last],
				"Low"
			],
			[
				"merged cell itself",
				[[cell(p("Label"), '<w:vMerge w:val="restart"/>'), cell(p("one"))], [cell(p(""), "<w:vMerge/>"), cell(p(long))], last],
				"Label"
			]
		] as const) {
			const edited = await editedLayout(buildDocx({ body: headed(...rows) }))
			const geometry = geometryOf(edited)
			const own = boxOf(edited, geometry, end)

			expect(own.page, name).toBe(0)
			expect(edited.layout.pages.length, name).toBeGreaterThan(2)

			for (let page = 1; page < edited.layout.pages.length - 1; page++)
				for (const y of [300, 600, 900]) {
					const hit = geometry.hitTest(page, own.x + 30, y)

					expect(hit, `${name} ${page} ${y}`).toMatchObject({ page: 0, line: own.line, atom: false })
					expect(edited.story.document.resolve(hit?.pos ?? 0).parent.textContent).toBe(end)
				}

			// The header row itself is hit where it is repeated, its merged cell too.
			const head = boxOf(edited, geometry, "Head left")

			for (const dy of [4, 20]) {
				const hit = geometry.hitTest(1, head.x + 30, head.top + dy)

				expect(hit?.page, name).toBe(1)
				expect(edited.story.document.resolve(hit?.pos ?? 0).parent.textContent).toBe("Head left")
			}
		}
	})

	it("give way to the text of another cell running into them", async () => {
		// A column narrower than its margins and a character.
		const narrow = table([cell(p("m".repeat(150))), cell(p("Label"))])
			.replace("<w:tblPr/>", '<w:tblPr><w:tblLayout w:type="fixed"/></w:tblPr>')
			.replace('<w:gridCol w:w="4000"/>', '<w:gridCol w:w="150"/>')
			.replace('<w:tcW w:w="4000"', '<w:tcW w:w="150"')
		const edited = await editedLayout(buildDocx({ body: narrow }))
		const geometry = geometryOf(edited)
		const label = boxOf(edited, geometry, "Label")
		const text = geometry.locate(paragraphAt(edited.session.state.doc, 0).pos + 90)

		expect(label.page).toBe(0)
		expect(text?.page).toBe(1)
		expect(geometry.hitTest(1, (text?.x ?? 0) + 5, (text?.top ?? 0) + 5)).toMatchObject({ page: 1, line: text?.line })
		expect(geometry.hitTest(1, label.x + 60, (text?.top ?? 0) + 5)).toMatchObject({ page: 0, line: label.line })
	})

	it("are in a nested table's cell, or the cell around it", async () => {
		const nested = table([cell(p("In")), cell(p("one two three four five six seven eight nine ten eleven twelve"))]).replaceAll(
			"4000",
			"1500"
		)
		const edited = await editedLayout(buildDocx({ body: table([cell(p("Outer") + nested + p("Under")), cell(p(TALL))]) }))
		const geometry = geometryOf(edited)
		const inner = boxOf(edited, geometry, "In")
		const under = boxOf(edited, geometry, "Under")

		expect(hitText(edited, geometry, inner.x + 5, inner.top + 30)).toBe("In")
		expect(hitText(edited, geometry, under.x + 40, under.top + 30)).toBe("Under")
		expect(hitText(edited, geometry, under.x + 230, under.top + 30)).toBe("Under")
	})

	it("are in the text column they lie in", async () => {
		const columns = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>'
		const lines = (from: number, to: number): string => Array.from({ length: to - from }, (_, k) => p(`Line ${from + k}`)).join("")
		const edited = await editedLayout(
			buildDocx({
				body:
					p("A heading over the whole width of the page, and over both of its columns too, to be sure") +
					`<w:p><w:pPr><w:sectPr>${columns}</w:sectPr></w:pPr></w:p>` +
					lines(0, 30) +
					'<w:p><w:r><w:br w:type="column"/><w:t>Line 30</w:t></w:r></w:p>' +
					lines(31, 40) +
					`<w:sectPr><w:type w:val="continuous"/>${columns}<w:cols w:num="2" w:space="720"/></w:sectPr>`
			})
		)
		const geometry = geometryOf(edited)
		const last = boxOf(edited, geometry, "Line 39")
		const beside = boxOf(edited, geometry, "Line 20")

		expect(last.x).toBeGreaterThan(beside.x + 200)
		expect(boxOf(edited, geometry, "Line 29").top).toBeGreaterThan(last.top + 100)

		for (const dy of [5, 60, 200, 900])
			for (const dx of [2, 100, 280]) expect(hitText(edited, geometry, last.x + dx, last.top + dy)).toBe("Line 39")

		// Beside short lines of the first column, and over the heading.
		expect(hitText(edited, geometry, beside.x + 150, beside.top + 4)).toBe("Line 20")
		expect(hitText(edited, geometry, last.x + 40, boxOf(edited, geometry, "A heading").top + 4)).toMatch(/^A heading/)
	})

	it("beside a table stay with the row they are level with", async () => {
		const edited = await editedLayout(
			buildDocx({ body: p("Before") + table([cell(p("One")), cell(p("Two"))], [cell(p("Three")), cell(p("Four"))]) + p("After") })
		)
		const geometry = geometryOf(edited)
		const three = boxOf(edited, geometry, "Three")

		expect(hitText(edited, geometry, 10, three.top + 4)).toBe("Three")
		expect(hitText(edited, geometry, 760, three.top + 4)).toBe("Four")
		// A story without lines in the cell is hit as it was: on its nearest line.
		expect(geometry.hitTest(0, 10, 0)?.line).toBe(0)
	})

	it("beside one of several tables stay with its rows, wherever the others stand", async () => {
		const aligned = (align: string, name: string, rows: number): string =>
			table(...Array.from({ length: rows }, (_, k) => [cell(p(`${name} a${k}`)), cell(p(`${name} b${k}`))]))
				.replaceAll("4000", "1500")
				.replace(/<w:tblPr\/>|<w:tblPr>/, tag => `<w:tblPr><w:jc w:val="${align}"/>${tag.endsWith("/>") ? "</w:tblPr>" : ""}`)

		for (const [above, below] of [
			["right", "left"],
			["left", "right"],
			["left", "center"]
		] as const) {
			const edited = await editedLayout(
				buildDocx({ body: aligned(above, "Up", 5) + p("Between") + aligned(below, "Down", 8) + p("After") })
			)
			const geometry = geometryOf(edited)

			expect(Math.abs(boxOf(edited, geometry, "Up a0").x - boxOf(edited, geometry, "Down a0").x)).toBeGreaterThan(100)

			for (const [name, rows] of [
				["Up", 5],
				["Down", 8]
			] as const)
				for (let k = 0; k < rows; k++) {
					const left = boxOf(edited, geometry, `${name} a${k}`)
					const right = boxOf(edited, geometry, `${name} b${k}`)

					for (let x = 5; x < 810; x += 40) {
						const text = `${name} ${x < left.x ? "a" : x > right.x + 60 ? "b" : "[ab]"}${k}`

						expect(hitText(edited, geometry, x, left.top + 6), `${above} ${below} ${x}`).toMatch(new RegExp(`^${text}$`))
					}
				}
		}
	})

	it("beside a frame in the margin are on the text level with them", async () => {
		for (const x of ["100", "10900"]) {
			const frame = `<w:p><w:pPr><w:framePr w:w="1100" w:hSpace="100" w:wrap="around" w:vAnchor="text" w:hAnchor="page" w:x="${x}" w:y="1"/></w:pPr><w:r><w:t>Side</w:t></w:r></w:p>`
			const edited = await editedLayout(
				buildDocx({ body: frame + Array.from({ length: 6 }, (_, k) => p(`Text ${k} ${TALL}`)).join("") + p("Last") })
			)
			const geometry = geometryOf(edited)
			const side = boxOf(edited, geometry, "Side")

			expect(hitText(edited, geometry, side.x + 5, side.top + 4)).toBe("Side")

			for (let k = 1; k < 6; k++) {
				const top = boxOf(edited, geometry, `Text ${k}`).top

				for (const at of [2, side.x + 5, side.x + 40, 812])
					expect(hitText(edited, geometry, at, top + 6), `${x} ${at}`).toMatch(new RegExp(`^Text ${k} `))
			}

			expect(hitText(edited, geometry, side.x + 5, 900)).toBe("Last")
		}
	})
})

describe("paragraphs joined by hidden marks", () => {
	const DELETED = '<w:del w:id="9" w:author="Bo" w:date="2024-01-02T03:04:05Z"/>'
	const joined = (mark: string, inner: string): string => `<w:p><w:pPr><w:rPr>${mark}</w:rPr></w:pPr>${inner}</w:p>`
	const run = (text: string, rPr = ""): string =>
		`<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`

	const paragraphAt = (editor: PagedEditor, index: number): { pos: number; text: string } => {
		let found: { pos: number; text: string } | undefined
		let k = 0

		editor.state.doc.descendants((node, pos) => {
			if (node.isTextblock && k++ === index) found = { pos: pos + 1, text: node.textContent }

			return found === undefined && !node.isTextblock
		})

		if (found === undefined) throw new Error("no paragraph")

		return found
	}

	// Every position of paragraph `index` is drawn, and hit where it is drawn (its first one but for `edge`: where
	// paragraphs meet, only one of them is hit).
	const expectMapped = (editor: PagedEditor, index: number, edge = 0): void => {
		const { pos, text } = paragraphAt(editor, index)
		const geometry = editor.geometry

		expect(text.length).toBeGreaterThan(3)

		for (let k = 0; k <= text.length; k++) expect(geometry.locate(pos + k, k === text.length ? -1 : 1), `${text} ${k}`).toBeDefined()

		for (let k = edge; k < text.length; k += 3) {
			const box = geometry.locate(pos + k)
			const hit = geometry.hitTest(box?.page ?? 0, box?.x ?? 0, (box?.top ?? 0) + 3)

			expect(hit?.pos, `${text} ${k}`).toBe(pos + k)
		}

		const drawn: PageRect[] = []

		for (let page = 0; page < editor.pageCount; page++) geometry.rects(pos + 1, pos + 3, page, drawn)

		expect(drawn.length).toBeGreaterThan(0)
		expect(drawn[0]?.x).toBeCloseTo(geometry.locate(pos + 1)?.x ?? 0, 3)
		expect(drawn[0]?.width).toBeCloseTo((geometry.locate(pos + 3, -1)?.x ?? 0) - (geometry.locate(pos + 1)?.x ?? 0), 3)
	}

	const lineEndText = (editor: PagedEditor, index: number): string => {
		const box = editor.geometry.locate(paragraphAt(editor, index).pos + 1)

		if (box === undefined) throw new Error("no line")

		const hit = editor.hitTest(box.page, 10_000, box.top + 3)

		if (hit === undefined) throw new Error("no hit")

		editor.select(hit)
		editor.dispatch(editor.state.tr.insertText("!"))

		return paragraphAt(editor, index).text
	}

	for (const [name, mark, view] of [
		["a style separator", "<w:vanish/><w:specVanish/>", RevisionView.Final],
		["a hidden mark", "<w:vanish/>", RevisionView.Final],
		["a deleted mark in the final view", DELETED, RevisionView.Final],
		["an inserted mark in the original view", DELETED.replace("w:del", "w:ins"), RevisionView.Original]
	] as const)
		it(`are edited each in its own text: ${name}`, async () => {
			const { editor } = await pagedEditor(
				buildDocx({ body: p("Before") + joined(mark, run("Heading. ")) + p("Run-in body text") + p("After") })
			)

			editor.setView(view)
			await settleAll(editor)

			expect(editor.page(0)?.sourceTexts).toContain("Heading. Run-in body text")

			for (const index of [0, 1, 2, 3]) expectMapped(editor, index)

			const geometry = editor.geometry
			const run2 = paragraphAt(editor, 2)
			const page = geometry.pageRange(0)

			expect(page?.to).toBe(editor.state.doc.content.size)
			expect(geometry.pageOf(run2.pos + 2)).toBe(0)
			expect(geometry.lineBoundary(run2.pos + 2, 1, -1)?.pos).toBe(paragraphAt(editor, 1).pos)
			expect(geometry.lineBoundary(paragraphAt(editor, 1).pos + 2, 1, 1)?.pos).toBe(run2.pos + run2.text.length)
			expect(editor.state.doc.resolve(geometry.verticalMove(run2.pos + 2, 1, 180, -1)?.pos ?? 0).parent.textContent).toBe("Before")
			expect(editor.state.doc.resolve(geometry.verticalMove(run2.pos + 2, 1, 180, 1)?.pos ?? 0).parent.textContent).toBe("After")

			// A selection over both covers the line once, its end mark by the last alone.
			const heading = paragraphAt(editor, 1)
			const both = geometry
				.rects(heading.pos, paragraphAt(editor, 3).pos, 0)
				.filter(rect => rect.y === geometry.locate(run2.pos)?.top)
			const width = both.reduce((sum, rect) => sum + rect.width, 0)

			expect(width).toBeCloseTo(
				(geometry.locate(run2.pos + run2.text.length)?.x ?? 0) - (geometry.locate(heading.pos)?.x ?? 0) + 5,
				3
			)
			expect(boxesOf(geometry, [{ from: heading.pos, to: paragraphAt(editor, 3).pos }], 100, 0)).toEqual(
				geometry.rects(heading.pos, paragraphAt(editor, 3).pos, 0)
			)

			if (view === RevisionView.Final) {
				expect(lineEndText(editor, 2)).toBe("Run-in body text!")
				await settleAll(editor)
				// Now laid out from its edited copy.
				expectMapped(editor, 2)
				expectMapped(editor, 1)
			}
		})

	it("give their text to the paragraph that shows some, over deleted, hidden and empty ones", async () => {
		const deleted =
			'<w:del w:id="8" w:author="Bo" w:date="2024-01-02T03:04:05Z"><w:r><w:delText>Doomed paragraph.</w:delText></w:r></w:del>'
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					joined(DELETED, deleted) +
					p("Next paragraph the user keeps editing") +
					joined("<w:vanish/>", run("secret", "<w:vanish/>")) +
					p("Visible after hidden") +
					joined(DELETED, run("Start ")) +
					joined(DELETED, "") +
					p("and end of three") +
					joined(DELETED, run("Kept text")) +
					"<w:p/>" +
					p("Last")
			})
		)

		await settleAll(editor)

		const geometry = editor.geometry

		for (const index of [1, 3, 4, 6, 7]) expectMapped(editor, index)

		// Those that show nothing are drawn where they stand.
		expect(geometry.locate(paragraphAt(editor, 0).pos + 3)?.x).toBe(geometry.locate(paragraphAt(editor, 1).pos)?.x)
		expect(geometry.locate(paragraphAt(editor, 2).pos + 3)?.x).toBe(geometry.locate(paragraphAt(editor, 3).pos)?.x)
		expect(geometry.locate(paragraphAt(editor, 5).pos)?.x).toBe(geometry.locate(paragraphAt(editor, 6).pos)?.x)
		expect(geometry.locate(paragraphAt(editor, 8).pos)).toEqual(geometry.locate(paragraphAt(editor, 7).pos + "Kept text".length))
		expect(lineEndText(editor, 1)).toBe("Next paragraph the user keeps editing!")

		await settleAll(editor)

		const start = geometry.locate(paragraphAt(editor, 1).pos)

		expect(geometry.hitTest(0, (start?.x ?? 0) - 5, (start?.top ?? 0) + 3)?.pos).toBe(paragraphAt(editor, 1).pos)
	})

	it("run over pages, in table cells, and keep the list marker with the first", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					table([cell(joined(DELETED, run("Cell one. ")) + p("Cell two is longer")), cell(p("beside"))]) +
					joined(DELETED, run("Short start. ")) +
					p(`Rest of it ${"many words of text ".repeat(1200)}`) +
					p("Last")
			})
		)

		await settleAll(editor)

		const geometry = editor.geometry
		const rest = paragraphAt(editor, 4)

		for (const index of [0, 1, 2, 3]) expectMapped(editor, index)

		const end = geometry.locate(rest.pos + rest.text.length)

		expect(end?.page).toBeGreaterThan(1)
		expect(geometry.hitTest(end?.page ?? 0, 10_000, (end?.top ?? 0) + 3)?.pos).toBe(rest.pos + rest.text.length)
		expect(geometry.pageRange(1)?.to).toBe(rest.pos + rest.text.length + 1)
		expect(geometry.markerText(rest.pos)).toBe("")
	})

	it("stay apart when their marks show", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: joined(DELETED, run("Heading. ")) + p("Run-in body text") + p("After") }))

		editor.setView(RevisionView.Markup)
		await settleAll(editor)

		for (const index of [0, 1, 2]) expectMapped(editor, index)

		expect(editor.geometry.pageRange(0)?.to).toBe(editor.state.doc.content.size)
	})
})
