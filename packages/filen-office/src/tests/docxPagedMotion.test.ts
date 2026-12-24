import type { Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { LineFloat } from "@filen/office/core/text"
import { NUMBERING_PART } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor as measuredEditor } from "./pagedFixtures"
import { pagedEditor } from "./pagedDomFixtures"

// Caret motion over the pages: by lines through columns and table cells, on screen through right-to-left
// text, at line wraps; list markers as text and the positions a page shows.

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const para = (text: string, pPr = ""): string => `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}${run(text)}</w:p>`
const cell = (inner: string): string => `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${inner}</w:tc>`
const table = (rows: readonly (readonly string[])[]): string =>
	'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>' +
	rows.map(row => `<w:tr>${row.map(cell).join("")}</w:tr>`).join("") +
	"</w:tbl>"

// The position inside the textblock whose text starts with `text`.
function at(doc: Node, text: string, offset = 0): number {
	let found = -1

	doc.descendants((node, pos) => {
		if (found >= 0) return false
		if (node.isTextblock && node.textContent.startsWith(text)) found = pos + 1 + offset

		return found < 0
	})

	if (found < 0) throw new Error(`no paragraph ${text}`)

	return found
}

function textAt(editor: PagedEditor, pos: number): string {
	return editor.state.doc.resolve(pos).parent.textContent
}

describe("paged motion", () => {
	it("moves down from a short centred line to a short line below it", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: para("Top") + para("Hi", '<w:jc w:val="center"/>') + para("ok") }))
		const doc = editor.state.doc
		const from = at(doc, "Hi", 1)
		const caret = editor.geometry.locate(from)
		const next = editor.geometry.verticalMove(from, 1, caret?.x ?? 0, 1)

		expect(next).toBeDefined()
		expect(textAt(editor, next?.pos ?? 0)).toBe("ok")

		const back = editor.geometry.verticalMove(next?.pos ?? 0, 1, caret?.x ?? 0, -1)

		expect(textAt(editor, back?.pos ?? 0)).toBe("Hi")
	})

	it("moves by lines within a table cell's column, not into the cell beside it", async () => {
		const tall = "word ".repeat(40)
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					table([
						[para("Left one"), para(tall)],
						[para("Left two"), para("Right two")]
					]) + para("After")
			})
		)
		const doc = editor.state.doc
		const geometry = editor.geometry
		const from = at(doc, "Left one", 2)
		const caret = geometry.locate(from)
		const page = editor.page(caret?.page ?? 0)

		if (caret === undefined || page === undefined) throw new Error("no caret")

		// The column is the left cell's: narrower than the page's text and clear of the right cell.
		const column = geometry.columnBox(page, caret.line)
		const right = geometry.locate(at(doc, "word"))

		expect(column.right).toBeLessThan(right?.x ?? 0)

		const down = geometry.verticalMove(from, 1, caret.x, 1)

		expect(textAt(editor, down?.pos ?? 0)).toBe("Left two")

		const below = geometry.verticalMove(down?.pos ?? 0, 1, caret.x, 1)

		expect(textAt(editor, below?.pos ?? 0)).toBe("After")

		// From the tall cell's last line down: the next row's right cell.
		const tallEnd = at(doc, "word", tall.length - 2)
		const end = geometry.locate(tallEnd)
		const fromTall = geometry.verticalMove(tallEnd, 1, end?.x ?? 0, 1)

		expect(textAt(editor, fromTall?.pos ?? 0)).toBe("Right two")
	})

	it("moves down a text column, then to the top of the next", async () => {
		const body =
			Array.from({ length: 40 }, (_, k) => para(`Line ${String(k)} ${"text ".repeat(12)}`)).join("") +
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/><w:cols w:num="2" w:space="720"/></w:sectPr>'
		const { editor } = await pagedEditor(buildDocx({ body }))
		const geometry = editor.geometry
		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		const middle = page.width / 2
		let hit = geometry.hitTest(0, 120, 100)
		let previousTop = -1
		let switched = false

		for (let moves = 0; hit !== undefined && hit.page === 0 && moves < 400; moves++) {
			const box = geometry.locate(hit.pos, hit.affinity)

			if (box === undefined) break

			if (box.x > middle) {
				// The first line of the second column, at the top.
				expect(box.top).toBeLessThan(previousTop)
				switched = true

				break
			}

			expect(box.top).toBeGreaterThan(previousTop)
			previousTop = box.top
			hit = geometry.verticalMove(hit.pos, hit.affinity, 120, 1)
		}

		expect(switched).toBe(true)
	})

	it("steps on screen through right-to-left text", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: para("שלום עולם יפה", "<w:bidi/>") + para("plain left") }))
		const doc = editor.state.doc
		const geometry = editor.geometry
		const from = at(doc, "שלום", 4)
		const caret = geometry.locate(from)

		expect(caret?.rtl).toBe(true)

		const right = geometry.visualMove(from, 1, 1)
		const left = geometry.visualMove(from, 1, -1)

		// Right on screen is back in the text, left is forward.
		expect(right?.pos).toBe(from - 1)
		expect(left?.pos).toBe(from + 1)
		expect(geometry.locate(right?.pos ?? 0)?.x ?? 0).toBeGreaterThan(caret?.x ?? 0)
		expect(geometry.locate(left?.pos ?? 0)?.x ?? 0).toBeLessThan(caret?.x ?? 0)

		// Left to right lines are left to the browser's own motion.
		expect(geometry.visualMove(at(doc, "plain", 2), 1, 1)).toBeUndefined()
	})

	it("tells where lines wrap", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: para("word ".repeat(80)) }))
		const geometry = editor.geometry
		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		const end = geometry.atLine(page, 0, 10_000)

		expect(geometry.wrapsAt(end?.pos ?? 0)).toBe(true)
		expect(geometry.wrapsAt((end?.pos ?? 0) - 2)).toBe(false)
	})

	it("reports the positions each page shows", async () => {
		const { editor } = await pagedEditor(
			buildDocx({ body: Array.from({ length: 60 }, (_, k) => para(`Paragraph ${String(k)} ${"lorem ipsum ".repeat(20)}`)).join("") })
		)
		const geometry = editor.geometry
		const first = geometry.pageRange(0)
		const second = geometry.pageRange(1)

		expect(first?.from).toBe(0)
		expect(second).toBeDefined()
		expect(second?.from ?? 0).toBeGreaterThan(first?.from ?? 0)
		// A paragraph split over the pages is on both.
		expect(second?.from ?? 0).toBeLessThanOrEqual(first?.to ?? 0)
		expect(geometry.pageRange(editor.pageCount + 5)).toBeUndefined()

		// Lines of the second page lie within its range.
		const page = editor.page(1)
		const top = page?.text.lineFloats[LineFloat.TOP] ?? 0
		const hit = geometry.hitTest(1, 200, top + 1)

		expect(hit?.pos ?? -1).toBeGreaterThanOrEqual(second?.from ?? 0)
		expect(hit?.pos ?? Infinity).toBeLessThanOrEqual(second?.to ?? 0)
	})

	it("gives list markers as text", async () => {
		const numbering = NUMBERING_PART(
			'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
				'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
		)
		const item = (text: string): string => para(text, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>')
		const { editor } = await measuredEditor(
			buildDocx({
				body: item("First item") + item("Second item") + p("Plain"),
				parts: [numbering],
				relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
			})
		)
		const doc = editor.state.doc
		const geometry = editor.geometry

		expect(geometry.markerText(at(doc, "First item"))).toMatch(/^1\.\s*$/)
		expect(geometry.markerText(at(doc, "Second item", 3))).toMatch(/^2\.\s*$/)
		expect(geometry.markerText(at(doc, "Plain"))).toBe("")
	})

	// The position Down (dir 1) or Up (-1) goes to from inside the paragraph starting with `text`, by the paragraph's text.
	const step = (editor: PagedEditor, text: string, dir: 1 | -1, goalX?: number, offset = 1): string | undefined => {
		const from = at(editor.state.doc, text, offset)
		const hit = editor.geometry.verticalMove(from, 1, goalX ?? editor.geometry.locate(from)?.x ?? 0, dir)

		return hit === undefined ? undefined : textAt(editor, hit.pos)
	}

	const spanning = (inner: string): string =>
		`<w:tr><w:tc><w:tcPr><w:tcW w:w="8000" w:type="dxa"/><w:gridSpan w:val="2"/></w:tcPr>${inner}</w:tc></w:tr>`
	const row = (...cells: string[]): string => `<w:tr>${cells.map(cell).join("")}</w:tr>`
	const rows = (...content: string[]): string =>
		`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>${content.join("")}</w:tbl>`
	const TALL = "word ".repeat(40)

	it("stays in its cell's column under and over a row spanning the columns", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					rows(
						spanning(para(`Title ${"of the whole table ".repeat(4)}`)),
						row(para("Left one"), para(TALL)),
						row(para("Left two"), para("Right two")),
						spanning(para("Total", '<w:jc w:val="center"/>'))
					) + para("After")
			})
		)
		const caret = editor.geometry.locate(at(editor.state.doc, "Left one", 2))
		const page = editor.page(0)

		if (caret === undefined || page === undefined) throw new Error("no caret")

		expect(editor.geometry.columnBox(page, caret.line).right).toBeLessThan(editor.geometry.locate(at(editor.state.doc, "word"))?.x ?? 0)
		expect(step(editor, "Left one", 1)).toBe("Left two")
		expect(step(editor, "Left two", -1)).toBe("Left one")
		// The spanning rows are met wherever their text stands.
		expect(step(editor, "Left two", 1)).toBe("Total")
		expect(step(editor, "Right two", 1)).toBe("Total")
		expect(step(editor, "Total", -1, (editor.geometry.locate(at(editor.state.doc, "Right two"))?.x ?? 0) + 2)).toBe("Right two")
		expect(step(editor, "Total", 1)).toBe("After")
	})

	it("stays in its cell's column beside another table of other widths", async () => {
		const wide = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="8000"/></w:tblGrid><w:tr><w:tc>${para("wide text ".repeat(9))}</w:tc></w:tr></w:tbl>`
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					wide +
					para("Between") +
					table([
						[para("Left one"), para(TALL)],
						[para("Left two"), para("Right two")]
					]) +
					para("After")
			})
		)

		expect(step(editor, "Left one", 1)).toBe("Left two")
		expect(step(editor, "Left two", -1)).toBe("Left one")
	})

	it("leaves a table to the nearest line above and below, wherever its text stands", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					para("wide text ".repeat(12)) +
					para("Caption") +
					table([[para("Left"), para("Right")]]) +
					para("Hi") +
					para("ok") +
					table([[para("Later left"), para("Later right")]]) +
					para("wide end ".repeat(12))
			})
		)

		expect(step(editor, "Right", 1)).toBe("Hi")
		expect(step(editor, "Right", -1)).toBe("Caption")
		expect(step(editor, "Later right", -1)).toBe("ok")
		expect(step(editor, "Later right", 1)).toMatch(/^wide end/)
		// Into a table in the column the goal is over.
		expect(step(editor, "ok", 1, editor.geometry.locate(at(editor.state.doc, "Later right"))?.x)).toBe("Later right")
	})

	it("goes from a cell's own lines and nested table to the paragraph after them", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					table([
						[
							para("Outer") + table([[para("Inner left"), para("Inner right")]]).replaceAll("4000", "1800") + para("Under"),
							para(TALL + TALL)
						]
					]) + para("After")
			})
		)

		expect(step(editor, "Outer", 1)).toBe("Inner left")
		expect(step(editor, "Inner right", 1)).toBe("Under")
		expect(step(editor, "Inner right", -1)).toBe("Outer")
		expect(step(editor, "Under", 1)).toBe("After")
	})

	it("leaves a floating table past its own edge, not for the text beside it", async () => {
		const floating = table([
			[para("One"), para("Two")],
			[para("Three", '<w:spacing w:before="400"/>'), para("Four", '<w:spacing w:before="400"/>')]
		])
			.replaceAll("4000", "1500")
			.replace(
				"<w:tblPr/>",
				'<w:tblPr><w:tblpPr w:horzAnchor="margin" w:vertAnchor="text" w:tblpX="1" w:tblpY="1" w:rightFromText="180"/></w:tblPr>'
			)
		const beside = para("beside the table ".repeat(60))
		const { editor } = await pagedEditor(buildDocx({ body: para("Before") + floating + beside }))

		expect(step(editor, "Two", 1)).toBe("Four")

		const from = at(editor.state.doc, "Four", 1)
		const caret = editor.geometry.locate(from)
		const below = editor.geometry.verticalMove(from, 1, caret?.x ?? 0, 1)
		const box = below === undefined ? undefined : editor.geometry.locate(below.pos, below.affinity)

		// The first line of the text beside it that is under the table.
		expect(textAt(editor, below?.pos ?? 0)).toMatch(/^beside/)
		expect(box?.top ?? 0).toBeGreaterThan((caret?.top ?? 0) + 5)
		expect(box?.x ?? Infinity).toBeLessThanOrEqual((caret?.x ?? 0) + 10)
	})

	it("goes from a table ending a text column to the top of the next", async () => {
		const section =
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/><w:cols w:num="2" w:space="720"/></w:sectPr>'
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					para("Start") +
					table([[para("Left"), para("Right")]]).replaceAll("4000", "2000") +
					'<w:p><w:r><w:br w:type="column"/><w:t>Second</w:t></w:r></w:p>' +
					para("Third") +
					section
			})
		)

		// The paragraph the break is in begins under the table.
		expect(step(editor, "Right", 1)).toBe("Second")
		expect(step(editor, "Third", -1)).toBe("Second")
	})

	it("passes over the header rows a table repeats on its pages", async () => {
		const body = (header: string): string =>
			para("Top") +
			table([[para("HeadL"), para("HeadR")], ...Array.from({ length: 90 }, (_, k) => [para(`L${k}.`), para(`R${k}.`)])]).replace(
				"<w:tr>",
				`<w:tr>${header}`
			) +
			para("End")

		for (const header of ["", "<w:trPr><w:tblHeader/></w:trPr>"]) {
			const { editor } = await pagedEditor(buildDocx({ body: body(header) }))
			const doc = editor.state.doc
			let first = 0

			while (editor.geometry.locate(at(doc, `L${first}.`))?.page === 0) first++

			expect(first).toBeGreaterThan(10)
			expect(first).toBeLessThan(90)
			expect(step(editor, `L${first - 1}.`, 1)).toBe(`L${first}.`)
			expect(step(editor, `R${first - 1}.`, 1)).toBe(`R${first}.`)
			expect(step(editor, `L${first}.`, -1)).toBe(`L${first - 1}.`)
			expect(step(editor, `R${first}.`, -1)).toBe(`R${first - 1}.`)
			expect(step(editor, "L0.", -1)).toBe("HeadL")

			// The whole table by Down, one press a row.
			editor.moveTo({ pos: at(doc, "Top"), affinity: 1, page: 0, line: 0, atom: false }, false, false)

			for (let k = 0; k < 92; k++) editor.moveVertical(1, false)

			expect(textAt(editor, editor.state.selection.head)).toBe("End")

			// Hits pass over them only when asked to.
			const top = editor.geometry.hitTest(1, 0, 0)
			const fresh = editor.geometry.hitTest(1, 0, 0, true)

			expect(textAt(editor, top?.pos ?? 0)).toBe(header === "" ? `L${first}.` : "HeadL")
			expect(textAt(editor, fresh?.pos ?? 0)).toBe(`L${first}.`)
		}
	})

	it("goes on into the rest of a row split over two pages, which repeats nothing", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: table([
					[para("HeadL"), para("HeadR")],
					[para(`Long ${"text ".repeat(4000)}`), para("Short")]
				]).replace("<w:tr>", "<w:tr><w:trPr><w:tblHeader/></w:trPr>")
			})
		)
		const geometry = editor.geometry
		const end = at(editor.state.doc, "Long", "Long ".length + 5 * 4000 - 1)
		let hit = { pos: at(editor.state.doc, "Long"), affinity: 1 as 1 | -1, page: 0 }

		// Down its lines over the page's end, never back.
		for (let moves = 0; hit.page < 2 && moves < 400; moves++) {
			const next = geometry.verticalMove(hit.pos, hit.affinity, 100, 1)

			expect(next?.pos ?? 0).toBeGreaterThan(hit.pos)

			if (next !== undefined) hit = next
		}

		expect(hit.page).toBe(2)
		expect(hit.pos).toBeLessThan(end)
	})

	// The paragraphs Down (dir 1) or Up (-1) goes through from the start of `text` on, each once a line, to the story's end.
	const walk = (editor: PagedEditor, text: string, goalX: number, dir: 1 | -1): string[] => {
		const out: string[] = []
		const seen = new Set<string>()
		let hit = { pos: at(editor.state.doc, text), affinity: 1 as 1 | -1, page: 0, line: 0 }

		for (;;) {
			const next = editor.geometry.verticalMove(hit.pos, hit.affinity, goalX, dir)

			if (next === undefined) return out
			if (seen.has(`${next.page}:${next.line}`)) throw new Error(`back at ${textAt(editor, next.pos)}`)

			seen.add(`${next.page}:${next.line}`)
			out.push(textAt(editor, next.pos))
			hit = next
		}
	}

	const merged = (value: string, inner: string): string =>
		`<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/><w:vMerge w:val="${value}"/></w:tcPr>${inner}</w:tc>`
	const keyed = (key: string, count: number): string[] => Array.from({ length: count }, (_, k) => `${key}${k}.`)
	const paras = (texts: readonly string[]): string => texts.map(text => para(text)).join("")

	it("goes on past a merged cell whose text runs on below the last row on its page", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					rows(
						...keyed("L", 56).map((text, k) => row(para(text), para(`R${k}.`))),
						`<w:tr>${merged("restart", paras(keyed("M", 3)))}${cell(para("X"))}</w:tr>`,
						...["Y", "Z"].map(
							key =>
								`<w:tr><w:trPr><w:cantSplit/></w:trPr>${merged("continue", "<w:p/>")}${cell(paras(keyed(key, 12)))}</w:tr>`
						),
						row(para("Last left"), para("Last right"))
					) + para("End")
			})
		)
		const doc = editor.state.doc
		const left = editor.geometry.locate(at(doc, "L0."))?.x ?? 0
		const right = editor.geometry.locate(at(doc, "R0."))?.x ?? 0
		const down = [...keyed("L", 56).slice(1), ...keyed("M", 3), "Last left", "End"]
		const beside = [...keyed("R", 56).slice(1), "X", ...keyed("Y", 12), ...keyed("Z", 12), "Last right", "End"]

		// The merge's text is on the first page, all of its rows but the first on the next.
		expect(editor.geometry.locate(at(doc, "M2."))?.page).toBe(0)
		expect(editor.geometry.locate(at(doc, "M2."))?.top).toBeGreaterThan(editor.geometry.locate(at(doc, "X"))?.top ?? Infinity)
		expect(editor.geometry.locate(at(doc, "Y0."))?.page).toBe(1)

		expect(walk(editor, "L0.", left, 1)).toEqual(down)
		expect(walk(editor, "R0.", right, 1)).toEqual(beside)
		expect(walk(editor, "End", left, -1)).toEqual([...down].reverse().slice(1).concat("L0."))
		expect(walk(editor, "End", right, -1)).toEqual([...beside].reverse().slice(1).concat("R0."))
	})

	it("goes through every line of a table nested in a merged cell of shorter rows", async () => {
		const wrapped = "address ".repeat(12)
		const nested = table([[para(`Home ${wrapped}`), para(`Work ${wrapped}`)]])
		// As wide as the cell around it, a row of it taller than the rows the merge runs on.
		const whole = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr>${cell(para(`Home ${wrapped.repeat(3)}`))}</w:tr></w:tbl>`

		for (const inner of [nested.replaceAll("4000", "1900"), whole]) {
			const { editor } = await pagedEditor(
				buildDocx({
					body:
						para("Top") +
						rows(
							`<w:tr>${merged("restart", para("Contact") + inner + para("After nested"))}${cell(para("Row 0"))}</w:tr>`,
							...keyed("Row", 4).map(text => `<w:tr>${merged("continue", "<w:p/>")}${cell(para(text))}</w:tr>`),
							row(para("Last left"), para("Last right"))
						) +
						para("End")
				})
			)

			for (const edited of [false, true]) {
				// An edited paragraph is laid out from a part of its own.
				if (edited)
					for (const text of ["Home", "Contact"])
						editor.dispatch(editor.state.tr.insertText("x", at(editor.state.doc, text, text.length)))

				for (const key of inner === whole ? ["Home"] : ["Home", "Work"]) {
					const caret = editor.geometry.locate(at(editor.state.doc, key))
					const page = editor.page(0)

					if (caret === undefined || page === undefined) throw new Error("no caret")

					const text = textAt(editor, at(editor.state.doc, key))
					const contact = textAt(editor, at(editor.state.doc, "Contact"))
					let lines = 0

					for (let line = caret.line; textAt(editor, editor.geometry.atLine(page, line, 0)?.pos ?? 0) === text; line++) lines++

					expect(lines).toBeGreaterThan(3)

					const down = [contact, ...Array.from({ length: lines }, () => text), "After nested", "Last left", "End"]

					expect(walk(editor, "Top", caret.x, 1)).toEqual(down)
					expect(walk(editor, "End", caret.x, -1)).toEqual([...down].reverse().slice(1).concat("Top"))
				}
			}
		}
	})

	it("passes over what a row of exact height cuts off, and stops at the rows and text after it", async () => {
		const exact = (rest: string): string =>
			`<w:tr><w:trPr><w:trHeight w:val="400" w:hRule="exact"/></w:trPr>${cell(paras(keyed("A", 12)))}${cell(para("B"))}</w:tr>${rest}`
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					para("Top") +
					rows(exact("")) +
					para("Mid") +
					rows(exact(row(para("Next left"), para("Next right"))).replaceAll(">A", ">C")) +
					para("Last") +
					para("End")
			})
		)
		const goal = editor.geometry.locate(at(editor.state.doc, "A0."))?.x ?? 0
		const down = ["A0.", "A1.", "Mid", "C0.", "C1.", "Next left", "Last", "End"]

		expect(walk(editor, "Top", goal, 1)).toEqual(down)
		expect(walk(editor, "End", goal, -1)).toEqual([...down].reverse().slice(1).concat("Top"))
		// Out of the cut off text, and clicks where it would be go to what is there.
		expect(walk(editor, "A7.", goal, 1)[0]).toBe("Mid")
		expect(walk(editor, "A7.", goal, -1)[0]).toBe("A1.")

		for (const text of ["Mid", "Next left", "Last"]) {
			const box = editor.geometry.locate(at(editor.state.doc, text))

			expect(textAt(editor, editor.hitTest(0, (box?.x ?? 0) + 3, (box?.top ?? 0) + 5)?.pos ?? 0)).toBe(text)
		}
	})

	it("keeps the tables of the page and of a text box over them apart", async () => {
		const boxed = table([
			[para("In 1"), para("In 2")],
			[para("In 3"), para("In 4")]
		]).replaceAll("4000", "1200")
		const box =
			'<w:p><w:r><w:pict><v:shape style="position:absolute;margin-left:20pt;margin-top:8pt;width:160pt;height:90pt" stroked="f"><v:textbox><w:txbxContent>' +
			`${boxed}${para("Box end")}</w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:t>Anchor</w:t></w:r></w:p>`
		const body = keyed("L", 6).map((text, k) => [para(text), para(`R${k}.`)])

		// Drawn before the table and after it.
		for (const content of [box + table(body), table(body) + box.replace("top:8pt", "top:-70pt")]) {
			const { editor } = await pagedEditor(buildDocx({ body: content + para("End") }))
			const right = editor.geometry.locate(at(editor.state.doc, "R0."))?.x ?? 0

			expect(walk(editor, "L0.", 100, 1).slice(0, 5)).toEqual(keyed("L", 6).slice(1))
			expect(walk(editor, "End", right, -1)).toEqual(expect.arrayContaining(keyed("R", 6)))

			const story = editor.edits.model.stories.find(entry => entry?.kind === "textbox")

			expect(editor.enterStory(story?.index ?? -1, 0)).toBe(true)

			const goal = editor.geometry.locate(at(editor.state.doc, "In 1"))?.x ?? 0

			expect(walk(editor, "In 1", goal, 1)).toEqual(["In 3", "Box end"])
			expect(walk(editor, "Box end", goal, -1)).toEqual(["In 3", "In 1"])
		}
	})

	it("stops at the ends of a header, a footer and a text box in one", async () => {
		const section =
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/><w:footerReference w:type="default" r:id="rIdF1"/><w:pgSz w:w="12240" w:h="15840"/>' +
			'<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		const box =
			'<w:p><w:r><w:pict><v:shape style="position:absolute;margin-left:250pt;margin-top:0;width:120pt;height:60pt" stroked="f"><v:textbox><w:txbxContent>' +
			`${para("Box first")}${para("Box second")}</w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:t>Head first</w:t></w:r></w:p>`
		const { editor } = await pagedEditor(
			buildDocx({
				body: Array.from({ length: 70 }, (_, k) => para(`Line ${k}`)).join("") + section,
				headers: { rIdH1: box + para("Head second") },
				footers: { rIdF1: para("Foot first") + para("Foot second") }
			})
		)

		expect(editor.pageCount).toBeGreaterThan(1)

		for (const kind of ["header", "footer", "textbox"]) {
			const story = editor.edits.model.stories.find(entry => entry?.kind === kind)

			if (story === undefined) throw new Error(`no ${kind}`)

			for (const page of [0, 1]) {
				expect(editor.enterStory(story.index, page)).toBe(true)

				const doc = editor.state.doc
				const first = at(doc, kind === "header" ? "Head first" : kind === "footer" ? "Foot first" : "Box first", 1)
				const second = at(doc, kind === "header" ? "Head second" : kind === "footer" ? "Foot second" : "Box second", 1)

				expect(textAt(editor, editor.geometry.verticalMove(first, 1, 100, 1)?.pos ?? 0)).toMatch(/second$/)
				expect(editor.geometry.verticalMove(second, 1, 100, 1)).toBeUndefined()
				expect(editor.geometry.verticalMove(first, 1, 100, -1)).toBeUndefined()

				editor.moveTo({ pos: second, affinity: 1, page, line: -1, atom: false }, false, false)
				editor.moveVertical(1, true)
				expect(editor.state.selection.head).toBeGreaterThan(second)
			}
		}
	})

	it("ends a line before the break that ends it", async () => {
		for (const [name, br] of [
			["line", "<w:br/>"],
			["page", '<w:br w:type="page"/>'],
			["column", '<w:br w:type="column"/>']
		] as const) {
			// The last paragraph ends in its break, as a page break typed with Ctrl+Enter does.
			const { editor } = await pagedEditor(
				buildDocx({
					body: `<w:p><w:r><w:t>one</w:t>${br}<w:t>two</w:t></w:r></w:p><w:p><w:r><w:t>last</w:t>${br}</w:r></w:p>${para("After")}`
				})
			)
			const geometry = editor.geometry

			for (const text of ["one", "last"]) {
				const from = at(editor.state.doc, text)
				const box = geometry.locate(from)
				const page = box === undefined ? undefined : editor.page(box.page)

				if (box === undefined || page === undefined) throw new Error("no page")

				const before = { pos: from + text.length, affinity: 1, page: box.page, line: box.line, atom: false }

				expect(geometry.lineBoundary(from, 1, 1), `${name} ${text}`).toEqual(before)
				expect(geometry.lineBoundary(before.pos, 1, 1), `${name} ${text}`).toEqual(before)
				expect(geometry.atLine(page, box.line, 10_000), `${name} ${text}`).toEqual(before)
				expect(geometry.locate(before.pos, 1)?.line).toBe(box.line)
				expect(geometry.lineBoundary(before.pos, 1, -1)?.pos).toBe(from)
			}

			// The position after a break is still the next line's.
			expect(geometry.locate(at(editor.state.doc, "one", 4), 1)?.x).toBe(geometry.locate(at(editor.state.doc, "one"), 1)?.x)
		}
	})

	it("ends a right-to-left line before the break that ends it", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: "<w:p><w:pPr><w:bidi/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t>שלום</w:t><w:br/><w:t>עולם</w:t></w:r></w:p>"
			})
		)
		const from = at(editor.state.doc, "שלום", 3)

		expect(editor.geometry.visualMove(from, 1, -1)).toEqual({ pos: from + 1, affinity: 1, page: 0, line: 0, atom: false })
	})
})
